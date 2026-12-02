/*
 * Voice call page: Telegram Mini App glue, the ElevenLabs session and the UI.
 *
 * Flow: the page opens → POST api/call/start (initData + start token) → the
 * microphone → start the ElevenLabs WebRTC session with the conversation
 * token (or the same steps on a tap of the orb, see startCall) → the talker
 * converses; its ask_agent tool posts api/task, its show_emotion tool sets
 * the persona's face; the page polls api/task/status every 2 s and, at the
 * next pause, sends the result's marker as a user message (the talk service
 * puts the result itself in front of the talker). While live it pings
 * api/call/ping every 30 s, so the talk service can tell a quiet call from
 * one the phone killed. The End button or leaving the app ends the call (or
 * the talk service's limits do); the talker never does.
 *
 * A chat on OpenAI's GPT-Live (call/start answers engine "openai") takes
 * another path after the microphone: openai-engine.js sends the page's
 * WebRTC offer through api/call/connect and plays the reply. Tasks, results
 * and the transcript then run on the talk service's own connection, so the
 * page has no tools, no task chip and no captions; the screen follows the
 * audio levels.
 *
 * The page shows the bot's persona (persona/persona.json, served by the
 * talk service when the bot has one) or, without it, the orb.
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
  const PING_MS = 30000;
  const MAX_CAPTIONS = 6;
  // How long a fresh AudioContext may take to start before the page counts
  // audio as blocked until a tap.
  const AUDIO_PROBE_MS = 500;
  // How long the stage waits for the persona manifest before showing the orb.
  const PERSONA_WAIT_MS = 2000;
  const MIC_NEEDED = 'Microphone access is needed. Allow it for Telegram and try again.';
  const TASK_REFUSED = 'The task could not be handed over. Ask again, or type it in the chat.';
  // On Desktop a hidden call goes on, but not for good: a window forgotten
  // behind others must not hold the call and the microphone for the hour.
  const HIDDEN_END_MS = 5 * 60_000;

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
    mute: $('mute'), muteLabel: $('muteLabel'), pause: $('pause'), pauseLabel: $('pauseLabel'),
    captions: $('captions'), end: $('end'), openChat: $('openChat'),
    head: $('head'), avatar: $('avatar'), name: $('name'), sticker: $('sticker'),
    progress: $('progress'), progressLabel: $('progressLabel'), progressTime: $('progressTime'),
  };

  const launch = L.parseLaunch(location.hash);
  const s = {
    phase: 'idle', mode: 'listening', muted: false, paused: false, thinkingSince: null,
    lastUserSoundAt: 0, conversation: null, callId: null,
    pending: new Map(), ready: [], pollTimer: null, pingTimer: null, hiddenTimer: null, chatPath: null,
    // Barge-in (GPT-Live): the tracker of the caller's voice over the
    // talker, and when the talker's audio was muted for it.
    barge: null, bargedAt: null,
    // The call's engine, and on GPT-Live the tasks the service handed over
    // (the page polls their list) and the caller's voice turn tracker.
    engine: null, serverTasks: [], resultReady: false, tasksTimer: null, voice: null, micRelay: null,
    // GPT-Live: the abort for a start in progress, and a reply waiting for a tap.
    abort: null, audioBlocked: false,
    // What the talker last showed with show_emotion, when it last spoke, and
    // when the user's latest turn started (it ends the previous emotion).
    emotion: null, emotionAt: 0, lastSpeakingAt: 0, userTurnAt: 0,
    // Bumped by every start and every end. A step that awaited something
    // checks it is still current, so an ended call's late answers (its
    // start, a task id, a result) never reach the next call.
    attempt: 0,
  };

  // The microphone is off while Mute or Pause is on.
  const micOff = () => s.muted || s.paused;

  // The tasks running now: ElevenLabs' are the page's own (ask_agent is a
  // client tool), GPT-Live's come from the service's list.
  const openTasks = () => (s.engine === 'openai' ? s.serverTasks : [...s.pending.values()]);

  function render() {
    const tasks = openTasks();
    el.state.textContent = L.stateLabel({
      phase: s.phase, mode: s.mode, muted: s.muted, paused: s.paused,
      thinking: s.thinkingSince != null, pendingTasks: tasks.length,
      // ElevenLabs' results wait on the page while paused; GPT-Live's in the service.
      resultReady: s.resultReady || (s.paused && s.ready.length > 0),
    });
    const live = s.phase === 'live';
    el.mute.disabled = !live;
    el.openChat.hidden = !s.chatPath || !L.showsChatButton(launch.platform);
    el.end.disabled = !(live || s.phase === 'connecting');
    el.mute.classList.toggle('on', s.muted);
    el.mute.setAttribute('aria-pressed', String(s.muted));
    el.mute.setAttribute('aria-label', s.muted ? 'Unmute' : 'Mute');
    el.muteLabel.textContent = s.muted ? 'Unmute' : 'Mute';
    el.pause.disabled = !live;
    el.pause.classList.toggle('on', s.paused);
    el.pause.setAttribute('aria-pressed', String(s.paused));
    el.pause.setAttribute('aria-label', s.paused ? 'Resume' : 'Pause');
    el.pauseLabel.textContent = s.paused ? 'Resume' : 'Pause';
    el.orbButton.disabled = live || s.phase === 'connecting';
    el.task.hidden = tasks.length === 0;
    if (tasks.length === 1) el.taskText.textContent = tasks[0].label;
    else if (tasks.length > 1) el.taskText.textContent = `${tasks.length} tasks running`;
    showProgress(Date.now());
    showFace(Date.now());
  }

  // Under the task chip: what the oldest open task's turn is doing, with
  // its seconds counted on between polls. The label is a live region and is
  // written only when it changes; the seconds are not announced.
  const progressShown = { label: '', time: '' };
  function showProgress(now) {
    const task = openTasks().find((item) => item.progress);
    const parts = task ? L.progressParts(task.progress, now) : { label: '', time: '' };
    if (parts.label !== progressShown.label) {
      progressShown.label = parts.label;
      el.progressLabel.textContent = parts.label;
      el.progress.hidden = !parts.label;
    }
    if (parts.time !== progressShown.time) {
      progressShown.time = parts.time;
      el.progressTime.textContent = parts.time;
    }
  }

  // GPT-Live: the service hands the tasks over, so the page polls the call's
  // list of open tasks every POLL_MS while the call is live.
  function scheduleTasksPoll() {
    if (s.tasksTimer || s.engine !== 'openai' || s.phase !== 'live') return;
    s.tasksTimer = setTimeout(pollTasks, POLL_MS);
  }

  async function pollTasks() {
    s.tasksTimer = null;
    const callId = s.callId;
    const attempt = s.attempt;
    if (!callId) return;
    try {
      const { tasks, resultReady } = await api('api/call/tasks', { callId });
      if (s.attempt !== attempt) return;
      s.resultReady = resultReady === true;
      const at = Date.now();
      s.serverTasks = (Array.isArray(tasks) ? tasks : []).map((item) => ({
        taskId: item.taskId, label: L.taskLabel(null), progress: item.progress ? { ...item.progress, at } : null,
      }));
      render();
    } catch (e) {
      // A missed poll keeps the last list; the next one may answer.
    }
    if (s.attempt === attempt) scheduleTasksPoll();
  }

  // ── Persona ───────────────────────────────────────────────────────────
  // The manifest, and one <img> per distinct image URL in the sticker's box; the
  // face on show has the "on" class and the others fade out.
  const persona = { manifest: null, imgs: new Map(), shown: null };

  function showFace(now) {
    const m = persona.manifest;
    if (!m) return;
    const url = m.images[L.personaFace({
      live: s.phase === 'live', pendingTasks: openTasks().length,
      emotion: s.emotion, emotionAt: s.emotionAt, lastSpeakingAt: s.lastSpeakingAt, userTurnAt: s.userTurnAt, now,
    })];
    if (url === persona.shown) return;
    persona.shown = url;
    for (const [src, img] of persona.imgs) img.classList.toggle('on', src === url);
  }

  function usePersona(m) {
    persona.manifest = m;
    for (const url of new Set(Object.values(m.images))) {
      const img = document.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      img.src = url;
      el.sticker.appendChild(img);
      persona.imgs.set(url, img);
    }
    el.avatar.src = m.avatar;
    el.avatar.hidden = false;
    el.head.classList.add('with-avatar');
    el.name.textContent = m.name;
    document.title = `Talk to ${m.name}`;
    el.canvas.width = L.PERSONA.SIZE;
    el.canvas.height = L.PERSONA.SIZE;
    el.orbButton.classList.add('persona');
    el.sticker.hidden = false;
  }

  // The stage stays hidden until the page decides between the persona and
  // the orb, so the orb never flashes before a persona replaces it. The
  // decision is made once: by the manifest's answer, or as the orb when it
  // takes longer than PERSONA_WAIT_MS (a manifest after that is ignored, so
  // the screen never jumps). A missing or malformed manifest keeps the orb.
  let stageDecided = false;
  function decideStage(m) {
    if (stageDecided) return;
    stageDecided = true;
    if (L.validPersona(m)) usePersona(m);
    el.orbButton.classList.remove('loading');
    render();
  }

  async function loadPersona() {
    let m = null;
    try {
      const res = await fetch('persona/persona.json', { credentials: 'omit', cache: 'no-cache' });
      if (res.ok) m = await res.json();
    } catch (e) { m = null; }
    decideStage(m);
  }

  function showEmotion(params) {
    const emotion = params && params.emotion;
    if (!L.EMOTIONS.includes(emotion)) return 'Unknown emotion; nothing changed.';
    s.emotion = emotion;
    s.emotionAt = Date.now();
    render();
    return 'Shown.';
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
    p.textContent = `${role === 'user' ? 'You' : el.name.textContent}: ${shown}`;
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
      signal: (opts && opts.signal) || undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) {
      const code = (data && data.error) || `http-${res.status}`;
      // A call the service ended says why (`reason`, and `minutes` for silence).
      throw Object.assign(new Error(code), { code, status: res.status, reason: data && data.reason, minutes: data && data.minutes });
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
      // confirmed_by_voice: the talker read the request back and the caller
      // said yes; anything but true is no.
      const confirmed = params.confirmed_by_voice === true ? { confirmedByVoice: true } : {};
      const { taskId } = await api('api/task', { callId: s.callId, task, ...confirmed });
      if (s.attempt !== attempt) return 'The call has ended.';
      notice('');
      s.pending.set(taskId, { taskId, task, label: L.taskLabel(params) });
      render();
      schedulePoll();
      return 'Task accepted; its result will come later in this call.';
    } catch (e) {
      if (s.attempt !== attempt) return 'The call has ended.';
      // ask_agent does not wait for this answer, so the talker learns of the
      // refusal from a marker at the next pause, like a result.
      notice(TASK_REFUSED);
      s.ready.push({ refused: L.refusalReason(e) });
      render();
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
      if (status.state === 'pending') {
        if (status.progress) item.progress = { ...status.progress, at: Date.now() };
        continue;
      }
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
      lastUserSoundAt: s.lastUserSoundAt, now, paused: s.paused,
    })) return;
    const item = s.ready.shift();
    try {
      s.conversation.sendUserMessage(item.refused ? L.refusalMarker(item.refused) : L.resultMarker(item.taskId));
      s.thinkingSince = now;
      // The result starts a new reply, like a user turn.
      s.userTurnAt = now;
    } catch (e) {
      s.ready.unshift(item);
    }
    render();
  }

  // ── Call lifecycle ────────────────────────────────────────────────────
  function stopStream(stream) {
    if (!stream) return;
    try { for (const track of stream.getTracks()) track.stop(); } catch (e) { /* already gone */ }
  }

  // Whether this WebView lets the page start audio without a tap inside
  // it. A context that stays suspended means the agent's voice would not
  // play either.
  async function audioCanStart() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return true;
    let ctx = null;
    try {
      ctx = new AudioCtx();
      if (ctx.state !== 'running') {
        await Promise.race([
          Promise.resolve(ctx.resume()).catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, AUDIO_PROBE_MS)),
        ]);
      }
      return ctx.state === 'running';
    } catch (e) {
      return false;
    } finally {
      if (ctx) { try { Promise.resolve(ctx.close()).catch(() => {}); } catch (e) { /* closed */ } }
    }
  }

  // The "Start call" button in the chat already was the decision to call,
  // so the page starts the call by itself once it is open (auto). Telegram's
  // WebViews differ in what a page may do before a tap inside it: some
  // refuse getUserMedia, some keep audio suspended (autoplay and
  // user-activation rules). An automatic start that meets either stands
  // down to the orb button, and one tap runs the same start inside a
  // gesture. The automatic start runs once per page load and nothing
  // retries by itself.
  async function startCall(opts) {
    const auto = !!(opts && opts.auto);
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
      api('api/call/end', { callId: started.callId, trigger: 'superseded' }, { keepalive: true }).catch(() => {});
      return;
    }
    s.callId = started.callId;
    if (started.chatLabel) el.chat.textContent = started.chatLabel;
    // The call's chat, for the chat button (it stays after the call ends).
    s.chatPath = L.chatLinkPath(started.chatLink);
    // The page holds a microphone stream of its own until the session has
    // started: a refusal is told apart from a session failure, and WebKit
    // lets a page that is capturing play sound.
    let mic;
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      if (!mine()) return;
      // A refusal on the automatic start waits for the tap; a refusal after
      // the tap, and any other failure, ends the attempt with the reason.
      if (!L.isPermissionError(e)) finish('Could not start the voice session. Try again.', undefined, 'start-failed');
      else if (auto) finish('', 'idle', 'mic-blocked');
      else finish(MIC_NEEDED, undefined, 'mic-denied');
      return;
    }
    if (!mine()) { stopStream(mic); return; }
    if (auto && !(await audioCanStart())) {
      stopStream(mic);
      if (mine()) finish('', 'idle', 'audio-blocked');
      return;
    }
    if (!mine()) { stopStream(mic); return; }
    const worklet = (name) => new URL(`${VENDOR}worklets/${name}.js`, document.baseURI).href;
    const goLive = () => {
      if (!mine() || s.phase !== 'connecting') return;
      s.phase = 'live';
      tg.confirmClose(true);
      s.pingTimer = setInterval(() => {
        if (!s.callId) return;
        // `speaking`: the caller was heard at speech level since the last
        // heartbeat, so a silence end waits for the sentence to finish.
        api('api/call/ping', { callId: s.callId, speaking: !micOff() && Date.now() - s.lastUserSoundAt < PING_MS }).catch((e) => {
          // The talk service no longer has the call (it restarted, or ended
          // the call): every further turn would go unanswered.
          if (mine() && e && e.status === 404) finish(L.endedMessage(e), undefined, 'gone');
        });
      }, PING_MS);
      render();
      scheduleTasksPoll();
      // The user left while the session was connecting.
      if (document.visibilityState === 'hidden') leftApp('page');
    };
    const gptLive = started.engine === 'openai';
    s.engine = gptLive ? 'openai' : 'elevenlabs';
    // GPT-Live: no captions on this engine, so no captions button.
    el.captions.hidden = gptLive;
    const onDisconnect = (details) => {
      if (!mine()) return;
      const lostLine = () => finish(details && details.reason === 'error' ? 'The connection was lost.' : '', undefined, 'disconnected');
      if (!gptLive) { lostLine(); return; }
      // The talk service ends a GPT-Live call by closing its session, which
      // the peer sees as a lost connection: ask the service first.
      api('api/call/ping', { callId: started.callId })
        .then(() => { if (mine()) lostLine(); })
        .catch((e) => {
          if (!mine()) return;
          if (e && e.status === 404) finish(L.endedMessage(e), undefined, 'gone');
          else lostLine();
        });
    };
    const onModeChange = ({ mode }) => {
      if (!mine()) return;
      if (s.mode === 'speaking' || mode === 'speaking') s.lastSpeakingAt = Date.now();
      s.mode = mode;
      if (mode === 'speaking') s.thinkingSince = null;
      render();
    };
    // Aborted when the call ends while GPT-Live connects: the microphone and
    // the peer go at once, and the pending call/connect is cancelled.
    const Abort = window.AbortController;
    const abort = gptLive && Abort ? new Abort() : null;
    s.abort = abort;
    const onAudioBlocked = () => {
      if (!mine()) return;
      s.audioBlocked = true;
      notice(`Tap the screen to hear ${el.name.textContent}.`);
    };
    let conversation;
    try {
      conversation = gptLive ? await window.TalkOpenAI.startSession({
        mic,
        connect: async (sdp) => (await api('api/call/connect', { callId: started.callId, sdp }, { signal: abort && abort.signal })).answer,
        signal: abort ? abort.signal : undefined,
        onConnect: goLive,
        onDisconnect,
        onModeChange,
        onAudioBlocked,
      }) : await window.ElevenLabsClient.Conversation.startSession({
        conversationToken: started.conversationToken,
        connectionType: 'webrtc',
        // ElevenLabs gets the call's callRef, never the callId the page's
        // own requests carry.
        customLlmExtraBody: { callRef: started.callRef },
        useWakeLock: true,
        workletPaths: { rawAudioProcessor: worklet('rawAudioProcessor'), audioConcatProcessor: worklet('audioConcatProcessor') },
        clientTools: { ask_agent: askAgent, show_emotion: showEmotion, name_speaker: () => 'Noted.' },
        onConnect: goLive,
        onDisconnect,
        onError: (message) => { if (mine() && s.phase !== 'live') notice(String(message || 'Voice connection failed.')); },
        onModeChange,
        onMessage: ({ message, role }) => {
          if (!mine()) return;
          addCaption(role, message);
          if (role === 'user' && L.captionText(message)) {
            s.thinkingSince = Date.now();
            s.userTurnAt = s.thinkingSince;
            render();
          }
        },
      });
    } catch (e) {
      stopStream(mic);
      if (!mine()) return;
      // The microphone was already granted above, so this is the session
      // failing, whatever its message says.
      finish('Could not start the voice session. Try again.', undefined, 'start-failed');
      return;
    }
    // GPT-Live sends the page's own stream for the whole call; ElevenLabs
    // opened one of its own.
    if (!gptLive) stopStream(mic);
    if (!mine()) { conversation.endSession().catch(() => {}); return; }
    s.conversation = conversation;
    // ElevenLabs: relay mic audio to the talk service for speaker separation.
    if (!gptLive && window.TalkMicRelay && typeof window.TalkMicRelay.start === 'function') {
      s.micRelay = window.TalkMicRelay.start({
        conversation,
        callId: started.callId,
        isTalkerSpeaking: () => s.mode === 'speaking' || Date.now() - s.lastSpeakingAt < 600,
        sendChunk: (payload) => api('api/call/audio', payload),
      });
    }
    // GPT-Live goes live when media flows (its onConnect).
    if (!gptLive) goLive();
  }

  // Ends the call. 'idle' instead of 'ended' is the automatic start
  // standing down: the orb offers the start again. `trigger` says what ended
  // it, for the talk service's log.
  function finish(message, phase, trigger) {
    s.attempt += 1;
    const callId = s.callId;
    const conversation = s.conversation;
    const micRelay = s.micRelay;
    s.conversation = null;
    s.micRelay = null;
    s.callId = null;
    if (micRelay) { try { micRelay.stop(); } catch (e) {} }
    if (s.pollTimer) { clearTimeout(s.pollTimer); s.pollTimer = null; }
    if (s.tasksTimer) { clearTimeout(s.tasksTimer); s.tasksTimer = null; }
    if (s.pingTimer) { clearInterval(s.pingTimer); s.pingTimer = null; }
    if (s.hiddenTimer) { clearTimeout(s.hiddenTimer); s.hiddenTimer = null; }
    if (s.abort) { s.abort.abort(); s.abort = null; }
    s.audioBlocked = false;
    s.pending.clear();
    s.serverTasks = [];
    s.resultReady = false;
    s.voice = null;
    s.ready = [];
    s.thinkingSince = null;
    s.mode = 'listening';
    s.muted = false;
    s.paused = false;
    s.barge = null;
    s.bargedAt = null;
    s.emotion = null;
    s.phase = phase || 'ended';
    tg.confirmClose(false);
    if (conversation) conversation.endSession().catch(() => {});
    if (callId) api('api/call/end', { callId, trigger: trigger || 'page' }, { keepalive: true }).catch(() => {});
    notice(message || '');
    render();
  }

  function endCall(trigger) {
    if (s.phase === 'live' || s.phase === 'connecting') finish('', undefined, trigger);
  }

  // A hidden page (L.hiddenPolicy): on Desktop only End, a closing
  // WebView, or HIDDEN_END_MS hidden ends the call; on a phone (an
  // experiment) the call goes on while the page lives. Each change is
  // reported to the talk service, which logs what kept working while hidden
  // (counts only). While connecting, the microphone prompt may hide the
  // page, so a hidden page is checked once the session is up instead
  // (goLive). `source`: the page's own visibility, or Telegram's
  // visibility_changed (a Mini App minimized inside Telegram, or another
  // tab: its protocol never sends "deactivated" itself).
  const reportVisibility = (hidden, source) => {
    if (s.phase !== 'live' || !s.callId) return;
    api('api/call/visibility', { callId: s.callId, hidden, source, platform: launch.platform }).catch(() => {});
  };
  const leftApp = (source) => {
    if (s.phase !== 'live') return;
    reportVisibility(true, source);
    if (L.hiddenPolicy(launch.platform) !== 'timer') return;
    if (!s.hiddenTimer) s.hiddenTimer = setTimeout(() => { s.hiddenTimer = null; endCall('hidden-timeout'); }, HIDDEN_END_MS);
  };
  const cameBack = (source) => {
    reportVisibility(false, source);
    if (s.hiddenTimer) { clearTimeout(s.hiddenTimer); s.hiddenTimer = null; }
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') leftApp('page'); else cameBack('page'); });
  window.addEventListener('pagehide', () => endCall('pagehide'));
  tg.onEvent((type, data) => {
    if (type !== 'visibility_changed' || !data) return;
    if (data.is_visible === false) leftApp('telegram'); else if (data.is_visible === true) cameBack('telegram');
  });

  // The chat button (Desktop and the web clients) opens the call's chat in
  // Telegram beside the call, to read the answers.
  el.openChat.addEventListener('click', () => {
    if (!s.chatPath) return;
    if (s.phase === 'live' || s.phase === 'connecting') notice(L.OPEN_CHAT_NOTICE);
    tg.postEvent('web_app_open_tg_link', { path_full: s.chatPath });
  });

  el.orbButton.addEventListener('click', () => startCall());
  el.end.addEventListener('click', () => endCall('end-button'));
  // A GPT-Live reply the WebView would not play before a tap: any tap on
  // the screen plays it.
  document.addEventListener('click', () => {
    if (s.micRelay && s.micRelay.resume) s.micRelay.resume();
    if (!s.audioBlocked || !s.conversation || !s.conversation.resumeAudio) return;
    const attempt = s.attempt;
    s.conversation.resumeAudio().then((playing) => {
      if (playing && s.attempt === attempt) { s.audioBlocked = false; notice(''); }
    });
  });
  // Two controls. Mute: the talker does not hear the caller; tasks,
  // results and "still on it" lines go on. Pause: it neither hears nor
  // speaks; results wait for resume. The microphone is off while either is
  // on, and Pause wins the status line. The talk service hears of each: it
  // mutes the session's input (GPT-Live), holds results while paused, and
  // ends neither for its silence.
  function applyMic() {
    const off = micOff();
    const attempt = s.attempt;
    Promise.resolve(s.conversation.setMicMuted(off)).then(() => {
      if (s.attempt === attempt && s.micRelay) s.micRelay.setMuted(off);
    }).catch(() => {});
  }
  el.mute.addEventListener('click', () => {
    if (!s.conversation) return;
    s.muted = !s.muted;
    applyMic();
    if (s.callId) api('api/call/mute', { callId: s.callId, muted: s.muted }).catch(() => {});
    render();
  });
  el.pause.addEventListener('click', () => {
    if (!s.conversation) return;
    s.paused = !s.paused;
    applyMic();
    if (s.callId) api('api/call/pause', { callId: s.callId, paused: s.paused }).catch(() => {});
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
  const W = L.ORB.W;
  const H = L.ORB.H;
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

  function startBargeIn(now) {
    s.bargedAt = now;
    try { s.conversation.setOutputMuted(true); } catch (e) { /* no reply to mute */ }
    if (s.callId) api('api/call/barge-in', { callId: s.callId }).catch(() => {});
  }
  function endBargeIn() {
    s.bargedAt = null;
    try { if (s.conversation) s.conversation.setOutputMuted(false); } catch (e) { /* ended */ }
  }

  function levels() {
    const c = s.conversation;
    if (!c) return { input: 0, output: 0 };
    try { return { input: c.getInputVolume() || 0, output: c.getOutputVolume() || 0 }; } catch (e) { return { input: 0, output: 0 }; }
  }

  function frame(nowMs) {
    const t = (nowMs - t0) / 1000;
    const dt = Math.min(0.1, Math.max(0, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;
    const now = Date.now();
    const { input, output } = levels();
    const speech = !micOff() && L.isSpeech(input);
    if (speech) s.lastUserSoundAt = now;
    // Barge-in (GPT-Live): the caller speaking over the talker mutes its
    // audio on the page at once, and the talk service tells the session to
    // stop and listen. The audio comes back when the talker goes quiet
    // (its next reply is heard), or after BARGE_IN_MAX_MS.
    if (s.engine === 'openai' && s.phase === 'live' && !micOff()) {
      const barge = L.bargeIn(s.barge, { botSpeaking: s.mode === 'speaking', input, now });
      s.barge = barge.track;
      if (barge.fire && s.bargedAt == null) startBargeIn(now);
    } else {
      s.barge = null;
    }
    if (s.bargedAt != null && (s.mode !== 'speaking' || now - s.bargedAt >= L.BARGE_IN_MAX_MS)) endBargeIn();
    if (s.phase === 'live' && s.mode === 'speaking') s.lastSpeakingAt = now;
    // "Thinking…" lasts until the talker's voice starts (onModeChange), the
    // caller speaks again, or THINKING_SHOW_MS.
    if (s.thinkingSince != null && (now - s.thinkingSince >= L.THINKING_SHOW_MS || (speech && now - s.thinkingSince > 300))) {
      s.thinkingSince = null;
      render();
    }
    // GPT-Live tells the page nothing between turns: the caller's voice
    // falling quiet after speech hands the turn to the talker.
    if (s.engine === 'openai' && s.phase === 'live' && s.mode === 'listening' && !micOff()) {
      const turn = L.voiceTurn(s.voice, speech, now);
      s.voice = turn.track;
      if (turn.ended && s.thinkingSince == null) {
        s.thinkingSince = now;
        s.userTurnAt = now;
        render();
      }
    }
    showProgress(now);
    deliverReadyResult(now);
    if (persona.manifest) {
      drawPersona(t, dt, now, input, output);
      showFace(now);
    } else {
      drawOrb(t, input, output);
    }
    requestAnimationFrame(frame);
  }

  function drawOrb(t, input, output) {
    let target;
    const userTalking = s.phase === 'live' && s.mode === 'listening' && s.thinkingSince == null;
    if (s.phase !== 'live') target = { c: COLORS.user, amp: 0.03 + 0.02 * Math.sin(t * 1.5) };
    else if (s.mode === 'speaking') target = { c: COLORS.bot, amp: Math.min(1, output * 1.6) };
    else if (s.thinkingSince != null) target = { c: COLORS.think, amp: 0.12 + 0.08 * Math.sin(t * 4) };
    else target = { c: COLORS.user, amp: Math.min(1, input * 1.6) };
    mixed.amp = lerp(mixed.amp, target.amp, 0.18);
    mixed.c = [lerpC(mixed.c[0], target.c[0], 0.08), lerpC(mixed.c[1], target.c[1], 0.08)];

    g.clearRect(0, 0, W, H);
    const base = L.ORB.BASE;
    const a = mixed.amp;
    const glow = g.createRadialGradient(cx, cy, base * 0.6, cx, cy, L.orbGlowRadius(a));
    glow.addColorStop(0, `rgba(${mixed.c[0]},${0.28 + a * 0.3})`);
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = glow;
    g.fillRect(0, 0, W, H);
    g.beginPath();
    const N = 120;
    for (let i = 0; i <= N; i += 1) {
      const th = (i / N) * Math.PI * 2;
      const r = L.orbRadius(th, t, a, userTalking);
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
  }

  // ── Persona stage ─────────────────────────────────────────────────────
  // The sticker stands free in the middle of the stage. Its glow is a
  // drop-shadow on its own silhouette; waves are that silhouette, tinted and
  // blurred, drawn on the canvas behind it and growing while they fade, so
  // they spread from its edge: blue for the user's voice, warm for the
  // agent's. The agent's voice also moves the sticker a little. What each
  // state looks like is L.personaLook; geometry is L.PERSONA.
  const waves = [];
  const silhouettes = new Map();
  let lastWaveAt = 0;
  let personaLevel = 0;
  let lastFrameMs = performance.now();
  let lastStyle = { transform: '', filter: '' };
  let canvasDirty = true;
  const motionQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

  function shownImage() {
    const img = persona.imgs.get(persona.shown);
    return img && img.complete && img.naturalWidth > 0 ? img : null;
  }

  // The sticker's silhouette in a tone, blurred, with room round it for the
  // blur; made once per image and tone.
  function silhouette(img, tone) {
    const key = `${img.src}|${tone}`;
    if (silhouettes.has(key)) return silhouettes.get(key);
    const r = L.stickerRect(img.naturalWidth, img.naturalHeight);
    const pad = 3 * L.PERSONA.WAVE_BLUR;
    const tint = document.createElement('canvas');
    tint.width = Math.ceil(r.w);
    tint.height = Math.ceil(r.h);
    const tc = tint.getContext('2d');
    tc.drawImage(img, 0, 0, tint.width, tint.height);
    tc.globalCompositeOperation = 'source-in';
    tc.fillStyle = `rgb(${L.LOOK_COLORS[tone].join(',')})`;
    tc.fillRect(0, 0, tint.width, tint.height);
    const out = document.createElement('canvas');
    out.width = tint.width + 2 * pad;
    out.height = tint.height + 2 * pad;
    const oc = out.getContext('2d');
    // Where the canvas filter is missing the wave is sharp, which still reads.
    oc.filter = `blur(${L.PERSONA.WAVE_BLUR}px)`;
    oc.drawImage(tint, pad, pad);
    silhouettes.set(key, out);
    return out;
  }

  function drawPersona(t, dt, now, input, output) {
    const P = L.PERSONA;
    const c = P.SIZE / 2;
    const live = s.phase === 'live';
    const speaking = live && s.mode === 'speaking';
    const userTalking = live && s.mode === 'listening' && s.thinkingSince == null && !micOff();
    const working = live && openTasks().length > 0;
    const target = speaking ? Math.min(1, output * 1.6) : userTalking ? Math.min(1, input * 1.6) : 0;
    personaLevel = lerp(personaLevel, target, 0.2);
    // Outside a call the look is frozen: nothing to show, nothing to repaint.
    const look = L.personaLook({
      speaking, userTalking, working, level: personaLevel, t: live ? t : 0,
      reducedMotion: !!(motionQuery && motionQuery.matches),
    });

    if (look.wave && now - lastWaveAt >= P.WAVE_EVERY_MS) {
      waves.push({ born: now, tone: look.wave, strength: personaLevel });
      lastWaveAt = now;
    }
    while (waves.length && now - waves[0].born >= P.WAVE_MS) waves.shift();

    // The canvas holds only waves: with none now and none last frame there is
    // nothing to clear or draw.
    if (waves.length > 0 || canvasDirty) g.clearRect(0, 0, P.SIZE, P.SIZE);
    canvasDirty = waves.length > 0;
    const img = waves.length > 0 ? shownImage() : null;
    if (img) {
      const r = L.stickerRect(img.naturalWidth, img.naturalHeight);
      const pad = 3 * P.WAVE_BLUR;
      for (const w of waves) {
        const { scale, alpha } = L.personaWave((now - w.born) / P.WAVE_MS, w.strength);
        const ww = (r.w + 2 * pad) * scale;
        const hh = (r.h + 2 * pad) * scale;
        g.globalAlpha = alpha;
        g.drawImage(silhouette(img, w.tone), c - ww / 2, c - hh / 2, ww, hh);
      }
      g.globalAlpha = 1;
    }

    const style = L.personaStyle(look, el.orbButton.clientWidth || 0);
    if (style.transform !== lastStyle.transform) el.sticker.style.transform = style.transform;
    if (style.filter !== lastStyle.filter) el.sticker.style.filter = style.filter;
    lastStyle = style;
  }

  tg.ready();
  if (!launch.initData) notice('Open this from Telegram: send /talk to the bot.');
  render();
  loadPersona();
  setTimeout(() => decideStage(null), PERSONA_WAIT_MS);
  requestAnimationFrame(frame);
  if (launch.initData && launch.startToken && document.visibilityState !== 'hidden') startCall({ auto: true });
}());
