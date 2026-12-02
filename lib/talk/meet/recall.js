/**
 * Recall.ai, the meeting transport for Shumabit in Google Meet.
 *
 * Recall runs the bot that sits in the meeting. We ask it for one thing
 * only: render our bot page as the bot's camera and microphone (its
 * getUserMedia is the meeting's audio, whatever it plays is the bot's
 * voice), and tell us who joins, who speaks and what is typed in the chat.
 * We buy no recording and no transcription: `retention: null` is Recall's
 * zero data retention (media processed in memory, nothing kept), and
 * GPT-Live transcribes what it hears.
 *
 * The key is read from its file (owner-only, mode 0600, not a symlink) on
 * every use, goes only into the Authorization header of requests to
 * `https://<region>.recall.ai`, and every request refuses redirects. Error
 * bodies are never read.
 *
 * Requests from Recall (the real-time webhook) are verified with the
 * workspace verification secret before anything in them is believed:
 * `webhook-id`, `webhook-timestamp` and `webhook-signature` (HMAC-SHA256
 * over "id.timestamp.body", base64, "v1," prefixed, several allowed).
 */

'use strict';

const crypto = require('crypto');
const { readSmallFile } = require('../llm-config');

const REGION = /^(us-east-1|us-west-2|eu-central-1|ap-northeast-1)$/;
const KEY_SHAPE = /^[A-Za-z0-9_-]{20,256}$/;
const BOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEET_URL = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/;
const MAX_CHAT_CHARS = 500;
const MAX_NAME_CHARS = 64;
const MAX_CHAT_IN_CHARS = 2000;
const NO_CAPACITY_RETRY_MS = 30_000;
const NO_CAPACITY_RETRIES = 10;
const DEFAULT_TIMEOUT_MS = 15_000;
const SIGNATURE_TOLERANCE_S = 300;
const LISTENED_EVENTS = Object.freeze([
  'participant_events.join', 'participant_events.leave', 'participant_events.speech_on', 'participant_events.chat_message',
]);
const CONTROL = /[\u0000-\u001F\u007F​-‏‪-‮⁦-⁩]/g;

function recallError(code, extra = {}) {
  return Object.assign(new Error(`recall: ${code}`), { code, ...extra });
}

function httpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * The Create Bot body: a signed-out bot named `botName` unless a Google login
 * group is configured, our page as its camera and microphone, our webhook for
 * joins, speech and chat, nothing kept at Recall.
 */
function buildBotRequest({ meetingUrl, botName, pageUrl, eventsUrl, joinAt = null, loginGroupId = null, maxSeconds = 3600 }) {
  if (!MEET_URL.test(String(meetingUrl))) throw recallError('RECALL_BAD_REQUEST', { field: 'meetingUrl' });
  if (!httpsUrl(pageUrl) || !httpsUrl(eventsUrl)) throw recallError('RECALL_BAD_REQUEST', { field: 'url' });
  if (typeof botName !== 'string' || !botName.trim() || botName.length > 100) throw recallError('RECALL_BAD_REQUEST', { field: 'botName' });
  if (loginGroupId !== null && !BOT_ID.test(String(loginGroupId))) throw recallError('RECALL_BAD_REQUEST', { field: 'loginGroupId' });
  if (joinAt !== null && Number.isNaN(Date.parse(joinAt))) throw recallError('RECALL_BAD_REQUEST', { field: 'joinAt' });
  if (!Number.isInteger(maxSeconds) || maxSeconds < 60) throw recallError('RECALL_BAD_REQUEST', { field: 'maxSeconds' });
  return {
    meeting_url: meetingUrl,
    bot_name: botName,
    ...(joinAt !== null ? { join_at: joinAt } : {}),
    variant: { google_meet: 'web_4_core' },
    output_media: { camera: { kind: 'webpage', config: { url: pageUrl } } },
    recording_config: {
      retention: null,
      realtime_endpoints: [{ type: 'webhook', url: eventsUrl, events: [...LISTENED_EVENTS] }],
    },
    automatic_leave: {
      waiting_room_timeout: 600,
      noone_joined_timeout: 600,
      everyone_left_timeout: { timeout: 30 },
      in_call_recording_timeout: maxSeconds,
    },
    ...(loginGroupId !== null ? { google_meet: { google_login_group_id: loginGroupId } } : {}),
  };
}

/** Recall's latest status change as our bot state. */
function botState(statusChanges) {
  const last = Array.isArray(statusChanges) && statusChanges.length ? statusChanges[statusChanges.length - 1] : null;
  const code = typeof last?.code === 'string' ? last.code : null;
  const subCode = typeof last?.sub_code === 'string' ? last.sub_code : null;
  let state = 'joining';
  if (code === 'in_waiting_room') state = 'waiting';
  else if (code === 'in_call_recording' || code === 'in_call_not_recording') state = 'in-call';
  else if (code === 'call_ended' || code === 'done' || code === 'fatal') state = 'ended';
  return { state, code, subCode };
}

/** Meet chat from a bot: one plain line, at most 500 characters. */
function chatLine(text) {
  const line = String(text ?? '').replace(/\s+/g, ' ').replace(CONTROL, '').trim();
  return line.length > MAX_CHAT_CHARS ? `${line.slice(0, MAX_CHAT_CHARS - 1)}…` : line;
}

