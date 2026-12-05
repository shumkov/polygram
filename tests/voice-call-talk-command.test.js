'use strict';

// /talk is the way into a live voice call. Where voiceCall is off it must not
// exist (the text reaches the agent as before); where it is on, whoever sent
// it gets a link of their own, which opens a call for exactly the chat or
// topic /talk was typed in.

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
      [FORUM]: { name: 'Shumabit@HOME', pm: 'cli', isolateTopics: true, topics: { 24: { name: 'Music', voiceCall: true }, 25: 'Off' } },
      '77': { name: 'SDK chat', voiceCall: true },
      '88': { name: 'Plain chat', pm: 'cli' },
    },
  };
  const voiceCalls = withService ? createVoiceCallService({
    config, db: { listVoiceCallsSince: () => [] }, getSessionKey,
    resolveBackend: ({ chatId, threadId }) => resolvePromptBackend({ config, chatId, threadId }),
    getBotUsername: () => 'shumobot',
  }) : null;
  const dispatch = createSlashCommands({
    config, db: {}, dbWrite: () => {}, pm: {}, pairings: {}, botName: 'b',
    logEvent: () => {}, logger: { log: () => {}, error: () => {} }, voiceCalls,
  });
  const replies = [];
  const run = (text, { chatId = DM, threadIdStr = null, userId = OPERATOR, user = 'Ivan', senderChat = false, isBot = false, msgId = 1 } = {}) => dispatch({
    text, msgId, sessionKey: chatId, chatId, threadIdStr, chatConfig: config.chats[chatId] || {},
    cmdUser: user, cmdUserId: userId, cmdSenderChat: senderChat, cmdIsBot: isBot, label: 'L',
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
    assert.equal(h.replies[0].text, 'Voice call with Ivan DM. The link works for 10 minutes. A role you ask in the call answers in its own topic. Call time left: 120 min.');
    const url = new URL(buttonUrl(h.replies[0]));
    assert.equal(`${url.origin}${url.pathname}`, 'https://t.me/shumobot/talk');
    const target = verifyStartToken(url.searchParams.get('startapp'), { key: loadOrCreateKey(h.keyFile) });
    assert.equal(target.chatId, DM);
    assert.equal(target.threadId, null);
  });

  test('in a group topic with voiceCall on, any member gets a link that only they can use', async (t) => {
    const h = harness(t);
    assert.equal(await h.run('/talk', { chatId: FORUM, threadIdStr: '24', userId: 43 }), true);
    const target = verifyStartToken(new URL(buttonUrl(h.replies[0])).searchParams.get('startapp'), { key: loadOrCreateKey(h.keyFile) });
    assert.deepEqual([target.chatId, target.threadId, target.userId], [FORUM, '24', '43']);
  });

  // Ivan, 2026-12-02: the call screen's chat button links the /talk
  // message (a forum's General has no topic to link).
  test('the link carries the /talk message, for the call screen\'s chat button', async (t) => {
    const h = harness(t);
    await h.run('/talk', { chatId: FORUM, threadIdStr: '24', userId: 43, msgId: 812 });
    const target = verifyStartToken(new URL(buttonUrl(h.replies[0])).searchParams.get('startapp'), { key: loadOrCreateKey(h.keyFile) });
    assert.equal(target.messageId, '812');
  });

  test('in a group the link message says whom it is for and where answers go', async (t) => {
    const h = harness(t);
    await h.run('/talk', { chatId: FORUM, threadIdStr: '24', userId: 43, user: 'Dina' });
    assert.equal(h.replies[0].text, 'Voice call with Shumabit@HOME · Music for Dina. The link works for 10 minutes, only for Dina.'
      + ' Answers to what you ask are posted here, and the agent here keeps the call\'s transcript. A role you ask in the call answers in its own topic.'
      + ' Call time left: 120 min.');
  });

  // Telegram groups reach the bot as "/talk@<bot>" when the command menu or
  // requireMention adds the suffix.
  test('/talk@<this bot> is /talk; a suffix naming another bot is not', async (t) => {
    const h = harness(t);
    assert.equal(await h.run('/talk@shumobot', { chatId: FORUM, threadIdStr: '24', userId: 43 }), true);
    assert.ok(buttonUrl(h.replies[0]));
    assert.equal(await h.run('/talk@otherbot', { chatId: FORUM, threadIdStr: '24', userId: 43 }), false);
  });

  test('an anonymous admin or a channel posting in the group is told to use their own account; a bot gets nothing', async (t) => {
    const h = harness(t);
    assert.equal(await h.run('/talk', { chatId: FORUM, threadIdStr: '24', userId: 1087968824, senderChat: true, isBot: true }), true);
    assert.deepEqual(h.replies.map((r) => [r.text, r.meta]), [['Calls need your own account: send /talk without staying anonymous.', undefined]]);
    assert.equal(await h.run('/talk', { chatId: FORUM, threadIdStr: '24', userId: 5, isBot: true }), true);
    assert.equal(h.replies.length, 1);
  });

  // The command menu is per chat: members see /talk in every topic of a
  // forum where some topic takes calls, so a topic without them says so
  // instead of handing the role a bare /talk.
  test('in a forum with calls in some topics, /talk in another topic says calls are not on there', async (t) => {
    const h = harness(t);
    assert.equal(await h.run('/talk', { chatId: FORUM, threadIdStr: '25', userId: 43 }), true);
    assert.deepEqual(h.replies.map((r) => [r.text, r.meta]), [['Voice calls are not enabled in this topic.', undefined]]);
  });

  test('a voiceCall chat that cannot take calls says why', async (t) => {
    const h = harness(t);
    assert.equal(await h.run('/talk', { chatId: '77' }), true);
    assert.match(h.replies[0].text, /^Voice calls are unavailable here: External jobs require the Claude CLI or Codex or AGY backend/);
    assert.equal(h.replies[0].meta, undefined);
  });

  test('where voiceCall is off, /talk is not a command: the agent gets the text', async (t) => {
    const h = harness(t);
    assert.equal(await h.run('/talk', { chatId: '88' }), false);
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

  test('/talk works without allowConfigCommands', async (t) => {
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
