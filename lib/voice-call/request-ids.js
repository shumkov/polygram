/**
 * Identifiers of live voice calls in the daemon.
 *
 * The callId is the talk service's and the page's credential for a call, so
 * the daemon never stores or logs it. Everything durable (the `voice_calls`
 * row, the task rows, job request ids, events) uses the call key: the first
 * 128 bits of SHA-256(callId), base64url. Agent sessions run as the daemon's
 * user and can read its database; a call key found there opens nothing.
 *
 *   voice-call:<callKey>:<n>    task n the call handed to the chat's agent
 *   voice-call-end:<callKey>    the silent job carrying the call's transcript
 *
 * The job framing (lib/external-jobs/voice.js) and the result capture
 * (lib/voice-call/tasks.js) tell these jobs apart by these prefixes.
 */

'use strict';

const crypto = require('crypto');

const TASK_REQUEST = 'voice-call:';
const END_REQUEST = 'voice-call-end:';
const CALL_ID = '[A-Za-z0-9_-]{22}';
const TASK_RE = new RegExp(`^voice-call:(${CALL_ID}):([1-9]\\d{0,5})$`);
const END_RE = new RegExp(`^voice-call-end:(${CALL_ID})$`);

/** The durable key of a call (see above). */
const callKeyOf = (callId) => crypto.createHash('sha256').update(String(callId)).digest('base64url').slice(0, 22);

const taskRequestId = (callKey, taskNo) => `${TASK_REQUEST}${callKey}:${taskNo}`;
const endRequestId = (callKey) => `${END_REQUEST}${callKey}`;

/** { callKey, taskNo } for a task's request id, else null. */
function parseTaskRequestId(requestId) {
  const m = typeof requestId === 'string' ? TASK_RE.exec(requestId) : null;
  return m ? { callKey: m[1], taskNo: Number(m[2]) } : null;
}

/** 'task', 'end' or null: what kind of voice-call job a request id names. */
function voiceCallKind(requestId) {
  if (typeof requestId !== 'string') return null;
  if (TASK_RE.test(requestId)) return 'task';
  if (END_RE.test(requestId)) return 'end';
  return null;
}

module.exports = { callKeyOf, taskRequestId, endRequestId, parseTaskRequestId, voiceCallKind };
