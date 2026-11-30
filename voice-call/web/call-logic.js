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
  const SPEECH_LEVEL = 0.06;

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

  /**
   * Whether leaving Telegram (the page hidden, Telegram's visibility_changed)
   * ends the call on this platform. On a phone the system
   * takes the microphone from an app in the background, so the call is
   * over. On Desktop and the web clients the Mini App is a panel whose
   * focus and visibility change with screenshots and window switches while
   * the microphone keeps working: there only End or a closing WebView ends
   * it. An unknown platform counts as Desktop.
   */
  function endsWhenHidden(platform) {
    return platform === 'ios' || platform === 'android' || platform === 'android_x';
  }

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
  function canDeliver({ connected, mode, thinkingSince, lastUserSoundAt, now }) {
    if (!connected || mode !== 'listening') return false;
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

  // Persona stage geometry in pixels of its square canvas: the portal (the
  // sticker's box, a CSS element over the canvas, half its side here) and
  // everything drawn round it. The sticker stands in front of the ring;
  // ripples, glow, the task arc and the breathing sticker all end inside
  // the canvas.
  const PERSONA = {
    SIZE: 720,
    PORTAL: 288,
    RING: 240,
    RING_WIDTH_MAX: 16,
    RIPPLE_END: 352,
    RIPPLE_WIDTH: 4,
    ARC: 258,
    ARC_WIDTH: 6,
    BREATH: 0.035,
  };

  /** Outer radius of the warm glow; it grows with the agent's voice up to the canvas edge. */
  function personaGlowRadius(warm) {
    return Math.min(PERSONA.SIZE / 2 - 4, PERSONA.RING + 40 + warm * 76);
  }

  /** A ripple fades as it travels from the ring to its end. */
  function rippleAlpha(r) {
    return Math.max(0, Math.min(0.55, 0.55 * (1 - (r - PERSONA.RING) / (PERSONA.RIPPLE_END - PERSONA.RING))));
  }

  const START_ERRORS = {
    expired: 'This link has expired. Send /talk in the chat again.',
    invalid: 'Open the call from the /talk link in Telegram.',
    'not-allowed': 'Voice calls are only for the bot owner.',
    unavailable: 'Voice calls are not available in this chat.',
    'voice-unavailable': 'The voice service is unavailable right now. Try again later.',
    'daemon-unavailable': 'Shumabit is restarting. Try again in a moment.',
    busy: 'Too many attempts. Wait a minute and try again.',
  };

  function startErrorMessage(code) {
    return START_ERRORS[code] || 'Could not reach the call service. Check the connection and try again.';
  }

  /** The status line under the orb. */
  function stateLabel({ phase, mode, thinking, muted, pendingTasks }) {
    if (phase === 'idle') return 'Tap to talk';
    if (phase === 'connecting') return 'Connecting…';
    if (phase === 'ended') return 'Call ended · tap to call again';
    let base;
    if (mode === 'speaking') base = 'Speaking';
    else if (thinking) base = 'Thinking…';
    else base = muted ? 'Muted' : 'Listening';
    return pendingTasks > 0 ? `${base} · working on it` : base;
  }

  return {
    parseLaunch, endsWhenHidden, captionText, taskLabel, resultMarker, refusalReason, refusalMarker, canDeliver, isSpeech,
    isPermissionError, startErrorMessage, stateLabel, orbRadius, orbGlowRadius, ORB,
    personaFace, validPersona, personaGlowRadius, rippleAlpha, PERSONA, EMOTIONS, FACES, EMOTION_HOLD_MS,
    QUIET_MS, THINKING_TIMEOUT_MS,
  };
}));
