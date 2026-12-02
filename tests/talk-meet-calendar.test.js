'use strict';

// The calendar reader: the bot account's own Google calendar, read-only.
// An event with a Meet link that is about to start (and that the bot has
// not declined, and is not cancelled or all-day) is asked for once, with its
// organizer, so the daemon can decide whose meeting it is. The token goes
// only to Google, in the Authorization header.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { createCalendarReader, meetLinkOf } = require('../lib/talk/meet/calendar');

const NOW = Date.UTC(2026, 11, 3, 9, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const CREDS = JSON.stringify({ client_id: 'cid.apps.googleusercontent.com', client_secret: 'csecret', refresh_token: '1//refresh' });

function event(overrides = {}) {
  return {
    id: 'evt1', status: 'confirmed', start: { dateTime: iso(NOW + 30_000) },
    hangoutLink: 'https://meet.google.com/abc-defg-hij', organizer: { email: 'ivan@umi.store' }, creator: { email: 'ivan@umi.store' },
    iCalUID: 'evt1@google.com',
    attendees: [{ email: 'shumabit@umi.store', self: true, responseStatus: 'needsAction' }],
    ...overrides,
  };
}

function reader({ items = [event()], tokenStatus = 200 } = {}) {
  const requests = [];
  const asked = [];
  const r = createCalendarReader({
    file: '/keys/google-calendar.json',
    readFile: () => CREDS,
    daemon: { meetRequest: async (input) => { asked.push(input); return { requestId: 'r', duplicate: false }; } },
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init });
      if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'ya29.token', expires_in: 3600 }), { status: tokenStatus });
      }
      return new Response(JSON.stringify({ items }), { status: 200 });
    },
    now: () => NOW,
    logger: { log() {}, error() {} },
  });
  return { r, requests, asked };
}

describe('calendar reader', () => {
  test('an event about to start is asked for once, with its organizer and a stable key', async () => {
    const { r, requests, asked } = reader();
    await r.tick();
    await r.tick();
    assert.deepEqual(asked, [{ eventKey: `evt1@${iso(NOW + 30_000)}`, link: 'https://meet.google.com/abc-defg-hij', organizerEmail: 'ivan@umi.store', verified: true }]);
    const tokenCalls = requests.filter((q) => q.url.startsWith('https://oauth2.googleapis.com/token'));
    assert.equal(tokenCalls.length, 1, 'the access token is reused until it expires');
    const list = requests.find((q) => q.url.startsWith('https://www.googleapis.com/calendar/v3/calendars/primary/events'));
    assert.equal(list.init.headers.Authorization, 'Bearer ya29.token');
    assert.equal(list.init.redirect, 'error');
    assert.ok(!list.url.includes('ya29'), 'never in the URL');
    const params = new URL(list.url).searchParams;
    assert.equal(params.get('singleEvents'), 'true');
  });

  test('declined, cancelled, all-day, far-off or link-less events are not asked for', async () => {
    const { r, asked } = reader({ items: [
      event({ id: 'declined', attendees: [{ self: true, responseStatus: 'declined' }] }),
      event({ id: 'cancelled', status: 'cancelled' }),
      event({ id: 'allday', start: { date: '2026-12-03' } }),
      event({ id: 'later', start: { dateTime: iso(NOW + 30 * 60_000) } }),
      event({ id: 'zoom', hangoutLink: undefined, conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'https://zoom.us/j/1' }] } }),
    ] });
    await r.tick();
    assert.deepEqual(asked, []);
  });

  test('a Meet link in the conference data counts; a link of any other shape does not', () => {
    assert.equal(meetLinkOf({ conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-hij' }] } }), 'https://meet.google.com/abc-defg-hij');
    assert.equal(meetLinkOf({ hangoutLink: 'https://meet.google.com/abc-defg-hij?pli=1' }), 'https://meet.google.com/abc-defg-hij');
    assert.equal(meetLinkOf({ hangoutLink: 'https://evil.example/abc-defg-hij' }), null);
  });

  test('an organizer is trusted only for an event made in Google Calendar by that account', () => {
    const { organizerVerified } = require('../lib/talk/meet/calendar');
    assert.equal(organizerVerified(event()), true);
    assert.equal(organizerVerified(event({ iCalUID: 'abc@outlook.com' })), false, 'an imported invite names any organizer');
    assert.equal(organizerVerified(event({ creator: { email: 'partner@example.com' } })), false);
    assert.equal(organizerVerified(event({ creator: undefined })), false);
  });

  test('a token refusal is logged and asks for nothing', async () => {
    const { r, asked } = reader({ tokenStatus: 400 });
    await r.tick();
    assert.deepEqual(asked, []);
  });
});

describe('calendar consent helper', () => {
  const { buildAuthUrl, SCOPE } = require('../scripts/meet-calendar-auth');
  test('asks only for read-only calendar access, offline, with PKCE, for the bot\'s account', () => {
    const url = new URL(buildAuthUrl({ clientId: 'cid', redirectUri: 'http://127.0.0.1:5555', challenge: 'chal', state: 'st' }));
    assert.equal(url.origin, 'https://accounts.google.com');
    assert.equal(url.searchParams.get('scope'), SCOPE);
    assert.equal(SCOPE, 'https://www.googleapis.com/auth/calendar.events.readonly');
    assert.equal(url.searchParams.get('access_type'), 'offline');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('login_hint'), 'shumabit@umi.store');
    assert.equal(url.searchParams.get('client_secret'), null);
  });
});
