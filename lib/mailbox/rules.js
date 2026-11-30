'use strict';

// The rules the daemon enforces on messages between role sessions, as pure
// functions over configuration and already-read facts. Storage and delivery
// live in store.js and service.js.

const { createHash } = require('node:crypto');
const { sanitizeDurableStructured } = require('../secret-detect');

const ROLE_ID = /^[a-z][a-z0-9_-]*$/;
const MAILBOX_KEYS = ['enabled', 'intra', 'roles', 'allow', 'mirror', 'limits', 'systemSenders', 'notionRefs', 'assistants'];
// Who may start a message inside this bot: any session (`open`), or only
// configured roles with an allow entry (`roles`, today's rules).
const INTRA_MODES = ['open', 'roles'];
// The maxBodyBytes default is also the ceiling: a mirrored body plus its
// header must fit one Telegram message.
const DEFAULT_LIMITS = Object.freeze({ maxDepth: 2, perPairPerHour: 10, maxBodyBytes: 3500, systemPerHour: 60 });
const MAX_BODY_BYTES = 3500;
// Where each message is posted: nowhere, the target role's topic, or the
// target's and the sending role's topics.
const MIRROR_MODES = new Map([[false, false], [true, 'target'], ['target', 'target'], ['both', 'both']]);
const MAX_ABOUT = 300;
const MAX_KEY_BYTES = 256;
const MAX_REF_BYTES = 512;
const MAX_ORIGIN_NAME = 64;
const MAX_SUMMARY = 120;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
const SYSTEM_ADDRESS = 'system:polygram';
// The daemon's own notices come from system:polygram, so no configured
// sender may take that name.
const RESERVED_SENDER = 'polygram';

// A refusal a caller outside the daemon must classify (retry later or give
// up) carries one of these codes. The strings are a contract with those
// callers, so they never change.
const REFUSAL = Object.freeze({
  disabled: 'MAILBOX_DISABLED',
  passiveDisallowed: 'MAILBOX_PASSIVE_DISALLOWED',
  passiveAskDisallowed: 'MAILBOX_PASSIVE_ASK_DISALLOWED',
  passiveAssistantDisallowed: 'MAILBOX_PASSIVE_ASSISTANT_DISALLOWED',
  passiveQueueFull: 'MAILBOX_PASSIVE_QUEUE_FULL',
  unknownRole: 'MAILBOX_UNKNOWN_ROLE',
  tooLarge: 'MAILBOX_TOO_LARGE',
  rateLimited: 'MAILBOX_RATE_LIMITED',
  notSystemSender: 'MAILBOX_NOT_SYSTEM_SENDER',
  keyConflict: 'MAILBOX_KEY_CONFLICT',
  invalidOrigin: 'MAILBOX_INVALID_ORIGIN',
  unknownAddress: 'MAILBOX_UNKNOWN_ADDRESS',
  notAllowed: 'MAILBOX_NOT_ALLOWED',
  backendUnsupported: 'MAILBOX_BACKEND_UNSUPPORTED',
  // Whether a person is a member of a role's group is not known yet (not
  // fetched since boot, the last lookup failed, or the answer went stale).
  // Transient: retry later. A proven non-member gets notAllowed instead.
  membershipUnknown: 'MAILBOX_MEMBERSHIP_UNKNOWN',
});
const refusal = (code, message) => Object.assign(new Error(message), { code });
const membershipUnknownRefusal = () => refusal(REFUSAL.membershipUnknown,
  'The person\'s membership of the role\'s group is not confirmed yet; nothing was sent. Try again in a few minutes');

const roleAddress = (name) => `role:${name}`;
const bodyHash = (cleanText) => createHash('sha256').update(cleanText).digest('hex');
const systemAddress = (name) => `system:${name}`;
const roleFromAddress = (address) => (typeof address === 'string' && address.startsWith('role:') ? address.slice(5) : null);

