'use strict';

// The persona directory is the bot's own artwork for the call screen. The
// talk service is public, so it must serve exactly the images the manifest
// names and nothing else from that directory; a broken persona must stop
// the service at start with the reason rather than show up mid-call as a
// broken screen.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadPersona, MAX_IMAGE_BYTES } = require('../lib/talk/persona');
const { createTalkServer } = require('../lib/talk/server');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([40, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(24, 3)]);

const MANIFEST = {
  name: 'Shumabit',
  avatar: 'avatar.png',
  images: { happy: 'happy.png', laughing: 'laughing.webp', shocked: 'shocked.jpg', working: 'working.png' },
};

function personaDir(t, { manifest = MANIFEST, files = {}, raw = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-persona-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const defaults = { 'avatar.png': PNG, 'happy.png': PNG, 'laughing.webp': WEBP, 'shocked.jpg': JPEG, 'working.png': PNG, 'notes.png': PNG };
  for (const [name, body] of Object.entries({ ...defaults, ...files })) {
    if (body !== null) fs.writeFileSync(path.join(dir, name), body);
  }
  fs.writeFileSync(path.join(dir, 'persona.json'), raw ?? JSON.stringify(manifest));
  return dir;
}

const withImages = (images) => ({ ...MANIFEST, images: { ...MANIFEST.images, ...images } });

describe('persona manifest', () => {
  test('a valid persona: the page manifest has versioned URLs, and neutral falls back to happy', (t) => {
    const persona = loadPersona(personaDir(t));
    assert.equal(persona.name, 'Shumabit');
    const { manifest } = persona;
    assert.match(manifest.avatar, /^persona\/avatar\.png\?v=[0-9a-f]{12}$/);
    for (const state of ['happy', 'laughing', 'shocked', 'working', 'neutral']) {
      assert.match(manifest.images[state], /^persona\/[a-z]+\.(png|webp|jpg)\?v=[0-9a-f]{12}$/, state);
    }
    assert.equal(manifest.images.neutral, manifest.images.happy);
    // The URL changes with the content, so a year-long cache never serves a stale image.
    assert.notEqual(manifest.images.laughing.split('?v=')[1], manifest.images.happy.split('?v=')[1]);
    assert.deepEqual([...persona.files.keys()].sort(), [
      '/persona/avatar.png', '/persona/happy.png', '/persona/laughing.webp', '/persona/persona.json',
      '/persona/shocked.jpg', '/persona/working.png',
    ]);
  });

  test('an explicit neutral image is used', (t) => {
    const persona = loadPersona(personaDir(t, { manifest: withImages({ neutral: 'neutral.png' }), files: { 'neutral.png': PNG } }));
    assert.match(persona.manifest.images.neutral, /^persona\/neutral\.png\?v=/);
  });

  test('every way a persona can be wrong stops it with the reason', (t) => {
    const cases = [
      [{ raw: '{not json' }, /persona\.json is not valid JSON/],
      [{ raw: '[]' }, /must be a JSON object/],
      [{ manifest: { ...MANIFEST, name: '' } }, /name must be/],
      [{ manifest: { ...MANIFEST, name: 'x'.repeat(41) } }, /name must be/],
      [{ manifest: { ...MANIFEST, name: 'Shu\nmabit' } }, /name must be/],
      [{ manifest: { ...MANIFEST, avatar: undefined } }, /avatar must be a file name/],
      [{ manifest: { ...MANIFEST, images: undefined } }, /images must be an object/],
      [{ manifest: withImages({ working: undefined }) }, /images\.working is missing/],
      // A typo would otherwise leave a state on its fallback without a word.
      [{ manifest: withImages({ laughng: 'happy.png' }) }, /images\.laughng is not a state/],
      [{ manifest: withImages({ happy: '../happy.png' }) }, /images\.happy must be a file name/],
      [{ manifest: withImages({ happy: 'sub/happy.png' }) }, /images\.happy must be a file name/],
      [{ manifest: withImages({ happy: '.happy.png' }) }, /images\.happy must be a file name/],
      [{ manifest: withImages({ happy: '/etc/passwd' }) }, /images\.happy must be a file name/],
      [{ manifest: withImages({ happy: 'happy.svg' }), files: { 'happy.svg': '<svg/>' } }, /must be \.png, \.webp, \.jpg or \.jpeg/],
      [{ manifest: withImages({ happy: 'missing.png' }) }, /missing\.png is not in/],
      // A file whose bytes are not of its type (an HTML page named .png).
      [{ files: { 'happy.png': '<html>' } }, /happy\.png does not hold image\/png data/],
      [{ files: { 'laughing.webp': PNG } }, /laughing\.webp does not hold image\/webp data/],
      [{ files: { 'happy.png': Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]) } }, /over the 1048576-byte limit/],
      [{ raw: JSON.stringify({ ...MANIFEST, pad: 'x'.repeat(17 * 1024) }) }, /persona\.json is \d+ bytes, over the 16384-byte limit/],
    ];
    for (const [opts, reason] of cases) {
      assert.throws(() => loadPersona(personaDir(t, opts)), (err) => err.code === 'PERSONA_INVALID' && reason.test(err.message), String(reason));
    }
  });

  test('a symlinked image is refused, so the manifest cannot reach outside the directory', (t) => {
    const dir = personaDir(t, { files: { 'happy.png': null } });
    const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'talk-outside-')), 'secret.png');
    t.after(() => fs.rmSync(path.dirname(outside), { recursive: true, force: true }));
    fs.writeFileSync(outside, PNG);
    fs.symlinkSync(outside, path.join(dir, 'happy.png'));
    assert.throws(() => loadPersona(dir), /happy\.png must be a regular file, not a symlink/);
  });

  test('a FIFO or a directory under an image name is refused at once, without blocking', (t) => {
    const fifoDir = personaDir(t, { files: { 'happy.png': null } });
    require('node:child_process').execFileSync('mkfifo', [path.join(fifoDir, 'happy.png')]);
    // Opening a FIFO for reading would wait for a writer forever.
    assert.throws(() => loadPersona(fifoDir), /happy\.png must be a regular file/);
    const dirDir = personaDir(t, { files: { 'happy.png': null } });
    fs.mkdirSync(path.join(dirDir, 'happy.png'));
    assert.throws(() => loadPersona(dirDir), /happy\.png must be a regular file/);
  });

  test('the directory must be absolute and exist', (t) => {
    assert.throws(() => loadPersona('relative/persona'), /must be an absolute path/);
    assert.throws(() => loadPersona(path.join(os.tmpdir(), 'no-such-persona-dir-xyz')), /does not exist/);
    const dir = personaDir(t);
    assert.throws(() => loadPersona(path.join(dir, 'happy.png')), /is not a directory/);
  });
});

