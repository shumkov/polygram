/*
 * The bot page's voice gate for Shumabit in Google Meet.
 *
 * GPT-Live decides by itself when to speak; the meeting hears it only
 * through this gate, and the talk service decides the gate:
 *
 *   - `arm`: open at the next onset of the model's speech (its level rising
 *     above speech after at least ONSET_QUIET_MS below it), so a reply is
 *     heard from its first word. If the model is already speaking (unheard)
 *     when the command comes, the page reports `busy`: the service then asks
 *     the model to answer from the start, which is the next onset.
 *   - `open`: open now (talk mode). `close`: shut now.
 *   - a failed poll or report (`fail`) shuts it: the gate fails closed.
 *
 * It reports `open` when it opens and `audible` on/off edges while open, so
 * the service knows when the bot was last heard. Levels are the reply's RMS
 * before the gate, sampled by the page every ~50 ms. The page loads it as a
 * plain script; it defines window.MeetGate.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MeetGate = api;
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The same scale as the call page's speaking detection.
  const SPEECH_LEVEL = 0.06;
  const ONSET_QUIET_MS = 300;
  const SILENCE_HOLD_MS = 350;

  function createMeetGate({ now, setOpen, report }) {
    let state = 'closed';
    let lastLoudAt = -Infinity;
    let audible = false;

    function setAudible(on) {
      if (on === audible) return;
      audible = on;
      report({ type: 'audible', on });
    }

    function open() {
      state = 'open';
      setOpen(true);
      report({ type: 'open' });
    }

    return {
      state: () => state,
      /** Whether the meeting hears the bot now (open and speaking). */
      audible: () => audible,
      command(cmd) {
        if (cmd === 'arm') {
          if (state === 'open') return;
          state = 'armed';
          if (now() - lastLoudAt < ONSET_QUIET_MS) report({ type: 'busy' });
        } else if (cmd === 'open') {
          if (state !== 'open') open();
        } else if (cmd === 'close') {
          if (state === 'open') setOpen(false);
          state = 'closed';
          setAudible(false);
        }
      },
      level(value) {
        const t = now();
        const loud = value > SPEECH_LEVEL;
        if (loud) {
          const onset = t - lastLoudAt >= ONSET_QUIET_MS;
          lastLoudAt = t;
          if (state === 'armed' && onset) open();
        }
        if (state === 'open') setAudible(loud || t - lastLoudAt < SILENCE_HOLD_MS);
      },
      /** The line to the service failed: shut without reporting. */
      fail() {
        if (state === 'open') setOpen(false);
        state = 'closed';
        audible = false;
      },
    };
  }

  return { createMeetGate, SPEECH_LEVEL, ONSET_QUIET_MS, SILENCE_HOLD_MS };
}));
