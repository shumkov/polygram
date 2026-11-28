'use strict';

// /talk is the operator's way into a live voice call. Where voiceCall is off
// it must not exist (the text reaches the agent as before); where it is on,
// only the operator gets a link, and the link opens a call for exactly the
// chat or topic /talk was typed in.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSlashCommands } = require('../lib/handlers/slash-commands');
const { createVoiceCallService } = require('../lib/voice-call/service');
const { verifyStartToken, loadOrCreateKey } = require('../lib/voice-call/start-token');
const { resolvePromptBackend } = require('../lib/prompt');
const { getSessionKey } = require('../lib/session-key');

const OPERATOR = 42;
const DM = '42';
const FORUM = '-1003369922517';

function harness(t, { voiceCalls: withService = true, botOverrides = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-call-talk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'voice-call.key');
  const config = {
    bot: {
      token: '1:t', operatorUserId: OPERATOR, externalJobs: { enabled: true },
      voiceCallApp: { appName: 'talk', tokenKeyFile: keyFile }, ...botOverrides,
    },
    chats: {
      [DM]: { name: 'Ivan DM', pm: 'cli', voiceCall: true },
      [FORUM]: { name: 'Shumabit@HOME', pm: 'cli', isolateTopics: true, topics: { 24: { name: 'Music', voiceCall: true } } },
      '77': { name: 'SDK chat', voiceCall: true },
      '88': { name: 'Plain chat', pm: 'cli' },
    },
  };
  const voiceCalls = withService ? createVoiceCallService({
    config, db: {}, getSessionKey,
    resolveBackend: ({ chatId, threadId }) => resolvePromptBackend({ config, chatId, threadId }),
    getBotUsername: () => 'shumobot',
  }) : null;
  const dispatch = createSlashCommands({
    config, db: {}, dbWrite: () => {}, pm: {}, pairings: {}, botName: 'b',
    logEvent: () => {}, logger: { log: () => {}, error: () => {} }, voiceCalls,
  });
  const replies = [];
  const run = (text, { chatId = DM, threadIdStr = null, userId = OPERATOR } = {}) => dispatch({
    text, msgId: 1, sessionKey: chatId, chatId, threadIdStr, chatConfig: config.chats[chatId] || {},
    cmdUser: 'Ivan', cmdUserId: userId, label: 'L',
    sendReply: (replyText, meta) => { replies.push({ text: replyText, meta }); },
  });
  return { run, replies, keyFile };
}

const buttonUrl = (reply) => reply.meta.params.reply_markup.inline_keyboard[0][0].url;

describe('/talk', () => {
  test('the operator gets a Start call button with the Mini App link for this chat', async (t) => {
    const h = harness(t);
    assert.equal(await h.run('/talk'), true);
    assert.equal(h.replies.length, 1);
    assert.equal(h.replies[0].text, 'Voice call with Ivan DM. The link works for 10 minutes.');
    const url = new URL(buttonUrl(h.replies[0]));
    assert.equal(`${url.origin}${url.pathname}`, 'https://t.me/shumobot/talk');
    const target = verifyStartToken(url.searchParams.get('startapp'), { key: loadOrCreateKey(h.keyFile) });
    assert.equal(target.chatId, DM);
    assert.equal(target.threadId, null);
  });

  test('in a topic the link is for that topic', async (t) => {
    const h = harness(t);
    assert.equal(await h.run('/talk', { chatId: FORUM, threadIdStr: '24' }), true);
    const token = new URL(buttonUrl(h.replies[0])).searchParams.get('startapp');
    const target = verifyStartToken(token, { key: loadOrCreateKey(h.keyFile) });
    assert.deepEqual([target.chatId, target.threadId], [FORUM, '24']);
    assert.match(h.replies[0].text, /Shumabit@HOME · Music/);
  });

  test('someone other than the operator is told so and gets no link', async (t) => {
    const h = harness(t);
    assert.equal(await h.run('/talk', { userId: 43 }), true);
    assert.deepEqual(h.replies.map((r) => [r.text, r.meta]), [['Voice calls are only for the bot operator', undefined]]);
  });

  test('a voiceCall chat that cannot take calls says why', async (t) => {
    const h = harness(t);
    assert.equal(await h.run('/talk', { chatId: '77' }), true);
    assert.match(h.replies[0].text, /^Voice calls are unavailable here: External jobs require the Claude CLI or Codex backend/);
    assert.equal(h.replies[0].meta, undefined);
  });

  test('where voiceCall is off, /talk is not a command: the agent gets the text', async (t) => {
    const h = harness(t);
    assert.equal(await h.run('/talk', { chatId: '88' }), false);
    assert.equal(await h.run('/talk', { chatId: FORUM }), false);
    assert.deepEqual(h.replies, []);
  });

  test('without the voice call service /talk is not a command', async (t) => {
    const h = harness(t, { voiceCalls: false });
    assert.equal(await h.run('/talk'), false);
  });

  test('only the bare command is /talk', async (t) => {
    const h = harness(t);
    assert.equal(await h.run('/talk to me'), false);
    assert.equal(await h.run('/talking'), false);
    assert.deepEqual(h.replies, []);
  });

  test('/talk works without allowConfigCommands: it has its own operator gate', async (t) => {
    const h = harness(t, { botOverrides: { allowConfigCommands: false } });
    assert.equal(await h.run('/talk'), true);
    assert.ok(buttonUrl(h.replies[0]).startsWith('https://t.me/shumobot/talk?startapp='));
  });
});

describe('/talk and call_validate wiring in polygram.js', () => {
  const SRC = fs.readFileSync(path.join(__dirname, '..', 'polygram.js'), 'utf8');
  const block = (start) => {
    const i = SRC.indexOf(start);
    assert.ok(i >= 0, `missing: ${start}`);
    return SRC.slice(i, SRC.indexOf('});', i));
  };

  test('the slash-command dispatcher and the IPC op set get the same voice call service', () => {
    assert.match(block('dispatchSlashCommand = createSlashCommands({'), /voiceCalls: voiceCallService,/);
    assert.match(block('handlers: createIpcHandlers({'), /voiceCalls: voiceCallService,/);
    assert.ok(SRC.indexOf('voiceCallService = createVoiceCallService({') < SRC.indexOf('dispatchSlashCommand = createSlashCommands({'));
  });
});
