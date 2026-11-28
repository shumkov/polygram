'use strict';

// polygram-talk runs under systemd: a misconfiguration must stop it at start
// with a reason in the journal, not leave a service that refuses every call.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'polygram-talk.js');

function run(env) {
  return spawnSync(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 10_000 });
}

const VALID = {
  POLYGRAM_TALK_BOT: 'shumabit',
  POLYGRAM_TALK_AGENT_ID: 'agent_3701k3ttaq12ewp8b7qv5rfyszkz',
  POLYGRAM_TALK_ELEVENLABS_KEY_FILE: '/home/shumabit/.config/polygram/elevenlabs.key',
};

test('polygram-talk refuses to start without a valid bot, key file path, agent id or port', () => {
  const cases = [
    [{ ...VALID, POLYGRAM_TALK_BOT: '' }, /POLYGRAM_TALK_BOT/],
    [{ ...VALID, POLYGRAM_TALK_BOT: '../x' }, /POLYGRAM_TALK_BOT/],
    [{ ...VALID, POLYGRAM_TALK_ELEVENLABS_KEY_FILE: 'relative.key' }, /POLYGRAM_TALK_ELEVENLABS_KEY_FILE/],
    [{ ...VALID, POLYGRAM_TALK_AGENT_ID: '' }, /agent id/],
    [{ ...VALID, POLYGRAM_TALK_PORT: '70000' }, /POLYGRAM_TALK_PORT/],
  ];
  for (const [env, reason] of cases) {
    const out = run(env);
    assert.equal(out.status, 2, out.stderr);
    assert.match(out.stderr, reason);
  }
});
