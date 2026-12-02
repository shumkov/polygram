'use strict';

// The page logic decides when a task result interrupts the conversation and
// what the user sees. A result marker must never reach the captions, a
// result must never be pushed while someone is talking, and the start token
// must come from what Telegram opened the page with.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const L = require('../voice-call/web/call-logic');

const WEB = path.join(__dirname, '..', 'voice-call', 'web');

describe('Mini App launch parameters', () => {
  test('initData comes from tgWebAppData in the hash, the token from its start_param', () => {
    const initData = 'query_id=AA&user=%7B%22id%22%3A42%7D&auth_date=1&start_param=TOKEN_A&hash=ab';
    const out = L.parseLaunch(`#tgWebAppData=${encodeURIComponent(initData)}&tgWebAppVersion=8.0&tgWebAppPlatform=ios`);
    assert.equal(out.initData, initData);
    assert.equal(out.startToken, 'TOKEN_A');
    assert.equal(out.platform, 'ios');
  });

  // Ivan, 2026-12-02: an experiment on phones. Hiding or minimizing the
  // Mini App no longer ends the call there: it goes on while the page lives
  // (the service ends it when the heartbeat stops). Desktop and the web
  // clients keep their five-minute hidden end.
  test('a hidden page: a phone keeps the call (the experiment), Desktop ends it after five minutes', () => {
    for (const platform of ['ios', 'android', 'android_x']) assert.equal(L.hiddenPolicy(platform), 'keep', platform);
    for (const platform of ['macos', 'tdesktop', 'weba', 'webk', 'unigram', '']) assert.equal(L.hiddenPolicy(platform), 'timer', platform);
  });

  test('without start_param in initData there is no token: the daemon would refuse the call', () => {
    const initData = 'user=%7B%22id%22%3A42%7D&auth_date=1&hash=ab';
    assert.deepEqual(L.parseLaunch(`#tgWebAppData=${encodeURIComponent(initData)}`), { initData, startToken: '', platform: '' });
  });

  test('outside Telegram there is no initData', () => {
    assert.deepEqual(L.parseLaunch(''), { initData: '', startToken: '', platform: '' });
  });
});

