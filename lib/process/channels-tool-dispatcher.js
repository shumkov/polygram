/**
 * channels-tool-dispatcher — adapter between CliProcess's reply tool
 * callback and polygram's existing Telegram delivery primitives.
 *
 * CliProcess calls `toolDispatcher({sessionKey, chatId, threadId,
 * toolName, text, files})` whenever Claude invokes the reply tool over
 * the Channels protocol. This module wires that into:
 *   - lib/telegram/chunk.js     for size-aware splitting
 *   - lib/telegram/deliver.js   for the actual sendMessage loop
 *   - bot.api.sendPhoto/Document for file attachments
 *
 * The dispatcher returns `{ok: boolean, error?: string, message_id?: number}` —
 * CliProcess relays this to the bridge as tool_ack, which surfaces to Claude as
 * the tool's return value (`{ok:true, message_id}` on success so claude can
 * `edit_message` that bubble; error message on failure).
 *
 * Decoupled from polygram.js: factory takes {bot, send, chunkText, logger}
 * — same shape SDK callbacks already use — so it can be tested with fakes
 * and constructed in any caller.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// P0 #2: file-attachment allowlist. Prompt-injected Claude can call
// reply(files: ['/etc/passwd', '~/.ssh/id_rsa', '~/.aws/credentials']) and the
// daemon would happily read + upload to Telegram. Restrict to:
//   - Files under the session's cwd (typically the agent's workspace)
//   - Files under a per-session attachments dir we own (/tmp/polygram-attachments/<sessionKey>/)
//   - Files under /tmp/polygram-attachments/ (claude staging area, shared per host)
// Symlinks are resolved via realpath BEFORE the allowlist check so a symlink in
// an allowed dir pointing at /etc/passwd is rejected.
//
// Override via opts.attachmentAllowlist (absolute paths) if callers need
// additional roots (e.g. a configured uploads dir).
const DEFAULT_ATTACHMENT_BASE = path.join(os.tmpdir(), 'polygram-attachments');

// Review 2026-06-12 hardening: cap files[] per reply so one (possibly
// prompt-injected) call can't fan out unlimited uploads past the per-call
// rate limit; cap the per-session owned-message-id set so the edit-ownership
// tracker can't grow unbounded on a long-lived session.
const MAX_FILES_PER_REPLY = 10;
const OWNED_MSG_CAP = 256;

function isPathUnder(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Validate that a file path is safe to upload.
 *
 * `code` classifies a refusal for callers that report it by kind rather than
 * by message: a missing file and a path outside the roots need different
 * fixes, and an event that cannot tell them apart cannot say which happened.
 *
 * @returns {{ ok: true, resolved: string } | { ok: false, error: string,
 *   code: ('invalid'|'not-found'|'outside-roots'|'not-a-file') }}
 */
function validateAttachmentPath(filePath, allowedRoots) {
  if (typeof filePath !== 'string' || !filePath) {
    return { ok: false, error: 'path must be non-empty string', code: 'invalid' };
  }
  if (!path.isAbsolute(filePath)) {
    return { ok: false, error: 'path must be absolute', code: 'invalid' };
  }
  let resolved;
  try {
    resolved = fs.realpathSync(filePath);
  } catch (err) {
    return {
      ok: false,
      error: `realpath failed: ${err.code || err.message}`,
      code: err.code === 'ENOENT' || err.code === 'ENOTDIR' ? 'not-found' : 'invalid',
    };
  }
  // Reject any traversal outside the allowed roots
  const allowed = allowedRoots.some(root => {
    try {
      const rootReal = fs.realpathSync(root);
      return resolved === rootReal || isPathUnder(resolved, rootReal);
    } catch { return false; }
  });
  if (!allowed) {
    return { ok: false, error: `path outside allowed roots: ${resolved}`, code: 'outside-roots' };
  }
  // Reject directories (would upload nothing meaningful)
  let st;
  try { st = fs.statSync(resolved); }
  catch (err) { return { ok: false, error: `stat failed: ${err.message}`, code: 'invalid' }; }
  if (!st.isFile()) {
    return { ok: false, error: 'path is not a regular file', code: 'not-a-file' };
  }
  return { ok: true, resolved };
}

