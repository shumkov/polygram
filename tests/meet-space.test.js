'use strict';

// Creating a Google Meet for `/meet` with no link (lib/voice-call/meet-space.js).
// What must hold: the space is created as the bot's Workspace user through
// the domain-wide-delegated service account, with only the Meet scope that
// creates spaces; its access type is TRUSTED (umi.store members join
// directly, everyone else knocks, the bot included); the key file is read
// only when it is the daemon's own private regular file; no key material or
// token ever appears in an error.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createMeetSpaces } = require('../lib/voice-call/meet-space');

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const SA_EMAIL = 'bot@example-project.iam.gserviceaccount.com';
const TOKEN_URI = 'https://oauth2.example.test/token';
const USER = 'shumabit@umi.store';
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

function keyFile(t, { mode = 0o600, body = null, link = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-space-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sa.json');
  fs.writeFileSync(file, body ?? JSON.stringify({
    type: 'service_account', client_email: SA_EMAIL, private_key: PRIVATE_PEM, token_uri: TOKEN_URI, private_key_id: 'kid1',
  }), { mode });
  fs.chmodSync(file, mode);
  if (!link) return file;
  const linked = path.join(dir, 'linked.json');
  fs.symlinkSync(file, linked);
  return linked;
}

function fakeGoogle({ token = null, space = null } = {}) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    requests.push({ url: u, init });
    if (u === TOKEN_URI) {
      if (token) return token();
      return new Response(JSON.stringify({ access_token: 'ya29.secret-token', expires_in: 3599, token_type: 'Bearer' }), { status: 200 });
    }
    if (u === 'https://meet.googleapis.com/v2/spaces') {
      if (space) return space();
      return new Response(JSON.stringify({
        name: 'spaces/jQCFfuBOdN5z', meetingUri: 'https://meet.google.com/abc-mnop-xyz', meetingCode: 'abc-mnop-xyz',
        config: { accessType: 'TRUSTED', entryPointAccess: 'ALL' },
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  return { requests, fetchImpl };
}

const b64json = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

describe('creating a Google Meet as the bot\'s user', () => {
  test('a JWT for the user with only the create scope, exchanged for a token; the space is TRUSTED and its link returned', async (t) => {
    const google = fakeGoogle();
    const spaces = createMeetSpaces({ keyFile: keyFile(t), user: USER, fetchImpl: google.fetchImpl, now: () => NOW });
    const space = await spaces.create();
    assert.deepEqual(space, { link: 'https://meet.google.com/abc-mnop-xyz', code: 'abc-mnop-xyz' });

    const [tokenReq, spaceReq] = google.requests;
    assert.equal(tokenReq.init.method, 'POST');
    const form = new URLSearchParams(tokenReq.init.body);
    assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [header, claims, signature] = form.get('assertion').split('.');
    assert.deepEqual(b64json(header), { alg: 'RS256', typ: 'JWT', kid: 'kid1' });
    assert.deepEqual(b64json(claims), {
      iss: SA_EMAIL, sub: USER, scope: 'https://www.googleapis.com/auth/meetings.space.created',
      aud: TOKEN_URI, iat: NOW / 1000, exp: NOW / 1000 + 3600,
    });
    assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url')), 'signed with the key');

    assert.equal(spaceReq.init.method, 'POST');
    assert.equal(spaceReq.init.headers.authorization, 'Bearer ya29.secret-token');
    assert.deepEqual(JSON.parse(spaceReq.init.body), { config: { accessType: 'TRUSTED', entryPointAccess: 'ALL' } });
  });

  test('the token is reused until shortly before it expires', async (t) => {
    let clock = NOW;
    const google = fakeGoogle();
    const spaces = createMeetSpaces({ keyFile: keyFile(t), user: USER, fetchImpl: google.fetchImpl, now: () => clock });
    await spaces.create();
    clock += 30 * 60_000;
    await spaces.create();
    assert.equal(google.requests.filter((r) => r.url === TOKEN_URI).length, 1);
    clock += 29 * 60_000;
    await spaces.create();
    assert.equal(google.requests.filter((r) => r.url === TOKEN_URI).length, 2, 'renewed within a minute of expiry');
  });

  test('the key file must be the daemon\'s own private regular file, not a link', async (t) => {
    const google = fakeGoogle();
    for (const [file, code] of [
      [keyFile(t, { link: true }), 'MEET_SPACE_NOT_CONFIGURED'],
      [keyFile(t, { mode: 0o640 }), 'MEET_SPACE_NOT_CONFIGURED'],
      [keyFile(t, { body: '{"client_email":"x"}' }), 'MEET_SPACE_NOT_CONFIGURED'],
      ['relative/key.json', 'MEET_SPACE_NOT_CONFIGURED'],
    ]) {
      const spaces = createMeetSpaces({ keyFile: file, user: USER, fetchImpl: google.fetchImpl, now: () => NOW });
      await assert.rejects(spaces.create(), (err) => err.code === code, file);
    }
    assert.equal(google.requests.length, 0, 'nothing reaches Google');
  });

  test('Google\'s refusals keep their reason and never the key or the token', async (t) => {
    const refusedToken = fakeGoogle({ token: () => new Response(JSON.stringify({ error: 'unauthorized_client', error_description: 'Client is unauthorized' }), { status: 401 }) });
    const a = createMeetSpaces({ keyFile: keyFile(t), user: USER, fetchImpl: refusedToken.fetchImpl, now: () => NOW });
    await assert.rejects(a.create(), (err) => err.code === 'MEET_SPACE_REFUSED' && /unauthorized_client/.test(err.message) && !/BEGIN|ya29/.test(err.message));

    const refusedSpace = fakeGoogle({ space: () => new Response(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Meet REST API has not been used' } }), { status: 403 }) });
    const b = createMeetSpaces({ keyFile: keyFile(t), user: USER, fetchImpl: refusedSpace.fetchImpl, now: () => NOW });
    await assert.rejects(b.create(), (err) => err.code === 'MEET_SPACE_REFUSED' && /PERMISSION_DENIED/.test(err.message) && !/ya29/.test(err.message));

    const oddLink = fakeGoogle({ space: () => new Response(JSON.stringify({ name: 'spaces/x', meetingUri: 'https://evil.example/abc-mnop-xyz' }), { status: 200 }) });
    const c = createMeetSpaces({ keyFile: keyFile(t), user: USER, fetchImpl: oddLink.fetchImpl, now: () => NOW });
    await assert.rejects(c.create(), (err) => err.code === 'MEET_SPACE_BAD_RESPONSE');
  });
});
