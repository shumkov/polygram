'use strict';

// The Recall key may only ever travel to https://<region>.recall.ai in the
// Authorization header, and a meeting bot is created so that Recall keeps
// nothing (retention null) and speaks only through our page. These tests
// pin the request shapes against a fake fetch; no request leaves the
// machine.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const {
  createRecallClient, buildBotRequest, verifyRecallRequest, parseRecallEvent, botState,
} = require('../lib/talk/meet/recall');

const KEY = '0123456789abcdef0123456789abcdef01234567';
const BOT_ID = '3f6c1c4e-8a52-4f53-9a1e-2b7d3c9e0a11';

function client({ respond, key = `${KEY}\n`, region = 'ap-northeast-1', sleeps } = {}) {
  const requests = [];
  const c = createRecallClient({
    region,
    keyFile: '/keys/recall.key',
    readFile: (file) => { if (file !== '/keys/recall.key') throw new Error('ENOENT'); return key; },
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init });
      return respond ? respond(url, init, requests.length) : new Response(JSON.stringify({ id: BOT_ID }), { status: 201 });
    },
    sleep: async (ms) => { sleeps?.push(ms); },
  });
  return { c, requests };
}

const BOT_ARGS = {
  meetingUrl: 'https://meet.google.com/abc-defg-hij',
  botName: 'Shumabit (AI)',
  pageUrl: 'https://chat.umi.store/talk/meet/bot/#tok',
  eventsUrl: 'https://chat.umi.store/talk/meet/events/seg',
};

describe('Recall bot request', () => {
  test('keeps nothing at Recall, speaks only through our page, listens for who speaks and the chat', () => {
    const body = buildBotRequest(BOT_ARGS);
    assert.equal(body.meeting_url, BOT_ARGS.meetingUrl);
    assert.equal(body.bot_name, 'Shumabit (AI)');
    assert.equal(body.recording_config.retention, null, 'retention null is Zero Data Retention');
    assert.ok(Object.hasOwn(body.recording_config, 'retention'), 'omitting retention keeps media forever');
    assert.deepEqual(body.output_media, { camera: { kind: 'webpage', config: { url: BOT_ARGS.pageUrl } } });
    assert.deepEqual(body.variant, { google_meet: 'web_4_core' });
    assert.deepEqual(body.recording_config.realtime_endpoints, [{
      type: 'webhook',
      url: BOT_ARGS.eventsUrl,
      events: ['participant_events.join', 'participant_events.leave', 'participant_events.speech_on', 'participant_events.chat_message'],
    }]);
    assert.equal(body.recording_config.transcript, undefined, 'GPT-Live transcribes; no Recall transcription is bought');
    assert.equal(body.automatic_leave.waiting_room_timeout, 600);
    assert.equal(body.automatic_leave.noone_joined_timeout, 600);
    assert.deepEqual(body.automatic_leave.everyone_left_timeout, { timeout: 30 });
    assert.equal(body.automatic_leave.in_call_recording_timeout, 3600);
    assert.equal(body.google_meet, undefined, 'signed out unless a login group is configured');
    assert.equal(body.join_at, undefined);
  });

  test('a login group and a scheduled start only when given; the cost backstop follows the meeting maximum', () => {
    const body = buildBotRequest({
      ...BOT_ARGS, loginGroupId: '8a6f2c1e-3b4d-4e5f-9a7b-1c2d3e4f5a6b', joinAt: '2026-12-03T09:00:00.000Z', maxSeconds: 1800,
    });
    assert.deepEqual(body.google_meet, { google_login_group_id: '8a6f2c1e-3b4d-4e5f-9a7b-1c2d3e4f5a6b' });
    assert.equal(body.join_at, '2026-12-03T09:00:00.000Z');
    assert.equal(body.automatic_leave.in_call_recording_timeout, 1800);
  });

  test('refuses anything that is not a plain Google Meet link or an https page', () => {
    for (const meetingUrl of ['https://meet.google.com/abc-defg-hij?authuser=1', 'http://meet.google.com/abc-defg-hij', 'https://evil.example/abc-defg-hij', 'https://meet.google.com/lookup/x']) {
      assert.throws(() => buildBotRequest({ ...BOT_ARGS, meetingUrl }), { code: 'RECALL_BAD_REQUEST' }, meetingUrl);
    }
    assert.throws(() => buildBotRequest({ ...BOT_ARGS, pageUrl: 'http://chat.umi.store/x' }), { code: 'RECALL_BAD_REQUEST' });
    assert.throws(() => buildBotRequest({ ...BOT_ARGS, loginGroupId: 'not-a-uuid' }), { code: 'RECALL_BAD_REQUEST' });
  });
});