// A person's assistant is their direct chat with the bot. Its label names
// whose assistant it is, from the configured key ("dina" → "Dina's assistant").
const assistantName = (key) => key.charAt(0).toUpperCase() + key.slice(1);

// Returns null when the mailbox is absent or not explicitly enabled, so a bot
// without a `mailbox` key behaves exactly as before. Any other problem is a
// configuration error and throws, failing boot. `chats` is the bot's chat
// config, which a person's assistant must name.
function readMailboxConfig(bot, resolveTarget, chats = {}) {
  const settings = bot?.mailbox;
  if (settings?.enabled !== true) return null;
  for (const key of Object.keys(settings)) {
    if (!MAILBOX_KEYS.includes(key)) throw new Error(`Unknown mailbox key ${key}: use ${MAILBOX_KEYS.join(', ')}`);
  }
  const jobs = bot.externalJobs;
  if (jobs?.enabled !== true) throw new Error('Mailbox requires enabled external jobs');
  const roles = new Map();
  const sessions = new Map();
  for (const [name, entry] of Object.entries(settings.roles || {})) {
    if (!ROLE_ID.test(name)) throw new Error(`Invalid mailbox role name ${JSON.stringify(name)}: use lowercase letters, digits, - and _`);
    const about = entry?.about ?? '';
    if (typeof about !== 'string' || about.length > MAX_ABOUT) throw new Error(`Invalid mailbox role about text for ${name}`);
    const route = Object.hasOwn(jobs.routes || {}, name) ? jobs.routes[name] : null;
    if (!route || route.enabled === false) throw new Error(`Mailbox role ${name} has no enabled external-job route`);
    let target;
    try { target = resolveTarget(route, name); }
    catch (error) { throw new Error(`Mailbox role ${name}: ${error.message}`); }
    if (sessions.has(target.sessionKey)) throw new Error(`Mailbox roles ${sessions.get(target.sessionKey)} and ${name} share a session`);
    sessions.set(target.sessionKey, name);
    roles.set(name, Object.freeze({ name, about: about.trim(), routeId: name, target }));
  }
  const allow = new Map();
  for (const [from, list] of Object.entries(settings.allow || {})) {
    if (!roles.has(from) || !Array.isArray(list) || list.some((to) => to !== '*' && !roles.has(to))) {
      throw new Error(`Invalid mailbox allow entry for ${JSON.stringify(from)}: list configured roles or "*"`);
    }
    allow.set(from, new Set(list));
  }
  const systemSenders = settings.systemSenders ?? [];
  if (!Array.isArray(systemSenders) || systemSenders.some((name) => typeof name !== 'string' || !ROLE_ID.test(name))
    || new Set(systemSenders).size !== systemSenders.length) {
    throw new Error('Invalid mailbox systemSenders: list distinct names of lowercase letters, digits, - and _');
  }
  if (systemSenders.includes(RESERVED_SENDER)) throw new Error(`Invalid mailbox systemSenders: ${RESERVED_SENDER} is reserved for the daemon's own notices`);
  // System senders whose `ref` is a Notion page id, so their cards link the
  // page. Opt-in per sender: another sender's id-shaped ref may mean anything.
  const notionRefs = settings.notionRefs ?? [];
  if (!Array.isArray(notionRefs) || notionRefs.some((name) => !systemSenders.includes(name))) {
    throw new Error('Invalid mailbox notionRefs: list system senders from systemSenders whose ref is a Notion page id');
  }
  // A bot with roles keeps today's rules unless it opts into open messaging.
  const intra = settings.intra ?? (roles.size > 0 ? 'roles' : 'open');
  if (!INTRA_MODES.includes(intra)) throw new Error('Mailbox intra must be "open" or "roles"');
  if (intra === 'open' && allow.size > 0) throw new Error('Mailbox allow applies only to intra "roles"; an open bot lets every session message every other');
  // `true` predates the sender line and keeps meaning the target topic only.
  const mirror = MIRROR_MODES.get(settings.mirror ?? true);
  if (mirror === undefined) throw new Error('Mailbox mirror must be true, false, "target" or "both"');
  const limits = { ...DEFAULT_LIMITS };
  for (const [key, value] of Object.entries(settings.limits || {})) {
    if (!Object.hasOwn(DEFAULT_LIMITS, key) || !Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid mailbox limit ${key}`);
    limits[key] = value;
  }
  if (limits.maxBodyBytes > MAX_BODY_BYTES) throw new Error(`Invalid mailbox limit maxBodyBytes: at most ${MAX_BODY_BYTES}`);
  // People's assistants: key → the person's direct chat with the bot, whose
  // chat id is the person's Telegram user id. The chat is checked against the
  // chat config itself; the daemon checks at boot that it runs on the Claude
  // CLI or Codex.
  const assistants = new Map();
  const assistantChats = new Map();
  if (settings.assistants !== undefined) {
    if (intra !== 'roles') throw new Error('Mailbox assistants apply only to intra "roles"');
    // A person sees every message their assistant sends or receives, as a
    // card in their direct chat, so assistants need mirroring on.
    if (mirror === false) throw new Error('Mailbox assistants need mirror on: each person sees their assistant\'s messages as cards');
    if (!settings.assistants || typeof settings.assistants !== 'object' || Array.isArray(settings.assistants)) {
      throw new Error('Mailbox assistants must map a person key to their direct chat id');
    }
    for (const [key, value] of Object.entries(settings.assistants)) {
      const chatId = String(value ?? '');
      if (!ROLE_ID.test(key)) throw new Error(`Invalid mailbox assistant key ${JSON.stringify(key)}: use lowercase letters, digits, - and _`);
      if (roles.has(key)) throw new Error(`Mailbox assistant ${key} has a role's name`);
      if (!/^[1-9]\d*$/.test(chatId) || !Object.hasOwn(chats, chatId)) throw new Error(`Mailbox assistant ${key} must name a configured direct chat`);
      if (sessions.has(chatId)) throw new Error(`Mailbox assistant ${key} is role ${sessions.get(chatId)}'s session`);
      if (assistantChats.has(chatId)) throw new Error(`Mailbox assistants ${assistantChats.get(chatId)} and ${key} share a chat`);
      assistantChats.set(chatId, key);
      assistants.set(key, Object.freeze({ key, chatId, name: assistantName(key), label: `${assistantName(key)}'s assistant` }));
    }
  }
  return Object.freeze({
    roles, intra, mirror, limits: Object.freeze(limits), systemSenders: new Set(systemSenders), notionRefs: new Set(notionRefs), assistants,
    roleForSession: (sessionKey) => sessions.get(sessionKey) ?? null,
    assistantForSession: (sessionKey) => (assistantChats.has(sessionKey) ? assistants.get(assistantChats.get(sessionKey)) : null),
    allowed: (from, to) => from !== to && roles.has(to) && (allow.get(from)?.has('*') || allow.get(from)?.has(to) || false),
  });
}