// The agent-facing words for each reason a reply's inline media did not go
// out. The codes come from the rich delivery strategy and the media resolver;
// the wording lives here because this is where the agent is answered, and
// because this module must not require the rich modules (they require it).
const MEDIA_REJECTION_TEXT = Object.freeze({
  'not-found': 'file not found',
  'outside-roots': 'outside allowed roots',
  unparsed: 'unparsed image (spaces in the path? wrap it in <…>; not an image? put it in `code`)',
  'wrapper-spaces': "paths inside a collage/slideshow can't contain spaces; rename the file",
  extension: 'extension: use .jpg, .jpeg, .png, .webp, .mp4 or .gif',
  'too-large': 'size: over the per-file limit',
  'total-budget': "size: the reply's media together are over the per-reply limit",
  'media-cap': `too many images: at most ${MAX_FILES_PER_REPLY} per reply`,
  'not-absolute': 'not an absolute local path',
  'empty-src': 'empty path',
  'url-local-api': 'a URL; use a local file',
  unreadable: 'the file could not be read',
  path: 'path refused',
  unresolved: 'the file could not be checked',
  nested: 'image inside a link, heading, table or styled text; put it on its own line',
  'literal-syntax': 'the reply also shows image syntax as text (inside `code`?), so its images cannot be sent',
  'rich-unavailable': 'inline images are unavailable in this chat right now; send the file with files:',
  'too-long': 'the reply is too long to carry inline images; shorten or split it',
  'source-changed': 'the file changed while sending',
  'not-sent': 'the rich message failed, so the text went out without its images',
  streamed: 'a streamed reply cannot carry images; send the image alone with files:',
});

// Orchestra empties the per-session attachments folder when a turn ends. A
// path there that no longer exists was almost always staged in an earlier
// turn, and the fix is to stage it again — say so, or the agent retries the
// same dead path.
function isInSessionStaging(src, sessionKey) {
  const sk = String(sessionKey || '');
  if (!sk || typeof src !== 'string' || !path.isAbsolute(src)) return false;
  const root = path.join(DEFAULT_ATTACHMENT_BASE, sk);
  const roots = [root];
  try { roots.push(fs.realpathSync(root)); } catch { /* purged with the session */ }
  const target = path.resolve(src);
  return roots.some((r) => isPathUnder(target, r));
}

function describeMediaRejections(items, sessionKey) {
  return items.map((item) => {
    const src = typeof item?.src === 'string' && item.src ? item.src : (item?.caption || 'image');
    let why = MEDIA_REJECTION_TEXT[item?.reason] || String(item?.reason || 'rejected');
    if (item?.reason === 'not-found' && isInSessionStaging(src, sessionKey)) {
      why += '; files in the attachments folder are removed when a turn ends; '
        + 'copy the file there again right before sending';
    }
    return `${src} (${why})`;
  }).join('; ');
}

const plural = (n, one, many) => (n === 1 ? one : many);

// Nothing went out: the strategy refused the reply before sending it.
function refusedReplyError(items, sessionKey) {
  const n = items.length;
  if (n === 0) return 'reply not sent: its inline media could not be delivered';
  return `reply not sent: ${n} ${plural(n, 'image', 'images')} could not be sent: `
    + `${describeMediaRejections(items, sessionKey)}. Nothing was delivered — fix `
    + `${plural(n, 'it', 'them')} (or remove the image syntax) and send the reply again.`;
}

// The text went out; some media did not.
function lostMediaNote(items, sessionKey, messageId) {
  const n = items.length;
  const id = messageId != null ? `message_id ${messageId}; ` : '';
  return `the text was delivered (${id}do not send it again), but ${n} `
    + `${plural(n, 'image was', 'images were')} not: ${describeMediaRejections(items, sessionKey)}. `
    + `Send ${plural(n, 'it', 'them')} with files: or in a follow-up reply.`;
}

