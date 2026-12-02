'use strict';

// The talk service's meet ops over the real IPC server and handler set:
// poll, claim (the callId arrives once and is checked), the Recall bot, a
// mode switched in the meeting, and a calendar request. Anything of the
// wrong shape from the daemon is dropped or refused.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ipcServer = require('../lib/ipc/server');
const { createIpcHandlers } = require('../lib/ipc/handlers');
const { createDaemonClient } = require('../lib/talk/daemon-client');

const BOT = 'meetbot';
const silent = { log: () => {}, error: () => {} };
const CALL_ID = 'AbCdEfGhIjKlMnOpQrStUv';
const REQ = 'req_abcdefghijklmnop';
const BOT_ID = '3f6c1c4e-8a52-4f53-9a1e-2b7d3c9e0a11';

async function setup(t, meet) {
  const root = path.join(__dirname, '..', `.m${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(root, { mode: 0o700 });
  const options = { cwd: root, env: {} };
  ipcServer.ensureRuntimeDirectory(options);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const server = await ipcServer.start({
    path: ipcServer.socketPathFor(BOT, options),
    secret: ipcServer.writeSecret(BOT, options),
    handlers: createIpcHandlers({ botName: BOT, voiceCalls: { meet } }),
    logger: silent,
  });
  t.after(() => server.close());
  return createDaemonClient({ botName: BOT, ipcOptions: options });
}

describe('talk daemon client: meet ops', () => {
  test('poll keeps only well-formed requests, modes and stops', async (t) => {
    const client = await setup(t, { poll: () => ({
      requests: [{ requestId: REQ, link: 'https://meet.google.com/abc-defg-hij' }, { requestId: 'x', link: 'https://evil' }],
      active: [{ requestId: REQ, mode: 'talk' }, { requestId: REQ, mode: 'loud' }],
      stops: [{ requestId: REQ, botId: BOT_ID }, { requestId: REQ, botId: '../x' }],
    }) });
    assert.deepEqual(await client.meetPoll(), {
      requests: [{ requestId: REQ, link: 'https://meet.google.com/abc-defg-hij' }],
      active: [{ requestId: REQ, mode: 'talk' }],
      stops: [{ requestId: REQ, botId: BOT_ID }, { requestId: REQ, botId: null }],
    });
  });

  test('claim returns the meeting, its callId checked; a refusal keeps its code', async (t) => {
    let claimed = false;
    const client = await setup(t, { claim: ({ requestId }) => {
      if (claimed) throw Object.assign(new Error('taken'), { code: 'MEET_CLAIMED' });
      claimed = true;
      return {
        callId: CALL_ID, link: 'https://meet.google.com/abc-defg-hij', mode: 'chat', modeLocked: false, tasksAllowed: true,
        chatLabel: 'Ivan DM', callerName: 'Ivan', place: { kind: 'private', label: 'Ivan DM', role: null },
        context: '[2026-12-02 09:00 UTC] Ivan (caller): hi',
        maxDurationS: 3600, silenceEndS: 600, engine: 'openai', openai: { voice: 'cinder', idleTimeoutS: 30 }, requestId,
      };
    } });
    const meeting = await client.meetClaim({ requestId: REQ });
    assert.equal(meeting.context, '[2026-12-02 09:00 UTC] Ivan (caller): hi', 'the home place\'s text, as a call\'s');
    assert.equal(meeting.callId, CALL_ID);
    assert.equal(meeting.link, 'https://meet.google.com/abc-defg-hij');
    assert.equal(meeting.mode, 'chat');
    assert.equal(meeting.tasksAllowed, true);
    assert.equal(meeting.modeLocked, false);
    assert.deepEqual(meeting.openai, { voice: 'cinder', idleTimeoutS: 30 });
    await assert.rejects(client.meetClaim({ requestId: REQ }), { code: 'MEET_CLAIMED' });
  });

  test('a claim without GPT-Live settings or with a bad link is a bad response', async (t) => {
    const client = await setup(t, { claim: () => ({ callId: CALL_ID, link: 'https://zoom.us/j/1', mode: 'chat', engine: 'openai', openai: { voice: 'cinder', idleTimeoutS: 30 } }) });
    await assert.rejects(client.meetClaim({ requestId: REQ }), { code: 'DAEMON_BAD_RESPONSE' });
  });

  test('update, mode and calendar requests pass through', async (t) => {
    const seen = [];
    const client = await setup(t, {
      update: (input) => { seen.push(['update', input]); return { recorded: true }; },
      setMode: (input) => { seen.push(['mode', input]); return { stored: true }; },
      requestFromCalendar: (input) => { seen.push(['request', input]); return { requestId: REQ, duplicate: false, starter: true }; },
    });
    assert.deepEqual(await client.meetUpdate({ callId: CALL_ID, botId: BOT_ID }), { recorded: true });
    assert.deepEqual(await client.meetMode({ callId: CALL_ID, mode: 'listen' }), { stored: true });
    assert.deepEqual(await client.meetRequest({ eventKey: 'e1', link: 'https://meet.google.com/abc-defg-hij', organizerEmail: 'ivan@umi.store' }), { requestId: REQ, duplicate: false });
    assert.deepEqual(seen.map(([k]) => k), ['update', 'mode', 'request']);
  });
});
