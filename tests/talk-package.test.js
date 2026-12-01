'use strict';

// polygram-talk runs from the installed npm package on the VPS, so the
// service, its page and the vendored SDK must be published.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('the npm package ships polygram-talk, its page and the vendored SDK', () => {
  const packed = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }));
  const files = new Set(packed[0].files.map((entry) => entry.path));
  for (const shipped of [
    'scripts/polygram-talk.js',
    'lib/talk/server.js',
    'lib/talk/daemon-client.js',
    'lib/talk/elevenlabs.js',
    'lib/talk/calls.js',
    'lib/talk/stub-tasks.js',
    'lib/talk/persona.js',
    'lib/talk/png.js',
    'scripts/talk-persona-build.js',
    'lib/talk/llm-shim.js',
    'lib/talk/llm-config.js',
    'lib/talk/finalize.js',
    'lib/talk/speakers.js',
    'lib/talk/diarize-openai.js',
    'lib/voice-call/service.js',
    'lib/voice-call/speakers.js',
    'lib/voice-call/tasks.js',
    'lib/voice-call/transcript.js',
    'lib/voice-call/request-ids.js',
    'lib/turn-final-text.js',
    'migrations/032-voice-calls.sql',
    'migrations/033-voice-call-tasks.sql',
    'scripts/talk-llm-probe.js',
    'scripts/talk-openai-probe.js',
    'voice-call/web/index.html',
    'voice-call/web/app.js',
    'voice-call/web/call-logic.js',
    'voice-call/web/openai-engine.js',
    'voice-call/web/mic-relay.js',
    'voice-call/web/pcm-worklet.js',
    'voice-call/web/style.css',
    'voice-call/web/vendor/elevenlabs-client/1.36.1/lib.iife.js',
    'voice-call/web/vendor/elevenlabs-client/1.36.1/worklets/rawAudioProcessor.js',
    'voice-call/web/vendor/elevenlabs-client/1.36.1/worklets/audioConcatProcessor.js',
    'voice-call/agent.json',
    'voice-call/ask-agent-tool.json',
    'voice-call/show-emotion-tool.json',
    'voice-call/name-speaker-tool.json',
    'voice-call/pronunciation.json',
    'voice-call/openai-live.json',
    'lib/talk/openai-live.js',
    'lib/talk/openai-call.js',
    'lib/talk/openai-engine.js',
    'lib/voice-call/engine.js',
    'scripts/talk-agent-apply.js',
  ]) {
    assert.ok(files.has(shipped), `${shipped} must be published`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(manifest.bin['polygram-talk'], 'scripts/polygram-talk.js');
  assert.equal(manifest.bin['polygram-talk-agent'], 'scripts/talk-agent-apply.js');
  assert.equal(manifest.bin['polygram-talk-persona'], 'scripts/talk-persona-build.js');
  for (const script of ['polygram-talk.js', 'talk-agent-apply.js', 'talk-persona-build.js', 'talk-llm-probe.js', 'talk-openai-probe.js']) {
    assert.ok(fs.statSync(path.join(ROOT, 'scripts', script)).mode & 0o100, `${script} must be executable`);
  }
});
