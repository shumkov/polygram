/*
 * Voice call page: Telegram Mini App glue, the ElevenLabs session and the UI.
 *
 * Flow: tap → POST api/call/start (initData + start token) → start the
 * ElevenLabs WebRTC session with the conversation token → the talker
 * converses; its ask_agent tool posts api/task; the page polls
 * api/task/status every 2 s and, at the next pause, hands a ready result to
 * the talker (context update with the result text, then the marker user
 * message). End, the agent's end_call, or leaving the app ends the call.
 *
 * All URLs are relative: the page is served under a path prefix
 * (https://chat.umi.store/talk/). No third-party script, no cookies, no
 * storage.
 */
(function () {
  'use strict';

  const L = window.TalkLogic;
  const VENDOR = 'vendor/elevenlabs-client/1.36.1/';
  const POLL_MS = 2000;
  const MAX_CAPTIONS = 6;

  // ── Telegram Mini App bridge ─────────────────────────────────────────
  // The few web events this page needs (core.telegram.org/api/web-events),
  // posted the way Telegram's own script does on each client type.
  const tg = (function () {
    function postEvent(eventType, eventData) {
      const data = eventData || {};
      try {
        if (window.TelegramWebviewProxy && typeof window.TelegramWebviewProxy.postEvent === 'function') {
          window.TelegramWebviewProxy.postEvent(eventType, JSON.stringify(data));
        } else if (window.external && 'notify' in window.external) {
          window.external.notify(JSON.stringify({ eventType, eventData: data }));
        } else if (window.parent !== window) {
          window.parent.postMessage(JSON.stringify({ eventType, eventData: data }), 'https://web.telegram.org');
        }
      } catch (e) { /* outside Telegram: nothing to tell */ }
    }
    const listeners = [];
    // Native clients deliver events by calling this function.
    window.Telegram = window.Telegram || {};
    window.Telegram.WebView = {
      receiveEvent(eventType, eventData) { for (const fn of listeners) fn(eventType, eventData); },
    };
    // Older clients deliver them through the game proxy's names.
    window.TelegramGameProxy = { receiveEvent: window.Telegram.WebView.receiveEvent };
    window.TelegramGameProxy_receiveEvent = window.Telegram.WebView.receiveEvent;
    window.addEventListener('message', (event) => {
      if (event.origin !== 'https://web.telegram.org') return;
      try {
        const msg = JSON.parse(event.data);
        if (msg && typeof msg.eventType === 'string') window.Telegram.WebView.receiveEvent(msg.eventType, msg.eventData);
      } catch (e) { /* not a Telegram event */ }
    });
    return {
      postEvent,
      onEvent: (fn) => listeners.push(fn),
      ready() {
        postEvent('web_app_set_header_color', { color: '#0b0b0f' });
        postEvent('web_app_set_background_color', { color: '#0b0b0f' });
        postEvent('web_app_ready');
        postEvent('web_app_expand');
        postEvent('web_app_setup_swipe_behavior', { allow_vertical_swipe: false });
      },
      confirmClose: (on) => postEvent('web_app_setup_closing_behavior', { need_confirmation: !!on }),
    };
  }());

  // ── DOM ───────────────────────────────────────────────────────────────
  const $ = (id) => document.getElementById(id);
  const el = {
    chat: $('chat'), orbButton: $('orbButton'), canvas: $('orb'), state: $('state'),
    task: $('task'), taskText: $('taskText'), caps: $('caps'), notice: $('notice'),
    mute: $('mute'), captions: $('captions'), end: $('end'),
  };

  const launch = L.parseLaunch(location.hash);
  const s = {
    phase: 'idle', mode: 'listening', muted: false, thinkingSince: null,
    lastUserSoundAt: 0, conversation: null, callId: null,
    pending: new Map(), ready: [], pollTimer: null,
    // Bumped by every start and every end. A step that awaited something
    // checks it is still current, so an ended call's late answers (its
    // start, a task id, a result) never reach the next call.
    attempt: 0,
  };

  function render() {
    el.state.textContent = L.stateLabel({
      phase: s.phase, mode: s.mode, muted: s.muted,
      thinking: s.thinkingSince != null, pendingTasks: s.pending.size,
    });
    const live = s.phase === 'live';
    el.mute.disabled = !live;
    el.end.disabled = !(live || s.phase === 'connecting');
    el.mute.classList.toggle('muted', s.muted);
    el.mute.setAttribute('aria-pressed', String(s.muted));
    el.orbButton.disabled = live || s.phase === 'connecting';
    const tasks = [...s.pending.values()];
    el.task.hidden = tasks.length === 0;
    if (tasks.length === 1) el.taskText.textContent = tasks[0].task;
    else if (tasks.length > 1) el.taskText.textContent = `${tasks.length} tasks running`;
  }

  function notice(text) {
    el.notice.textContent = text || '';
    el.notice.hidden = !text;
  }

  function addCaption(role, text) {
    const shown = L.captionText(text);
    if (!shown) return;
    const p = document.createElement('p');
    p.className = role === 'user' ? 'u' : 'b';
    p.textContent = `${role === 'user' ? 'You' : 'Shumabit'}: ${shown}`;
    el.caps.appendChild(p);
    while (el.caps.children.length > MAX_CAPTIONS) el.caps.removeChild(el.caps.firstChild);
  }

  async function api(path, body, opts) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
      keepalive: !!(opts && opts.keepalive),
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) {
      const code = (data && data.error) || `http-${res.status}`;
      throw Object.assign(new Error(code), { code, status: res.status });
    }
    return data;
  }

  // ── Tasks ─────────────────────────────────────────────────────────────
  async function askAgent(params) {
    const task = params && typeof params.task === 'string' ? params.task.trim() : '';
    if (!task) return 'No task was given.';
    if (!s.callId) return 'The call is not connected.';
    const attempt = s.attempt;
    try {
      const { taskId } = await api('api/task', { callId: s.callId, task });
      if (s.attempt !== attempt) return 'The call has ended.';
      s.pending.set(taskId, { taskId, task });
      render();
      schedulePoll();
      return 'Task accepted; its result will come later in this call.';
    } catch (e) {
      return 'The task could not be handed over right now.';
    }
  }

  function schedulePoll() {
    if (s.pollTimer || s.pending.size === 0) return;
    s.pollTimer = setTimeout(poll, POLL_MS);
  }

  async function poll() {
    s.pollTimer = null;
    const callId = s.callId;
    const attempt = s.attempt;
    for (const item of [...s.pending.values()]) {
      if (!callId) return;
      let status;
      try {
        status = await api('api/task/status', { callId, taskId: item.taskId });
      } catch (e) {
        status = { state: 'failed', error: 'its status was lost' };
      }
      if (s.attempt !== attempt) return;
      if (status.state === 'pending') continue;
      s.pending.delete(item.taskId);
      s.ready.push({ ...item, state: status.state, result: status.result, error: status.error });
    }
    render();
    schedulePoll();
  }

  function deliverReadyResult(now) {
    if (s.ready.length === 0 || !s.conversation) return;
    if (!L.canDeliver({
      connected: s.phase === 'live', mode: s.mode, thinkingSince: s.thinkingSince,
      lastUserSoundAt: s.lastUserSoundAt, now,
    })) return;
    const item = s.ready.shift();
    try {
      s.conversation.sendContextualUpdate(L.resultContext(item));
      s.conversation.sendUserMessage(L.resultMarker(item.taskId));
      s.thinkingSince = now;
    } catch (e) {
      s.ready.unshift(item);
    }
    render();
  }

  // ── Call lifecycle ────────────────────────────────────────────────────
  async function startCall() {
    if (s.phase === 'connecting' || s.phase === 'live') return;
    if (!launch.initData || !launch.startToken) {
      notice('Open this from Telegram: send /talk to the bot.');
      return;
    }
    notice('');
    const attempt = ++s.attempt;
    // Every later step and callback checks it still belongs to the current
    // call: a call ended while connecting must not be revived.
    const mine = () => s.attempt === attempt;
    s.phase = 'connecting';
    render();
    let started;
    try {
      started = await api('api/call/start', { initData: launch.initData, startToken: launch.startToken });
    } catch (e) {
      if (!mine()) return;
      s.phase = 'idle';
      render();
      notice(L.startErrorMessage(e.code));
      return;
    }
    if (!mine()) {
      api('api/call/end', { callId: started.callId }, { keepalive: true }).catch(() => {});
      return;
    }
    s.callId = started.callId;
    if (started.chatLabel) el.chat.textContent = started.chatLabel;
    const worklet = (name) => new URL(`${VENDOR}worklets/${name}.js`, document.baseURI).href;
    const goLive = () => {
      if (!mine() || s.phase !== 'connecting') return;
      s.phase = 'live';
      tg.confirmClose(true);
      render();
      // The user left while the session was connecting.
      if (document.visibilityState === 'hidden') endCall();
    };
    let conversation;
    try {
      conversation = await window.ElevenLabsClient.Conversation.startSession({
        conversationToken: started.conversationToken,
        connectionType: 'webrtc',
        customLlmExtraBody: { callId: started.callId },
        useWakeLock: true,
        workletPaths: { rawAudioProcessor: worklet('rawAudioProcessor'), audioConcatProcessor: worklet('audioConcatProcessor') },
        clientTools: { ask_agent: askAgent },
        onConnect: goLive,
        onDisconnect: (details) => { if (mine()) finish(details && details.reason === 'error' ? 'The connection was lost.' : ''); },
        onError: (message) => { if (mine() && s.phase !== 'live') notice(String(message || 'Voice connection failed.')); },
        onModeChange: ({ mode }) => {
          if (!mine()) return;
          s.mode = mode;
          if (mode === 'speaking') s.thinkingSince = null;
          render();
        },
        onMessage: ({ message, role }) => {
          if (!mine()) return;
          addCaption(role, message);
          if (role === 'user' && L.captionText(message)) { s.thinkingSince = Date.now(); render(); }
        },
      });
    } catch (e) {
      if (!mine()) return;
      const denied = /permission|not ?allowed|denied/i.test(`${e && e.name} ${e && e.message}`);
      finish(denied
        ? 'Microphone access is needed. Allow it for Telegram and try again.'
        : 'Could not start the voice session. Try again.');
      return;
    }
    if (!mine()) { conversation.endSession().catch(() => {}); return; }
    s.conversation = conversation;
    goLive();
  }

  function finish(message) {
    s.attempt += 1;
    const callId = s.callId;
    const conversation = s.conversation;
    s.conversation = null;
    s.callId = null;
    if (s.pollTimer) { clearTimeout(s.pollTimer); s.pollTimer = null; }
    s.pending.clear();
    s.ready = [];
    s.thinkingSince = null;
    s.mode = 'listening';
    s.muted = false;
    s.phase = 'ended';
    tg.confirmClose(false);
    if (conversation) conversation.endSession().catch(() => {});
    if (callId) api('api/call/end', { callId }, { keepalive: true }).catch(() => {});
    notice(message || '');
    render();
  }

  function endCall() {
    if (s.phase === 'live' || s.phase === 'connecting') finish('');
  }

  // iOS cuts the microphone in the background: leaving the app ends a live
  // call. While connecting, the microphone prompt may hide the page, so a
  // hidden page is checked once the session is up instead (goLive).
  const leftApp = () => { if (s.phase === 'live') endCall(); };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') leftApp(); });
  window.addEventListener('pagehide', endCall);
  tg.onEvent((type, data) => { if (type === 'visibility_changed' && data && data.is_visible === false) leftApp(); });

  el.orbButton.addEventListener('click', startCall);
  el.end.addEventListener('click', endCall);
  el.mute.addEventListener('click', () => {
    if (!s.conversation) return;
    s.muted = !s.muted;
    s.conversation.setMicMuted(s.muted);
    render();
  });
  el.captions.addEventListener('click', () => {
    const on = el.caps.hidden;
    el.caps.hidden = !on;
    el.captions.setAttribute('aria-pressed', String(on));
  });

  // ── Orb ───────────────────────────────────────────────────────────────
  // One orb: blue ripple with the user's voice, warm with Shumabit's, grey
  // while the talker is about to answer.
  const g = el.canvas.getContext('2d');
  const W = el.canvas.width;
  const H = el.canvas.height;
  const cx = W / 2;
  const cy = H / 2;
  const COLORS = {
    user: [[59, 167, 255], [130, 90, 255]],
    bot: [[242, 166, 90], [214, 82, 140]],
    think: [[150, 150, 190], [90, 90, 130]],
  };
  const mixed = { c: COLORS.user, amp: 0 };
  const t0 = performance.now();
  const lerp = (a, b, k) => a + (b - a) * k;
  const lerpC = (a, b, k) => a.map((v, i) => Math.round(lerp(v, b[i], k)));
  const noise = (t, f) => Math.sin(t * f) * 0.5 + Math.sin(t * f * 2.3 + 1.7) * 0.3 + Math.sin(t * f * 5.1 + 0.4) * 0.2;

  function levels() {
    const c = s.conversation;
    if (!c) return { input: 0, output: 0 };
    try { return { input: c.getInputVolume() || 0, output: c.getOutputVolume() || 0 }; } catch (e) { return { input: 0, output: 0 }; }
  }

  function frame(nowMs) {
    const t = (nowMs - t0) / 1000;
    const now = Date.now();
    const { input, output } = levels();
    if (!s.muted && L.isSpeech(input)) s.lastUserSoundAt = now;
    if (s.thinkingSince != null && now - s.thinkingSince >= L.THINKING_TIMEOUT_MS) { s.thinkingSince = null; render(); }
    deliverReadyResult(now);

    let target;
    const userTalking = s.phase === 'live' && s.mode === 'listening' && s.thinkingSince == null;
    if (s.phase !== 'live') target = { c: COLORS.user, amp: 0.03 + 0.02 * Math.sin(t * 1.5) };
    else if (s.mode === 'speaking') target = { c: COLORS.bot, amp: Math.min(1, output * 1.6) };
    else if (s.thinkingSince != null) target = { c: COLORS.think, amp: 0.12 + 0.08 * Math.sin(t * 4) };
    else target = { c: COLORS.user, amp: Math.min(1, input * 1.6) };
    mixed.amp = lerp(mixed.amp, target.amp, 0.18);
    mixed.c = [lerpC(mixed.c[0], target.c[0], 0.08), lerpC(mixed.c[1], target.c[1], 0.08)];

    g.clearRect(0, 0, W, H);
    const base = 150;
    const a = mixed.amp;
    const glow = g.createRadialGradient(cx, cy, base * 0.6, cx, cy, base * 1.9 + a * 80);
    glow.addColorStop(0, `rgba(${mixed.c[0]},${0.28 + a * 0.3})`);
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = glow;
    g.fillRect(0, 0, W, H);
    g.beginPath();
    const N = 120;
    for (let i = 0; i <= N; i += 1) {
      const th = (i / N) * Math.PI * 2;
      const wob = noise(t + th * 1.7, 1.4) * 6
        + (userTalking ? noise(t * 3 + th * 5, 2.2) * a * 38 : noise(t * 2 + th * 3, 1.8) * a * 30);
      const r = base * (1 + a * 0.22) + wob;
      const x = cx + Math.cos(th) * r;
      const y = cy + Math.sin(th) * r;
      if (i) g.lineTo(x, y); else g.moveTo(x, y);
    }
    const fill = g.createLinearGradient(cx - base, cy - base, cx + base, cy + base);
    fill.addColorStop(0, `rgb(${mixed.c[0]})`);
    fill.addColorStop(1, `rgb(${mixed.c[1]})`);
    g.fillStyle = fill;
    g.fill();
    const sheen = g.createRadialGradient(cx - 50, cy - 60, 10, cx, cy, base * 1.2);
    sheen.addColorStop(0, 'rgba(255,255,255,.35)');
    sheen.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = sheen;
    g.fill();
    if (userTalking && a > 0.05) {
      const bars = 28;
      const bw = 8;
      const gap = 6;
      const total = bars * (bw + gap);
      g.fillStyle = `rgba(${COLORS.user[0]},.9)`;
      for (let i = 0; i < bars; i += 1) {
        const h = 6 + Math.abs(noise(t * 6 + i * 0.6, 1.3)) * a * 70;
        const x = cx - total / 2 + i * (bw + gap);
        g.beginPath();
        if (g.roundRect) g.roundRect(x, H - 40 - h / 2, bw, h, 4); else g.rect(x, H - 40 - h / 2, bw, h);
        g.fill();
      }
    }
    requestAnimationFrame(frame);
  }

  tg.ready();
  if (!launch.initData) notice('Open this from Telegram: send /talk to the bot.');
  render();
  requestAnimationFrame(frame);
}());