describe('captions and results', () => {
  test('result markers never show in captions; a marker-only message shows nothing', () => {
    assert.equal(L.captionText(L.resultMarker('t1')), '');
    assert.equal(L.captionText(`Sure. ${L.resultMarker('t2')}  Done`), 'Sure. Done');
    assert.equal(L.captionText('Привет, как дела?'), 'Привет, как дела?');
  });

  test('the page sends only the marker: the talk service owns the result text', () => {
    // A contextual update's place in the custom-LLM history is undocumented;
    // it could reach the talker as the caller's own words.
    assert.equal(L.resultContext, undefined);
    assert.equal(L.resultMarker('t3'), '⟦result:t3⟧');
    const app = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'voice-call', 'web', 'app.js'), 'utf8');
    assert.doesNotMatch(app, /sendContextualUpdate/);
    assert.match(app, /customLlmExtraBody: \{ callRef: started\.callRef \}/);
  });

  test('a result waits for a listening talker, no pending answer, and 600 ms of user quiet', () => {
    const now = 100_000;
    const base = { connected: true, mode: 'listening', thinkingSince: null, lastUserSoundAt: now - 700, now };
    assert.equal(L.canDeliver(base), true);
    assert.equal(L.canDeliver({ ...base, connected: false }), false);
    assert.equal(L.canDeliver({ ...base, mode: 'speaking' }), false);
    assert.equal(L.canDeliver({ ...base, lastUserSoundAt: now - 300 }), false);
    assert.equal(L.canDeliver({ ...base, thinkingSince: now - 1000 }), false);
    // A talker that chose not to answer does not block results forever.
    assert.equal(L.canDeliver({ ...base, thinkingSince: now - L.THINKING_TIMEOUT_MS }), true);
    // Ivan, after testing 0.72.1: a result waits while paused; muted, it is
    // still said.
    assert.equal(L.canDeliver({ ...base, paused: true }), false);
    assert.equal(L.canDeliver({ ...base, muted: true }), true);
  });

  test('state line: idle, connecting, live modes, tasks, ended', () => {
    const live = { phase: 'live', mode: 'listening', thinking: false, muted: false, pendingTasks: 0 };
    assert.equal(L.stateLabel({ ...live, phase: 'idle' }), 'Tap to talk');
    assert.equal(L.stateLabel({ ...live, phase: 'connecting' }), 'Connecting…');
    assert.equal(L.stateLabel(live), 'Listening');
    assert.equal(L.stateLabel({ ...live, muted: true }), 'Muted');
    assert.equal(L.stateLabel({ ...live, thinking: true }), 'Thinking…');
    assert.equal(L.stateLabel({ ...live, mode: 'speaking', pendingTasks: 1 }), 'Speaking · working on it');
    // A result waits for the caller's voice to wake a paused session.
    assert.equal(L.stateLabel({ ...live, resultReady: true }), 'Result ready — say something');
    assert.equal(L.stateLabel({ ...live, resultReady: true, mode: 'speaking' }), 'Speaking');
    // Pause wins over everything live; a held result is shown (Ivan, after
    // testing 0.72.1).
    assert.equal(L.stateLabel({ ...live, paused: true }), 'Paused');
    assert.equal(L.stateLabel({ ...live, paused: true, muted: true, mode: 'speaking', pendingTasks: 2 }), 'Paused');
    assert.equal(L.stateLabel({ ...live, paused: true, resultReady: true }), 'Paused · result ready');
    assert.equal(L.stateLabel({ ...live, muted: true, pendingTasks: 1 }), 'Muted · working on it');
    assert.equal(L.stateLabel({ ...live, muted: true, resultReady: true }), 'Muted · result ready');
    assert.equal(L.stateLabel({ ...live, phase: 'ended' }), 'Call ended · tap to call again');
  });

  test('a refused microphone is told apart from other start failures by its error name only', () => {
    // A refusal sends the automatic start back to the tap button; anything
    // else is a failed call with its own message. A message that merely
    // mentions a permission (a server, a library) is not a refusal.
    assert.equal(L.isPermissionError({ name: 'NotAllowedError', message: 'Permission denied' }), true);
    assert.equal(L.isPermissionError({ name: 'SecurityError', message: 'insecure' }), true);
    assert.equal(L.isPermissionError(new Error('Permission dismissed')), false);
    assert.equal(L.isPermissionError({ name: 'Error', message: 'access denied by the voice service' }), false);
    assert.equal(L.isPermissionError({ name: 'NotFoundError', message: 'Requested device not found' }), false);
    assert.equal(L.isPermissionError(new Error('websocket closed')), false);
    assert.equal(L.isPermissionError(null), false);
  });

  test('every refusal the talk service sends has its own message', () => {
    const { START_REFUSALS } = require('../lib/talk/server');
    const server = fs.readFileSync(path.join(__dirname, '..', 'lib', 'talk', 'server.js'), 'utf8');
    const start = server.slice(server.indexOf('async function callStart('), server.indexOf('function callEnd('));
    const codes = new Set([...Object.values(START_REFUSALS), ...[...start.matchAll(/error: '([a-z-]+)'/g)].map((m) => m[1])]);
    codes.delete('bad-request'); // the page never sends one
    assert.deepEqual([...codes].sort(), ['busy', 'daemon-unavailable', 'expired', 'full', 'invalid', 'limit', 'not-member', 'unavailable', 'voice-unavailable', 'wrong-user']);
    for (const code of codes) assert.notEqual(L.startErrorMessage(code), L.startErrorMessage('http-500'), code);
  });
});

