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

  // The user message the page sends when a task result is ready. The talker
  // is prompted that this is not Ivan speaking; it is never shown.
  const MARKER = /⟦result:[^⟧]*⟧/g;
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
    return { initData, startToken };
  }

  /** Caption text without result markers; '' when nothing is left to show. */
  function captionText(text) {
    return String(text || '').replace(MARKER, '').replace(/\s+/g, ' ').trim();
  }

  function resultMarker(taskId) {
    return `⟦result:${taskId}⟧`;
  }

  /** The context the talker gets right before a result marker. */
  function resultContext(item) {
    if (item.state === 'done') {
      return `Result of task ${item.taskId} ("${item.task}"): ${item.result}`;
    }
    return `Task ${item.taskId} ("${item.task}") failed: ${item.error || 'it could not be completed'}. Say so briefly; details are in the chat.`;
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
    parseLaunch, captionText, resultMarker, resultContext, canDeliver, isSpeech,
    isPermissionError, startErrorMessage, stateLabel, orbRadius, orbGlowRadius, ORB,
    QUIET_MS, THINKING_TIMEOUT_MS,
  };
}));