function createRecallClient({
  region, keyFile, readFile = (file) => readSmallFile(file, { ownerOnly: true }),
  fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!REGION.test(String(region))) throw recallError('RECALL_BAD_REGION');
  const base = `https://${region}.recall.ai/api/v1`;

  function readKey() {
    let raw;
    try { raw = readFile(keyFile); } catch (err) {
      throw recallError('RECALL_KEY_UNAVAILABLE', { cause: err?.code || 'unreadable' });
    }
    const key = String(raw).trim();
    if (!KEY_SHAPE.test(key)) throw recallError('RECALL_KEY_UNAVAILABLE', { cause: 'MALFORMED' });
    return key;
  }

  async function request(method, path, body) {
    const key = readKey();
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers: { Authorization: `Token ${key}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw recallError('RECALL_UNREACHABLE', { cause: err?.name || 'error' });
    }
    if (!res.ok) throw recallError(`RECALL_HTTP_${res.status}`, { status: res.status });
    const text = await res.text();
    if (!text) return {};
    try { return JSON.parse(text); } catch { throw recallError('RECALL_BAD_RESPONSE'); }
  }

  function botPath(botId, suffix = '') {
    if (!BOT_ID.test(String(botId))) throw recallError('RECALL_BAD_REQUEST', { field: 'botId' });
    return `/bot/${botId}/${suffix}`;
  }

  return {
    async createBot(args) {
      const body = buildBotRequest(args);
      for (let attempt = 0; ; attempt += 1) {
        try {
          const bot = await request('POST', '/bot/', body);
          if (!BOT_ID.test(String(bot?.id))) throw recallError('RECALL_BAD_RESPONSE');
          return { botId: bot.id };
        } catch (err) {
          if (err.code !== 'RECALL_HTTP_507') throw err;
          if (attempt >= NO_CAPACITY_RETRIES) throw recallError('RECALL_NO_CAPACITY');
          await sleep(NO_CAPACITY_RETRY_MS);
        }
      }
    },
    async leave(botId) {
      await request('POST', botPath(botId, 'leave_call/'));
    },
    async sendChat(botId, text, { pin = false } = {}) {
      const message = chatLine(text);
      if (!message) return;
      await request('POST', botPath(botId, 'send_chat_message/'), { to: 'everyone', message, pin: pin === true });
    },
    async status(botId) {
      const bot = await request('GET', botPath(botId));
      return botState(bot?.status_changes);
    },
  };
}

function header(headers, name) {
  const value = typeof headers?.get === 'function' ? headers.get(name) : headers?.[name];
  return typeof value === 'string' ? value : null;
}

/**
 * True when a request carries a valid Recall signature for this raw body,
 * made within five minutes of `now`.
 */
function verifyRecallRequest({ secret, headers, body, now = Date.now, toleranceS = SIGNATURE_TOLERANCE_S }) {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_')) return false;
  const id = header(headers, 'webhook-id');
  const ts = header(headers, 'webhook-timestamp');
  const signatures = header(headers, 'webhook-signature');
  if (!id || !ts || !signatures || !/^\d{1,12}$/.test(ts)) return false;
  if (Math.abs(now() / 1000 - Number(ts)) > toleranceS) return false;
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  if (!key.length) return false;
  const expected = crypto.createHmac('sha256', key).update(`${id}.${ts}.${String(body ?? '')}`).digest();
  for (const part of signatures.split(' ')) {
    const [version, value] = part.split(',');
    if (version !== 'v1' || !value) continue;
    const given = Buffer.from(value, 'base64');
    if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return true;
  }
  return false;
}

function cleanName(name) {
  if (typeof name !== 'string') return null;
  const clean = name.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_CHARS);
  return clean || null;
}

/**
 * A verified webhook body as one of our events, or null for anything we do
 * not listen to or cannot read.
 */
function parseRecallEvent(payload) {
  const name = payload?.event;
  const inner = payload?.data?.data;
  const botId = payload?.data?.bot?.id;
  const raw = inner?.participant;
  if (typeof name !== 'string' || !inner || !BOT_ID.test(String(botId)) || !raw || !Number.isInteger(raw.id)) return null;
  const participant = { id: raw.id, name: cleanName(raw.name), isHost: raw.is_host === true };
  switch (name) {
    case 'participant_events.join': return { kind: 'participant', action: 'join', botId, participant };
    case 'participant_events.leave': return { kind: 'participant', action: 'leave', botId, participant };
    case 'participant_events.speech_on': return { kind: 'speech', on: true, botId, participant };
    case 'participant_events.speech_off': return { kind: 'speech', on: false, botId, participant };
    case 'participant_events.chat_message': {
      const text = typeof inner.data?.text === 'string' ? inner.data.text.replace(CONTROL, ' ').trim().slice(0, MAX_CHAT_IN_CHARS) : '';
      return text ? { kind: 'chat', botId, participant, text } : null;
    }
    default: return null;
  }
}

module.exports = {
  createRecallClient, buildBotRequest, botState, chatLine, verifyRecallRequest, parseRecallEvent,
  MEET_URL, LISTENED_EVENTS, MAX_CHAT_CHARS,
};
