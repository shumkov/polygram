/*
 * Pure logic of the voice call page, kept apart from the DOM so it can be
 * unit tested in Node (tests/talk-page-logic.test.js). The page loads it as
 * a plain script; it defines window.TalkLogic.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TalkLogic = api;
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The user messages the page sends when a task result is ready or a task
  // could not be handed over. The talk service turns each into a note for
  // the talker; they are never shown.
  const MARKER = /⟦(?:result|refused):[^⟧]*⟧/g;
  const QUIET_MS = 600;
  const THINKING_TIMEOUT_MS = 4000;
  // How long "Thinking…" may show with no voice from the talker (it may
  // choose not to answer); result delivery keeps THINKING_TIMEOUT_MS.
  const THINKING_SHOW_MS = 15_000;
  // GPT-Live tells the page nothing between turns: at least this much of the
  // caller's speech, then QUIET_MS of quiet, is the caller's turn ending.
  const MIN_TURN_MS = 300;
  const SPEECH_LEVEL = 0.06;
  // Barge-in (GPT-Live): the caller's voice over the talker's, above a
  // level higher than plain speech (the talker's echo, left after echo
  // cancellation, must not trip it), held this long. The talker's audio is
  // then muted until it goes quiet, or BARGE_IN_MAX_MS at most.
  const BARGE_IN_LEVEL = 0.1;
  const BARGE_IN_MS = 300;
  const BARGE_IN_MAX_MS = 6_000;

  /**
   * Telegram opens the page with initData in the hash (tgWebAppData); the
   * link's startapp value is start_param inside it. The daemon accepts a
   * call only when that start_param is the start token, so the token is
   * read from initData and nowhere else.
   */
  function parseLaunch(hash) {
    const hashParams = new URLSearchParams(String(hash || '').replace(/^#/, ''));
    const initData = hashParams.get('tgWebAppData') || '';
    let startToken = '';
    if (initData) {
      try { startToken = new URLSearchParams(initData).get('start_param') || ''; } catch (e) { startToken = ''; }
    }
    return { initData, startToken, platform: (hashParams.get('tgWebAppPlatform') || '').toLowerCase() };
  }

  const isPhone = (platform) => platform === 'ios' || platform === 'android' || platform === 'android_x';

  /**
   * What a hidden page (the page's visibility, or Telegram's
   * visibility_changed for a Mini App minimized or in another tab) does to
   * a live call. Desktop and the web clients ('timer'): the Mini App is a
   * panel whose focus and visibility change with screenshots and window
   * switches while the microphone keeps working, so only five minutes
   * hidden end it. Phones ('keep', an experiment, Ivan 2026-12-02): the
   * call goes on while the page lives, so a caller can minimize the Mini
   * App to read the chat; the talk service ends it when the heartbeat stops
   * (the system suspended the page) or for silence, and logs what kept
   * working while hidden. An unknown platform counts as Desktop.
   */
  function hiddenPolicy(platform) {
    return isPhone(platform) ? 'keep' : 'timer';
  }

  /**
   * The call's chat as a t.me path for Telegram's web_app_open_tg_link (what
   * openTelegramLink posts): a bot chat or a supergroup topic; null for
   * anything else.
   */
  const CHAT_LINK = /^https:\/\/t\.me(\/(?:[A-Za-z0-9_]{5,32}|c\/\d{1,20}\/\d{1,12}(?:\/\d{1,12})?))$/;
  function chatLinkPath(url) {
    const m = typeof url === 'string' ? CHAT_LINK.exec(url) : null;
    return m ? m[1] : null;
  }

  /**
   * Whether the call screen offers its chat button: on Desktop and the web
   * clients, where the chat opens beside a call that goes on
   * (openTelegramLink keeps the Mini App open, Bot API 7.0+). On a phone the
   * caller minimizes the Mini App to the bar instead.
   */
  function showsChatButton(platform) {
    return !isPhone(platform);
  }
  const OPEN_CHAT_NOTICE = 'The chat is open in Telegram. The call goes on.';

  /** Caption text without result markers; '' when nothing is left to show. */
  function captionText(text) {
    return String(text || '').replace(MARKER, '').replace(/\s+/g, ' ').trim();
  }

  // The task chip's text: the talker's label for the task (ask_agent's
  // `label`), never the task itself, which is written for the agent and may
  // open with who asked and when.
  const MAX_LABEL_CHARS = 40;
  function taskLabel(params) {
    const label = params && typeof params.label === 'string' ? params.label.replace(/\s+/g, ' ').trim() : '';
    if (!label) return 'Working on it';
    return label.length > MAX_LABEL_CHARS ? `${label.slice(0, MAX_LABEL_CHARS).trimEnd()}…` : label;
  }

  function resultMarker(taskId) {
    return `⟦result:${taskId}⟧`;
  }

  /** Why the talk service refused a task (api/task's error), as the marker names it. */
  function refusalReason(err) {
    const status = err && err.status;
    if (status === 429) return 'too-many-tasks';
    if (status === 400) return 'too-long';
    if (status === 404) return 'call-ended';
    return 'unavailable';
  }

  function refusalMarker(reason) {
    return `⟦refused:${reason}⟧`;
  }

  /**
   * Whether a ready result may be handed to the talker now: the session is
   * connected, the talker is listening (not speaking, not about to answer
   * the user), and the user has been quiet for QUIET_MS.
   */
  function canDeliver({ connected, mode, thinkingSince, lastUserSoundAt, now, paused = false }) {
    // Paused, a result waits for resume: the caller asked for quiet. Muted
    // only stops the talker hearing, so a result is still said.
    if (!connected || mode !== 'listening' || paused) return false;
    if (thinkingSince != null && now - thinkingSince < THINKING_TIMEOUT_MS) return false;
    return now - lastUserSoundAt >= QUIET_MS;
  }

  function isSpeech(level) {
    return typeof level === 'number' && level > SPEECH_LEVEL;
  }

  /**
   * Whether a getUserMedia error is the browser refusing the microphone:
   * the user said no, or this WebView wants a tap first (the two look the
   * same to the page). Only the standard error names count; a message is
   * free text and says nothing reliable.
   */
  function isPermissionError(err) {
    const name = err && err.name;
    return name === 'NotAllowedError' || name === 'SecurityError';
  }

  // Orb geometry in pixels of the orb canvas (640×560, set in index.html).
  // The outline is drawn from angle 0 (3 o'clock) round to 2π, so its wobble
  // is made of waves with a whole number of bumps per turn: any other wave
  // ends the outline away from where it began, and the closing edge cuts a
  // step into the right side. The radii are bounded so the orb and its glow
  // stay inside the canvas.
  const ORB = { W: 640, H: 560, BASE: 150 };
  // Per wave: its height in px, then parts of [bumps per turn, speed in
  // radians per second, share of the height, phase].
  const WAVES = {
    idle: { px: 6, parts: [[2, 1.4, 0.5, 0], [5, 3.22, 0.3, 1.7], [12, 7.14, 0.2, 0.4]] },
    user: { px: 38, parts: [[11, 6.6, 0.5, 0], [25, 15.18, 0.3, 1.7], [56, 33.66, 0.2, 0.4]] },
    bot: { px: 30, parts: [[5, 3.6, 0.5, 0], [12, 8.28, 0.3, 1.7], [28, 18.36, 0.2, 0.4]] },
  };
  // The glow fades out just inside the nearer canvas edge.
  const GLOW_EDGE = Math.min(ORB.W, ORB.H) / 2 - 2;

  function wave(w, theta, t) {
    let sum = 0;
    for (const [bumps, speed, share, phase] of w.parts) sum += share * Math.sin(bumps * theta + speed * t + phase);
    return sum * w.px;
  }

  /** Outline radius at angle theta and time t (s); amp 0..1 is the voice level. */
  function orbRadius(theta, t, amp, userTalking) {
    return ORB.BASE * (1 + amp * 0.22) + wave(WAVES.idle, theta, t)
      + wave(userTalking ? WAVES.user : WAVES.bot, theta, t) * amp;
  }

  /** Outer radius of the glow; it grows with the voice up to the canvas edge. */
  function orbGlowRadius(amp) {
    return Math.min(GLOW_EDGE, ORB.BASE * 1.65 + amp * 30);
  }

  /**
   * The caller's turn, from their own voice (GPT-Live). `track` is the
   * previous tracker (or null); returns the next one and whether a turn of
   * at least MIN_TURN_MS of speech just ended with QUIET_MS of quiet.
   */
  function voiceTurn(track, speech, now) {
    const t = track || { startedAt: null, lastAt: null };
    if (speech) return { track: { startedAt: t.startedAt == null ? now : t.startedAt, lastAt: now }, ended: false };
    if (t.startedAt != null && now - t.lastAt >= QUIET_MS) {
      return { track: { startedAt: null, lastAt: null }, ended: t.lastAt - t.startedAt >= MIN_TURN_MS };
    }
    return { track: t, ended: false };
  }

  /**
   * Whether the caller is barging in: speaking over the talker's audio
   * (`botSpeaking`) above BARGE_IN_LEVEL for BARGE_IN_MS. `track` is the
   * previous tracker (or null); fires once per stretch of speech.
   */
  function bargeIn(track, { botSpeaking, input, now }) {
    if (!botSpeaking || !(input > BARGE_IN_LEVEL)) return { track: null, fire: false };
    const since = track && track.since != null ? track.since : now;
    const fired = Boolean(track && track.fired);
    const fire = !fired && now - since >= BARGE_IN_MS;
    return { track: { since, fired: fired || fire }, fire };
  }

  /**
   * The line under the task chip, in two parts: what the task's turn is
   * doing (label) and for how long (time, " · 12 s"), its seconds counted on
   * since the status arrived (`at`). Empty parts without a progress. Only
   * the label is announced; the time changes every second.
   */
  function progressParts(progress, now) {
    if (!progress || typeof progress.label !== 'string' || !Number.isInteger(progress.elapsedS)) return { label: '', time: '' };
    const secs = progress.elapsedS + Math.max(0, Math.floor((now - (progress.at != null ? progress.at : now)) / 1000));
    const time = secs < 60 ? `${secs} s` : `${Math.floor(secs / 60)} min ${secs % 60} s`;
    return { label: progress.label, time: ` · ${time}` };
  }

  /** The progress line as one string ("Reading files · 12 s"). */
  function progressText(progress, now) {
    const { label, time } = progressParts(progress, now);
    return label + time;
  }

  // ── Persona ──────────────────────────────────────────────────────────
  // The faces show_emotion may ask for. "working" is not one of them: the
  // page shows it itself while a task is open.
  const EMOTIONS = ['happy', 'laughing', 'shocked', 'neutral'];
  const FACES = ['happy', 'laughing', 'shocked', 'working', 'neutral'];
  // An emotion belongs to the reply it was shown in: it ends when the user's
  // next turn starts, and at the latest this long after the talker last
  // spoke, so a laugh lasts through its reply and then passes.
  const EMOTION_HOLD_MS = 4000;
  const PERSONA_URL = /^persona\/[A-Za-z0-9][A-Za-z0-9._-]*\?v=[0-9a-f]+$/;

  /**
   * The persona's face now: working while a task is open, else the emotion
   * the talker showed in its current reply while it holds, else happy in a
   * call and neutral outside one. userTurnAt is when the user's latest turn
   * started: an emotion shown before it belongs to an earlier reply.
   */
  function personaFace({ live, pendingTasks, emotion, emotionAt, lastSpeakingAt, userTurnAt, now }) {
    if (!live) return 'neutral';
    if (pendingTasks > 0) return 'working';
    const shownAt = emotionAt || 0;
    if (EMOTIONS.includes(emotion) && shownAt > (userTurnAt || 0)
      && now - Math.max(shownAt, lastSpeakingAt || 0) < EMOTION_HOLD_MS) return emotion;
    return 'happy';
  }

  /**
   * Whether a fetched persona manifest is one the page can show: a name and
   * an image for every face, all on this origin under persona/.
   */
  function validPersona(m) {
    if (!m || typeof m !== 'object' || typeof m.name !== 'string' || !m.name.trim() || m.name.length > 40) return false;
    if (typeof m.avatar !== 'string' || !PERSONA_URL.test(m.avatar) || !m.images || typeof m.images !== 'object') return false;
    return FACES.every((face) => typeof m.images[face] === 'string' && PERSONA_URL.test(m.images[face]));
  }

  // Persona stage geometry and motion. Lengths are pixels of the stage's
  // square canvas (SIZE) or, for the glow and the motion, shares of the
  // stage's side. The sticker's box (a CSS element over the canvas) is
  // centred with STICKER as half its side, which leaves a margin of
  // (SIZE / 2 - STICKER) round it. Waves are the sticker's silhouette,
  // blurred by WAVE_BLUR and scaled up from the centre to 1 + WAVE_GROW while
  // they fade, so they start at its edge and end inside the canvas; the glow
  // (a drop-shadow up to GLOW_MAX) and the motion (BREATH, BOB, SHAKE at full
  // level) stay within the margin.
  const PERSONA = {
    SIZE: 720,
    STICKER: 260,
    WAVE_GROW: 0.26,
    WAVE_BLUR: 6,
    WAVE_MS: 1300,
    WAVE_EVERY_MS: 260,
    GLOW_MAX: 0.04,
    BREATH: 0.03,
    BOB: 0.006,
    SHAKE: 0.003,
  };
  const LOOK_COLORS = {
    user: [59, 167, 255],
    agent: [242, 120, 60],
    working: [242, 190, 90],
    calm: [150, 160, 235],
  };
  // Smoothed levels (0..1) above which a voice colours the glow and sends
  // waves, and below which the sticker holds still.
  const VOICE_LEVEL = 0.08;
  const STILL_LEVEL = 0.02;

  /**
   * How the persona looks this frame. level is the smoothed level (0..1) of
   * whoever speaks, t the time in seconds. The glow takes the speaker's
   * colour and grows with the level; with nobody speaking it is faint and
   * slow (calm), or gold with a shimmer while a task is open. Only the
   * agent's voice moves the sticker (breathing scale, bob, vibration), in
   * proportion to its level; with reduced motion nothing moves, spreads or
   * pulses.
   */
  function personaLook({ speaking, userTalking, working, level, t, reducedMotion }) {
    const lv = Math.max(0, Math.min(1, level || 0));
    let tone;
    let strength;
    if (speaking) { tone = 'agent'; strength = 0.3 + 0.7 * lv; }
    else if (userTalking && lv > VOICE_LEVEL) { tone = 'user'; strength = 0.3 + 0.7 * lv; }
    // The quiet glows pulse slowly; with reduced motion they hold steady.
    else if (working) { tone = 'working'; strength = 0.42 + (reducedMotion ? 0 : 0.16 * Math.sin(t * 3)); }
    else { tone = 'calm'; strength = 0.2 + (reducedMotion ? 0 : 0.06 * Math.sin(t * 1.2)); }
    // In steps of 0.05, so the glow's style changes a few times a second at
    // most rather than on every frame (a filter repaint on mobile WebKit).
    strength = Math.round(strength * 20) / 20;
    const moving = speaking && !reducedMotion && lv > STILL_LEVEL;
    let wave = null;
    if (!reducedMotion && lv > VOICE_LEVEL) wave = speaking ? 'agent' : userTalking ? 'user' : null;
    return {
      tone,
      color: LOOK_COLORS[tone],
      strength,
      glow: PERSONA.GLOW_MAX * (0.35 + 0.65 * strength),
      scale: moving ? 1 + PERSONA.BREATH * lv * (0.65 + 0.35 * Math.sin(t * 2.4)) : 1,
      dx: moving ? PERSONA.SHAKE * lv * Math.sin(t * 31) : 0,
      dy: moving ? -PERSONA.BOB * lv * Math.abs(Math.sin(t * 7.5)) : 0,
      wave,
    };
  }

  /** The sticker's inline style for a look on a stage `side` CSS pixels wide. */
  function personaStyle(look, side) {
    const px = (share) => `${(share * side).toFixed(2)}px`;
    const rgba = (a) => `rgba(${look.color.join(',')},${a.toFixed(2)})`;
    return {
      transform: `translate(${px(look.dx)}, ${px(look.dy)}) scale(${look.scale.toFixed(4)})`,
      filter: `drop-shadow(0 0 ${px(look.glow)} ${rgba(0.3 + 0.6 * look.strength)}) drop-shadow(0 0 ${px(look.glow * 0.35)} ${rgba(0.5 * look.strength)})`,
    };
  }

  /** A wave k (0..1) through its life: its scale from the sticker's size, and its opacity. */
  function personaWave(k, strength) {
    const life = Math.max(0, Math.min(1, k));
    return {
      scale: 1 + PERSONA.WAVE_GROW * (1 - (1 - life) ** 2),
      alpha: (1 - life) ** 1.3 * (0.28 + 0.45 * Math.max(0, Math.min(1, strength))),
    };
  }

  /** Where the sticker shows in the canvas: its image fitted whole into the centred box. */
  function stickerRect(width, height) {
    const box = PERSONA.STICKER * 2;
    const k = Math.min(box / width, box / height);
    const w = width * k;
    const h = height * k;
    return { x: (PERSONA.SIZE - w) / 2, y: (PERSONA.SIZE - h) / 2, w, h };
  }

  const START_ERRORS = {
    expired: 'This link has expired. Send /talk in the chat again.',
    invalid: 'Open the call from the /talk link in Telegram.',
    'wrong-user': 'This link is for whoever sent /talk. Send /talk in the chat to get your own.',
    'not-member': 'Could not confirm you are in this group. Send /talk there again.',
    unavailable: 'Voice calls are not available in this chat.',
    'voice-unavailable': 'The voice service is unavailable right now. Try again later.',
    'daemon-unavailable': 'Shumabit is restarting. Try again in a moment.',
    busy: 'Too many attempts. Wait a minute and try again.',
    limit: 'The call time here is used up for now. Send /talk later to see how much is left.',
    full: 'Too many calls are going on right now. Try again in a few minutes.',
  };

  /**
   * What the page says when the service no longer has the call: why, when
   * it ended for its silence, else just that it ended.
   */
  function endedMessage(err) {
    if (err && err.reason === 'silence' && Number.isInteger(err.minutes) && err.minutes > 0) {
      return `Call ended: ${err.minutes} ${err.minutes === 1 ? 'minute' : 'minutes'} of silence.`;
    }
    if (err && err.reason === 'time-limit') return 'Call ended: the call time here is used up.';
    return 'The call has ended.';
  }

  function startErrorMessage(code) {
    return START_ERRORS[code] || 'Could not reach the call service. Check the connection and try again.';
  }

  /** The status line under the orb. */
  function stateLabel({ phase, mode, thinking, muted, paused = false, pendingTasks, resultReady = false }) {
    if (phase === 'idle') return 'Tap to talk';
    if (phase === 'connecting') return 'Connecting…';
    if (phase === 'ended') return 'Call ended · tap to call again';
    // Pause wins over everything live: the talker hears and says nothing.
    if (paused) return resultReady ? 'Paused · result ready' : 'Paused';
    // A result is held: by mute until unmute, or by GPT-Live's standby until
    // the caller's voice wakes it.
    if (resultReady && mode !== 'speaking') return muted ? 'Muted · result ready' : 'Result ready — say something';
    let base;
    if (mode === 'speaking') base = 'Speaking';
    else if (thinking) base = 'Thinking…';
    else base = muted ? 'Muted' : 'Listening';
    return pendingTasks > 0 ? `${base} · working on it` : base;
  }

  return {
    parseLaunch, hiddenPolicy, chatLinkPath, showsChatButton, OPEN_CHAT_NOTICE, captionText, taskLabel, resultMarker, refusalReason, refusalMarker, canDeliver, isSpeech,
    isPermissionError, startErrorMessage, endedMessage, stateLabel, orbRadius, orbGlowRadius, ORB,
    personaFace, validPersona, personaLook, personaStyle, personaWave, stickerRect, PERSONA, LOOK_COLORS,
    EMOTIONS, FACES, EMOTION_HOLD_MS,
    voiceTurn, bargeIn, BARGE_IN_LEVEL, BARGE_IN_MS, BARGE_IN_MAX_MS, SPEECH_LEVEL, progressParts, progressText, QUIET_MS, THINKING_TIMEOUT_MS, THINKING_SHOW_MS, MIN_TURN_MS,
  };
}));
