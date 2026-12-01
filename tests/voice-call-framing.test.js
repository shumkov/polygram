'use strict';

// A live voice call's jobs are worded for the caller, not for a chat nobody
// wrote in: a task is a person's own request relayed by the call's voice
// assistant, with the rights of their typed message, read aloud when
// answered; an outward-facing, paid or destructive step in it counts as
// confirmed only when the voice assistant read it back and the caller said
// yes. The end job carries the transcript and acts on nothing. The dispatch
// picks the wording from the request id.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { createExternalJobDispatch } = require('../lib/external-jobs/dispatch');
const { renderJobVoice } = require('../lib/external-jobs/voice');

const DM = '42';
const FORUM = '-1003369922517';

describe('the job framing', () => {
  test('a voice-call task and the end job each get their own paragraph, per backend', async () => {
    const callKey = 'AbCdEfGhIjKlMnOpQrStUv';
    const seen = [];
    const dispatch = createExternalJobDispatch({
      dispatchExternalEvent: (origin, run) => run(),
      runtime: { dispatch: async (job) => { seen.push(job.voice); return { outcome: 'succeeded', backend: 'codex', text: 'x' }; } },
      getBackend: ({ chatId }) => (chatId === DM ? 'codex' : 'cli'),
      logger: { warn() {} },
    });
    const job = (requestId, chatId) => ({ requestId, routeId: `session:${chatId}`, task: 't', payload: {}, target: { chatId, threadId: null, sessionKey: chatId } });
    await dispatch(job(`voice-call:${callKey}:1`, DM));
    await dispatch(job(`voice-call:${callKey}:1`, FORUM));
    await dispatch(job(`voice-call-end:${callKey}`, DM));
    await dispatch(job(`voice-call-end:${callKey}`, FORUM));
    await dispatch(job('voice-call:not-a-call:1', DM));
    // An IPC client can submit to a configured route with any request id;
    // only the implicit session route, which it cannot use, is a call's.
    await dispatch({ ...job(`voice-call:${callKey}:1`, DM), routeId: 'ops' });
    assert.deepEqual(seen, [
      renderJobVoice({ backend: 'codex', voiceCall: 'task' }),
      renderJobVoice({ backend: 'cli', voiceCall: 'task', group: true }),
      renderJobVoice({ backend: 'codex', voiceCall: 'end' }),
      renderJobVoice({ backend: 'cli', voiceCall: 'end' }),
      renderJobVoice({ backend: 'codex' }),
      renderJobVoice({ backend: 'codex' }),
    ]);
    for (const backend of ['cli', 'codex']) {
      const task = renderJobVoice({ backend, voiceCall: 'task' });
      assert.match(task, /read aloud in the call/);
      assert.match(task, /the same rules as a message they typed here/);
      assert.match(task, /confirmed_by_voice="true", the voice assistant read this request back to the caller and they said yes: it counts as the same request typed by them/);
      assert.match(task, /Without it, an outward-facing step \(a message to a customer or partner, publishing\), a paid or a destructive one was not confirmed/);
      assert.match(task, /The confirmation covers only what the request says/);
      // The trusted paragraph names no one: a caller's name is theirs to
      // choose, so it stays in the escaped header.
      assert.ok(!/Ivan|Dina/.test(task));
      // In a group the answer is public and replies to no message.
      assert.ok(!task.includes('Address the caller by name'));
      assert.match(renderJobVoice({ backend, voiceCall: 'task', group: true }), /Address the caller by name at the start of your answer/);
      const end = renderJobVoice({ backend, voiceCall: 'end' });
      assert.match(end, /Take no action because of it/);
      // The transcript reaches the session only: nothing is posted in the chat.
      assert.match(end, /it was not posted in this chat/);
    }
    assert.match(renderJobVoice({ backend: 'cli', voiceCall: 'task' }), /with the reply tool/);
    assert.match(renderJobVoice({ backend: 'codex', voiceCall: 'end' }), /exactly NO_REPLY\.$/);
    assert.match(renderJobVoice({ backend: 'cli', voiceCall: 'end' }), /Post nothing: just end the turn\./);
  });
});

describe('the send of a call task', () => {
  // A call task's turn is its caller's: at the send point the mailbox and the
  // history command get a typed message's rights, not a job's.
  test('a call task (its caller set by the voice call service) notes a call send; any other job a job send', async () => {
    const noted = [];
    const dispatch = createExternalJobDispatch({
      dispatchExternalEvent: (origin, run) => run(),
      runtime: { dispatch: async (job, hooks) => { hooks.onSend(); return { outcome: 'succeeded', backend: 'cli', text: '' }; } },
      getMailbox: () => ({
        enabled: true,
        instructions: () => '',
        noteJobSend: (job) => noted.push(['mailbox-job', job.requestId]),
        noteCallSend: (job, { callerId }) => noted.push(['mailbox-call', job.requestId, callerId]),
      }),
      getHistory: () => ({
        instructions: () => '',
        noteJobSend: (job) => noted.push(['history-job', job.requestId]),
        noteCallSend: (job) => noted.push(['history-call', job.requestId]),
      }),
      getBackend: () => 'cli',
      logger: { warn() {} },
    });
    const job = { requestId: 'voice-call:AbCdEfGhIjKlMnOpQrStUv:1', routeId: `session:${FORUM}`, task: 't', payload: {}, target: { chatId: FORUM, threadId: null, sessionKey: FORUM } };
    await dispatch({ ...job, voiceCallCaller: { userId: '43' } });
    await dispatch(job);
    assert.deepEqual(noted, [
      ['mailbox-call', job.requestId, '43'], ['history-call', job.requestId],
      ['mailbox-job', job.requestId], ['history-job', job.requestId],
    ]);
  });
});