// Whether a session may start an ask or tell to another session, and how it
// goes: 'deliver' now, or 'await-go' when it must wait for a member's go
// (below). `from` and `to` are session records (lib/mailbox/addresses.js)
// already resolved from the caller's grant and the target's address. In a
// roles bot only a role on the sender's allowlist reaches a role, so "*"
// never reaches a session that is not a role. Replies are checked by
// checkReply instead.
//
// A person's assistant and a role reach each other only when the person is a
// member of the role's Telegram group (`member`, from the membership table).
// The one exception goes from the role's side: a role may send a non-member's
// assistant a one-way tell, held until a member of the role's group says go.
// A non-member's assistant can never start anything to the role.
function checkStart(cfg, { from, to, kind, member = false, membershipKnown = true }) {
  if (kind !== 'ask' && kind !== 'tell') throw new Error('Message kind must be ask or tell');
  if (from.sessionKey === to.sessionKey) throw new Error('A session cannot message itself');
  const fromAssistant = from.assistant != null;
  const toAssistant = to.assistant != null;
  if (fromAssistant && kind === 'ask' && !from.receivable) {
    throw refusal(REFUSAL.backendUnsupported, 'Your session cannot receive a reply: send a tell instead');
  }
  if (!fromAssistant && !toAssistant) {
    const permitted = cfg.intra === 'open' || (from.role !== null && to.role !== null && cfg.allowed(from.role, to.role));
    if (!permitted) throw refusal(REFUSAL.notAllowed, `${from.address} is not allowed to message ${to.address}`);
  }
  if (!to.receivable) throw refusal(REFUSAL.backendUnsupported, `${to.label} cannot receive messages: only Claude CLI and Codex sessions can`);
  if (!fromAssistant && !toAssistant) return 'deliver';
  if (fromAssistant && toAssistant) return 'deliver';
  if (member) return 'deliver';
  if (!membershipKnown) throw membershipUnknownRefusal();
  if (fromAssistant) {
    throw refusal(REFUSAL.notAllowed, `${to.label} is outside your person's groups, or their membership is not confirmed yet: you cannot message it`);
  }
  if (kind === 'tell') return 'await-go';
  throw refusal(REFUSAL.notAllowed, `${to.label}'s person is not in your group, or their membership is not confirmed yet: only a tell, sent after a member's go, is possible`);
}

