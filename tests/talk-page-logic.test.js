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

  test('only a phone ends the call when Telegram goes to the background', () => {
    for (const platform of ['ios', 'android', 'android_x']) assert.equal(L.endsWhenHidden(platform), true, platform);
    for (const platform of ['macos', 'tdesktop', 'weba', 'webk', 'unigram', '']) assert.equal(L.endsWhenHidden(platform), false, platform);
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
  });

  test('state line: idle, connecting, live modes, tasks, ended', () => {
    const live = { phase: 'live', mode: 'listening', thinking: false, muted: false, pendingTasks: 0 };
    assert.equal(L.stateLabel({ ...live, phase: 'idle' }), 'Tap to talk');
    assert.equal(L.stateLabel({ ...live, phase: 'connecting' }), 'Connecting…');
    assert.equal(L.stateLabel(live), 'Listening');
    assert.equal(L.stateLabel({ ...live, muted: true }), 'Muted');
    assert.equal(L.stateLabel({ ...live, thinking: true }), 'Thinking…');
    assert.equal(L.stateLabel({ ...live, mode: 'speaking', pendingTasks: 1 }), 'Speaking · working on it');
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
    assert.deepEqual([...codes].sort(), ['busy', 'daemon-unavailable', 'expired', 'invalid', 'not-allowed', 'unavailable', 'voice-unavailable']);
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

  test('ripples, glow, ring and task arc end inside the canvas; the breathing sticker too', () => {
    const P = L.PERSONA;
    const edge = P.SIZE / 2;
    for (let warm = 0; warm <= 1; warm += 0.05) assert.ok(L.personaGlowRadius(warm) <= edge - 2, String(warm));
    assert.ok(P.RIPPLE_END + P.RIPPLE_WIDTH / 2 < edge);
    assert.equal(L.rippleAlpha(P.RIPPLE_END), 0, 'a ripple has faded out when it is removed');
    assert.ok(L.rippleAlpha(P.RING) > 0.5);
    assert.ok(P.ARC + P.ARC_WIDTH / 2 < edge);
    assert.ok(P.PORTAL * (1 + P.BREATH) < edge);
  });

  test('the sticker is shown whole, centred over the ring, not cropped to a circle', () => {
    // Ivan's screenshots on 0.62.1: the sticker sat off centre in a round
    // crop. A sticker has its own white outline: it stands in front of the
    // ring, scaled to fit its box, which is wider than the ring.
    assert.ok(L.PERSONA.PORTAL > L.PERSONA.RING);
    const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');
    const portal = /\n\.portal \{([^}]*)\}/.exec(css)[1];
    assert.doesNotMatch(portal, /border-radius|overflow: hidden|background/);
    const img = /\n\.portal img \{([^}]*)\}/.exec(css)[1];
    assert.match(img, /object-fit: contain/);
    assert.match(img, /width: 100%/);
    assert.match(img, /height: 100%/);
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

  test('the portal in the CSS sits where the canvas geometry expects it', () => {
    const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');
    const inset = Number(/\.portal \{[^}]*inset: ([\d.]+)%;/.exec(css)[1]);
    const expected = ((L.PERSONA.SIZE / 2 - L.PERSONA.PORTAL) / L.PERSONA.SIZE) * 100;
    assert.ok(Math.abs(inset - expected) < 0.01, `${inset}% vs ${expected}%`);
  });
});

describe('page files', () => {
  const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');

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
    assert.match(app, /api\('api\/call\/ping', \{ callId: s\.callId \}\)\.catch\(\(e\) => \{[\s\S]*?e\.status === 404\) finish\('The call has ended\.', undefined, 'gone'\)/);
    assert.match(app, /clientTools: \{ ask_agent: askAgent, show_emotion: showEmotion \}/);
    assert.match(app, /connectionType: 'webrtc'/);
  });
});
