'use strict';

// The Mini App runs a vendored copy of @elevenlabs/client. The SDK loads its
// audio worklets from paths the page gives it and refuses a worklet that does
// not register the content-hashed processor name the bundle expects, so a
// half-updated vendor directory breaks the call at the microphone. These
// tests catch that, and any change to the files, before a phone does.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const VENDOR = path.join(__dirname, '..', 'voice-call', 'web', 'vendor', 'elevenlabs-client', '1.36.1');
const read = (rel) => fs.readFileSync(path.join(VENDOR, rel));

describe('vendored @elevenlabs/client', () => {
  test('every served file matches SHA256SUMS', () => {
    const lines = read('SHA256SUMS').toString('utf8').trim().split('\n');
    assert.deepEqual(lines.map((l) => l.split(/\s+/)[1]).sort(), ['lib.iife.js', 'worklets/audioConcatProcessor.js', 'worklets/rawAudioProcessor.js']);
    for (const line of lines) {
      const [sum, rel] = line.split(/\s+/);
      assert.equal(crypto.createHash('sha256').update(read(rel)).digest('hex'), sum, rel);
    }
  });

  test('each worklet registers the processor name the bundle loads', () => {
    const bundle = read('lib.iife.js').toString('utf8');
    for (const name of ['rawAudioProcessor', 'audioConcatProcessor']) {
      const loader = new RegExp(`createWorkletModuleLoader\\("${name}", "([0-9a-f]+)"`).exec(bundle);
      assert.ok(loader, `bundle loads ${name}`);
      const worklet = read(`worklets/${name}.js`).toString('utf8');
      assert.ok(worklet.includes(`registerProcessor("${name}@${loader[1]}"`), `${name}@${loader[1]}`);
    }
  });

  test('the bundle exposes Conversation and accepts workletPaths', () => {
    const bundle = read('lib.iife.js').toString('utf8');
    assert.ok(bundle.startsWith('var ElevenLabsClient = (function(exports) {'));
    assert.ok(bundle.includes('exports.Conversation = Conversation;'));
    assert.ok(bundle.includes('workletPaths?.rawAudioProcessor'));
    assert.ok(bundle.includes('workletPaths?.audioConcatProcessor'));
  });

  test('the only CDN the bundle can fetch from is the WebSocket-only libsamplerate default', () => {
    const bundle = read('lib.iife.js').toString('utf8');
    const cdn = [...new Set(bundle.match(/https:\/\/(?:cdn|unpkg|esm\.sh|cdnjs)[^"'`\s]*/g) || [])];
    assert.deepEqual(cdn, ['https://cdn.jsdelivr.net/npm/@alexanderolsen/libsamplerate-js@2.1.2/dist/libsamplerate.worklet.js']);
    // It is only called from the WebSocket transport's audio setup.
    const callers = [...bundle.matchAll(/await addLibsamplerateModule\(/g)].length;
    assert.equal(callers, 2);
    assert.ok(bundle.indexOf('async function setupWebSocketIO(') > 0);
  });
});