describe('orb', () => {
  // The outline is drawn from angle 0 (3 o'clock) round to 2π; a wobble
  // that is not periodic in the angle ends somewhere else than it started,
  // and the straight closing edge reads as a slice cut off the right side.
  // The glow must also fade out before the canvas edge, or it ends in a
  // hard line.
  const AMPS = [0, 0.03, 0.25, 0.5, 0.75, 1];
  const TIMES = Array.from({ length: 400 }, (_, i) => i * 0.05);

  test('the outline closes on itself at 3 o\'clock in every state', () => {
    for (const userTalking of [true, false]) {
      for (const amp of AMPS) {
        for (const t of TIMES) {
          const jump = Math.abs(L.orbRadius(0, t, amp, userTalking) - L.orbRadius(2 * Math.PI, t, amp, userTalking));
          assert.ok(jump < 1e-6, `jump ${jump.toFixed(1)} px at t=${t} amp=${amp} userTalking=${userTalking}`);
        }
      }
    }
  });

  test('the orb and its glow stay inside the canvas, the glow around the orb', () => {
    const room = Math.min(L.ORB.W, L.ORB.H) / 2;
    let widest = 0;
    for (const userTalking of [true, false]) {
      for (const amp of AMPS) {
        for (const t of TIMES) {
          for (let i = 0; i < 120; i += 1) {
            widest = Math.max(widest, L.orbRadius((i / 120) * 2 * Math.PI, t, amp, userTalking));
          }
        }
      }
    }
    assert.ok(widest < room, `orb radius ${widest.toFixed(1)} px leaves the canvas (${room} px)`);
    for (const amp of AMPS) {
      const glow = L.orbGlowRadius(amp);
      assert.ok(glow <= room, `glow radius ${glow} px at amp=${amp} ends past the canvas edge (${room} px)`);
      assert.ok(glow > widest, `glow radius ${glow} px at amp=${amp} does not reach past the orb`);
    }
  });

  test('the geometry is in the canvas size the page declares', () => {
    const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
    const canvas = /<canvas id="orb" width="(\d+)" height="(\d+)">/.exec(html);
    assert.deepEqual([Number(canvas[1]), Number(canvas[2])], [L.ORB.W, L.ORB.H]);
  });
});

