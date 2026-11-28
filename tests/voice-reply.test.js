'use strict';

/**
 * Voice-note replies at turn level: which turns answer by voice, what they
 * say, to which message, in which order — and that nothing about the voice
 * reply can change or hold up the text reply.
 *
 * handleMessage cannot be driven directly (it closes over the bot, db and
 * process manager, and polygram.js runs main() on load), so these tests drive
 * the module through the same calls handleMessage makes, in the same order:
 * beginTurn at dispatch, bindTurnId from the engine, text recorded as it is
 * delivered, finishTurn when delivery is settled, endTurn in the finally. The
 * CLI path goes through the real channels dispatcher. tests/polygram-voice-
 * reply-wiring.test.js checks that handleMessage makes those calls.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createVoiceReplies, resolveVoiceRepliesEnabled, hasVoiceRepliesOptIn, isVoiceTrigger,
  isVoiceDeliveryComplete, TEMP_PREFIX,
} = require('../lib/telegram/voice-reply');
const { createTelegramDeliveryFinalizer } = require('../lib/codex/delivery-finalizer');
const { createChannelsToolDispatcher } = require('../lib/process/channels-tool-dispatcher');
const { parseResponse } = require('../lib/telegram/parse');
const { sanitizeAssistantReply } = require('../lib/telegram/sanitize-reply');
const { send } = require('../lib/telegram/api');
const { freshDb, cleanupDb } = require('./helpers/db-fixture');

const quiet = { warn: () => {}, error: () => {}, log: () => {}, debug: () => {} };
const SK = '-100:5';
const CHAT = '-100';

function harness(t, { synthesize, config, tg: tgOverride, logEvent: logEventOverride } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-voice-reply-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const log = [];          // every Telegram call, in order
  const events = [];
  const synthCalls = [];
  const tg = tgOverride || (async (bot, method, params, meta) => {
    if (method === 'sendVoice') {
      // The file must still exist when the upload starts.
      log.push({ method, params, meta, fileExisted: fs.existsSync(params.voice.source) });
    } else {
      log.push({ method, params, meta });
    }
    return { message_id: 500 + log.length };
  });
  const cfg = config || { chats: { [CHAT]: { voiceReplies: true } } };
  const vr = createVoiceReplies({
    getConfig: () => cfg,
    synthesize: synthesize === undefined
      ? async (text, { dir }) => {
        synthCalls.push({ text, dir });
        const oggPath = path.join(dir, 'voice-reply.ogg');
        fs.writeFileSync(oggPath, 'OggS');
        return { oggPath, durationSec: 41.6 };
      }
      : synthesize,
    tg,
    sendChatAction: async (bot, chatId, threadId) => { log.push({ method: 'sendChatAction', chatId, threadId, action: 'record_voice' }); },
    logEvent: logEventOverride
      ? (kind, detail) => { events.push({ kind, detail }); logEventOverride(kind, detail); }
      : (kind, detail) => events.push({ kind, detail }),
    logger: quiet,
    botName: 'testbot',
    tmpRoot,
  });
  const deliverText = (text) => log.push({ method: 'sendMessage', text });
  return { vr, log, events, synthCalls, tmpRoot, deliverText };
}

// What handleMessage does for one turn whose answer it delivers itself.
async function sdkTurn(h, { msgId, voice, text, delivered = true, threadId = '5', noReply = false }) {
  const state = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, threadId, voice, target: msgId });
  if (noReply) h.vr.skip(state, 'no-reply');
  else if (text) { h.deliverText(text); h.vr.recordFinalText(state, text); }
  const job = h.vr.finishTurn(state, { bot: {}, delivered });
  h.vr.endTurn(state);
  await job;
  return state;
}

const voiceSends = (h) => h.log.filter((c) => c.method === 'sendVoice');
const voiceEvents = (h) => h.events.filter((e) => e.kind === 'voice-reply');

describe('which turns answer by voice', () => {
  test('a voice turn sends exactly one voice note after the text, replying to the voice note, with record_voice first', async (t) => {
    const h = harness(t);
    await sdkTurn(h, { msgId: 42, voice: true, text: 'Заказ отправлен.' });
    assert.deepEqual(h.log.map((c) => c.method), ['sendMessage', 'sendChatAction', 'sendVoice']);
    const [v] = voiceSends(h);
    assert.equal(v.params.chat_id, CHAT);
    assert.equal(v.params.message_thread_id, '5');
    assert.deepEqual(v.params.reply_parameters, { message_id: 42, allow_sending_without_reply: true });
    assert.equal(v.params.duration, 42);
    assert.equal(v.fileExisted, true);
    assert.equal(v.meta.source, 'voice-reply');
    assert.equal(v.meta.sourceMsgId, 42);
    assert.equal(v.meta.sessionKey, SK);
    assert.equal(v.meta.voiceLabel, '[voice reply, 42 s]');
    assert.equal(h.synthCalls[0].text, 'Заказ отправлен.');
    const [e] = voiceEvents(h);
    assert.deepEqual(Object.keys(e.detail).sort(), ['chars', 'chat_id', 'duration_sec', 'msg_id', 'ok', 'synth_ms']);
    assert.equal(e.detail.ok, true);
    assert.equal(e.detail.msg_id, 42);
    assert.equal(e.detail.duration_sec, 42);
    assert.equal(e.detail.chars, 'Заказ отправлен.'.length);
  });

  test('a text turn sends no voice and records nothing', async (t) => {
    const h = harness(t);
    await sdkTurn(h, { msgId: 1, voice: false, text: 'Answer.' });
    assert.equal(voiceSends(h).length, 0);
    assert.equal(voiceEvents(h).length, 0);
    assert.equal(h.synthCalls.length, 0);
  });

  test('a forwarded audio file is not a voice note', () => {
    assert.equal(isVoiceTrigger({ message_id: 1 }, [{ kind: 'audio' }]), false);
    assert.equal(isVoiceTrigger({ message_id: 1 }, [{ kind: 'voice' }]), true);
    assert.equal(isVoiceTrigger({ message_id: 1 }, [{ kind: 'photo' }, { kind: 'voice' }]), true);
    assert.equal(isVoiceTrigger({ message_id: 1 }, []), false);
  });

  test('a replayed voice note does not answer by voice', () => {
    assert.equal(isVoiceTrigger({ message_id: 1, _isReplay: true }, [{ kind: 'voice' }]), false);
  });

  test('a chat without voiceReplies does not answer by voice', () => {
    const config = { chats: { [CHAT]: {}, '-200': { voiceReplies: true, topics: { 7: { voiceReplies: false } } } } };
    assert.equal(resolveVoiceRepliesEnabled(config, CHAT, null), false);
    assert.equal(resolveVoiceRepliesEnabled(config, '-200', null), true);
    assert.equal(resolveVoiceRepliesEnabled(config, '-200', '7'), false);
    assert.equal(resolveVoiceRepliesEnabled({ chats: { [CHAT]: { voiceReplies: 'yes' } } }, CHAT), false);
  });

  test('without a TTS provider no chat answers by voice, opted in or not', (t) => {
    const h = harness(t, { synthesize: null });
    assert.equal(h.vr.enabledFor(CHAT, '5'), false);
    const on = harness(t);
    assert.equal(on.vr.enabledFor(CHAT, '5'), true);
    assert.equal(on.vr.enabledFor('-999', null), false);
  });

  test('NO_REPLY sends no voice and is recorded as skipped no-reply', async (t) => {
    const h = harness(t);
    await sdkTurn(h, { msgId: 3, voice: true, noReply: true });
    assert.equal(voiceSends(h).length, 0);
    assert.deepEqual(voiceEvents(h).map((e) => e.detail), [{ chat_id: CHAT, msg_id: 3, ok: false, skipped: 'no-reply' }]);
  });

  test('a turn with no final text (tool-only, preview-only, sticker-only) is recorded as skipped no-final-text', async (t) => {
    const h = harness(t);
    await sdkTurn(h, { msgId: 4, voice: true, text: null });
    assert.equal(voiceSends(h).length, 0);
    assert.equal(voiceEvents(h)[0].detail.skipped, 'no-final-text');
  });

  test('a reply that is only code says nothing aloud', async (t) => {
    const h = harness(t);
    await sdkTurn(h, { msgId: 5, voice: true, text: '```\nnpm test\n```' });
    assert.equal(voiceSends(h).length, 0);
    assert.equal(voiceEvents(h)[0].detail.skipped, 'no-speakable-text');
  });

  test('a turn whose delivery did not complete sends no voice', async (t) => {
    const h = harness(t);
    await sdkTurn(h, { msgId: 6, voice: true, text: 'Partial.', delivered: false });
    assert.equal(voiceSends(h).length, 0);
    assert.equal(h.synthCalls.length, 0);
    assert.equal(voiceEvents(h)[0].detail.skipped, 'delivery-incomplete');
  });
});

describe('when a settled turn may answer by voice', () => {
  const delivered = { disposition: 'delivered' };

  test('a complete, successful delivery may', () => {
    assert.equal(isVoiceDeliveryComplete({ deliveryComplete: true, outcome: delivered, result: { text: 'x' } }), true);
  });

  test('an incomplete delivery may not', () => {
    assert.equal(isVoiceDeliveryComplete({ deliveryComplete: false, outcome: delivered, result: {} }), false);
    assert.equal(isVoiceDeliveryComplete({ deliveryComplete: undefined, outcome: delivered, result: {} }), false);
  });

  test('a turn that ended in an error may not, even with text delivered', () => {
    // A Claude result settles as delivered regardless of result.error.
    assert.equal(isVoiceDeliveryComplete({ deliveryComplete: true, outcome: delivered, result: { error: 'boom', text: 'partial' } }), false);
  });

  test('a Codex turn whose settlement failed may not', async () => {
    const result = { runtime: 'codex', text: 'answer' };
    const finalizer = createTelegramDeliveryFinalizer({
      controller: { settleTelegramDelivery: async () => {}, settleQueuedDispatch: () => {} },
      sessionKey: SK,
      result,
      markHandlerStatus: async () => {},
    });
    const outcome = await finalizer.finalize(false);
    assert.equal(outcome.disposition, 'failed');
    assert.equal(isVoiceDeliveryComplete({ deliveryComplete: false, outcome, result }), false);
    assert.equal(isVoiceDeliveryComplete({ deliveryComplete: true, outcome: { disposition: 'failed' }, result }), false);
  });

  test('a missing outcome may not', () => {
    assert.equal(isVoiceDeliveryComplete({ deliveryComplete: true, outcome: null, result: {} }), false);
  });
});

describe('failures never touch the turn', () => {
  test('TTS throwing leaves the turn and text unchanged and records one ok:false', async (t) => {
    const h = harness(t, {
      synthesize: async () => { throw Object.assign(new Error('tts quota-exhausted'), { code: 'quota-exhausted' }); },
    });
    const state = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, threadId: '5', voice: true, target: 7 });
    h.deliverText('Answer.');
    h.vr.recordFinalText(state, 'Answer.');
    // finishTurn returns synchronously and its job never rejects.
    let returned;
    assert.doesNotThrow(() => { returned = h.vr.finishTurn(state, { bot: {}, delivered: true }); });
    h.vr.endTurn(state);
    await assert.doesNotReject(returned);
    assert.deepEqual(h.log.map((c) => c.method), ['sendMessage', 'sendChatAction']);
    const events = voiceEvents(h);
    assert.equal(events.length, 1);
    assert.equal(events[0].detail.ok, false);
    assert.equal(events[0].detail.error_code, 'quota-exhausted');
  });

  test('an uncoded synthesis failure is recorded as synth-failed, and the temp dir is removed', async (t) => {
    const h = harness(t, { synthesize: async () => { throw new Error('boom with detail'); } });
    await sdkTurn(h, { msgId: 8, voice: true, text: 'Answer.' });
    assert.equal(voiceEvents(h)[0].detail.error_code, 'synth-failed');
    assert.deepEqual(fs.readdirSync(h.tmpRoot), []);
  });

  test('a send fenced by shutdown is recorded as delivery-fenced; other send failures as send-failed', async (t) => {
    const fenced = harness(t, {
      tg: async () => { throw Object.assign(new Error('reply-bearing Telegram delivery is fenced'), { code: 'DELIVERY_FENCED' }); },
    });
    await sdkTurn(fenced, { msgId: 9, voice: true, text: 'Answer.' });
    assert.equal(voiceEvents(fenced)[0].detail.error_code, 'delivery-fenced');
    const broken = harness(t, { tg: async () => { throw new Error('400 Bad Request: VOICE_MESSAGES_FORBIDDEN'); } });
    await sdkTurn(broken, { msgId: 10, voice: true, text: 'Answer.' });
    assert.equal(voiceEvents(broken)[0].detail.error_code, 'send-failed');
  });

  test('a failing event write after a delivered voice is not reported as a failed send', async (t) => {
    const h = harness(t, {
      logEvent: (kind, detail) => { if (detail.ok === true) throw new Error('db is locked'); },
    });
    await sdkTurn(h, { msgId: 14, voice: true, text: 'Answer.' });
    assert.equal(voiceSends(h).length, 1);
    assert.ok(!voiceEvents(h).some((e) => e.detail.error_code), JSON.stringify(h.events));
  });

  test('the temp dir is removed after the send settles', async (t) => {
    const h = harness(t);
    await sdkTurn(h, { msgId: 11, voice: true, text: 'Answer.' });
    assert.ok(h.synthCalls[0].dir.startsWith(path.join(h.tmpRoot, TEMP_PREFIX)));
    assert.equal(voiceSends(h)[0].fileExisted, true);
    assert.deepEqual(fs.readdirSync(h.tmpRoot), []);
  });

  test('secrets the agent flagged are not spoken, on the handler and the CLI path', async (t) => {
    const h = harness(t);
    const state = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, threadId: '5', voice: true, target: 13 });
    h.vr.bindTurnId(state, 'turn-s');
    h.vr.recordFinalText(state, 'Stored hunter2-xyz-SECRET for you.', { redactions: ['hunter2-xyz-SECRET'] });
    h.vr.onFinalReplyDelivered({
      sessionKey: SK, turnId: 'turn-s', text: 'Also pin-9988-PRIVATE is set.', redactions: ['pin-9988-PRIVATE'],
    });
    const job = h.vr.finishTurn(state, { bot: {}, delivered: true });
    h.vr.endTurn(state);
    await job;
    const spoken = h.synthCalls[0].text;
    assert.ok(!spoken.includes('hunter2'), spoken);
    assert.ok(!spoken.includes('pin-9988'), spoken);
    assert.ok(spoken.includes('Stored'));
  });

  test('the event never carries the spoken text', async (t) => {
    const h = harness(t);
    await sdkTurn(h, { msgId: 12, voice: true, text: 'Very private answer.' });
    assert.ok(!JSON.stringify(h.events).includes('private'));
  });
});

describe('several turns and follow-ups', () => {
  test('two queued turns on one session each get their own voice, in order', async (t) => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const h = harness(t, {
      synthesize: async (text, { dir }) => {
        if (text.startsWith('First')) await gate;   // the first synthesis is slow
        const oggPath = path.join(dir, 'v.ogg');
        fs.writeFileSync(oggPath, 'OggS');
        return { oggPath, durationSec: 3 };
      },
    });
    const a = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, threadId: '5', voice: true, target: 20 });
    const b = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, threadId: '5', voice: true, target: 21 });
    h.vr.recordFinalText(a, 'First answer.');
    const jobA = h.vr.finishTurn(a, { bot: {}, delivered: true });
    h.vr.endTurn(a);
    h.vr.recordFinalText(b, 'Second answer.');
    const jobB = h.vr.finishTurn(b, { bot: {}, delivered: true });
    h.vr.endTurn(b);
    setTimeout(release, 20);
    await Promise.all([jobA, jobB]);
    assert.deepEqual(voiceSends(h).map((v) => v.params.reply_parameters.message_id), [20, 21]);
  });

  test("a queued turn's failed voice send does not stop the next turn's voice", async (t) => {
    const sent = [];
    const h = harness(t, {
      tg: async (bot, method, params) => {
        if (params.reply_parameters.message_id === 22) throw new Error('400 Bad Request');
        sent.push(params.reply_parameters.message_id);
        return { message_id: 1 };
      },
    });
    const a = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, voice: true, target: 22 });
    const b = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, voice: true, target: 23 });
    h.vr.recordFinalText(a, 'First answer.');
    const jobA = h.vr.finishTurn(a, { bot: {}, delivered: true });
    h.vr.endTurn(a);
    h.vr.recordFinalText(b, 'Second answer.');
    const jobB = h.vr.finishTurn(b, { bot: {}, delivered: true });
    h.vr.endTurn(b);
    await Promise.all([jobA, jobB]);
    assert.deepEqual(sent, [23]);
    assert.deepEqual(voiceEvents(h).map((e) => [e.detail.msg_id, e.detail.ok, e.detail.error_code]), [
      [22, false, 'send-failed'],
      [23, true, undefined],
    ]);
  });

  test('a voice note autosteered into a running text turn gets one voice replying to it', async (t) => {
    const h = harness(t);
    const running = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, threadId: '5', voice: false, target: 30 });
    assert.equal(h.vr.noteAutosteer(SK, 31), true);
    h.vr.recordFinalText(running, 'Combined answer.');
    const job = h.vr.finishTurn(running, { bot: {}, delivered: true });
    h.vr.endTurn(running);
    await job;
    const sends = voiceSends(h);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].params.reply_parameters.message_id, 31);
  });

  test('autosteer marks the running turn, not a queued one behind it', async (t) => {
    const h = harness(t);
    const running = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, voice: false, target: 40 });
    const queued = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, voice: false, target: 41 });
    h.vr.noteAutosteer(SK, 42);
    assert.equal(running.voice, true);
    assert.equal(running.target, 42);
    assert.equal(queued.voice, false);
  });

  test('autosteer skips a turn whose result already arrived and marks the one now running', async (t) => {
    // Turn A's result is in and it is still delivering; turn B is what the
    // process is running, so a voice note folded now belongs to B.
    const h = harness(t);
    const delivering = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, voice: false, target: 43 });
    const running = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, voice: false, target: 44 });
    h.vr.noteResult(delivering);
    assert.equal(h.vr.noteAutosteer(SK, 45), true);
    assert.equal(delivering.voice, false);
    assert.equal(running.voice, true);
    assert.equal(running.target, 45);
  });

  test('only text recorded after the voice note was folded in is spoken', async (t) => {
    const h = harness(t);
    const running = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, voice: false, target: 46 });
    h.vr.recordFinalText(running, 'An answer to the earlier text message.');
    h.vr.noteAutosteer(SK, 47, { chatId: CHAT, backend: 'sdk' });
    h.vr.recordFinalText(running, 'The answer to the voice note.');
    const job = h.vr.finishTurn(running, { bot: {}, delivered: true });
    h.vr.endTurn(running);
    await job;
    assert.equal(h.synthCalls.length, 1);
    assert.equal(h.synthCalls[0].text, 'The answer to the voice note.');
    assert.equal(voiceSends(h)[0].params.reply_parameters.message_id, 47);
  });

  test('a fold with no text after it says nothing and is recorded as no-final-text', async (t) => {
    const h = harness(t);
    const running = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, voice: false, target: 48 });
    h.vr.recordFinalText(running, 'Answer to the text message.');
    h.vr.noteAutosteer(SK, 49, { chatId: CHAT, backend: 'sdk' });
    const job = h.vr.finishTurn(running, { bot: {}, delivered: true });
    h.vr.endTurn(running);
    await job;
    assert.equal(voiceSends(h).length, 0);
    assert.equal(voiceEvents(h)[0].detail.skipped, 'no-final-text');
  });

  test('autosteer into a session with no live turn changes nothing', (t) => {
    const h = harness(t);
    assert.equal(h.vr.noteAutosteer(SK, 50), false);
  });
});

describe('CLI replies through the channels dispatcher', () => {
  function cliHarness(t) {
    const h = harness(t);
    const dispatch = createChannelsToolDispatcher({
      bot: {},
      send: async () => ({ message_id: 1 }),
      chunkText: (s) => [s],
      deliverReplies: async ({ chunks }) => {
        for (const c of chunks) h.deliverText(c);
        return { sent: chunks.map((_, i) => 100 + i), failed: [], results: [] };
      },
      parseResponse,
      sanitizeAssistantReply,
      onFinalReplyDelivered: (info) => h.vr.onFinalReplyDelivered(info),
      logger: quiet,
    });
    const reply = (text, extra = {}) => dispatch({
      sessionKey: SK, chatId: CHAT, threadId: '5', toolName: 'reply', text, ...extra,
    });
    return { ...h, reply };
  }

  test('a CLI turn speaks its final replies joined in send order, not its interim ones', async (t) => {
    const h = cliHarness(t);
    const state = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, threadId: '5', voice: true, target: 60 });
    h.vr.bindTurnId(state, 'turn-a');
    await h.reply('Checking the order now.', { turnId: 'turn-a', interim: true });
    await h.reply('The order shipped.', { turnId: 'turn-a' });
    await h.reply('Tracking is in the email.', { turnId: 'turn-a' });
    const job = h.vr.finishTurn(state, { bot: {}, delivered: true });
    h.vr.endTurn(state);
    await job;
    assert.equal(voiceSends(h).length, 1);
    assert.equal(h.synthCalls[0].text, 'The order shipped.\nTracking is in the email.');
  });

  test('a voice note folded into a running CLI turn gets no voice, recorded as skipped', async (t) => {
    // The CLI names a folded message's reply with the turn id the engine
    // minted for that message, which polygram never learns, so the answer to
    // the voice note cannot be told apart. The host turn must not speak its
    // own answer in reply to the voice note instead: no audio beats wrong audio.
    const h = cliHarness(t);
    const host = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, threadId: '5', voice: false, target: 30 });
    h.vr.bindTurnId(host, 'turn-host');
    assert.equal(h.vr.noteAutosteer(SK, 31, { chatId: CHAT, backend: 'cli' }), false);
    await h.reply('Answer to the first message.', { turnId: 'turn-host' });
    await h.reply('Answer to the voice note.', { turnId: 'turn-injected-31' });
    const job = h.vr.finishTurn(host, { bot: {}, delivered: true });
    h.vr.endTurn(host);
    await job;
    assert.equal(voiceSends(h).length, 0);
    assert.equal(h.synthCalls.length, 0);
    assert.deepEqual(voiceEvents(h).map((e) => e.detail), [
      { chat_id: CHAT, msg_id: 31, ok: false, skipped: 'cli-autosteer' },
    ]);
  });

  test('a CLI interim-rescue turn gets exactly one voice', async (t) => {
    // Only an interim reply went through the tool; the engine then hands the
    // turn's real answer back as text, which the handler delivers itself.
    const h = cliHarness(t);
    const state = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, threadId: '5', voice: true, target: 61 });
    h.vr.bindTurnId(state, 'turn-r');
    await h.reply('Give me a couple of minutes.', { turnId: 'turn-r', interim: true });
    h.deliverText('Here is the full answer.');
    h.vr.recordFinalText(state, 'Here is the full answer.');
    const job = h.vr.finishTurn(state, { bot: {}, delivered: true });
    h.vr.endTurn(state);
    await job;
    assert.equal(voiceSends(h).length, 1);
    assert.equal(h.synthCalls[0].text, 'Here is the full answer.');
  });

  test('a reply naming another live turn is credited to that turn only', async (t) => {
    const h = cliHarness(t);
    const a = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, voice: true, target: 70 });
    const b = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, voice: true, target: 71 });
    h.vr.bindTurnId(a, 'turn-a');
    h.vr.bindTurnId(b, 'turn-b');
    await h.reply('Answer for B.', { turnId: 'turn-b' });
    assert.deepEqual(a.texts, []);
    assert.deepEqual(b.texts, ['Answer for B.']);
  });

  test('a reply without a turn id is accepted only when one turn of the session is live', async (t) => {
    const h = cliHarness(t);
    const a = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, voice: true, target: 80 });
    await h.reply('Only one live.');
    assert.deepEqual(a.texts, ['Only one live.']);
    const b = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, voice: true, target: 81 });
    await h.reply('Two live now.');
    assert.deepEqual(a.texts, ['Only one live.']);
    assert.deepEqual(b.texts, []);
  });

  test('a reply for an unknown or ended turn, or another session, is dropped', async (t) => {
    const h = cliHarness(t);
    const a = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, voice: true, target: 90 });
    h.vr.bindTurnId(a, 'turn-a');
    assert.equal(h.vr.onFinalReplyDelivered({ sessionKey: SK, turnId: 'turn-old', text: 'late' }), false);
    assert.equal(h.vr.onFinalReplyDelivered({ sessionKey: '-100:6', turnId: 'turn-a', text: 'wrong session' }), false);
    h.vr.endTurn(a);
    assert.equal(h.vr.onFinalReplyDelivered({ sessionKey: SK, turnId: 'turn-a', text: 'after end' }), false);
    assert.deepEqual(a.texts, []);
    assert.equal(h.vr.liveCount(SK), 0);
  });

  test('text arriving after the turn finished is not spoken', async (t) => {
    const h = cliHarness(t);
    const a = h.vr.beginTurn({ sessionKey: SK, chatId: CHAT, voice: true, target: 95 });
    h.vr.bindTurnId(a, 'turn-a');
    await h.reply('Answer.', { turnId: 'turn-a' });
    const job = h.vr.finishTurn(a, { bot: {}, delivered: true });
    await h.reply('A late extra.', { turnId: 'turn-a' });
    h.vr.endTurn(a);
    await job;
    assert.equal(h.synthCalls[0].text, 'Answer.');
  });
});

describe('the outbound row', () => {
  test('the voice reply is stored as [voice reply, N s], not the spoken text', async (t) => {
    const { db, dbPath } = freshDb('voice-reply-row');
    t.after(() => cleanupDb(dbPath, db));
    const bot = { api: { raw: { sendVoice: async () => ({ message_id: 777, date: 1 }) } } };
    const h = harness(t, {
      tg: (b, method, params, meta) => send({ bot, method, params, meta, db, logger: quiet }),
    });
    await sdkTurn(h, { msgId: 100, voice: true, text: 'The spoken answer.' });
    const row = db.raw.prepare("SELECT text, source, reply_to_id, status, msg_id FROM messages WHERE direction='out'").get();
    assert.deepEqual(row, {
      text: '[voice reply, 42 s]', source: 'voice-reply', reply_to_id: 100, status: 'sent', msg_id: 777,
    });
  });
});

describe('boot opt-in detection', () => {
  test('finds an opt-in at any tier', () => {
    assert.equal(hasVoiceRepliesOptIn({ chats: { 1: {} } }), false);
    assert.equal(hasVoiceRepliesOptIn({ chats: { 1: { voiceReplies: true } } }), true);
    assert.equal(hasVoiceRepliesOptIn({ chats: { 1: { topics: { 3: { name: 'x', voiceReplies: true } } } } }), true);
    assert.equal(hasVoiceRepliesOptIn({ bot: { voiceReplies: true }, chats: {} }), true);
    assert.equal(hasVoiceRepliesOptIn(null), false);
  });
});
