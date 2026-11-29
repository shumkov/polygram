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
  });

  test('without start_param in initData there is no token: the daemon would refuse the call', () => {
    const initData = 'user=%7B%22id%22%3A42%7D&auth_date=1&hash=ab';
    assert.deepEqual(L.parseLaunch(`#tgWebAppData=${encodeURIComponent(initData)}`), { initData, startToken: '' });
  });

  test('outside Telegram there is no initData', () => {
    assert.deepEqual(L.parseLaunch(''), { initData: '', startToken: '' });
  });
});

describe('captions and results', () => {
  test('result markers never show in captions; a marker-only message shows nothing', () => {
    assert.equal(L.captionText(L.resultMarker('t1')), '');
    assert.equal(L.captionText(`Sure. ${L.resultMarker('t2')}  Done`), 'Sure. Done');
    assert.equal(L.captionText('Привет, как дела?'), 'Привет, как дела?');
  });

  test('the talker gets the result text with the task, or a failure note', () => {
    assert.equal(L.resultContext({ taskId: 't1', task: 'orders', state: 'done', result: 'Twelve orders.' }), 'Result of task t1 ("orders"): Twelve orders.');
    assert.match(L.resultContext({ taskId: 't2', task: 'x', state: 'failed', error: 'its status was lost' }), /^Task t2 \("x"\) failed: its status was lost\./);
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
    assert.match(app, /if \(!mine\(\)\) \{\n\s+api\('api\/call\/end', \{ callId: started\.callId \}/);
    assert.match(app, /if \(!mine\(\)\) \{ conversation\.endSession\(\)/);
    const poll = app.slice(app.indexOf('async function poll('), app.indexOf('function deliverReadyResult('));
    assert.match(poll, /if \(s\.attempt !== attempt\) return;/);
    const ask = app.slice(app.indexOf('async function askAgent('), app.indexOf('function schedulePoll('));
    assert.match(ask, /if \(s\.attempt !== attempt\) return/);
  });

  test('the session passes the callId as custom LLM extra body and only the ask_agent tool', () => {
    assert.match(app, /customLlmExtraBody: \{ callId: started\.callId \}/);
    assert.match(app, /clientTools: \{ ask_agent: askAgent \}/);
    assert.match(app, /connectionType: 'webrtc'/);
  });
});