describe('persona serving', () => {
  function staticDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-static-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Talk</title>');
    return dir;
  }

  async function serve(t, persona) {
    const { server } = createTalkServer({
      staticDir: staticDir(t),
      daemon: { validateCall: async () => ({ callId: 'c', chatLabel: 'x' }) },
      minter: { mint: async () => 'tok' },
      persona,
      logger: { log() {}, error() {} },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
  }

  test('the manifest revalidates, the images are cached for a year with their real type', async (t) => {
    const base = await serve(t, loadPersona(personaDir(t)));
    const manifest = await fetch(`${base}/persona/persona.json`);
    assert.equal(manifest.status, 200);
    assert.equal(manifest.headers.get('cache-control'), 'no-cache');
    assert.match(manifest.headers.get('content-type'), /^application\/json/);
    const body = await manifest.json();
    assert.equal(body.name, 'Shumabit');
    for (const [url, type, bytes] of [[body.images.happy, 'image/png', PNG], [body.images.laughing, 'image/webp', WEBP], [body.images.shocked, 'image/jpeg', JPEG]]) {
      const res = await fetch(`${base}/${url}`);
      assert.equal(res.status, 200, url);
      assert.equal(res.headers.get('content-type'), type);
      assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
    }
  });

  test('an image is served only under its current version, so no cache keeps new content under an old key', async (t) => {
    const persona = loadPersona(personaDir(t));
    const base = await serve(t, persona);
    const [file, version] = persona.manifest.images.happy.split('?v=');
    assert.equal((await fetch(`${base}/${file}?v=${version}`)).status, 200);
    for (const query of ['', '?v=', '?v=000000000000', `?v=${version}&v=000000000000`, `?x=${version}`]) {
      const res = await fetch(`${base}/${file}${query}`);
      assert.equal(res.status, 404, query || '(no query)');
      assert.notEqual(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    }
    // The manifest itself revalidates and needs no version.
    assert.equal((await fetch(`${base}/persona/persona.json`)).status, 200);
  });

  test('only the files the manifest names are served: no other file, no traversal', async (t) => {
    const base = await serve(t, loadPersona(personaDir(t)));
    for (const p of [
      '/persona/notes.png', // in the directory, not in the manifest
      '/persona/', '/persona', '/persona/..%2fpersona.json', '/persona/%2e%2e%2fhappy.png',
      '/persona/happy.png/', '/persona//happy.png', '/persona/HAPPY.PNG', '/persona/happy.png%00',
    ]) {
      const res = await fetch(`${base}${p}`);
      assert.equal(res.status, 404, p);
    }
    const post = await fetch(`${base}/persona/happy.png`, { method: 'POST' });
    assert.equal(post.status, 405);
  });

  test('without a persona there is no manifest: the page keeps the orb', async (t) => {
    const base = await serve(t, null);
    assert.equal((await fetch(`${base}/persona/persona.json`)).status, 404);
  });
});
