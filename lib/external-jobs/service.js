'use strict';

const { createExternalJobStore } = require('./store');
const { resolveRouteId, isReservedRouteId, JOB_BACKENDS } = require('./runtime');

function createExternalJobService({ config, db, botName, resolveTarget, dispatch, checkInactive = async () => false, recoverInactive,
  prepareReport = (text) => [text], deliverPart, now = Date.now, logger = console }) {
  const settings = config.bot?.externalJobs;
  const enabled = settings?.enabled === true;
  const store = enabled ? createExternalJobStore(db.raw, { botName, now }) : null;
  let started = false;
  let timer = null;
  let draining = null;
  let scheduled = false;
  let dirty = false;
  const inFlight = new Map();
  // Sessions whose claimed job is still settling. A job is terminal in the
  // store before its report is delivered, so the claim rule alone would let
  // the session's next turn overlap that delivery.
  const busy = new Set();
  const maxConcurrent = settings?.maxConcurrent ?? 4;
  if (enabled && (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1)) throw new Error('Invalid externalJobs.maxConcurrent');
  for (const routeId of Object.keys(enabled ? settings.routes || {} : {})) {
    if (isReservedRouteId(routeId)) throw new Error(`External job route id ${JSON.stringify(routeId)} uses a reserved address prefix (session:, peer:, orca:)`);
  }
  const volatilePauses = new Set();
  const isPaused = (sessionKey) => volatilePauses.has(sessionKey) || (store ? store.isPaused(sessionKey) : false);
  function withPause(job) {
    return volatilePauses.size ? { ...job, paused: isPaused(store.work(job.id).target.sessionKey) } : job;
  }
  function requireStore() { if (!store) throw new Error('External jobs are disabled'); return store; }
  // Refusals carry a stable code so callers can log the reason without the
  // message text; the messages themselves are unchanged.
  const refusal = (code, message) => Object.assign(new Error(message), { code });
  // A configured route, or a mailbox session's implicit `session:` route.
  // The request id decides only whether a live voice call's job may name a
  // topic the config does not list (runtime.js lookupRoute).
  const target = (routeId, requestId = null) => resolveRouteId(config, resolveTarget, routeId, { requestId });
  function matches(job) {
    try {
      const current = target(job.routeId, job.requestId);
      return current.sessionKey === job.target.sessionKey && String(current.chatId) === String(job.target.chatId)
        && String(current.threadId ?? '') === String(job.target.threadId ?? '');
    } catch { return false; }
  }
  async function reports() {
    for (const job of store.reports()) {
      for (const part of store.parts(job.id)) {
        if (!started || part.state === 'unknown') break;
        if (isPaused(job.target.sessionKey)) break;
        if (!matches(job)) { store.holdReport(job.id, 'Configured route changed or is unavailable'); break; }
        if (part.state === 'delivered') continue;
        if (!store.beginPart(part.id)) break;
        try { store.completePart(part.id, await deliverPart(job, part)); }
        catch (error) { store.failPart(part.id, error); break; }
      }
    }
  }
  // Resolves true once the job is terminal and its report delivery has ended,
  // false when the dispatch deferred and the job is queued again.
  async function settle(job) {
    let result;
    try { result = await dispatch(job, { onTurnId: (turnId) => store.setTurnId(job.id, turnId) }); }
    catch (error) { result = { outcome: 'unknown', error: error.message || 'Dispatch outcome unavailable' }; }
    if (result?.deferred && result.replaySafe === true && !job.fallbackReplayed) {
      if (store.deferForFallback(job.id, result.reason || 'Provider fallback retry')) {
        return 'retry-now';
      }
    }
    if (result?.deferred && !store.work(job.id).turnId) {
      // A deferred job waits for the next tick, submit or resume, so a busy
      // target never makes the scheduler spin.
      store.defer(job.id, result.reason || 'Dispatch deferred'); return false;
    }
    const outcome = ['succeeded', 'failed', 'interrupted', 'unknown'].includes(result?.outcome) ? result.outcome : 'unknown';
    result = { ...result, outcome };
    try {
      // A silent result (the dispatch decided its text is not posted) has
      // nothing to render.
      const parts = !result.silent && typeof result.text === 'string' && result.text.trim() && !result.channelsAcknowledged ? await prepareReport(result.text) : [];
      store.finish(job.id, result, parts);
    } catch (error) {
      // Rendering and report validation cannot erase a known turn outcome.
      store.finish(job.id, { ...result, reportError: error.message || 'Report preparation failed' });
    }
    await reports();
    return true;
  }
  // Sessions being woken. A queued job waits behind a job of its session that
  // ended (any outcome but unknown) with no inactivity proof, and the session
  // may have no live process left to give one: a restart, an eviction or a
  // stop closed it. The wake recovers it: a closed session is spawned, as the
  // queued job's own dispatch would spawn it, and only a positive idle probe
  // confirms the old turn is over. An unknown outcome keeps its owner's
  // recovery (the mailbox's, or a notification reinspection). One wake per
  // session runs beside the pass (the pass never waits for a spawn) and takes
  // a dispatch slot. Its end asks for a pass: a confirmed wake's claims its
  // job, and the freed slot may serve another session. An unconfirmed wake
  // backs off from 1 to 30 minutes, since a pass also runs on every submit
  // and settled turn.
  const WAKE_RETRY_MS = 60000;
  const WAKE_RETRY_MAX_MS = 30 * 60000;
  const ENDED = new Set(['succeeded', 'failed', 'interrupted']);
  const waking = new Map();
  const wakeRetries = new Map();
  function wakeSession(job) {
    const { sessionKey } = job.target;
    if (waking.has(sessionKey) || (wakeRetries.get(sessionKey)?.at ?? 0) > now() || typeof recoverInactive !== 'function'
      || inFlight.size + waking.size >= maxConcurrent) return;
    waking.set(sessionKey, Promise.resolve()
      .then(() => recoverInactive(job, () => store.setInactive(job.id)))
      .catch((error) => { logger.warn?.(`[external-jobs] wake for job ${job.id} (${job.requestId}) failed: ${error?.code || error?.name || 'Error'}`); return false; })
      .then((idle) => {
        if (idle === true) { wakeRetries.delete(sessionKey); return; }
        const attempts = (wakeRetries.get(sessionKey)?.attempts ?? 0) + 1;
        wakeRetries.set(sessionKey, { attempts, at: now() + Math.min(WAKE_RETRY_MS * 2 ** (attempts - 1), WAKE_RETRY_MAX_MS) });
      })
      .finally(() => { waking.delete(sessionKey); schedule(); }));
  }
  async function drain() {
    const waitedFor = new Set(store.queued().map((queued) => queued.target.sessionKey).filter((sessionKey) => !isPaused(sessionKey)));
    for (const job of store.unsettled()) {
      // A job this process is driving is settled by its own continuation.
      if (inFlight.has(job.id)) continue;
      try {
        if (await checkInactive(job) === true) store.setInactive(job.id);
        else if (started && ENDED.has(job.state) && waitedFor.has(job.target.sessionKey)) wakeSession(job);
      } catch { /* Lack of runtime evidence must keep the destination blocked. */ }
    }
    await reports();
    // Claims run synchronously from one snapshot; the claim rule keeps at most
    // one job per session, so each session's turns stay ordered by id.
    for (const queued of store.queued()) {
      if (!started || inFlight.size + waking.size >= maxConcurrent) break;
      if (busy.has(queued.target.sessionKey) || isPaused(queued.target.sessionKey)) continue;
      if (!matches(queued)) { store.hold(queued.id, 'Configured route changed or is unavailable'); continue; }
      const job = store.claim(queued.id);
      if (!job) continue;
      const sessionKey = job.target.sessionKey;
      busy.add(sessionKey);
      let deferred = false;
      let retryNow = false;
      inFlight.set(job.id, settle(job)
        .then((terminal) => {
          if (terminal === 'retry-now') { deferred = false; retryNow = true; }
          else { deferred = !terminal; }
        })
        .catch((error) => logger.error?.(`[external-jobs] settling job ${job.id} (${job.requestId}) failed: ${error.code || error.name || 'Error'}`))
        .finally(() => {
          inFlight.delete(job.id); busy.delete(sessionKey);
          // A settled or failed continuation frees its slot and may unblock
          // the session's next job; a deferral waits for the next tick,
          // submit or resume, so a busy target never spins.
          if (!deferred || retryNow) schedule();
        }));
    }
  }
  // Any schedule request made during a pass marks it dirty and earns one more
  // pass, so a submit, resume or settled turn is never lost. Clearing
  // `draining` in the same synchronous step as the last dirty check leaves no
  // window where a request could be dropped.
  async function passes() {
    try {
      do {
        dirty = false;
        try { await drain(); }
        catch (error) { logger.error?.(`[external-jobs] processing failed: ${error.code || error.name || 'Error'}`); }
      } while (dirty && started);
    } finally { draining = null; }
  }
  // Resolves once the pass has ended and every dispatch and wake in flight at
  // that moment has settled and reported. Jobs those settlements unblock run
  // in later passes, so a finished tick does not mean an empty queue.
  function tick() {
    if (!started || !store) return Promise.resolve();
    if (!draining) draining = passes();
    return draining.then(() => Promise.all([...inFlight.values(), ...waking.values()])).then(() => {});
  }
  function schedule() {
    if (!started) return;
    if (draining) { dirty = true; return; }
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => { scheduled = false; void tick(); });
  }
  return {
    info() { return { protocolVersion: 1, enabled, supportedBackends: [...JOB_BACKENDS] }; },
    submit(input) {
      const current = requireStore();
      // Identity lookup precedes route resolution so lost acknowledgements are
      // recoverable even after an operator removes or changes the destination.
      const existing = current.existing(input);
      const receipt = current.submit(input, existing ? null : target(input.routeId, input.requestId), settings.maxPending ?? 1000);
      schedule(); return { ...receipt, job: withPause(receipt.job) };
    },
    get(input) { return { job: withPause(requireStore().get(input)) }; },
    /** The number of its session's queued jobs that run before `job` (from get). */
    queuedAhead(job) { return requireStore().queuedAhead(job.id); },
    async prepareRecovery(input) {
      const current = requireStore();
      const job = current.work(current.get(input).id);
      if (job.state !== 'unknown' || !matches(job) || isPaused(job.target.sessionKey)) throw refusal('EXTERNAL_JOB_RECOVERY_UNAVAILABLE', 'Unknown job recovery is unavailable');
      if (typeof recoverInactive !== 'function') throw refusal('EXTERNAL_JOB_RECOVERY_UNAVAILABLE', 'Session recovery is unavailable');
      let confirmed = false;
      const idle = await recoverInactive(job, () => {
        const fresh = current.work(job.id);
        if (fresh.state !== 'unknown' || !matches(fresh) || isPaused(fresh.target.sessionKey)) throw refusal('EXTERNAL_JOB_RECOVERY_CHANGED', 'Job changed during recovery');
        current.setInactive(job.id);
        confirmed = true;
      });
      if (!idle || !confirmed) throw refusal('EXTERNAL_JOB_RECOVERY_UNCONFIRMED', 'Recovered session inactivity is not confirmed');
      return { job: withPause(current.get(input)) };
    },
    status(input) {
      if (!store) return { enabled: false, paused: false, pending: 0, running: 0 };
      const routeId = typeof input === 'string' ? input : input?.routeId;
      const sessionKey = target(routeId).sessionKey;
      return { ...store.status(sessionKey), paused: isPaused(sessionKey) };
    },
    pauseSession(sessionKey, paused) {
      try {
        const status = requireStore().pauseSession(sessionKey, paused);
        volatilePauses.delete(sessionKey);
        if (!paused) schedule();
        return status;
      } catch (error) {
        // A storage failure must not authorize more work in this daemon.
        // Failed resume keeps the hold until a human can save it successfully.
        if (paused === true) volatilePauses.add(sessionKey);
        throw error;
      }
    },
    isPaused,
    tick,
    // Asks for a scheduling pass soon, coalesced with any pass already
    // running or requested: for a caller that knows a queued job is waiting
    // (a live voice call polling its task), so the job need not wait for
    // the minute tick once its session is idle.
    wake() { schedule(); },
    start() {
      if (started || !store) return;
      store.recover(); started = true;
      timer = setInterval(schedule, 60000); timer.unref?.(); schedule();
    },
    stop() { started = false; clearInterval(timer); timer = null; },
  };
}

module.exports = { createExternalJobService };