describe('persona', () => {
  const NOW = 1_000_000;
  const live = { live: true, pendingTasks: 0, emotion: null, emotionAt: 0, lastSpeakingAt: 0, now: NOW };

  test('working while a task is open, else the shown emotion while it holds, else happy; neutral outside a call', () => {
    assert.equal(L.personaFace(live), 'happy');
    assert.equal(L.personaFace({ ...live, live: false }), 'neutral');
    assert.equal(L.personaFace({ ...live, pendingTasks: 2, emotion: 'laughing', emotionAt: NOW }), 'working');
    assert.equal(L.personaFace({ ...live, emotion: 'laughing', emotionAt: NOW - 1000 }), 'laughing');
    assert.equal(L.personaFace({ ...live, emotion: 'shocked', emotionAt: NOW - 1000 }), 'shocked');
    assert.equal(L.personaFace({ ...live, emotion: 'neutral', emotionAt: NOW - 1000 }), 'neutral');
  });

  test('an emotion lasts through the reply it belongs to, then passes', () => {
    const shown = { ...live, emotion: 'laughing', emotionAt: NOW - 10_000 };
    // Still speaking that reply a moment ago: it holds.
    assert.equal(L.personaFace({ ...shown, lastSpeakingAt: NOW - 1000 }), 'laughing');
    // The talker went quiet more than EMOTION_HOLD_MS ago: back to happy.
    assert.equal(L.personaFace({ ...shown, lastSpeakingAt: NOW - L.EMOTION_HOLD_MS }), 'happy');
    // A value the tool may not send never shows.
    assert.equal(L.personaFace({ ...live, emotion: 'working', emotionAt: NOW }), 'happy');
  });

  test('an emotion belongs to one reply: the user\'s next turn ends it, even if the talker keeps talking', () => {
    // Laughed 6 s ago, the user spoke 2 s ago, the talker answers now: the
    // new reply has not shown an emotion, so the face is happy again.
    const laughed = { ...live, emotion: 'laughing', emotionAt: NOW - 6000, lastSpeakingAt: NOW - 100 };
    assert.equal(L.personaFace({ ...laughed, userTurnAt: NOW - 2000 }), 'happy');
    // An emotion shown after the user's turn is this reply's own.
    assert.equal(L.personaFace({ ...laughed, emotionAt: NOW - 500, userTurnAt: NOW - 2000 }), 'laughing');
  });

  test('the faces the page accepts are exactly the tool\'s enum', () => {
    const tool = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'voice-call', 'show-emotion-tool.json'), 'utf8'));
    assert.deepEqual(L.EMOTIONS, tool.tool_config.parameters.properties.emotion.enum);
  });

  test('a manifest is used only with a name and every face, all under persona/ on this origin', () => {
    const images = Object.fromEntries(L.FACES.map((f) => [f, `persona/${f}.png?v=abc123`]));
    const good = { name: 'Shumabit', avatar: 'persona/avatar.png?v=00ff', images };
    assert.equal(L.validPersona(good), true);
    for (const bad of [
      null, [], {}, { ...good, name: '' }, { ...good, name: 'x'.repeat(41) },
      { ...good, avatar: 'https://evil.example/a.png' }, { ...good, avatar: '/persona/avatar.png?v=1' },
      { ...good, images: { ...images, working: undefined } },
      { ...good, images: { ...images, happy: 'persona/../app.js?v=1' } },
      { ...good, images: { ...images, happy: 'javascript:alert(1)' } },
    ]) assert.equal(L.validPersona(bad), false, JSON.stringify(bad));
  });

  test('waves end inside the canvas for any sticker shape; glow and motion stay in the margin round the sticker', () => {
    const P = L.PERSONA;
    const edge = P.SIZE / 2;
    // A wave is the blurred silhouette (3σ of blur round it) at up to 1 + WAVE_GROW.
    for (const [w, h] of [[512, 768], [768, 512], [600, 600], [100, 1000]]) {
      const r = L.stickerRect(w, h);
      assert.ok(r.w <= P.STICKER * 2 + 1e-9 && r.h <= P.STICKER * 2 + 1e-9, `${w}×${h} fits its box`);
      const half = Math.max(r.w, r.h) / 2 + 3 * P.WAVE_BLUR;
      assert.ok(half * L.personaWave(1, 1).scale <= edge - 4, `${w}×${h}: waves reach ${half * L.personaWave(1, 1).scale}`);
    }
    assert.equal(L.personaWave(1, 1).alpha, 0, 'a wave has faded out when it ends');
    assert.ok(L.personaWave(0, 1).alpha > 0.5 && L.personaWave(0, 1).scale === 1, 'a wave starts at the sticker\'s edge');
    // Glow, breathing, bob and vibration at full level, as shares of the stage side.
    const margin = (edge - P.STICKER) / P.SIZE;
    const reach = P.GLOW_MAX + (P.STICKER / P.SIZE) * P.BREATH + P.BOB + P.SHAKE;
    assert.ok(reach < margin, `${reach} of the side vs a ${margin} margin`);
  });

  test('the look follows who speaks: blue for the user, warm for the agent, faint when quiet, gold while working', () => {
    const at = (state) => L.personaLook({ speaking: false, userTalking: false, working: false, level: 0, t: 1.3, reducedMotion: false, ...state });
    const calm = at({});
    assert.equal(calm.tone, 'calm');
    assert.ok(calm.strength < 0.3, 'a faint glow when nobody speaks');
    assert.equal(calm.wave, null);
    const user = at({ userTalking: true, level: 0.8 });
    assert.deepEqual([user.tone, user.wave], ['user', 'user']);
    assert.deepEqual(user.color, [59, 167, 255]);
    assert.ok(user.strength > calm.strength);
    const agent = at({ speaking: true, level: 0.8 });
    assert.deepEqual([agent.tone, agent.wave], ['agent', 'agent']);
    assert.deepEqual(agent.color, [242, 120, 60]);
    // Mic noise below the voice level is not the user speaking.
    assert.equal(at({ userTalking: true, level: 0.05 }).tone, 'calm');
    const working = [0, 0.5, 1, 1.5].map((t) => at({ working: true, t }));
    assert.ok(working.every((w) => w.tone === 'working' && w.wave === null));
    assert.ok(new Set(working.map((w) => w.strength.toFixed(3))).size > 1, 'the working glow shimmers');
    // The agent's voice wins over an open task's shimmer.
    assert.equal(at({ working: true, speaking: true, level: 0.5 }).tone, 'agent');
  });

  test('only the agent\'s voice moves the sticker, in proportion; silence and reduced motion keep it still', () => {
    const P = L.PERSONA;
    const look = (state) => L.personaLook({ speaking: true, userTalking: false, working: false, t: 0, reducedMotion: false, ...state });
    for (let t = 0; t < 5; t += 0.05) {
      const loud = look({ level: 1, t });
      assert.ok(loud.scale >= 1 && loud.scale <= 1 + P.BREATH + 1e-9);
      assert.ok(Math.abs(loud.dx) <= P.SHAKE && Math.abs(loud.dy) <= P.BOB);
      const quiet = look({ level: 0.3, t });
      assert.ok(quiet.scale - 1 <= (loud.scale - 1) + 1e-9, 'a quieter voice moves it less');
      for (const still of [look({ level: 0, t }), look({ level: 1, t, reducedMotion: true }), look({ speaking: false, userTalking: true, level: 1, t })]) {
        assert.deepEqual([still.scale, still.dx, still.dy], [1, 0, 0]);
      }
    }
    assert.equal(look({ level: 1, reducedMotion: true }).wave, null, 'no waves spread with reduced motion');
  });

  test('with reduced motion the quiet glows hold steady instead of pulsing', () => {
    for (const state of [{}, { working: true }]) {
      const strengths = new Set([0, 0.4, 1.1, 2.5].map((t) => L.personaLook({ ...state, level: 0, t, reducedMotion: true }).strength));
      assert.equal(strengths.size, 1, JSON.stringify(state));
    }
    // The working glow still reads stronger than the calm one.
    const calm = L.personaLook({ level: 0, t: 1, reducedMotion: true });
    const working = L.personaLook({ working: true, level: 0, t: 1, reducedMotion: true });
    assert.ok(working.strength > calm.strength);
  });

  test('the sticker stands free: no circle, no disc, the whole image centred in its box', () => {
    const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');
    assert.doesNotMatch(css, /\.portal/);
    const box = /\n\.sticker \{([^}]*)\}/.exec(css)[1];
    assert.doesNotMatch(box, /border-radius|overflow: hidden|background/);
    const img = /\n\.sticker img \{([^}]*)\}/.exec(css)[1];
    assert.match(img, /object-fit: contain/);
    assert.match(img, /width: 100%/);
    assert.match(img, /height: 100%/);
    const style = L.personaStyle(L.personaLook({ speaking: true, level: 0.6, t: 1 }), 300);
    assert.match(style.filter, /^drop-shadow\(0 0 [\d.]+px rgba\(242,120,60,[\d.]+\)\) drop-shadow\(/, 'the glow follows the silhouette');
    assert.match(style.transform, /^translate\(-?[\d.]+px, -?[\d.]+px\) scale\([\d.]+\)$/);
  });

  test('the status line, the task chip and the captions each have their own row above the buttons', () => {
    // Ivan's screenshots on 0.62.1 (Telegram Desktop): the status line ran
    // over the captions and the task chip over the last caption. The
    // captions were pinned to the bottom over whatever the stage left.
    const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');
    const rule = (selector) => new RegExp(`(^|\\n)${selector.replace('.', '\\.')} \\{([^}]*)\\}`).exec(css)[2];
    for (const selector of ['.caps', '.bar', '.state', '.task']) assert.doesNotMatch(rule(selector), /position: absolute/, selector);
    assert.match(rule('.call'), /flex-direction: column/);
    assert.match(rule('.caps'), /flex: 1 1 auto/, 'the captions take the room left between the chip and the buttons');
    assert.match(rule('.caps'), /min-height: 0/);
    assert.match(rule('.caps'), /justify-content: flex-end/, 'the newest caption sits right above the buttons');
  });

  test('the sticker box in the CSS sits where the canvas geometry expects it', () => {
    const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');
    const inset = Number(/\.sticker \{[^}]*inset: ([\d.]+)%;/.exec(css)[1]);
    const expected = ((L.PERSONA.SIZE / 2 - L.PERSONA.STICKER) / L.PERSONA.SIZE) * 100;
    assert.ok(Math.abs(inset - expected) < 0.01, `${inset}% vs ${expected}%`);
  });
});