describe('Recall client', () => {
  test('creates a bot at the region host only, key only in the Authorization header, redirects refused', async () => {
    const { c, requests } = client();
    assert.deepEqual(await c.createBot(BOT_ARGS), { botId: BOT_ID });
    const [{ url, init }] = requests;
    assert.equal(url, 'https://ap-northeast-1.recall.ai/api/v1/bot/');
    assert.ok(!url.includes(KEY));
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, `Token ${KEY}`);
    assert.equal(init.redirect, 'error');
    assert.equal(JSON.parse(init.body).bot_name, 'Shumabit (AI)');
  });

  test('never uses the global api host and refuses an unknown region', () => {
    assert.throws(() => client({ region: 'api' }), { code: 'RECALL_BAD_REGION' });
    assert.throws(() => client({ region: 'ap-northeast-1.evil.com/x' }), { code: 'RECALL_BAD_REGION' });
  });

  test('a 507 (no bot capacity yet) is retried every 30 s, at most 10 times', async () => {
    const sleeps = [];
    let calls = 0;
    const { c } = client({ sleeps, respond: () => { calls += 1; return calls < 3 ? new Response('', { status: 507 }) : new Response(JSON.stringify({ id: BOT_ID }), { status: 201 }); } });
    assert.deepEqual(await c.createBot(BOT_ARGS), { botId: BOT_ID });
    assert.deepEqual(sleeps, [30_000, 30_000]);

    const sleeps2 = [];
    const { c: c2 } = client({ sleeps: sleeps2, respond: () => new Response('', { status: 507 }) });
    await assert.rejects(c2.createBot(BOT_ARGS), { code: 'RECALL_NO_CAPACITY' });
    assert.equal(sleeps2.length, 10);
  });

  test('other failures are not retried and carry only a status code', async () => {
    const { c, requests } = client({ respond: () => new Response(JSON.stringify({ detail: `bad key ${KEY}` }), { status: 401 }) });
    const err = await c.createBot(BOT_ARGS).catch((e) => e);
    assert.equal(err.code, 'RECALL_HTTP_401');
    assert.ok(!String(err.message).includes(KEY));
    assert.equal(requests.length, 1);
  });

  test('a missing or malformed key file is refused before any request', async () => {
    const { c, requests } = client({ key: 'short' });
    await assert.rejects(c.createBot(BOT_ARGS), { code: 'RECALL_KEY_UNAVAILABLE' });
    assert.equal(requests.length, 0);
  });

  test('leave, chat and status use the bot id path; chat is cut to Meet\'s 500 characters, plain text', async () => {
    const { c, requests } = client({ respond: (url) => {
      if (String(url).endsWith(`/bot/${BOT_ID}/`)) {
        return new Response(JSON.stringify({ id: BOT_ID, status_changes: [{ code: 'joining_call', sub_code: null }, { code: 'in_waiting_room', sub_code: null }] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    } });
    await c.leave(BOT_ID);
    await c.sendChat(BOT_ID, `line one\nline two ${'x'.repeat(600)}`, { pin: true });
    assert.deepEqual(await c.status(BOT_ID), { state: 'waiting', code: 'in_waiting_room', subCode: null });
    assert.equal(requests[0].url, `https://ap-northeast-1.recall.ai/api/v1/bot/${BOT_ID}/leave_call/`);
    assert.equal(requests[0].init.method, 'POST');
    assert.equal(requests[1].url, `https://ap-northeast-1.recall.ai/api/v1/bot/${BOT_ID}/send_chat_message/`);
    const chat = JSON.parse(requests[1].init.body);
    assert.equal(chat.to, 'everyone');
    assert.equal(chat.pin, true);
    assert.ok(chat.message.length <= 500);
    assert.ok(!chat.message.includes('\n'), 'Meet shows no line breaks from bots');
    assert.equal(requests[2].init.method, 'GET');
    await assert.rejects(c.leave('../../x'), { code: 'RECALL_BAD_REQUEST' });
  });

  test('bot states from Recall\'s status codes', () => {
    assert.deepEqual(botState([{ code: 'joining_call' }]), { state: 'joining', code: 'joining_call', subCode: null });
    assert.deepEqual(botState([{ code: 'in_call_recording' }]), { state: 'in-call', code: 'in_call_recording', subCode: null });
    assert.deepEqual(botState([{ code: 'in_call_not_recording' }]), { state: 'in-call', code: 'in_call_not_recording', subCode: null });
    assert.deepEqual(botState([{ code: 'call_ended', sub_code: 'bot_kicked_from_waiting_room' }]), { state: 'ended', code: 'call_ended', subCode: 'bot_kicked_from_waiting_room' });
    assert.deepEqual(botState([{ code: 'fatal', sub_code: 'meeting_requires_sign_in' }]), { state: 'ended', code: 'fatal', subCode: 'meeting_requires_sign_in' });
    assert.deepEqual(botState([]), { state: 'joining', code: null, subCode: null });
  });
});

describe('Recall request verification', () => {
  const SECRET_BYTES = crypto.randomBytes(24);
  const SECRET = `whsec_${SECRET_BYTES.toString('base64')}`;
  function sign({ id = 'msg_1', ts, body }) {
    const sig = crypto.createHmac('sha256', SECRET_BYTES).update(`${id}.${ts}.${body}`).digest('base64');
    return { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${sig}` };
  }
  const NOW = 1_764_000_000_000;

  test('accepts Recall\'s webhook-* signature over id, timestamp and the raw body', () => {
    const body = '{"event":"participant_events.join"}';
    const headers = sign({ ts: NOW / 1000, body });
    assert.equal(verifyRecallRequest({ secret: SECRET, headers, body, now: () => NOW }), true);
    // Several signatures, one of them valid (secret rotation).
    headers['webhook-signature'] = `v1,AAAA ${headers['webhook-signature']}`;
    assert.equal(verifyRecallRequest({ secret: SECRET, headers, body, now: () => NOW }), true);
  });

  test('refuses a changed body, a stale timestamp, a missing header or a malformed secret', () => {
    const body = '{"event":"participant_events.join"}';
    const headers = sign({ ts: NOW / 1000, body });
    assert.equal(verifyRecallRequest({ secret: SECRET, headers, body: `${body} `, now: () => NOW }), false);
    assert.equal(verifyRecallRequest({ secret: SECRET, headers, body, now: () => NOW + 10 * 60_000 }), false);
    assert.equal(verifyRecallRequest({ secret: SECRET, headers: { ...headers, 'webhook-id': undefined }, body, now: () => NOW }), false);
    assert.equal(verifyRecallRequest({ secret: 'not-a-secret', headers, body, now: () => NOW }), false);
  });
});

describe('Recall events', () => {
  function event(name, inner, botId = BOT_ID) {
    return { event: name, data: { data: inner, bot: { id: botId, metadata: {} } } };
  }
  const participant = { id: 7, name: 'Dina', is_host: false, platform: 'desktop', extra_data: null, email: null };

  test('who speaks, joins, leaves and chats, with the Meet name as a plain label', () => {
    assert.deepEqual(parseRecallEvent(event('participant_events.speech_on', { participant, timestamp: { relative: 12.5 }, data: null })),
      { kind: 'speech', on: true, botId: BOT_ID, participant: { id: 7, name: 'Dina', isHost: false } });
    assert.deepEqual(parseRecallEvent(event('participant_events.join', { participant, data: null })).kind, 'participant');
    assert.deepEqual(parseRecallEvent(event('participant_events.leave', { participant, data: null })),
      { kind: 'participant', action: 'leave', botId: BOT_ID, participant: { id: 7, name: 'Dina', isHost: false } });
    assert.deepEqual(parseRecallEvent(event('participant_events.chat_message', { participant, data: { text: 'Шумабит, сколько денег?', to: 'everyone' } })),
      { kind: 'chat', botId: BOT_ID, participant: { id: 7, name: 'Dina', isHost: false }, text: 'Шумабит, сколько денег?' });
  });

  test('names are cleaned and capped; a nameless participant stays unnamed; junk is dropped', () => {
    const named = parseRecallEvent(event('participant_events.join', { participant: { id: 8, name: `Ivan‮"<b>\n${'x'.repeat(100)}` }, data: null }));
    assert.ok(!/[\n‮]/.test(named.participant.name));
    assert.ok(named.participant.name.length <= 64);
    assert.equal(parseRecallEvent(event('participant_events.join', { participant: { id: 9, name: null }, data: null })).participant.name, null);
    assert.equal(parseRecallEvent({ event: 'participant_events.join', data: {} }), null);
    assert.equal(parseRecallEvent(event('transcript.data', {})), null);
    assert.equal(parseRecallEvent(null), null);
    assert.equal(parseRecallEvent(event('participant_events.chat_message', { participant, data: { text: '' } })), null);
  });
});
