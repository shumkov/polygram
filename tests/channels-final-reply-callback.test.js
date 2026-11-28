'use strict';

/**
 * The CLI backend delivers a turn's answer through `reply` tool calls, one
 * dispatcher call each, on a call stack that knows nothing about the turn.
 * A voice reply reads that answer aloud, so the dispatcher reports each
 * delivered final reply — and only those: a status update (interim), a reply
 * that failed, one the sanitizer replaced with an honest notice, or one that
 * had no text left to send is not the answer and must never be spoken.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createChannelsToolDispatcher } = require('../lib/process/channels-tool-dispatcher');
const { processAndDeliverAgentText } = require('../lib/telegram/process-agent-reply');
const { parseResponse } = require('../lib/telegram/parse');
const { sanitizeAssistantReply } = require('../lib/telegram/sanitize-reply');

const quiet = { warn: () => {}, error: () => {}, log: () => {}, debug: () => {} };

function harness({ failChunks = false, projectFallbackText = null } = {}) {
  const reported = [];
  const deliverReplies = async ({ chunks }) => (failChunks
    ? { sent: [], failed: chunks.map(() => ({ error: new Error('400') })), results: [] }
    : { sent: chunks.map((_, i) => ({ message_id: 100 + i })), failed: [], results: [] });
  const dispatch = createChannelsToolDispatcher({
    bot: {},
    send: async () => ({ message_id: 1 }),
    chunkText: (t) => [t],
    deliverReplies,
    parseResponse,
    sanitizeAssistantReply,
    projectFallbackText,
    onFinalReplyDelivered: (info) => reported.push(info),
    logger: quiet,
  });
  const call = (extra) => dispatch({
    sessionKey: '-100:5', chatId: '-100', threadId: '5', toolName: 'reply', sourceMsgId: 9, ...extra,
  });
  return { call, reported };
}

test('a delivered final reply is reported with its parsed, sanitized body and turn id', async () => {
  const h = harness();
  const ack = await h.call({ text: 'Done, order shipped. [react:👍]', turnId: 't-1' });
  assert.equal(ack.ok, true);
  assert.deepEqual(h.reported, [{ sessionKey: '-100:5', turnId: 't-1', text: 'Done, order shipped.', redactions: [] }]);
});

test('a reply without a turn id is reported with turnId null', async () => {
  const h = harness();
  await h.call({ text: 'Answer.' });
  assert.equal(h.reported.length, 1);
  assert.equal(h.reported[0].turnId, null);
  assert.equal(h.reported[0].text, 'Answer.');
});

test('secrets the agent flagged with [redact:] travel with the reported text', async () => {
  const h = harness();
  await h.call({ text: 'Saved [redact:hunter2-xyz-SECRET] it, hunter2-xyz-SECRET is stored.', turnId: 't-1' });
  assert.deepEqual(h.reported[0].redactions, ['hunter2-xyz-SECRET']);
});

test('an interim status reply is not reported', async () => {
  const h = harness();
  const ack = await h.call({ text: 'Working on it, give me a minute.', interim: true, turnId: 't-1' });
  assert.equal(ack.ok, true);
  assert.deepEqual(h.reported, []);
});

test('a reply whose delivery failed is not reported', async () => {
  const h = harness({ failChunks: true });
  const ack = await h.call({ text: 'Answer.', turnId: 't-1' });
  assert.equal(ack.ok, false);
  assert.deepEqual(h.reported, []);
});

test('a canned string the sanitizer replaced is not reported', async () => {
  const h = harness();
  await h.call({ text: 'No response requested.', turnId: 't-1' });
  assert.deepEqual(h.reported, []);
});

test('a reply the delivery strategy emptied is not reported', async () => {
  const h = harness({ projectFallbackText: () => '' });
  const ack = await h.call({ text: '![only an image](/tmp/x.png)', turnId: 't-1' });
  assert.equal(ack.ok, false);
  assert.deepEqual(h.reported, []);
});

test('a solo reaction or sticker reply is not reported', async () => {
  const h = harness();
  await h.call({ text: '👍', turnId: 't-1' });
  assert.deepEqual(h.reported, []);
});

test('a throwing callback never turns a delivered reply into a failure', async () => {
  const dispatch = createChannelsToolDispatcher({
    bot: {},
    send: async () => ({ message_id: 1 }),
    chunkText: (t) => [t],
    deliverReplies: async ({ chunks }) => ({ sent: chunks.map(() => 1), failed: [], results: [] }),
    parseResponse,
    sanitizeAssistantReply,
    onFinalReplyDelivered: () => { throw new Error('boom'); },
    logger: quiet,
  });
  const ack = await dispatch({ sessionKey: 's', chatId: '1', toolName: 'reply', text: 'Answer.' });
  assert.equal(ack.ok, true);
});

test('processAndDeliverAgentText reports the parsed, sanitized text it delivered', async () => {
  const summary = await processAndDeliverAgentText({
    text: 'Hello there [react:🔥]',
    bot: {},
    tg: async () => ({}),
    chatId: '1',
    source: 'test',
    parseResponse,
    sanitizeAssistantReply,
    chunkMarkdownText: (t) => [t],
    deliverReplies: async ({ chunks }) => ({ sent: chunks.map(() => 1), failed: [] }),
    logger: quiet,
  });
  assert.equal(summary.text, 'Hello there');
});