describe('live status', () => {
  test('GPT-Live: the caller\'s turn ends after real speech and then quiet; a cough or a breath is no turn', () => {
    const run = (samples) => {
      let track = null;
      const ends = [];
      for (const [at, speech] of samples) {
        const r = L.voiceTurn(track, speech, at);
        track = r.track;
        if (r.ended) ends.push(at);
      }
      return ends;
    };
    // Speech from 0 to 800 ms, then quiet: the turn ends QUIET_MS after the last sound.
    const speech = [...Array.from({ length: 9 }, (_, i) => [i * 100, true]), [1000, false], [1300, false], [1400, false], [1500, false]];
    assert.deepEqual(run(speech), [1400]);
    // 200 ms of sound is shorter than MIN_TURN_MS.
    assert.deepEqual(run([[0, true], [100, true], [200, true], [900, false], [1000, false]]), []);
    // Still quiet afterwards: no second turn.
    assert.deepEqual(run([...speech, [2000, false], [3000, false]]), [1400]);
  });

  test('the progress line counts the seconds on and turns minutes into words', () => {
    assert.equal(L.progressText({ label: 'Reading files', elapsedS: 3, at: 10_000 }, 10_000), 'Reading files · 3 s');
    assert.equal(L.progressText({ label: 'Reading files', elapsedS: 3, at: 10_000 }, 12_900), 'Reading files · 5 s');
    assert.equal(L.progressText({ label: 'Running a command', elapsedS: 125 }, 0), 'Running a command · 2 min 5 s');
    for (const bad of [null, {}, { label: 'x' }, { label: 'x', elapsedS: 1.5 }]) assert.equal(L.progressText(bad, 0), '');
  });
});

