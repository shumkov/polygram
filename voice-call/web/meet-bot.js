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
 * gate: it fails closed.
 */
(function () {
  'use strict';

  const API = new URL('../../api/meet/', location.href);
  const LEVEL_EVERY_MS = 50;
  const RETRY_MS = 1000;
  const orb = document.getElementById('orb');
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

  async function main() {
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(token)) { show('no page token'); return; }
    const { pageKey } = await post('token', { token });
    let gate = null;
    let session = null;
    let ended = false;
    let pending = [];
    let sending = false;

    async function flushReports() {
      if (sending || !pending.length || ended) return;
      sending = true;
      const events = pending;
      pending = [];
      try { await post('report', { pageKey, events }); } catch (e) { if (gate) gate.fail(); }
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
      onConnect: () => { show("UMI's assistant · listening"); report({ type: 'connected' }); },
      onDisconnect: () => { ended = true; if (gate) gate.fail(); show('disconnected'); report({ type: 'lost' }); },
    });
    gate = MeetGate.createMeetGate({ now: Date.now, setOpen: (on) => session.setGate(on), report });

    setInterval(() => {
      if (!gate) return;
      const level = session.getOutputVolume();
      gate.level(level);
      const open = gate.state() === 'open';
      orb.classList.toggle('open', open);
      orb.classList.toggle('closed', !open);
      orb.style.transform = `scale(${open ? 1 + Math.min(0.35, level) : 1})`;
    }, LEVEL_EVERY_MS);

    while (!ended) {
      try {
        const { commands = [] } = await post('next', { pageKey, gate: gate.state() });
        for (const cmd of commands) {
          if (cmd === 'end') { ended = true; gate.command('close'); await session.endSession(); show('left'); break; }
          gate.command(cmd);
        }
      } catch (e) {
        gate.fail();
        if (e.code === 'unknown-call' || e.code === 'gone') { ended = true; await session.endSession(); show('left'); break; }
        await new Promise((r) => setTimeout(r, RETRY_MS));
      }
    }
  }

  main().catch((e) => { show(`error: ${e.code || e.message}`); });
}());
