'use strict';

/**
 * Source tripwire for voice-note reply wiring in handleMessage.
 *
 * handleMessage closes over the bot, db, tg and process manager, and
 * polygram.js runs main() on load, so it cannot be driven directly. The
 * behaviour is executed in tests/voice-reply.test.js through the same calls
 * handleMessage makes; this file checks that handleMessage makes them, at the
 * points that keep the behaviour correct:
 *   - the voice turn is decided before the prompt is built (the prompt tells
 *     the agent its answer is read aloud);
 *   - only a dispatched primary turn gets state, and its turn id is bound
 *     from the engine so CLI replies can find it;
 *   - an autosteered voice note marks the running turn;
 *   - the voice starts in finalizeResultDelivery, after the finalizer, which
 *     every success exit goes through, and is not awaited;
 *   - NO_REPLY is skipped, a sanitizer-substituted notice is never recorded;
 *   - state is released on the throw path and in the finally;
 *   - the channels dispatcher reports delivered final replies.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'polygram.js'), 'utf8');

function handleMessageSource() {
  const start = SRC.indexOf('async function handleMessage(');
  const end = SRC.indexOf('\n// ─── Bot setup', start);
  assert.ok(start >= 0 && end > start, 'handleMessage source must be extractable');
  return SRC.slice(start, end);
}

const HM = handleMessageSource();
const at = (needle, from = 0) => {
  const i = HM.indexOf(needle, from);
  assert.ok(i >= 0, `missing in handleMessage: ${needle}`);
  return i;
};

describe('voice reply wiring in handleMessage', () => {
  test('the voice turn is decided from the raw attachments before the prompt is built', () => {
    const decide = at('const voiceTurn = voiceRepliesOn && isVoiceTrigger(msg, rawAtts);');
    const prompt = at('formatPrompt(msg, sessionCtx, downloaded, { sessionKey, voiceReply: voiceTurn })');
    assert.ok(decide < prompt);
    assert.ok(at('const rawAtts = extractAttachments(msg);') < decide);
  });

  test('formatPrompt hands the voiceReply flag to buildPromptParts', () => {
    const fp = SRC.slice(SRC.indexOf('function formatPrompt('), SRC.indexOf('// ─── Persistent Claude Process'));
    assert.match(fp, /\{ sessionKey = null, voiceReply = false \} = \{\}/);
    assert.match(fp, /= buildPromptParts\(\{[\s\S]*voiceReply,\s*\}\);/);
  });

  test('state begins only for a dispatched primary turn, and the engine turn id is bound', () => {
    const primary = at('if (dispatchPrimary) {');
    const begin = at('voiceState = voiceReplies.beginTurn({', primary);
    const send = at('sendPromise = sendToProcess(sessionKey, prompt, {', primary);
    assert.ok(begin < send, 'state exists before any reply can arrive');
    assert.match(HM.slice(send, send + 1200), /onTurnId: \(id\) => \{\s*dispatchedTurnId = id;[\s\S]*?voiceReplies\?\.bindTurnId\(voiceState, id\);/);
    assert.equal(HM.split('voiceReplies.beginTurn(').length - 1, 1, 'exactly one state per turn');
  });

  test('an autosteered voice note marks the running turn before the early return', () => {
    const branch = at('if (steered.autosteered) {');
    const note = at('voiceReplies.noteAutosteer(sessionKey, msg.message_id, {', branch);
    assert.match(HM.slice(note, note + 200), /chatId, backend: pm\?\.getBackend\?\.\(sessionKey\) \?\? null,/,
      'the live process backend decides whether a fold can be credited');
    const ret = at('return;', branch);
    assert.ok(note < ret);
  });

  test('the turn is marked resulted as soon as its result arrives, before any delivery', () => {
    const awaitResult = at('const result = await sendPromise;');
    const mark = at('voiceReplies?.noteResult(voiceState);', awaitResult);
    assert.ok(mark < at('createTelegramDeliveryFinalizer({', awaitResult));
    assert.ok(mark < at('if (result && result.__sendError) throw result.__sendError;', awaitResult));
  });

  test('the voice starts after the finalizer settles, only for a complete, successful delivery, not awaited', () => {
    const def = HM.slice(at('const finalizeResultDelivery = async'), at('const elapsed = ((Date.now() - t0) / 1000)'));
    const finalize = def.indexOf('await deliveryFinalizer.finalize(deliveryComplete)');
    const start = def.indexOf('voiceReplies?.finishTurn(voiceState, {');
    assert.ok(finalize >= 0 && start > finalize);
    assert.ok(!/await voiceReplies/.test(def), 'the turn never waits for TTS');
    assert.match(def, /try \{\s*voiceReplies\?\.finishTurn\(/, 'a voice fault cannot fail a delivered turn');
    assert.match(def, /delivered: isVoiceDeliveryComplete\(\{ deliveryComplete, outcome, result \}\)/);
    assert.equal(HM.split('voiceReplies?.finishTurn(').length - 1, 1, 'one start point');
  });

  test('every turn-completion exit goes through finalizeResultDelivery', () => {
    // The exits that settle a delivered turn: NO_REPLY, preview-answered,
    // tool-only, empty-response fallback, channels-delivered, streamed final,
    // streamed redeliver, and the normal tail. A changed count means an exit
    // was added or removed; check that it still settles (and so can start a
    // voice reply) before updating the number.
    const exits = HM.match(/await finalizeResultDelivery\(/g) || [];
    assert.equal(exits.length, 8);
    assert.ok(!/deliveryFinalizer\.finalize\(/.test(HM.replace('await deliveryFinalizer.finalize(deliveryComplete)', '')),
      'nothing calls the finalizer around the closure');
  });

  test('NO_REPLY is skipped before it settles', () => {
    const branch = at("if (result.text === 'NO_REPLY') {");
    const skip = at("voiceReplies?.skip(voiceState, 'no-reply');", branch);
    const settle = at('await finalizeResultDelivery();', branch);
    assert.ok(skip < settle);
  });

  test('the normal branch records parsed.text once, after the sanitizer, never a substituted notice', () => {
    const sanitize = at('const sanitized = sanitizeAssistantReply(parsed.text);');
    const flag = at('cannedReplyReplaced = true;', sanitize);
    const record = at('if (parsed.text && !cannedReplyReplaced) {\n      voiceReplies?.recordFinalText(voiceState, parsed.text, { redactions: parsed.redactions });', flag);
    assert.ok(record < at('await streamer.finalize(parsed.text)'));
    // After the channels short-circuit: a CLI turn whose replies were already
    // delivered (and reported by the dispatcher) must not record its
    // cumulative text a second time.
    const channelsBranch = at('if (result.alreadyDelivered) {');
    const channelsReturn = at('return;', channelsBranch);
    assert.ok(channelsReturn < record, 'recorded only on the path the handler delivers itself');
    assert.equal(HM.split('voiceReplies?.recordFinalText(').length - 1, 1);
  });

  test('state is released on the dispatch throw path and in the turn finally', () => {
    const throwPath = HM.slice(at('releaseStreamerRegistration();\n        voiceReplies?.endTurn(voiceState);\n        throw err;'));
    assert.ok(throwPath.length > 0);
    const fin = HM.lastIndexOf('} finally {');
    assert.ok(HM.indexOf('voiceReplies?.endTurn(voiceState);', fin) > fin);
  });
});

describe('voice reply wiring in main', () => {
  test('the channels dispatcher reports delivered final replies to the voice state', () => {
    const d = SRC.slice(SRC.indexOf('const channelsToolDispatcher = createChannelsToolDispatcher({'));
    const wired = d.slice(0, 4000);
    assert.match(wired, /onFinalReplyDelivered: \(info\) => \{[\s\S]*?try \{ voiceReplies\?\.onFinalReplyDelivered\(info\); \} catch/);
    // A live voice call's task captures the reply that answers its turn,
    // whatever the voice-reply consumer does.
    // A channels reply often names no turn: the head turn's request id goes
    // along, so the task's own reply is still found.
    assert.match(wired, /try \{ voiceCallService\?\.onFinalReplyDelivered\(\{ \.\.\.info, requestId: headRequestIdOf\(pm\?\.get\(info\.sessionKey\)\) \}\); \} catch/);
  });

  test('a message folded into a running turn marks that session\'s voice-call tasks as mixed', () => {
    const at = SRC.indexOf('if (steered.autosteered) {');
    assert.ok(at > 0);
    assert.match(SRC.slice(at, at + 600), /voiceCallService\?\.noteAutosteer\(sessionKey\);/);
  });

  test('without a TTS provider no synthesize function is wired, which keeps the feature off', () => {
    assert.match(SRC, /const ttsProvider = resolveTtsProvider\(replyCfg\);/);
    assert.match(SRC, /synthesize: ttsProvider\s*\?[\s\S]*?: null,/);
  });
});