describe('page files', () => {
  const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');

  test('the progress line\'s seconds are not announced: only its label is a live region', () => {
    // Its seconds change every second; in a live region a screen reader
    // would read them over the call.
    const line = /<div class="progress" id="progress"([^>]*)>([\s\S]*?)<\/div>/.exec(html);
    assert.ok(line, 'the progress line');
    assert.doesNotMatch(line[1], /aria-live|role=/);
    assert.match(line[2], /<span id="progressLabel" role="status" aria-live="polite"><\/span>/);
    assert.match(line[2], /<span id="progressTime" aria-hidden="true"><\/span>/);
  });

  test('the page loads only relative, existing scripts and styles: no third-party code', () => {
    const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(refs.length >= 4);
    for (const ref of refs) {
      assert.doesNotMatch(ref, /^(?:[a-z]+:)?\/\//i, ref);
      assert.doesNotMatch(ref, /^\//, `${ref} must be relative: the page is served under /talk/`);
      assert.ok(fs.existsSync(path.join(WEB, ref)), ref);
    }
    assert.doesNotMatch(html, /<script>|<style>|\son[a-z]+=|style="/i);
  });

  test('app.js points at the vendored SDK version and its worklets, and calls the API relatively', () => {
    const vendor = /const VENDOR = '([^']+)'/.exec(app)[1];
    assert.ok(html.includes(`${vendor}lib.iife.js`));
    for (const name of ['rawAudioProcessor', 'audioConcatProcessor']) {
      assert.ok(fs.existsSync(path.join(WEB, vendor, 'worklets', `${name}.js`)), name);
    }
    for (const call of ["'api/call/start'", "'api/call/end'", "'api/task'", "'api/task/status'"]) assert.ok(app.includes(call), call);
    assert.doesNotMatch(app, /fetch\('\//);
  });

  test('Telegram events reach the page on new and older clients', () => {
    // Newer clients call Telegram.WebView.receiveEvent; older ones call the
    // game proxy names. All must be the same receiver.
    assert.match(app, /window\.Telegram\.WebView = \{\n\s+receiveEvent\(/);
    assert.match(app, /window\.TelegramGameProxy = \{ receiveEvent: window\.Telegram\.WebView\.receiveEvent \};/);
    assert.match(app, /window\.TelegramGameProxy_receiveEvent = window\.Telegram\.WebView\.receiveEvent;/);
  });

  test('the page sends no cookies and keeps no storage', () => {
    assert.ok(app.includes("credentials: 'omit'"));
    assert.doesNotMatch(app, /document\.cookie|localStorage|sessionStorage|indexedDB/);
  });

  test('an ended call cannot be revived by its own late answers', () => {
    // End can land while the start request, a task submit or a status poll
    // is in flight; each checks the attempt counter that finish() bumps.
    const finish = app.slice(app.indexOf('function finish('), app.indexOf('function endCall('));
    assert.match(finish, /s\.attempt \+= 1;/);
    assert.match(app, /const attempt = \+\+s\.attempt;/);
    assert.match(app, /if \(!mine\(\)\) \{\n\s+api\('api\/call\/end', \{ callId: started\.callId, trigger: 'superseded' \}/);
    assert.match(app, /if \(!mine\(\)\) \{ conversation\.endSession\(\)/);
    const poll = app.slice(app.indexOf('async function poll('), app.indexOf('function deliverReadyResult('));
    assert.match(poll, /if \(s\.attempt !== attempt\) return;/);
    const ask = app.slice(app.indexOf('async function askAgent('), app.indexOf('function schedulePoll('));
    assert.match(ask, /if \(s\.attempt !== attempt\) return/);
  });

  test('the session passes the callRef (never the callId) as custom LLM extra body and only its two client tools', () => {
    assert.match(app, /customLlmExtraBody: \{ callRef: started\.callRef \}/);
    assert.doesNotMatch(app, /customLlmExtraBody: \{[^}]*callId/);
  });

  test('a heartbeat the talk service answers 404 ends the call on the page', () => {
    // After a talk-service restart or its own end of the call, every further
    // turn would go unanswered while the page still looked live.
    assert.match(app, /api\('api\/call\/ping', \{ callId: s\.callId, speaking: [^}]+\}\)\.catch\(\(e\) => \{[\s\S]*?e\.status === 404\) finish\(L\.endedMessage\(e\), undefined, 'gone'\)/);
    // Why it ended, when the service says: its silence.
    assert.equal(L.endedMessage({ status: 404, reason: 'silence', minutes: 10 }), 'Call ended: 10 minutes of silence.');
    assert.equal(L.endedMessage({ status: 404, reason: 'silence', minutes: 1 }), 'Call ended: 1 minute of silence.');
    assert.equal(L.endedMessage({ status: 404, reason: 'time-limit' }), 'Call ended: the call time here is used up.');
    assert.equal(L.endedMessage({ status: 404, code: 'unknown-call' }), 'The call has ended.');
    assert.equal(L.endedMessage({ status: 404, reason: 'silence', minutes: 'ten' }), 'The call has ended.');
    assert.match(app, /clientTools: \{ ask_agent: askAgent, show_emotion: showEmotion, name_speaker: \(\) => 'Noted\.' \}/);
    assert.match(app, /connectionType: 'webrtc'/);
  });
});

// Ivan, 2026-12-02: a button on the call screen opens the call's chat to
// read the answers. Telegram's openTelegramLink keeps the Mini App open
// (Bot API 7.0+), but nothing in Telegram's docs says the microphone keeps
// working while the Mini App is minimized: on a phone the call ends when
// the chat opens (as when the page is hidden), on Desktop it goes on.
describe('the chat button', () => {
  test('only a t.me link to a bot chat or a supergroup topic becomes a path to open', () => {
    assert.equal(L.chatLinkPath('https://t.me/c/3369922517/24'), '/c/3369922517/24');
    assert.equal(L.chatLinkPath('https://t.me/shumobot'), '/shumobot');
    // A forum's General links the /talk message; a topic may link its message.
    assert.equal(L.chatLinkPath('https://t.me/c/4462674958/812'), '/c/4462674958/812');
    assert.equal(L.chatLinkPath('https://t.me/c/3369922517/24/9001'), '/c/3369922517/24/9001');
    assert.equal(L.chatLinkPath('https://t.me/c/1/2/3/4'), null);
    for (const bad of ['https://evil.example/c/1/2', 'https://t.me/c/1/2?start=x', 'https://t.me/+abc', 'tg://resolve', '', null, 7]) {
      assert.equal(L.chatLinkPath(bad), null, String(bad));
    }
  });

  // Ivan, 2026-12-02: the button only on Desktop and the web clients, where
  // the call goes on; on a phone he minimizes the Mini App himself.
  test('the chat button is offered on Desktop and the web clients, not on a phone', () => {
    for (const platform of ['ios', 'android', 'android_x']) assert.equal(L.showsChatButton(platform), false, platform);
    for (const platform of ['macos', 'tdesktop', 'weba', 'webk', 'unigram', 'unknown', '']) assert.equal(L.showsChatButton(platform), true, platform);
    assert.equal(L.OPEN_CHAT_NOTICE, 'The chat is open in Telegram. The call goes on.');
  });
});

// Ivan (0.72.x, GPT-Live): he could not interrupt the talker; it kept
// talking over him. The page decides a barge-in from his voice while the
// talker's audio plays: speech above the barge-in level (higher than
// plain speech, so the talker's own echo does not trip it) held for
// BARGE_IN_MS. Then the talker's audio is muted until it goes quiet, or
// BARGE_IN_MAX_MS at most.
describe('barge-in', () => {
  const loud = L.BARGE_IN_LEVEL + 0.02;
  test('the caller speaking over the talker for BARGE_IN_MS is a barge-in, once', () => {
    let track = null;
    const at = (now, input, botSpeaking = true) => { const out = L.bargeIn(track, { botSpeaking, input, now }); track = out.track; return out.fire; };
    assert.equal(at(1000, loud), false);
    assert.equal(at(1000 + L.BARGE_IN_MS - 50, loud), false);
    assert.equal(at(1000 + L.BARGE_IN_MS, loud), true);
    assert.equal(at(1000 + L.BARGE_IN_MS + 100, loud), false, 'fires once per stretch of speech');
    assert.equal(L.BARGE_IN_MS >= 250 && L.BARGE_IN_MS <= 300, true);
  });

  test('not when the talker is quiet, not for a short sound, not below the barge-in level', () => {
    let track = null;
    const at = (now, input, botSpeaking = true) => { const out = L.bargeIn(track, { botSpeaking, input, now }); track = out.track; return out.fire; };
    assert.equal(at(0, loud, false), false);
    assert.equal(at(L.BARGE_IN_MS + 10, loud, false), false, 'the talker is quiet: the caller just speaks');
    track = null;
    at(1000, loud);
    at(1100, 0.01); // a cough, then quiet: the stretch starts again
    assert.equal(at(1000 + L.BARGE_IN_MS + 10, loud), false);
    track = null;
    assert.equal(L.BARGE_IN_LEVEL > L.SPEECH_LEVEL, true, 'stricter than plain speech, against the talker\'s echo');
    at(0, L.SPEECH_LEVEL + 0.01);
    assert.equal(at(L.BARGE_IN_MS + 10, L.SPEECH_LEVEL + 0.01), false);
  });
});
