/*
 * The page Recall renders as Shumabit's camera and microphone in a Google
 * Meet. Its microphone (getUserMedia) is the meeting's audio; whatever it
 * plays is the bot's voice. It runs the call page's GPT-Live client with a
 * gated reply: the meeting hears GPT-Live only while the talk service has
 * the gate open (meet-gate.js).
 *
 * The page URL that Recall stores carries a single-use page token in its
 * fragment (never sent to a server by the browser, and dropped from the
 * address at once). The page trades it once for a page key it keeps in
 * memory, then: posts its WebRTC offer (api/meet/connect), long-polls for
 * gate commands (api/meet/next, which is also its heartbeat), and reports
 * what the gate did (api/meet/report). Any failure of that line shuts the
 * gate: it fails closed. Through the same report it tells the service what
 * stopped it and what a content-security policy refused (meet-report.js),
 * so a failure in Recall's browser can be read from the service log.
 */
(function () {
  'use strict';

  const API = new URL('../../api/meet/', location.href);
  const LEVEL_EVERY_MS = 50;
  const RETRY_MS = 1000;
  // The service holds a poll at most 20 s: one unanswered for this long is
  // stuck, and the gate shuts.
  const NEXT_TIMEOUT_MS = 30_000;
  const MAX_PENDING = 50;
  const MAX_DIAGNOSTICS = 20;
  const stateLine = document.getElementById('state');

  const token = location.hash.slice(1);
  try { history.replaceState(null, '', location.pathname); } catch (e) { /* keeps the fragment */ }

  async function post(path, body, signal) {
    const res = await fetch(new URL(path, API), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      ...(signal ? { signal } : {}),
    });
    let data = {};
    try { data = await res.json(); } catch (e) { /* empty */ }
    if (!res.ok) throw Object.assign(new Error(data.error || `http ${res.status}`), { code: data.error || `http-${res.status}` });
    return data;
  }

  function show(text) { stateLine.textContent = text; }

  let pageKey = null;
  // The page's own failure reports, held until it has its key; each kind
  // once, a bounded number in all.
  const diagnostics = [];
  const diagnosed = new Set();
  function flushDiagnostics() {
    if (!pageKey || !diagnostics.length) return;
    post('report', { pageKey, events: diagnostics.splice(0) }).catch(() => {});
  }
  function diagnose(event) {
    const kind = JSON.stringify([event.type, event.name, event.directive, event.blocked, event.enforced]);
    if (diagnosed.has(kind) || diagnosed.size >= MAX_DIAGNOSTICS) return;
    diagnosed.add(kind);
    diagnostics.push({ ...event, at: Date.now() });
    flushDiagnostics();
  }
  document.addEventListener('securitypolicyviolation', (e) => { diagnose(MeetReport.violationEvent(e)); });

  async function main() {
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(token)) { show('no page token'); return; }
    pageKey = (await post('token', { token })).pageKey;
    flushDiagnostics();
    let gate = null;
    let session = null;
    let ended = false;
    // A task is open (the service says so: status:working / status:idle).
    let working = false;
    let stage = null;
    const finish = (text) => { if (stage) stage.stop(text); else show(text); };
    let pending = [];
    let sending = false;

    async function flushReports() {
      if (sending || !pending.length || ended) return;
      sending = true;
      const events = pending;
      pending = [];
      try { await post('report', { pageKey, events }); } catch (e) {
        // Kept for the next report; the gate shuts meanwhile.
        pending = events.concat(pending).slice(-MAX_PENDING);
        if (gate) gate.fail();
        sending = false;
        return;
      }
      sending = false;
      if (pending.length) flushReports();
    }

    function report(event) {
      pending.push({ ...event, at: Date.now() });
      flushReports();
    }

    const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false } });
    session = await TalkOpenAI.startSession({
      mic,
      gated: true,
      connect: async (sdp) => (await post('connect', { pageKey, sdp })).answer,
      onConnect: () => { report({ type: 'connected' }); },
      onDisconnect: () => {
        if (gate) gate.fail();
        finish('Disconnected');
        post('report', { pageKey, events: [{ type: 'lost', at: Date.now() }] }).catch(() => {});
        ended = true;
      },
    });
    gate = MeetGate.createMeetGate({ now: Date.now, setOpen: (on) => session.setGate(on), report });
    // The tile: the persona (from the talk service's root), waves, the
    // status line. It is cosmetic: a failure there never stops the voice.
    try {
      stage = MeetStage.createMeetStage({
        base: new URL('../../', location.href),
        canvas: document.getElementById('waves'),
        sticker: document.getElementById('sticker'),
        status: stateLine,
        state: () => ({ audible: gate.audible(), thinking: gate.state() === 'armed', working }),
        levels: () => ({ input: session.getInputVolume(), output: session.getOutputVolume() }),
      });
      stage.start();
    } catch (e) { stage = null; }

    let lastNextAt = Date.now();
    setInterval(() => {
      if (!gate) return;
      if (Date.now() - lastNextAt > NEXT_TIMEOUT_MS) gate.fail();
      gate.level(session.getOutputVolume());
    }, LEVEL_EVERY_MS);

    while (!ended) {
      try {
        const { commands = [], working: busy } = await post('next', { pageKey, gate: gate.state() }, AbortSignal.timeout(NEXT_TIMEOUT_MS));
        lastNextAt = Date.now();
        if (typeof busy === 'boolean') working = busy;
        for (const cmd of commands) {
          if (cmd === 'end') { ended = true; gate.command('close'); await session.endSession(); finish('Left the meeting'); break; }
          if (cmd === 'status:working' || cmd === 'status:idle') { working = cmd === 'status:working'; continue; }
          gate.command(cmd);
        }
      } catch (e) {
        gate.fail();
        if (e.code === 'unknown-call' || e.code === 'gone') { ended = true; await session.endSession(); finish('Left the meeting'); break; }
        await new Promise((r) => setTimeout(r, RETRY_MS));
      }
    }
  }

  main().catch((e) => {
    show(`error: ${typeof e?.code === 'string' ? e.code : e?.name || 'unknown'}`);
    diagnose(MeetReport.errorEvent(e, navigator.userAgent));
  });
}());
