'use strict';

// The phase-0 probe's dry run prints the exact Recall bot request it would
// send, with no request made: a signed-out bot named "Shumabit (AI)", our
// page as camera and microphone, nothing kept at Recall, and the meeting's
// length as the cost backstop. Bad links and origins are refused.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const path = require('path');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'meet-recall-probe.js');
const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: '/nonexistent' } });

test('dry run prints the bot request and sends nothing', () => {
  const r = run('--dry-run', '--meet-url', 'https://meet.google.com/abc-defg-hij', '--public-base', 'https://vps.example.ts.net:8443', '--minutes', '15');
  assert.equal(r.status, 0, r.stderr);
  const body = JSON.parse(r.stdout);
  assert.equal(body.bot_name, 'Shumabit (AI)');
  assert.equal(body.recording_config.retention, null);
  assert.equal(body.output_media.camera.config.url, 'https://vps.example.ts.net:8443/meet/bot/#<page token>');
  assert.equal(body.automatic_leave.in_call_recording_timeout, 900);
  assert.equal(body.google_meet, undefined);
});

test('refuses a non-Meet link, a plain-http origin and too long a run', () => {
  assert.notEqual(run('--dry-run', '--meet-url', 'https://evil.example/abc-defg-hij', '--public-base', 'https://x.ts.net').status, 0);
  assert.notEqual(run('--dry-run', '--meet-url', 'https://meet.google.com/abc-defg-hij', '--public-base', 'http://x.ts.net').status, 0);
  assert.notEqual(run('--dry-run', '--meet-url', 'https://meet.google.com/abc-defg-hij', '--public-base', 'https://x.ts.net', '--minutes', '90').status, 0);
});