/**
 * @param {object} deps
 * @param {object} deps.bot                        — grammy Bot instance
 * @param {Function} deps.send                     — tg(bot, method, params, meta) sender wrapper
 * @param {Function} deps.chunkText                — (text, maxLen?) → string[] chunks (chunkMarkdownText)
 * @param {Function} deps.deliverReplies           — async ({ bot, send, chatId, threadId, chunks, replyToMessageId, meta, logger }) → { sent, failed }
 * @param {Function} deps.parseResponse            — Review F#1: text → { text, sticker, stickers[], reaction, reactions[], ... }; required so [sticker:NAME] / [react:EMOJI] don't leak as literal text
 * @param {Function} deps.sanitizeAssistantReply   — Review F#1: text → { text, replaced, original? }; required so CLI canned strings (`No response requested.`) are intercepted
 * @param {Function} [deps.processAndDeliverAgentText] — Review F#1: defaults to lib/telegram/process-agent-reply.js helper; DI-overridable for tests
 * @param {Function} [deps.makeDeliverText]        — ({sessionKey, sessionCwd, allowedRoots, chatId, threadId, interim, turnId}) → deliverText
 *   strategy for the reply pipeline (see process-agent-reply.js). Built per call because
 *   sessionCwd, the allowed roots, the interim flag, and the turn id are only known here.
 *   Injected rather
 *   than required: rich-media.js requires THIS module, so importing the rich modules from
 *   here would close a require cycle.
 * @param {Function} [deps.projectFallbackText]    — (text, {chatId, threadId}) → text;
 *   chat-level hygiene for the chunked path, applied independently of the rich strategy
 * @param {Function} [deps.onFinalReplyDelivered]  — ({sessionKey, turnId, text, redactions}) → void; called once per
 *   delivered reply that is the turn's answer: not interim, at least one bubble sent, text neither
 *   replaced by the sanitizer nor emptied by the strategy. `text` is the parsed, sanitized body;
 *   `turnId` is null when the model did not name its turn; `redactions` are the literals the
 *   agent flagged as secret, which the text may still repeat
 * @param {Function} [deps.logEvent]               — (kind, detail) → void; piped into the helper for canned-reply-suppressed forensics
 * @param {object} [deps.logger=console]
 * @param {number} [deps.maxChunkLen=4000]         — TG hard cap is 4096; leave headroom for HTML wrapping
 * @param {string[]} [deps.attachmentAllowlist]    — additional absolute-path roots files may live under (extends defaults)
 * @returns {Function} dispatcher
 */