function nextDepth(currentDepth, maxDepth) {
  const depth = currentDepth + 1;
  if (depth > maxDepth) throw new Error(`Depth limit ${maxDepth} reached: this turn can reply but cannot start a new message`);
  return depth;
}

function checkRate(recentCount, perPairPerHour) {
  if (recentCount >= perPairPerHour) throw refusal(REFUSAL.rateLimited, `Rate limit reached: at most ${perPairPerHour} asks and tells per role pair per hour`);
}

function checkSystemRate(recentCount, systemPerHour) {
  if (recentCount >= systemPerHour) throw refusal(REFUSAL.rateLimited, `Rate limit reached: at most ${systemPerHour} messages per system sender per hour`);
}

function checkSystemSender(cfg, sender) {
  if (typeof sender !== 'string' || !cfg.systemSenders.has(sender)) throw refusal(REFUSAL.notSystemSender, 'Not a system sender listed in mailbox.systemSenders');
  return sender;
}

function checkKey(key) {
  if (typeof key !== 'string' || !key || Buffer.byteLength(key) > MAX_KEY_BYTES) throw new Error(`Idempotency key required: a string of 1 to ${MAX_KEY_BYTES} bytes`);
  return key;
}

const redact = (text) => sanitizeDurableStructured({ body: text }).body;

// The notion.so link of a Notion page id, dashed or as 32 hex digits, in the
// form agent-org's own cards use. Anything else is not a page id.
const NOTION_PAGE_ID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
function notionPageLink(ref) {
  return typeof ref === 'string' && NOTION_PAGE_ID.test(ref) ? `https://www.notion.so/${ref.replace(/-/g, '').toLowerCase()}` : null;
}

// An opaque reference the sender attaches. It is stored and shown to the
// receiving session, so it is redacted like a body.
function cleanRef(ref) {
  if (ref === undefined || ref === null) return null;
  if (typeof ref !== 'string' || !ref.trim() || Buffer.byteLength(ref) > MAX_REF_BYTES) throw new Error(`Invalid ref: a string of 1 to ${MAX_REF_BYTES} bytes`);
  return redact(ref);
}

