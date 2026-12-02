/**
 * Pure helpers for per-chat message queues. Kept separate from polygram.js so
 * they can be unit-tested without spinning up the whole polygram.
 */

// Drop queued items belonging to a chatId across all its thread-scoped
// sessionKeys (formatted as `<chatId>` or `<chatId>:<threadId>`). Mutates
// `queues` in place; returns the number of dropped items.
//
// Called before `pm.killChat(chatId)` whenever per-chat config changes
// (/model, /effort, migrate_to_chat_id). Without this, items enqueued under
// the OLD config would be processed by the freshly-spawned process under
// the NEW config — a correctness bug the user never sees but that silently
// mixes turns across configurations.
function drainQueuesForChat(queues, chatId) {
  const prefix = String(chatId);
  let dropped = 0;
  for (const key of Object.keys(queues)) {
    if (key === prefix || key.startsWith(prefix + ':')) {
      dropped += queues[key]?.length || 0;
      queues[key] = [];
    }
  }
  return dropped;
}

// Total handler count across every session. `inFlightHandlers` is the
// dispatcher's Map<sessionKey, count>; it is null before the dispatcher is
// wired and can be read again while the daemon tears itself down, so a missing
// map counts as zero rather than throwing.
function countInFlight(inFlightHandlers) {
  if (!inFlightHandlers) return 0;
  let total = 0;
  for (const n of inFlightHandlers.values()) total += n || 0;
  return total;
}

// Point-in-time view of what the daemon is working on, for the IPC `busy` op.
//
// A deploy needs to know whether a restart would interrupt anyone. Two things
// would be: the dispatcher's in-flight handlers, and work no handler accounts
// for (`backgroundSessions`, see listWorkingSessions): a background shell a
// turn left running, or Claude still working after its turn was resolved.
// Counting live sessions instead would report "busy" almost always and tell an
// operator nothing.
//
// A session's `in_flight` is its handler count, or 1 when only work outside a
// handler runs; the total is their sum. A session with work outside a handler
// is marked `background: true`. Sessions at zero are omitted — they have
// finished, and listing them would make every deploy look unsafe.
function buildBusySnapshot({ inFlightHandlers, backgroundSessions = [], botName } = {}) {
  const sessions = new Map();
  if (inFlightHandlers) {
    for (const [sessionKey, n] of inFlightHandlers.entries()) {
      if (n > 0) sessions.set(sessionKey, { session_key: sessionKey, in_flight: n });
    }
  }
  for (const sessionKey of new Set(backgroundSessions)) {
    const session = sessions.get(sessionKey);
    if (session) session.background = true;
    else sessions.set(sessionKey, { session_key: sessionKey, in_flight: 1, background: true });
  }
  const list = [...sessions.values()];
  return {
    bot: botName ?? null,
    in_flight: list.reduce((total, session) => total + session.in_flight, 0),
    sessions: list,
  };
}

// How long the busy op waits for one session's pane probe.
const BUSY_PROBE_MS = 1000;

// The sessions with no handler in flight whose live process is still working,
// so a restart would cut that work off. Orchestra pins a session whose
// background shell outlived its turn, but it looks only every 5 seconds once
// the turn ends, so the pane is also probed now: Claude still streaming (a
// turn the ceiling resolved, a cycle Claude started on its own) or a
// background shell not yet pinned. A probe that fails, finds no pane or takes
// longer than `probeMs` counts as working: a pre-flight must not guess idle.
// A process in a turn no handler counts is working too. Only the Claude CLI
// can be probed; other backends count their turn and pin alone. A closed
// process counts as none.
// A probe that could not answer is logged, so a wedged pane holding a deploy
// can be told from real work.
async function listWorkingSessions(pm, { inFlightHandlers = null, probeMs = BUSY_PROBE_MS, logger = console } = {}) {
  if (!pm) return [];
  const keys = pm.keys().filter((sessionKey) => !(inFlightHandlers?.get(sessionKey) > 0));
  const working = await Promise.all(keys.map((sessionKey) => isWorking(pm.get(sessionKey), probeMs, (reason) => {
    logger.warn?.(`[busy] ${sessionKey} counts as working: its pane probe ${reason}`);
  })));
  return keys.filter((_, index) => working[index]);
}

async function isWorking(proc, probeMs, unprobed) {
  if (!proc || proc.closed) return false;
  if (proc.inFlight === true || proc.hasActiveBackgroundWork?.() === true) return true;
  if (typeof proc.probeBusyState !== 'function') return false;
  let timer;
  try {
    const state = await Promise.race([
      Promise.resolve().then(() => proc.probeBusyState()),
      new Promise((resolve) => { timer = setTimeout(resolve, probeMs, null); timer.unref?.(); }),
    ]);
    if (state === null) { unprobed('timed out'); return true; }
    if (state?.captured !== true) { unprobed('captured no pane'); return true; }
    return state.busy === true || state.backgroundShell === true;
  } catch (error) {
    unprobed(`failed (${error?.code || error?.name || 'Error'})`);
    return true;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { drainQueuesForChat, countInFlight, buildBusySnapshot, listWorkingSessions };