function createChannelsToolDispatcher({
  bot,
  send,
  chunkText,
  deliverReplies,
  parseResponse,
  sanitizeAssistantReply,
  processAndDeliverAgentText,
  makeDeliverText = null,
  // Network error shapes can embed the request URL, which carries the bot
  // token. Injected so this module stays free of telegram-layer imports.
  redactError = (s) => s,
  // (text, {chatId, threadId}) → text. Chat-level text hygiene for whatever
  // the chunked path ends up delivering. Separate from makeDeliverText on
  // purpose: it must still apply when that strategy cannot be built or fails.
  projectFallbackText = null,
  // 0.15: (secret, {chat_id, thread_id}) → { redacted } — wipes an agent-flagged
  // secret ([redact:<secret>]) from the stored inbound. Optional; omitted in
  // tests / legacy callers (the helper no-ops when undefined).
  redactInbound = null,
  // Rich rendering for `edit_message`: { plan, edit } (see rich-edit-dispatch.js).
  // Injected for the same reason the reply path's strategy is — rich-media.js
  // requires this module, so requiring the rich modules here is a cycle.
  // Omitted, every edit is plain, exactly as before.
  richEdit = null,
  // (chatId, messageId, text) → void. An edit rewrites the bubble but never
  // revisited its `messages` row, so the transcript kept whatever the original
  // send captured. Called on success only.
  persistEditedText = null,
  onFinalReplyDelivered = null,
  logEvent = null,
  logger = console,
  maxChunkLen = 4000,
  attachmentAllowlist = [],
} = {}) {
  if (!bot) throw new TypeError('channels-tool-dispatcher: bot required');
  if (typeof send !== 'function') throw new TypeError('channels-tool-dispatcher: send required');
  if (typeof chunkText !== 'function') throw new TypeError('channels-tool-dispatcher: chunkText required');
  if (typeof deliverReplies !== 'function') throw new TypeError('channels-tool-dispatcher: deliverReplies required');
  if (typeof parseResponse !== 'function') throw new TypeError('channels-tool-dispatcher: parseResponse required (Review F#1)');
  if (typeof sanitizeAssistantReply !== 'function') throw new TypeError('channels-tool-dispatcher: sanitizeAssistantReply required (Review F#1)');

  // Review F#1: route reply text through the shared agent-reply pipeline so
  // parseResponse + sanitizeAssistantReply + chunkMarkdownText + deliverReplies
  // + inline sticker/reaction handling fire uniformly with SDK/tmux callers.
  // Pre-fix the dispatcher did raw `chunkText` + `deliver()`, leaking
  // [sticker:NAME], [react:EMOJI], and `No response requested.` as literal
  // text into Telegram.
  const deliverAgent = processAndDeliverAgentText
    || require('../telegram/process-agent-reply').processAndDeliverAgentText;

  // Per-session set of message_ids THIS session created (via reply/edit).
  // edit_message may only target an owned bubble — a prompt-injected
  // edit_message can't tamper with a message it didn't send, or another
  // session's bubble (review 2026-06-12). Bounded per session (insertion-order
  // eviction) so a long session can't grow it without limit.
  const ownedMessageIds = new Map();   // sessionKey → Set<number>
  // The dispatcher is created once per daemon and shared by every CliProcess,
  // so the OUTER map also needs a bound: one entry per sessionKey ever seen,
  // never dropped on session kill/eviction → slow unbounded growth on a
  // long-lived multi-chat bot. Insertion-order eviction; re-touching a key
  // re-inserts it so active sessions stay resident.
  const OWNED_SESSION_CAP = 128;
  const rememberOwned = (sk, id) => {
    if (id == null || sk == null) return;
    const n = Number(id);
    if (!Number.isFinite(n)) return;
    let set = ownedMessageIds.get(sk);
    if (!set) { set = new Set(); }
    else ownedMessageIds.delete(sk);   // re-insert → freshest in iteration order
    ownedMessageIds.set(sk, set);
    while (ownedMessageIds.size > OWNED_SESSION_CAP) {
      ownedMessageIds.delete(ownedMessageIds.keys().next().value);
    }
    set.add(n);
    while (set.size > OWNED_MSG_CAP) set.delete(set.values().next().value);
  };
  const ownsMessage = (sk, id) => ownedMessageIds.get(sk)?.has(Number(id)) === true;

  return async function channelsToolDispatcher(call) {
    const { sessionKey, chatId, threadId, toolName, text, files, sourceMsgId, maxOutboundFileBytes, messageId } = call;

    // 0.13: `edit_message` edits a previously-sent bubble in place — the
    // progressive-status primitive. claude gets the message_id from the
    // `reply` tool's result (returned below) and edits it as work proceeds.
    // A single edit is one bubble (no chunking); the `send` wrapper already
    // does markdown→HTML and tolerates "message is not modified".
    if (toolName === 'edit_message') {
      if (!chatId) return { ok: false, error: 'edit_message.chat_id missing' };
      if (messageId == null) return { ok: false, error: 'edit_message.message_id missing' };
      if (typeof text !== 'string' || text.length === 0) {
        return { ok: false, error: 'edit_message.text missing or empty' };
      }
      // Same agent-text hygiene as reply, minus chunking/delivery: strip inline
      // [sticker:…]/[react:…] markers and intercept canned strings so neither
      // leaks as literal text into the edited bubble.
      let clean = text;
      try { const p = parseResponse(text); if (p && typeof p.text === 'string') clean = p.text; } catch { /* keep raw */ }
      try { const s = sanitizeAssistantReply(clean); if (s && typeof s.text === 'string') clean = s.text; } catch { /* keep */ }
      // Whitespace-only counts as empty: it reaches tg()'s guard as a failure
      // the agent can do nothing with, and the media check below reads as a
      // lie about why when the text never had anything in it.
      if (clean.trim().length === 0) return { ok: false, error: 'edit_message.text empty after sanitize' };

      // Rich or plain is settled BEFORE the length gate, because the two modes
      // carry different caps: a rich-eligible edit runs to the rich ceiling,
      // everything else to the single-bubble one. Planning is pure — no
      // network — so an over-cap edit can be refused with something the agent
      // can act on instead of Telegram's raw "message is too long" arriving
      // from the plain fallback of a rich attempt that already rewrote the
      // bubble. A planner that fails costs the structure, never the edit.
      // The seed is what a failed or malformed planner falls back to, so it
      // gets the same chat-level hygiene the chunked reply path gets: in a
      // rich-enabled chat this is the difference between a degraded edit and
      // one that renders an absolute local path into the bubble. Projection
      // failing must not cost the edit either, so it degrades to the raw text
      // the tool has always sent.
      let plan = { mode: 'plain', text: clean, maxLen: maxChunkLen };
      if (typeof projectFallbackText === 'function') {
        try {
          const projected = projectFallbackText(clean, { chatId, threadId });
          if (typeof projected === 'string') plan = { ...plan, text: projected };
        } catch (err) {
          logger.error?.(`[channels-tool-dispatcher] ${sessionKey} edit fallback projection failed: ${redactError(String(err?.message || err))}`);
        }
      }
      if (richEdit && typeof richEdit.plan === 'function') {
        try {
          const planned = richEdit.plan({ chatId, threadId, text: clean, plainMaxLen: maxChunkLen });
          if (planned && typeof planned.text === 'string' && Number.isFinite(planned.maxLen)) {
            // A rich plan is only a rich plan if it carries blocks. Taking one
            // on trust means discovering the omission from inside the try
            // below — AFTER the edit landed — and reporting ok:false on a
            // delivered edit. Demoted whole: the rich CEILING travels with the
            // blocks, never with the mode alone.
            plan = (planned.mode === 'rich' && !(Array.isArray(planned.blocks) && planned.blocks.length > 0))
              ? { mode: 'plain', text: planned.text, maxLen: maxChunkLen }
              : planned;
          }
        } catch (err) {
          logger.error?.(`[channels-tool-dispatcher] ${sessionKey} rich edit planning failed: ${redactError(String(err?.message || err))}`);
        }
      }
      const body = plan.text;
      // A rich-enabled chat renders the media-stripped body, so an edit that
      // was nothing but media has nothing left to say. Refuse it here rather
      // than let an empty text reach tg()'s guard — and say why, since media
      // cannot be added by an edit at all.
      if (body.trim().length === 0) {
        return { ok: false, error: 'edit_message.text has no text left after media was stripped — an edit renders text only; send media with reply(files:)' };
      }
      if (body.length > plan.maxLen) {
        return { ok: false, error: `edit text too long (${body.length} > ${plan.maxLen}); a message edit is a single bubble — use reply for long content` };
      }
      // Ownership gate (review 2026-06-12): only edit a bubble THIS session
      // created (got its id from a reply/edit result). Blocks a prompt-injected
      // edit_message from tampering with an arbitrary or cross-session message.
      if (!ownsMessage(sessionKey, messageId)) {
        logger.warn?.(`[channels-tool-dispatcher] ${sessionKey} edit_message DENIED: message_id ${messageId} not owned by this session`);
        return { ok: false, error: `message_id ${messageId} was not created by this session — edit_message can only target a bubble you sent` };
      }
      try {
        if (plan.mode === 'rich') {
          // Rethrows transients by contract (the streamer's retry logic wants
          // them); this catch is what keeps that from crossing the tool
          // boundary as an unhandled rejection instead of an ack.
          await richEdit.edit({
            chatId, threadId, messageId, blocks: plan.blocks, sourceText: body,
          });
        } else {
          const params = { chat_id: chatId, message_id: messageId, text: body };
          if (threadId) params.message_thread_id = threadId;
          await send(bot, 'editMessageText', params, {
            source: 'channels-tool-dispatcher',
            sessionKey,
            sourceMsgId,
            toolName,
          });
        }
        rememberOwned(sessionKey, messageId);   // keep ownership across re-edits
        // The bubble now says something the stored row does not. Persisting is
        // the lesser half of this call: a throw here must not turn a delivered
        // edit into a reported failure.
        try { persistEditedText?.(chatId, messageId, body); }
        catch (err) {
          logger.error?.(`[channels-tool-dispatcher] ${sessionKey} edit transcript update failed: ${err.message}`);
        }
        return { ok: true, message_id: messageId };
      } catch (err) {
        // Network error shapes can embed the request URL, which carries the
        // bot token — and this string goes straight back to the agent.
        const detail = redactError(String(err?.message || err));
        logger.error?.(`[channels-tool-dispatcher] ${sessionKey} edit_message failed: ${detail}`);
        // The one over-cap case that cannot be caught before the network: the
        // SERVER refused the rich render, and rich-edit's plain fallback then
        // carried a body past the single-bubble cap. Telegram's own "message
        // is too long" is true but unactionable here — it reads as a bug in
        // the agent's length arithmetic when the real story is that the
        // structure it counted on was refused.
        if (plan.mode === 'rich' && body.length > maxChunkLen) {
          return {
            ok: false,
            error: `rich rendering was refused for this edit and the text (${body.length} chars) is past the `
              + `plain single-bubble limit of ${maxChunkLen} — shorten it or send it as a reply (${detail})`,
          };
        }
        return { ok: false, error: detail };
      }
    }

    if (toolName !== 'reply') {
      // `reply` + `edit_message` route here. `react` (and any future tool)
      // is not yet implemented (Decision #10 / 0.13 follow-on).
      return { ok: false, error: `unsupported tool: ${toolName}` };
    }

    if (typeof text !== 'string' || text.length === 0) {
      return { ok: false, error: 'reply.text missing or empty' };
    }
    if (!chatId) {
      return { ok: false, error: 'reply.chat_id missing' };
    }

    try {
      // ONE roots array per reply, computed here and used by BOTH the files:
      // validation below and whatever the delivery strategy uploads. Two
      // computations would be two trust boundaries: a path the reply tool may
      // upload must be exactly a path rich media may upload, for this call.
      const allowedRoots = buildAllowedRoots({
        sessionKey,
        sessionCwd: call.sessionCwd,
        extraRoots: attachmentAllowlist,
      });

      // Per-call delivery strategy: sessionCwd (and so the roots any media
      // would be validated against) is known only here, never at construction
      // time. Building it is optional in the strictest sense — if it fails,
      // the reply must still go out by the path that has always worked, so a
      // throw here degrades to no strategy rather than to a failed reply.
      let deliverText = null;
      if (typeof makeDeliverText === 'function') {
        try {
          deliverText = makeDeliverText({
            sessionKey, sessionCwd: call.sessionCwd || null, chatId, threadId,
            // The paths this call may upload. Passed rather than rebuilt: a
            // strategy recomputing them from config would silently widen the
            // set if config drifted after the session was spawned.
            allowedRoots,
            // A status update, not the turn's answer: a strategy holding a live
            // preview must not let an interim reply consume the bubble the real
            // answer is still being written into.
            interim: call.interim === true,
            // The turn this reply names, so a strategy holding per-turn state
            // can refuse a late reply from an earlier turn.
            turnId: call.turnId ?? null,
          });
        } catch (err) {
          logger.error?.(`[channels-tool-dispatcher] delivery strategy unavailable: ${err.message}`);
          logEvent?.('deliver-strategy-error', {
            chat_id: chatId, thread_id: threadId, session_key: sessionKey,
            phase: 'factory',
            error: redactError(String(err?.message || err)).slice(0, 200),
          });
        }
      }

      // Review F#1: helper does parse → sanitize → chunk → deliver →
      // inline-sticker → reaction in one place. summary.deliverResult is
      // null if the post-parse text was empty (solo sticker/reaction).
      const summary = await deliverAgent({
        text,
        bot,
        tg: send,
        chatId,
        threadId,
        deliverText,
        redactError,
        sanitizeFallbackText: typeof projectFallbackText === 'function'
          ? (body) => projectFallbackText(body, { chatId, threadId })
          : null,
        replyToMessageId: sourceMsgId || null,
        applyReactions: sourceMsgId != null,
        source: 'channels-tool-dispatcher',
        meta: { sessionKey, sourceMsgId, toolName },
        parseResponse,
        sanitizeAssistantReply,
        chunkMarkdownText: chunkText,
        deliverReplies,
        chunkBudget: maxChunkLen,
        logEvent,
        sessionKey,
        logger,
        redactInbound,
      });

      // Refused before anything went out — files: included, so the agent's
      // corrected resend is the first and only delivery.
      if (summary.refused) {
        return { ok: false, error: refusedReplyError(summary.mediaRejected || [], sessionKey) };
      }
      const lostMedia = Array.isArray(summary.mediaRejected) ? summary.mediaRejected : [];

      const dr = summary.deliverResult;
      if (dr && dr.failed?.length > 0) {
        const failedDetail = dr.failed.map(f => f.error?.message || 'unknown').join(', ');
        const totalChunks = (dr.sent?.length || 0) + dr.failed.length;
        return { ok: false, error: `delivered ${dr.sent?.length || 0} of ${totalChunks} chunks; failed: ${failedDetail}` };
      }

      // The turn's answer went out in full. Reported before the attachment
      // and lost-media outcomes below: those concern files, and the text the
      // user is reading is already delivered either way.
      if (typeof onFinalReplyDelivered === 'function'
          && call.interim !== true
          && (dr?.sent?.length ?? 0) > 0
          && !summary.sanitizerReplaced
          && !summary.emptiedByStrategy
          && summary.text) {
        try {
          onFinalReplyDelivered({
            sessionKey,
            turnId: call.turnId ?? null,
            text: summary.text,
            redactions: summary.redactions || [],
          });
        } catch (err) {
          logger.error?.(`[channels-tool-dispatcher] ${sessionKey} final-reply callback failed: ${err.message}`);
        }
      }

      // 0.13: surface the FIRST delivered bubble's message_id so claude can
      // edit_message it for progressive status. deliver.js pushes numeric ids;
      // tolerate the {message_id} object shape too. null for solo sticker/reaction.
      const firstSent = dr && Array.isArray(dr.sent) ? dr.sent.find(x => x != null) : null;
      const replyMessageId = (firstSent && typeof firstSent === 'object') ? firstSent.message_id : firstSent;
      // Remember every delivered bubble so claude can edit_message any of them
      // (the ownership gate above) — not just the first one returned.
      if (dr && Array.isArray(dr.sent)) {
        for (const s of dr.sent) {
          rememberOwned(sessionKey, (s && typeof s === 'object') ? s.message_id : s);
        }
      }

      // File attachments — sent as separate messages AFTER the text.
      // Photos for image MIMEs, Documents for everything else (matches
      // the official Telegram channels plugin behavior).
      // P0 #2: every path validated against an allowlist of safe roots
      // BEFORE any disk read or upload. Symlinks resolved via realpath.
      // Files outside the allowlist are rejected with a logged warning;
      // upload is NEVER attempted, so prompt-injected /etc/passwd, SSH
      // keys, and AWS creds can't leak to Telegram.
      const failedAttachments = [];
      if (Array.isArray(files) && files.length > 0) {
        // Cap the per-reply fan-out (review 2026-06-12): a single (possibly
        // injected) call attaching dozens of files would bypass the per-call
        // rate limit. Process the first MAX_FILES_PER_REPLY; surface the rest.
        let toAttach = files;
        if (files.length > MAX_FILES_PER_REPLY) {
          toAttach = files.slice(0, MAX_FILES_PER_REPLY);
          for (const extra of files.slice(MAX_FILES_PER_REPLY)) {
            failedAttachments.push({ path: extra, error: `too many files in one reply (max ${MAX_FILES_PER_REPLY}); send the rest in a follow-up` });
          }
        }
        for (const filePath of toAttach) {
          const check = validateAttachmentPath(filePath, allowedRoots);
          if (!check.ok) {
            logger.warn?.(
              `[channels-tool-dispatcher] file attach REJECTED for sessionKey=${sessionKey} ` +
              `path=${JSON.stringify(filePath)} reason=${check.error}`,
            );
            failedAttachments.push({ path: filePath, error: check.error });
            continue;
          }
          // Backend/chat-derived upload cap. Reject oversize BEFORE upload with
          // a clear error (vs Telegram's cryptic 413/"file is too big") so
          // claude can convert/compress and retry. maxOutboundFileBytes is
          // undefined for non-channels callers → no cap (Telegram still gates).
          if (typeof maxOutboundFileBytes === 'number' && maxOutboundFileBytes > 0) {
            let size = 0;
            try { size = fs.statSync(check.resolved).size; } catch {}
            if (size > maxOutboundFileBytes) {
              const mb = (n) => (n / (1024 * 1024)).toFixed(1);
              const err = `file too large to send: ${mb(size)}MB > ${mb(maxOutboundFileBytes)}MB limit`;
              logger.warn?.(`[channels-tool-dispatcher] ${err} (${check.resolved})`);
              failedAttachments.push({ path: filePath, error: err });
              continue;
            }
          }
          try {
            const ext = path.extname(check.resolved).toLowerCase();
            // Deliberately broader than rich-media.js's PHOTO_EXTENSIONS:
            // sendPhoto accepts .gif as a photo message, while a rich
            // photo BLOCK cannot carry an animation.
            const isImage = ['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext);
            const method = isImage ? 'sendPhoto' : 'sendDocument';
            const fieldName = isImage ? 'photo' : 'document';
            const params = {
              chat_id: chatId,
              // { source } envelope → grammy InputFile in tg()'s coerceFileParams.
              // Pre-fix this bare object reached grammy unrecognized and every
              // upload 400'd with "Wrong port number" (file-send never worked).
              [fieldName]: { source: check.resolved, filename: path.basename(check.resolved) },
            };
            if (threadId) params.message_thread_id = threadId;
            await send(bot, method, params, {
              source: 'channels-tool-dispatcher',
              sessionKey,
              sourceMsgId,
            });
          } catch (err) {
            logger.warn?.(`[channels-tool-dispatcher] file attach failed for ${check.resolved}: ${err.message}`);
            failedAttachments.push({ path: filePath, error: err.message });
            // Continue with other files — partial delivery beats whole-call failure.
          }
        }
      }

      // Nothing survived projection, so no bubble was sent. Attachments are
      // evaluated FIRST: a reply carrying files has delivered something even
      // when its text projected away, and telling an agent to "use files:"
      // when it just did is both wrong and unactionable.
      if (summary.emptiedByStrategy) {
        const attachedCount = (Array.isArray(files) ? files.length : 0) - failedAttachments.length;
        if (attachedCount > 0) {
          return { ok: true, message_id: null };
        }
        return {
          ok: false,
          error: Array.isArray(files) && files.length > 0
            ? `reply contained no deliverable text and every attachment failed: ${
              failedAttachments.map(f => `${f.path} (${f.error})`).join('; ')}`
            : 'reply contained no deliverable text — send the answer as text, '
              + 'or attach the file via files:',
        };
      }

      // Media the text went out without. ok:false is the only result the
      // agent is guaranteed to read (the bridge forwards `error` on failure
      // alone), so a partial delivery is reported as one — with the delivered
      // message_id, so it edits or follows up instead of resending the text.
      const mediaNote = lostMedia.length > 0
        ? lostMediaNote(lostMedia, sessionKey, replyMessageId ?? null)
        : null;

      // R9: surface file-attach failures so Claude knows what didn't land.
      if (failedAttachments.length > 0) {
        return {
          ok: false,
          error: `${failedAttachments.length} of ${files.length} file(s) failed: ` +
                 failedAttachments.map(f => `${f.path} (${f.error})`).join('; ') +
                 (mediaNote ? `; also ${mediaNote}` : ''),
          ...(mediaNote ? { message_id: replyMessageId ?? null } : {}),
        };
      }
      if (mediaNote) return { ok: false, error: mediaNote, message_id: replyMessageId ?? null };
      return { ok: true, message_id: replyMessageId ?? null };
    } catch (err) {
      logger.error?.(`[channels-tool-dispatcher] ${sessionKey} dispatch failed: ${err.message}`);
      return { ok: false, error: err.message };
    }
  };
}

/**
 * Build the per-call allowed-roots list. Includes:
 *   - /tmp/polygram-attachments/<sessionKey>/ (per-session staging)
 *   - sessionCwd if provided (the agent's workspace)
 *   - extraRoots passed from createChannelsToolDispatcher options
 *
 * DEFAULT_ATTACHMENT_BASE itself is deliberately NOT a root — see the
 * security note below.
 *
 * Caller is expected to ensure DEFAULT_ATTACHMENT_BASE / the per-session
 * dir exist if Claude will write to them. We don't create them here —
 * realpath() on a nonexistent root fails and the validator rejects, which
 * is the safe default.
 */
function buildAllowedRoots({ sessionKey, sessionCwd = null, extraRoots = [] }) {
  const roots = [];
  // SECURITY (review 2026-06-12): allow ONLY this session's own staging subdir,
  // never the shared DEFAULT_ATTACHMENT_BASE parent. All sessions' claude procs
  // run as the same uid, so a base-level root let session A send a file staged
  // under session B (/tmp/polygram-attachments/<B>/…) → cross-chat exfiltration.
  // A falsy sessionKey would collapse path.join(BASE,'') back to BASE, so skip
  // the staging root entirely when it's missing (only sessionCwd/extras remain).
  const sk = String(sessionKey || '');
  if (sk) roots.push(path.join(DEFAULT_ATTACHMENT_BASE, sk));
  if (sessionCwd) roots.push(sessionCwd);
  if (Array.isArray(extraRoots)) {
    for (const r of extraRoots) {
      if (typeof r === 'string' && path.isAbsolute(r)) roots.push(r);
    }
  }
  return roots;
}

module.exports = {
  createChannelsToolDispatcher,
  // The reply's attachment fan-out ceiling, shared with the reply tool's
  // media wiring so a reply can't route more media through image syntax than
  // through files:.
  MAX_FILES_PER_REPLY,
  // exported for unit testing
  validateAttachmentPath,
  buildAllowedRoots,
  DEFAULT_ATTACHMENT_BASE,
};
