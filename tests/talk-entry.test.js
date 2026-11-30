'use strict';

// polygram-talk runs under systemd: a misconfiguration must stop it at start
// with a reason in the journal, not leave a service that refuses every call.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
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
    // Listening on every interface would bypass Caddy, whose X-Forwarded-For
    // the rate limit trusts.
    [{ ...VALID, POLYGRAM_TALK_HOST: '0.0.0.0' }, /POLYGRAM_TALK_HOST/],
    [{ ...VALID, POLYGRAM_TALK_HOST: '::' }, /POLYGRAM_TALK_HOST/],
    [{ ...VALID, POLYGRAM_TALK_HOST: 'talk.example' }, /POLYGRAM_TALK_HOST/],
    // A broken persona shows at start, not as a broken screen in a call.
    [{ ...VALID, POLYGRAM_TALK_PERSONA_DIR: 'relative/persona' }, /POLYGRAM_TALK_PERSONA_DIR: the persona directory must be an absolute path/],
    [{ ...VALID, POLYGRAM_TALK_PERSONA_DIR: path.join(os.tmpdir(), 'no-such-persona-dir-xyz') }, /POLYGRAM_TALK_PERSONA_DIR: .*does not exist/],
    [{ ...VALID, POLYGRAM_TALK_LLM_SECRET_FILE: 'talk-llm.secret' }, /POLYGRAM_TALK_LLM_SECRET_FILE must be an absolute path/],
    [{ ...VALID, POLYGRAM_TALK_LLM_SECRET_FILE: '/x/s', POLYGRAM_TALK_CLIPROXY_CONFIG: 'proxy.json' }, /POLYGRAM_TALK_CLIPROXY_CONFIG/],
    [{ ...VALID, POLYGRAM_TALK_LLM_MODEL: 'claude haiku; rm' }, /POLYGRAM_TALK_LLM_MODEL/],
    [{ ...VALID, POLYGRAM_TALK_STATE_DIR: 'state' }, /POLYGRAM_TALK_STATE_DIR must be an absolute path/],
    [{ ...VALID, POLYGRAM_TALK_OPENAI_KEY_FILE: 'openai.key' }, /POLYGRAM_TALK_OPENAI_KEY_FILE must be an absolute path/],
    [{ ...VALID, POLYGRAM_TALK_OPENAI_KEY_FILE: '/x/openai.key', POLYGRAM_TALK_OPENAI_BACKEND_MODEL: 'gpt 6; rm' }, /POLYGRAM_TALK_OPENAI_BACKEND_MODEL/],
  ];
  for (const [env, reason] of cases) {
    const out = run(env);
    assert.equal(out.status, 2, out.stderr);
    assert.match(out.stderr, reason);
  }
});

test('polygram-talk listens on POLYGRAM_TALK_HOST, 127.0.0.1 by default', async () => {
  const { spawn } = require('node:child_process');
  const net = require('node:net');
  const freePort = () => new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
  for (const host of [undefined, '127.0.0.1']) {
    const port = await freePort();
    const env = { PATH: process.env.PATH, ...VALID, POLYGRAM_TALK_PORT: String(port), ...(host ? { POLYGRAM_TALK_HOST: host } : {}) };
    const child = spawn(process.execPath, [SCRIPT], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no listening line: ${out}`)), 10_000);
      child.stdout.on('data', (chunk) => {
        out += chunk;
        if (out.includes('listening')) { clearTimeout(timer); resolve(); }
      });
      child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`exited ${code}: ${out}`)); });
    });
    assert.match(out, new RegExp(`listening on http://127\\.0\\.0\\.1:${port} `));
    assert.match(out, / openai=off/);
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(await health.text(), 'ok');
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    assert.equal(await exited, 0);
  }
});

test('polygram-talk warns at start when GPT-Live has no state directory to close sessions after a restart', async () => {
  const { spawn } = require('node:child_process');
  const net = require('node:net');
  const port = await new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); });
  });
  const env = { PATH: process.env.PATH, ...VALID, POLYGRAM_TALK_PORT: String(port), POLYGRAM_TALK_OPENAI_KEY_FILE: '/nonexistent/openai.key' };
  const child = spawn(process.execPath, [SCRIPT], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stderr.on('data', (chunk) => { err += chunk; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no listening line: ${out}${err}`)), 10_000);
    child.stdout.on('data', (chunk) => { out += chunk; if (out.includes('listening')) { clearTimeout(timer); resolve(); } });
  });
  assert.match(out, / openai=on/);
  assert.match(err, /GPT-Live sessions need POLYGRAM_TALK_STATE_DIR/);
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await exited;
});