// A system sender may say a human wrote the message. Such a message runs at
// depth 0, as if the human asked, so the shape is exact: anything but
// {kind:"human", name} with a name of 1 to 64 characters is refused. Control
// characters such as a newline are refused too; format characters such as the
// zero-width joiner inside an emoji sequence are allowed. Returns the redacted
// name, or null when there is no origin.
function cleanOriginName(origin) {
  if (origin === undefined) return null;
  const invalid = () => refusal(REFUSAL.invalidOrigin, `Invalid origin: use {"kind":"human","name":"<1 to ${MAX_ORIGIN_NAME} characters>"}`);
  if (!origin || typeof origin !== 'object' || Array.isArray(origin)) throw invalid();
  const keys = Object.keys(origin);
  if (keys.length !== 2 || origin.kind !== 'human' || !Object.hasOwn(origin, 'name')) throw invalid();
  const { name } = origin;
  if (typeof name !== 'string' || !name.trim() || Array.from(name).length > MAX_ORIGIN_NAME || /\p{Cc}/u.test(name)) throw invalid();
  return redact(name);
}

// The hash a system message is stored under. Without an origin it is the
// body hash, so messages stored before origins existed still match their
// retries; with one, the name is part of what the key must match. The
// prefix holds a NUL, which a JSON encoding never contains, so a body alone
// can never hash like a body with an origin.
const systemMessageHash = (body, originName) => (originName === null
  ? redactedBodyHash(body)
  : bodyHash(`origin\0${JSON.stringify({ body: redact(requireBody(body)), originName })}`));

function cleanSummary(summary) {
  if (summary === undefined) return null;
  const valid = (value) => typeof value === 'string' && value.trim()
    && Array.from(value).length <= MAX_SUMMARY && !/[\p{Cc}\u2028\u2029]/u.test(value);
  if (!valid(summary)) throw new Error(`Invalid summary: use one line of 1 to ${MAX_SUMMARY} characters without controls`);
  const clean = redact(summary);
  if (!valid(clean)) throw new Error(`Invalid redacted summary: exceeds ${MAX_SUMMARY} characters or is not one line`);
  return clean;
}

// Preserve legacy hashes when the optional display metadata is absent.
const summaryMessageHash = (body, summary, originName = null) => (summary === null
  ? systemMessageHash(body, originName)
  : bodyHash(`summary\0${JSON.stringify({ body: redact(requireBody(body)), originName, summary })}`));

function requireBody(body) {
  if (typeof body !== 'string' || !body.trim()) throw new Error('Message body required');
  return body;
}

// The hash a body is stored under: of its redacted text, so two bodies that
// differ only in a secret are the same message.
const redactedBodyHash = (body) => bodyHash(redact(requireBody(body)));

// Redaction happens before anything is persisted, hashed or mirrored, and the
// redacted text must still fit, because placeholders can be longer than what
// they replace.
function cleanBody(body, maxBodyBytes) {
  requireBody(body);
  if (Buffer.byteLength(body) > maxBodyBytes) throw refusal(REFUSAL.tooLarge, `Message body exceeds ${maxBodyBytes} bytes`);
  const clean = redact(body);
  if (Buffer.byteLength(clean) > maxBodyBytes) throw refusal(REFUSAL.tooLarge, `Redacted message body exceeds ${maxBodyBytes} bytes`);
  return clean;
}

// `caller` is the replying session's address: `role:<name>` for a role,
// `session:<sessionKey>` for any other session.
function checkReply({ ask, caller, replied }) {
  if (!ask) throw new Error('No such ask');
  if (ask.kind !== 'ask') throw new Error('That message is not an ask');
  if (ask.to_addr !== caller) throw new Error('That ask is not addressed to this session');
  if (replied) throw new Error('That ask already has a reply');
}

module.exports = {
  readMailboxConfig, checkStart, nextDepth, assistantName, checkRate, cleanBody, bodyHash, checkReply,
  checkSystemSender, checkSystemRate, checkKey, cleanRef, notionPageLink, cleanOriginName, systemMessageHash, cleanSummary, summaryMessageHash, requireBody, redactedBodyHash,
  roleAddress, systemAddress, roleFromAddress, SYSTEM_ADDRESS, DEFAULT_LIMITS, RATE_WINDOW_MS, DUPLICATE_WINDOW_MS, REFUSAL, refusal, membershipUnknownRefusal,
};
