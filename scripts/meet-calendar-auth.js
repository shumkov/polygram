#!/usr/bin/env node
/**
 * One-time consent for the Meet bot's calendar reader
 * (lib/talk/meet/calendar.js): signs in as the bot's Google account
 * (shumabit@umi.store) and stores a refresh token for read-only calendar
 * access.
 *
 *   node scripts/meet-calendar-auth.js --client-file client.json --out google-calendar.json [--force]
 *
 * client.json is a Desktop OAuth client of the umi.store organization (the
 * JSON Google Cloud Console downloads, or { client_id, client_secret }); its
 * project needs the Google Calendar API on and an Internal consent screen,
 * so the token does not expire after seven days. Run it on a computer with
 * a browser: it listens on a loopback port for Google's redirect (PKCE),
 * prints the consent URL, and writes { client_id, client_secret,
 * refresh_token } to --out, owner-only. Copy that file to the VPS
 * (~/.config/polygram/google-calendar.json, mode 0600) and set
 * POLYGRAM_TALK_MEET_CALENDAR_FILE.
 */

'use strict';

const fs = require('fs');
const http = require('http');
const crypto = require('crypto');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly';
const LOGIN_HINT = 'shumabit@umi.store';
const WAIT_MS = 10 * 60_000;

/** The consent URL: read-only calendar, offline (a refresh token), PKCE. */
function buildAuthUrl({ clientId, redirectUri, challenge, state, loginHint = LOGIN_HINT }) {
  const url = new URL(AUTH_URL);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', SCOPE);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);
  url.searchParams.set('login_hint', loginHint);
  return url.toString();
}

function readClient(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const c = raw.installed || raw.web || raw;
  if (typeof c.client_id !== 'string' || typeof c.client_secret !== 'string') throw new Error('the client file has no client_id and client_secret');
  return { clientId: c.client_id, clientSecret: c.client_secret };
}

async function main(argv) {
  const args = { force: false };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--client-file') args.clientFile = argv[(i += 1)];
    else if (argv[i] === '--out') args.out = argv[(i += 1)];
    else if (argv[i] === '--force') args.force = true;
    else throw new Error(`unknown flag ${argv[i]}`);
  }
  if (!args.clientFile || !args.out) throw new Error('usage: --client-file client.json --out google-calendar.json [--force]');
  if (fs.existsSync(args.out) && !args.force) throw new Error(`${args.out} exists; pass --force to replace it`);
  const { clientId, clientSecret } = readClient(args.clientFile);
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('base64url');

  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const redirectUri = `http://127.0.0.1:${server.address().port}`;
  process.stdout.write(`Open this URL in a browser, sign in as ${LOGIN_HINT} and allow read-only calendar access:\n\n${buildAuthUrl({ clientId, redirectUri, challenge, state })}\n\n`);
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { server.close(); reject(new Error('timed out waiting for consent')); }, WAIT_MS);
    timer.unref();
    server.on('request', (req, res) => {
      const url = new URL(req.url, redirectUri);
      if (url.searchParams.get('state') !== state) { res.writeHead(400).end('Wrong state.'); return; }
      const got = url.searchParams.get('code');
      res.writeHead(got ? 200 : 400, { 'content-type': 'text/plain; charset=utf-8' })
        .end(got ? 'Done: you can close this tab.' : 'Refused.');
      clearTimeout(timer);
      server.close();
      if (got) resolve(got); else reject(new Error(`consent refused: ${url.searchParams.get('error') || 'no code'}`));
    });
  });

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirectUri }).toString(),
    redirect: 'error',
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || typeof body.refresh_token !== 'string') throw new Error(`no refresh token (HTTP ${res.status}${body.error ? ` ${body.error}` : ''})`);
  fs.writeFileSync(args.out, `${JSON.stringify({ client_id: clientId, client_secret: clientSecret, refresh_token: body.refresh_token })}\n`, { mode: 0o600 });
  fs.chmodSync(args.out, 0o600);
  process.stdout.write(`Saved ${args.out} (mode 0600). Copy it to the VPS as ~/.config/polygram/google-calendar.json.\n`);
}

if (require.main === module) {
  main(process.argv).catch((err) => { process.stderr.write(`meet calendar auth: ${err.message}\n`); process.exit(1); });
}

module.exports = { buildAuthUrl, readClient, SCOPE };
