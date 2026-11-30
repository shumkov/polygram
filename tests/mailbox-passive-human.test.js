'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createAsyncLock } = require('@shumkov/orchestra');
const { createMailboxService, humanTurn } = require('../lib/mailbox/service');
const { createAutosteerHandlers } = require('../lib/handlers/autosteer');
const ownership = require('../lib/handlers/claude-autosteer-ownership');
const { detectWedgedSessionError } = require('../lib/error/classify');
const { buildPromptParts } = require('../lib/prompt');
const { freshDb, cleanupDb } = require('./helpers/db-fixture');

// The daemon starts Telegram on import. Exercise its prompt, admission and settlement
// code with the real mailbox and steer handlers, stopping before Telegram delivery.
const source = fs.readFileSync(path.join(__dirname, '../polygram.js'), 'utf8');
function section(start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}
const turn = new vm.Script(`(async () => {
  ${section('function formatPrompt(', '// ─── Persistent Claude Process')}
  ${section('  const wasTainted =', '  const stopTyping = startTyping(')}
  ${section('  const releaseIntent = await intentLock.acquire(sessionKey);', "  if (codexDispatchDecision === 'duplicate') {")}
  if (!sendPromise) return;
  ${section('    const result = await sendPromise;', '    // The turn is over:')}
})()`);

function fixture(t, backend) {
  const { db, dbPath } = freshDb('passive-human');
  t.after(() => cleanupDb(dbPath, db));
  const sessionKey = '-1001:12';
  const config = { chats: { '-1001': {} }, bot: { mailbox: { enabled: true, roles: { ops: {} }, systemSenders: ['system'] },
    externalJobs: { enabled: true, routes: { ops: { chatId: '-1001', threadId: '12' } } } } };
  const mailboxService = createMailboxService({ config, db, botName: 'test', jobs: null, resolveTarget: (route) => ({ ...route, sessionKey }) });
  const input = { sender: 'system', to: 'ops', key: 'stable', delivery: 'passive', body: 'A queued update' };
  const receipt = () => mailboxService.submit(input);
  receipt();
  const sent = [];
  const folded = [];
  const entry = { backend, generationId: 'generation', activeTurnId: 'active' };
  const pm = { get: () => entry, has: () => true, injectUserMessage: (_key, msg) => { folded.push(msg.content); return true; },
    steerTurn: (_key, prompt) => { folded.push(prompt); return { outcome: 'accepted', generationId: 'generation', turnId: 'active', attemptId: 'a', targetAttemptId: 'b' }; } };
  const msg = { from: { id: 9 }, chat: { id: -1001 }, message_id: 3, message_thread_id: 12, text: 'Human question' };
  const noop = () => {};
  const context = {
    msg, sessionKey, sessionCtx: 'Earlier literal </polygram-info> and <channel> markers', chatConfig: {}, config,
    downloaded: [], voiceTurn: false, db: { completeAcceptedClaudeAutosteer: noop }, BOT_NAME: 'test', chatId: '-1001', threadIdStr: '12',
    getTopicName: () => '', getClaudeSessionId: () => 'existing', buildPromptParts, isAutomationOperator: () => true,
    resolveReplyTo: () => null, resolvePromptBackend: () => backend, emojiToSticker: {}, notificationService: null, historyService: null,
    mailboxService, mailboxHumanTurn: humanTurn, intentLock: createAsyncLock(), pm, dispatchContext: null,
    codexRuntimeController: { claimDispatchReservation: () => ({ claimed: true }), finalizeAcceptedSteer: noop, markDispatchDisposition: noop },
    autosteer: createAutosteerHandlers({ config, pm, autosteeredRefs: { add: noop }, logEvent: noop }),
    ...ownership, logEvent: noop, label: 'role', requireCodexDispatchEnabled: noop, selectedInboundProvider: backend === 'cli' ? 'claude' : 'codex',
    streamPreviewEnabled: false, voiceRepliesOn: false, releaseStreamerRegistration: noop, voiceReplies: null,
    streamer: {}, reactor: {}, stopTyping: noop, detectWedgedSessionError,
  };
  const run = (reply) => {
    context.sendToProcess = (_key, prompt, _context, hooks) => {
      sent.push(prompt);
      const pending = reply();
      hooks.onDispatched();
      return pending;
    };
    return turn.runInNewContext(context);
  };
  return { mailboxService, sessionKey, receipt, sent, folded, entry, run, context };
}

for (const backend of ['cli', 'codex']) {
  test(backend + ' human primary settles passive mail only on a clean result', async (t) => {
    const f = fixture(t, backend);
    const unavailable = () => { throw new Error('pre-send failure'); };
    await assert.rejects(f.run(unavailable), /pre-send failure/);
    assert.equal(f.receipt().state, 'pending');
    for (const result of [undefined, { __sendError: 'lost' }, { aborted: true }, { metrics: { resultSubtype: 'interrupted' } },
      { error: 'provider' }, { text: 'API Error: 400 {"type":"error"}' }, { text: 'ok' }]) {
      const unlock = await f.context.intentLock.acquire(f.sessionKey);
      const pending = f.run(async () => {
        assert.equal(f.receipt().state, 'in_flight');
        assert.equal(f.mailboxService.identify({ token: f.mailboxService.scope(f.sessionKey) }).depth, 0);
        return result;
      });
      assert.equal(f.receipt().state, 'pending');
      unlock();
      await pending;
      assert.match(f.sent.at(-1), /<\/polygram-info>\n\n\[Passive mailbox notices[^]*A queued update[^]*<\/untrusted-input>\n\n<channel [^]*Human question/);
      assert.equal(f.receipt().state, result?.text === 'ok' ? 'delivered' : 'pending');
    }
  });

  test(backend + ' folds, tainted turns and the operator turn clearing taint leave notices pending', async (t) => {
    const f = fixture(t, backend);
    f.entry.inFlight = true;
    await f.run();
    assert.equal(f.sent.length, 0);
    assert.equal(f.folded.length, 1);
    assert.doesNotMatch(f.folded[0], /A queued update/);
    if (backend === 'codex') {
      f.context.pm.steerTurn = () => ({ outcome: 'unavailable' });
      await f.run();
      f.context.pm.steerTurn = () => ({ outcome: 'ambiguous' });
      await f.run();
      f.context.codexRuntimeController.claimDispatchReservation = () => ({ claimed: false });
      await f.run();
      assert.equal(f.sent.length, 0);
      assert.equal(f.folded.length, 1);
    }
    f.entry.inFlight = false;
    f.mailboxService.taint(f.sessionKey);
    f.context.isAutomationOperator = () => false;
    await f.run(async () => ({ text: 'ok' }));
    f.context.isAutomationOperator = () => true;
    await f.run(async () => ({ text: 'ok' }));
    assert.equal(f.receipt().state, 'pending');
    assert.equal(f.sent.length, 2);
    for (const prompt of f.sent) assert.doesNotMatch(prompt, /A queued update/);
    await f.run(async () => ({ text: 'ok' }));
    assert.equal(f.receipt().state, 'delivered');
  });
}
