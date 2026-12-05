#!/usr/bin/env node
/**
 * Telegram Bridge for Claude Code — Persistent Sessions
 *
 * Each chat gets a long-lived `@anthropic-ai/claude-agent-sdk` Query
 * held warm in lib/process-manager-sdk.js. No cold start; full prompt
 * caching across turns.
 *
 * Architecture:
 *   Telegram (grammy long-poll) → polygram receives message
 *   → looks up per-chat config (model, effort, agent, cwd)
 *   → routes to the per-chat Query via pm.send / pm.injectUserMessage
 *   → streams the assistant reply back to the chat live
 *   → writes every in/out message to per-bot SQLite (source of truth)
 *
 * Chat commands: /model, /effort, /config, /context, /compact,
 *                /new, /reset, /reload, /agent, /stop.
 */

'use strict';

const { Bot } = require('grammy');
const fs = require('fs');
const path = require('path');
const processGuard = require('@shumkov/orchestra').processGuard;
const dbClient = require('./lib/db');
const {
  migrateJsonToDb, getClaudeSessionId, resolveProviderSessionForSpawn,
  resolveSessionForSpawn,
} = require('./lib/db/sessions');
const { buildPromptParts, resolvePromptBackend } = require('./lib/prompt');
const { countInFlight, listWorkingSessions } = require('./lib/queue-utils');
const { createIpcHandlers } = require('./lib/ipc/handlers');
const { createExternalJobService } = require('./lib/external-jobs/service');
const { prepareReport, createReportDelivery } = require('./lib/external-jobs/delivery');
const { createExternalJobRuntime, createExternalJobTargetResolver, createAutomationCommandHandler, isAutomationOperator, isAutomationDestination, pauseAutomationSession, stopPausesAutomation } = require('./lib/external-jobs/runtime');
const {
  buildQualificationEvent,
} = require('./lib/ops/clean-restart-qualification');
const {
  createForegroundCanaryAuthorizer,
} = require('./lib/ops/foreground-canary-target');
const {
  createDeployRestartHandler,
} = require('./lib/ops/deploy-restart-handler');
const { classifyOrphanSweep } = require('./lib/ops/tmux-preflight');
const {
  parseSystemdInvocationId,
  lifecycleDetail,
} = require('./lib/ops/systemd-invocation');
const { createDaemonIdentity } = require('./lib/ops/daemon-identity');
const packageMetadata = require('./package.json');
const { filterAttachments, inboundFilterOpts, resolveFileCaps, resolveMaxFileOverride } = require('./lib/attachments');
// 0.9.0: SDK ProcessManager is the only pm. CLI pm
// (lib/process-manager.js) deleted in commit 6.
// Both implementations expose the same public API (constructor +
// callbacks), so the rest of polygram.js doesn't branch beyond the
// pick-at-startup. Phase 4 deletes the CLI version after Phase 5
// soak proves SDK stable. See docs/0.8.0-architecture-decisions.md.
// 0.10.0: ProcessManager is generic (collection + LRU + dispatch).
// Process subclasses (SdkProcess now, TmuxProcess in Phase 2) provide
// per-session mechanics. The pre-0.10.0 monolithic ProcessManagerSdk
// is deleted; SdkProcess inherits its per-entry guts.
const { ProcessManager } = require('@shumkov/orchestra');
const { createProcessFactory, pickBackend } = require('@shumkov/orchestra');
const { checkClaudeAuthHealth } = require('@shumkov/orchestra').claudeBin;
const {
  validateClaudeCliAuthSource,
  needsNativeClaudeAuth,
  hasNativeClaudeRuntime,
  assertExternalClaudeCliReady,
} = require('./lib/ops/claude-auth-health');
const { extractAssistantText } = require('@shumkov/orchestra');
// 0.11.0: channels backend tool dispatcher — adapts CliProcess's reply
// tool callback into polygram's existing chunkText + deliverReplies primitives.
// ADV-14: chunkMarkdownText (fence-aware) is imported once below (~line 88)
// and reused by createChannelsToolDispatcher inside main() — Claude replies
// containing code blocks or HTML-style tags aren't split mid-element by the
// size cap.
const {
  createChannelsToolDispatcher, buildAllowedRoots,
} = require('./lib/process/channels-tool-dispatcher');
const {
  createClaudeTmuxRunner,
} = require('./lib/process/claude-environment');
const { createTmuxRunner } = require('@shumkov/orchestra');
const { sweepTmuxOrphans } = require('@shumkov/orchestra').orphanSweep;
const { sweepStaleMcpConfigs } = require('@shumkov/orchestra');
// rc.42: autosteer-buffer module deleted. Native SDK priority push
// (pm.injectUserMessage) replaces the buffer + PostToolBatch detour.
const { createAutosteeredRefs } = require('./lib/autosteered-refs');
const { createBuildSdkOptions } = require('./lib/sdk/build-options');
const { createSdkCallbacks } = require('./lib/sdk/callbacks');
const {
  createCodexRuntimeController,
  resolveCodexStartupRecovery,
} = require('./lib/codex/runtime-controller');
const {
  authorizeCleanReplayDispatch,
} = require('./lib/codex/clean-replay-dispatch');
const {
  buildCodexSpawnContext,
} = require('./lib/codex/spawn-context');
const {
  createAgyRuntimeController,
} = require('./lib/agy/runtime-controller');
const {
  buildAgySpawnContext,
} = require('./lib/agy/spawn-context');
const {
  processMatchesRuntime,
  requireCodexDispatchEnabled,
  resolveAgyRuntimeCandidate,
  resolveCodexRuntimeCandidate,
  resolveRuntimeDescriptor,
} = require('./lib/runtime-config');
const {
  scheduleCodexRetention,
} = require('./lib/codex/retention-scheduler');
const {
  createTelegramDeliveryFinalizer,
} = require('./lib/codex/delivery-finalizer');
const { createQuestionStore } = require('./lib/questions/store');
const { createQuestionHandlers } = require('./lib/handlers/questions');
const { isRewindCommand, createRewindHandler } = require('./lib/rewind/rewind');
const { createRewindExecutor } = require('./lib/rewind/execute');
const { createTranscribeVoiceAttachments } = require('./lib/handlers/voice');
const { createDownloadAttachments } = require('./lib/handlers/download');
const { createHandleConfigCallback } = require('./lib/handlers/config-callback');
const { createHandleAbort } = require('./lib/handlers/abort');
const { createAutosteerHandlers } = require('./lib/handlers/autosteer');
const {
  settleAcceptedAutosteerOwnership,
  shouldDispatchPrimaryAfterAutosteer,
} = require('./lib/handlers/claude-autosteer-ownership');
const { createEditCorrectionInjector } = require('./lib/handlers/edit-correction');
const { createEditRedelivery } = require('./lib/handlers/edit-redelivery');
const { createGateInbound, ADMIN_CMD_RE, PAIR_CLAIM_RE } = require('./lib/handlers/gate-inbound');
const { createShouldHandle } = require('./lib/handlers/should-handle');
const { createRedeliver } = require('./lib/handlers/redeliver');
const { classifyReplay, executeReplayPlan } = require('./lib/handlers/replay-disposition');
const { createDropRedeliverer } = require('./lib/handlers/drop-redeliver');
const { createSessionFeedback } = require('./lib/feedback/session-feedback');
const { createSlashCommands, normalizeCompactCommand } = require('./lib/handlers/slash-commands');
const {
  buildCodexReconciliationView,
  createHandleCodexReconciliationCallback,
} = require('./lib/handlers/codex-reconciliation');
const { createApprovals } = require('./lib/handlers/approvals');
const { canonicalizeToolInput } = require('./lib/canonical-json');
const {
  buildApprovalKeyboardWithAlways,
  formatToolInputForCard,
  approvalCardText,
} = require('./lib/approvals/ui');
const { buildHistoryBlock } = require('./lib/history-preload');
const { createNotificationService } = require('./lib/external-jobs/notifications');
const { createExternalJobDispatch } = require('./lib/external-jobs/dispatch');
const { createJobPresence } = require('./lib/external-jobs/presence');
const { createMailboxService, humanTurn: mailboxHumanTurn } = require('./lib/mailbox/service');
const { scheduleRestartWakes } = require('./lib/questions/restart-wake');
const { createHistoryService } = require('./lib/history-scope');
const { createVoiceCallService } = require('./lib/voice-call/service');
const { createCommandMenu } = require('./lib/telegram/bot-commands');
const { formatContextReply, maybeContextFullHint } = require('./lib/context-format');
// appendDisplayHint moved with buildSdkOptions extraction (commit 18) —
// only consumer of that import is now lib/sdk/build-options.js itself.
const { createAbortGrace } = require('./lib/abort-grace');
const agentLoader = require('./lib/agents/loader');
const { createSender } = require('./lib/telegram/api');
const { createDeliveryBarrier } = require('./lib/telegram/delivery-barrier');
const { createAsyncLock } = require('@shumkov/orchestra');
const { sweepInbox } = require('./lib/db/inbox');
const { parseBotArg, parseDbArg, filterConfigToBot, activeBotConfig } = require('./lib/config-scope');
const { validateClaudeSessionTuningConfig, resolveClaudeSessionTuning } = require('./lib/claude-session-tuning');
const { createStore: createPairingsStore, parseTtl: parsePairingTtl } = require('./lib/db/pairings');
const { transcribe: transcribeVoice, isVoiceAttachment, OPENAI_DEFAULT_MODEL } = require('./lib/telegram/voice');
const {
  createVoiceReplies, isVoiceTrigger, isVoiceDeliveryComplete, hasVoiceRepliesOptIn,
} = require('./lib/telegram/voice-reply');
const { synthesize: synthesizeSpeech, resolveTtsProvider } = require('./lib/telegram/tts');
const { createStreamer, DEFAULT_THROTTLE_MS } = require('./lib/telegram/streamer');
const {
  createStreamerRegistry, createDeliverTextFactory, createTurnSettler,
  resolveStreamPreviewEnabled, createLiveTextSanitizer,
} = require('./lib/telegram/live-preview');
const { chunkMarkdownText } = require('./lib/telegram/chunk');
const {
  toTelegramRichBlocks, resolveRichTextEnabled, isRichCapabilityError, isRichContentError,
  isRichCapabilityErrorExplicit, isRichMessageFieldRejection, stripMediaMarkdown, projectStreamedText,
  isRichLimitError, blocksAreStyled,
} = require('./lib/telegram/rich');
const {
  makeRichMediaResolver,
  makeReplyMediaWiring,
  createMediaDeliveryContext,
  createMediaFileIdCache,
  collectMediaRescueEntries,
  MAX_MEDIA_PER_MESSAGE,
} = require('./lib/telegram/rich-media');
const { createRichEditor } = require('./lib/telegram/rich-edit');
const { createRichCapabilityLatch } = require('./lib/telegram/rich-capability-latch');
const { createRichStylingLatch } = require('./lib/telegram/rich-styling-latch');

// What a reply consisting only of media the delivering path cannot render
// degrades to. Silence would leave the user with nothing and the agent
// believing it answered.
const MEDIA_ONLY_FALLBACK_TEXT = '(media unavailable)';
const { createRichSender, sendRichWithStylingRetry } = require('./lib/telegram/rich-send');
const { createRichDeliveryFactory } = require('./lib/telegram/rich-dispatch');
const { createRichEditStrategy } = require('./lib/telegram/rich-edit-dispatch');
const { normalizeRichInbound } = require('./lib/telegram/rich-inbound');
const { composeDeliverTextFactories } = require('./lib/telegram/deliver-strategy');
const { composingMarker } = require('./lib/telegram/composing-marker');
const { buildPolygramDisplayHint } = require('./lib/telegram/display-hint');
const { redactBotToken, stripUrlCredentials } = require('./lib/error/net');
// F#23: shared agent-reply helper. parseResponse + sanitizer + chunked
// delivery + inline sticker/react in one place. Wired into both the
// channels dispatcher (F#1) and the autonomous-wakeup handler (F#23).
const { processAndDeliverAgentText } = require('./lib/telegram/process-agent-reply');
const { deliverReplies } = require('./lib/telegram/deliver');
const { sanitizeAssistantReply } = require('./lib/telegram/sanitize-reply');
const { announce, shouldAnnounce } = require('./lib/announces');
const { isAbortRequest } = require('./lib/abort-detector');
const { startTyping } = require('./lib/telegram/typing');
// redactBotToken moved with download extraction (commit 21) — only
// consumer is lib/handlers/download.js.
const { createReactionManager, classifyToolName } = require('./lib/telegram/reactions');
const { createMediaGroupBuffer } = require('./lib/media-group-buffer');
const { applyReactionToMessages } = require('./lib/telegram/album-reactions');
const { classify: classifyError, detectWedgedSessionError, isTransientHttpError } = require('./lib/error/classify');
const { createTurnErrorExit, settleTurnEndError } = require('./lib/telegram/turn-error-exit');
const { createAutoResumeTracker, isAutoResumable } = require('./lib/db/auto-resume');
const { createAuthDisabledGate } = require('./lib/ops/auth-disabled-gate');
const { createHeartbeat } = require('./lib/ops/heartbeat');
const {
  createProviderFallbackController,
  createFallbackCommandHandler,
  classifyFallbackTrigger,
  formatFallbackSwitchNotice,
  formatFallbackRecoveredNotice,
} = require('./lib/ops/provider-fallback');
const { createCgroupOomObserver } = require('./lib/ops/cgroup-oom-observer');
const { persistShutdownDisposition } = require('./lib/ops/shutdown-disposition');
const {
  prepareCleanRetirement,
  settleCrashShutdown,
  buildResumeIntents,
} = require('./lib/ops/clean-shutdown');
const {
  CLEAN_RESUME_POLICY_VERSION,
  SUPPORTED_CLEAN_RESUME_POLICY_VERSIONS,
  createCleanResumeTurnContext,
  executeCleanResumeClaim,
  startCleanRestartRecovery,
  validateStrictResumeSpawn,
} = require('./lib/ops/clean-resume');
const {
  createCleanReplaySessionCoordinator,
} = require('./lib/ops/clean-replay-session-coordinator');
const {
  scheduleCleanCodexReplaySessions,
} = require('./lib/ops/clean-codex-boot-replay');
const { resolveReplayWindowMs } = require('./lib/db/replay-window');
const { pruneEvents, resolveRetentionPolicy, validatePolicy } = require('./lib/db/events-retention');
const { sweepSecrets, resolveSecretSweepConfig } = require('./lib/db/secret-sweep');
// validateIpcFileParam moved with handleSendOverIpc to
// lib/handlers/ipc-send.js (commit 36).
const {
  createStore: createApprovalsStore,
  matchesAnyPattern: matchesApprovalPattern,
  tokensEqual: approvalTokensEqual,
  DEFAULT_TIMEOUT_MS: APPROVAL_DEFAULT_TIMEOUT_MS,
} = require('./lib/approvals/store');
const ipcServer = require('./lib/ipc/server');

// ─── Config ──────────────────────────────────────────────────────────
//
// User data (config, per-bot DBs, inbox) resolves from the cwd the operator
// runs polygram in. Package resources (migrations/) stay under __dirname.
// This makes `npm install -g polygram` + `cd ~/my-data && polygram --bot X`
// work without symlinks or POLYGRAM_DIR gymnastics.

const DATA_DIR = process.cwd();
const CONFIG_PATH = process.env.POLYGRAM_CONFIG || path.join(DATA_DIR, 'config.json');
const SESSIONS_JSON_PATH = path.join(DATA_DIR, 'sessions.json'); // legacy, imported once on boot
const DB_DIR = DATA_DIR;
// DB_PATH is resolved in main() from --db or <bot>.db default.
let DB_PATH = null;
let PID_PATH = null;          // rc.50: orphan-detection PID file
const INBOX_DIR = process.env.POLYGRAM_INBOX || path.join(DATA_DIR, 'inbox');
const CLAUDE_BIN = process.env.POLYGRAM_CLAUDE_BIN
  || path.join(process.env.HOME || '', '.npm-global/bin/claude');
const CHILD_HOME = process.env.POLYGRAM_CHILD_HOME || process.env.HOME || '';
const TG_MAX_LEN = 4096;
// 0.9.0-rc.6: chunker budget is intentionally lower than TG_MAX_LEN to
// leave HTML headroom. toTelegramHtml converts markdown to HTML for
// parse_mode=HTML — that conversion adds <b>/<i>/<code>/<a> tags and
// entity-escapes &/</> chars, inflating length by ~10-15% for realistic
// markdown. 2026-05-11 incident proved a 4044-char chunk inflated to
// 4506 HTML chars and Telegram rejected. 3500 raw → max ~4030 HTML on
// observed inputs, with headroom for adversarial code-heavy text.
// Override via POLYGRAM_CHUNK_BUDGET if your traffic profile differs.
const TG_CHUNK_BUDGET = Number.parseInt(process.env.POLYGRAM_CHUNK_BUDGET, 10) || 3500;
const DEFAULT_MAX_WARM_PROCS = 10;

let stickerMap = {}; // name → file_id
let emojiToSticker = {}; // emoji → file_id

let config;
let db;
let tg; // unified sender, created after db opens
let deliveryBarrier = null;
let pairings; // pairings store, created after db opens
let approvals; // approvals store, created after db opens
// approvalWaiters Map moved to lib/handlers/approvals.js (commit 29).
let approvalSweepTimer = null;
let ipcCloser = null;
// BOT_NAME and bot are set once in main() after filterConfigToBot. Because
// this process serves exactly one bot (the --bot flag is required and
// single-valued), we keep them as plain module-level variables — not a map.
let BOT_NAME = null;  // string, frozen after boot
let bot = null;       // grammy Bot for BOT_NAME
let mediaBuffer = null; // media-group coalescing buffer, created in createBot;
                        // module-level so shutdown can replay-mark buffered albums
// 0.4.8 note: streamer + reactor are per-turn, not per-session. They live
// on the pending's `context` object in the pm pendingQueue, keyed to the
// specific turn (not the session). The old per-session Maps were a bug
// for concurrent pendings — the second send() would overwrite the first's
// streamer reference before the first turn finished.
//
// The registry below is the OTHER direction: the CLI reply path runs in the
// channels dispatcher, a different call stack that has only a sessionKey, and
// it must find the turn's live preview to consume it instead of sending a
// second bubble underneath. It also answers "how many previews are live in this
// chat right now" for the per-chat edit throttle. Entries live for the span of
// one dispatched turn (registered just before dispatch, released in the
// handler's finally).
const streamerRegistry = createStreamerRegistry();

// Allowlist of env var names passed through to spawned Claude processes.
// Anything not listed here is dropped to prevent leaked secrets/ssh agents
// from being read by a prompt-injected child. Prefixes match any var whose
// name starts with that string. (filterEnv + lists moved to
// lib/sdk/build-options.js with the buildSdkOptions extraction.)

// Config helpers extracted to lib/config.js. Thin wrappers below
// keep the existing call shape — polygram.js owns the module-level
// `config` / `stickerMap` / `emojiToSticker` and assigns from the
// pure I/O functions.
const configIO = require('./lib/config');
const { isWellFormedMessage, isWellFormedCallbackQuery } = configIO;

function loadConfig() { config = configIO.loadConfig(CONFIG_PATH); }
function saveConfig() {
  configIO.saveConfig({ configPath: CONFIG_PATH, botName: BOT_NAME, config });
}
function loadStickers() {
  // Per-bot sticker set: config.bots.<bot>.stickersPath wins, else POLYGRAM_STICKERS,
  // else the shared <DATA_DIR>/stickers.json. Resolved from config.bot, so this must
  // run AFTER activeBotConfig() populates it.
  const stickersPath = configIO.resolveStickersPath({
    botConfig: config && config.bot,
    dataDir: DATA_DIR,
    envPath: process.env.POLYGRAM_STICKERS || null,
  });
  const { stickerMap: m, emojiToSticker: e } = configIO.loadStickers(stickersPath);
  Object.assign(stickerMap, m);
  Object.assign(emojiToSticker, e);
}

// ─── Session key — moved to lib/session-key.js so tests can import it. ─
const {
  getSessionKey,
  getChatIdFromKey,
  getThreadIdFromKey,
  getTopicName,
  getTopicConfig,
} = require('./lib/session-key');

function getSessionLabel(chatConfig, threadId) {
  const topic = getTopicName(chatConfig, threadId);
  return topic ? `${chatConfig.name}/${topic}` : chatConfig.name;
}

// ─── Session context ─────────────────────────────────────────────────

async function readSessionContext(sessionKey, cwd) {
  const sessionFile = path.join(cwd, 'sessions', `${sessionKey}.md`);
  // Async read: sessions dir may live on iCloud / slow FS where sync reads
  // stall the event loop and starve grammy's polling.
  try {
    const data = await fs.promises.readFile(sessionFile, 'utf8');
    return data.trim();
  } catch { return ''; }
}

// ─── DB writes (best-effort wrapper, never throws) ──────────────────

function dbWrite(fn, context) {
  if (!db) return;
  try { fn(); } catch (err) {
    console.error(`[db] ${context} failed: ${err.message}`);
  }
}

// 0.7.4 (item I): per-chat allowlist of available reactions.
//
// Telegram groups can restrict which emojis members may use as
// reactions via `available_reactions`. When the bot is in such a group
// and tries to apply a reaction outside the allowlist, the API returns
// REACTION_INVALID and the user sees no progress signal at all.
//
// We probe via getChat() once per chat (cached forever — admins rarely
// change the setting and we'll learn of changes the next bot restart),
// derive the allowlist (or null = "default Telegram set, no
// restriction"), and pass it into createReactionManager so resolveEmoji
// can pick the best-allowed emoji from each state's chain.
const reactionAllowlistCache = new Map();
async function getReactionAllowlist(bot, chatId) {
  if (reactionAllowlistCache.has(chatId)) return reactionAllowlistCache.get(chatId);
  let allowlist = null;
  try {
    const chat = await bot.api.getChat(chatId);
    const ar = chat?.available_reactions;
    // Telegram returns:
    //   - undefined / { type: 'all' }  → no restriction (all emojis allowed)
    //   - { type: 'some', reactions: [{type, emoji}, ...] } → restricted
    //   - { type: 'none' }              → reactions disabled entirely
    if (ar?.type === 'some' && Array.isArray(ar.reactions)) {
      allowlist = new Set(ar.reactions
        .filter((r) => r?.type === 'emoji' && r.emoji)
        .map((r) => r.emoji));
    } else if (ar?.type === 'none') {
      // Empty set — resolveEmoji will return null, the apply callback
      // will short-circuit, and we won't waste API calls on a chat
      // where reactions can't render at all.
      allowlist = new Set();
    }
    // 'all' / undefined → leave allowlist null (chain[0] always wins).
  } catch (err) {
    console.error(`[reactions] getChat ${chatId} failed: ${err.message}`);
    // On failure, cache null (assume default set) so we don't retry on
    // every turn. A bot restart re-probes.
  }
  reactionAllowlistCache.set(chatId, allowlist);
  return allowlist;
}

// Convenience for the most common dbWrite pattern: log an event.
// Pre-0.6.9 every call site was dbWrite(() => db.logEvent(KIND, {...}),
// `log ${KIND}`) — three repeated lines for one logical operation.
// This collapses them to logEvent(KIND, {...}). Same best-effort
// semantics; never throws.
function logEvent(kind, detail) {
  dbWrite(() => db.logEvent(kind, detail), `log ${kind}`);
}

// The chunked deliverer, wrapped so the live-preview coverage set learns
// whether a reply actually landed.
//
// A reply the preview strategy passed through counts as delivered only once it
// lands. Recording it at hand-off would let a FAILED reply make a later draft
// look redundant, and the draft — the only copy the user would ever get — would
// be deleted at turn end.
async function deliverRepliesTracked(opts) {
  const sessionKey = opts?.meta?.sessionKey;
  try {
    const res = await deliverReplies(opts);
    streamerRegistry.settlePending(sessionKey, (res?.failed?.length || 0) === 0);
    return res;
  } catch (err) {
    streamerRegistry.settlePending(sessionKey, false);
    throw err;
  }
}

// A streamed bubble's `messages` row is written by the INITIAL send — the first
// ~30 characters — and no later edit revisits it, so the transcript would keep
// a torso of every streamed answer. Call this whenever a bubble is finalized.
function persistBubbleText(chatId, msgId, text) {
  if (msgId == null || typeof text !== 'string' || text.length === 0) return;
  dbWrite(
    () => db.updateOutboundText({ chat_id: chatId, msg_id: msgId, text }),
    'update streamed bubble text',
  );
}

// One bot runs per process, so rich-message capability can be represented
// by one process-wide boolean rather than a per-connection map. Set once by
// isRichCapabilityError (endpoint missing/404) and never cleared for the
// process lifetime — retrying a permanently-missing endpoint on every
// future send is wasteful. Transient errors must not set the latch.
let richKnownUnsupported = false;
// Separate verdict for the newer sendRichMessage verb. A server can implement
// editMessageText{rich_message} and not this one, answering it with a bare
// 404 — a single shared flag would let the reply tool's probe permanently
// disable the streamer's working rich edits. Separate does not mean sealed:
// verb-specific evidence (a bare 404, a missing METHOD) stays per verb, while
// a rejection of the shared `rich_message` FIELD condemns both by design —
// the same field rides both requests, so a server that cannot read it on one
// cannot read it on the other.
let richSendKnownUnsupported = false;
// A verdict for the STREAMED OPEN alone, held to a lower evidence bar than
// either latch above, and never fed back into them.
//
// A server that does rich edits but answers sendRichMessage with a bare 404
// never trips the send latch on this path: two ambiguous 404s in a row are
// what latch it, and the rich EDIT one flush later reports a healthy outcome
// that resets the run every time. So without this, every preview for the
// process lifetime pays a doomed round-trip and files a capability-strike the
// soak would read as a server going bad.
//
// One failure is enough here because the open is the one rich attempt with a
// guaranteed-working alternative: the bubble opens plain and the next flush
// renders it rich through the edit verb. The reply tool has no such second
// chance, which is why it keeps the two-strike rule and why this verdict must
// not touch it.
let richStreamOpenUnsupported = false;
// A THIRD verdict, and deliberately not one of the two above. Those answer
// "can this server do rich at all", and tripping either costs every heading,
// table and task list. This one answers "does it accept typed RichText nodes
// inside block text", and tripping it costs bold, italic, code spans and
// links. A server that predates typed nodes still renders rich perfectly
// well, so the failure mode here must be "no styling", never "no rich".
let richInlineStylingUnsupported = false;
let richStylingLatch = null;

// Extracted to lib/telegram/rich-edit.js so the capability/content/
// transient error-classification + fallback wiring is directly unit-
// testable. Constructed in main() (like `tg` itself, just below),
// NOT here at module load time — BOT_NAME/config are `let`s still
// `null`/`undefined` at this point; capturing them by destructuring now
// would bake in stale values permanently, unlike `logEvent`, which is
// safe to reference early because it's a stable function that does its
// own live lookups internally when called.
let richEditMessageText;
// Send-side counterpart, used by the reply tool. Same latch and the same
// classification, but it never throws: its caller holds the only copy of the
// reply and owns the plain fallback.
let richSendMessage;
// The rich half of the reply-tool delivery chain, hoisted so the interactive
// turn path can reuse the same instance rather than configure a second one.
// Two instances would be two capability latches, two styling verdicts and two
// sets of ceilings to keep in step; one is the only way they cannot drift.
// Null until main() wires it — callers fall back to plain, which is what a
// chat without rich gets anyway.
let makeRichDeliverText = null;
let richMediaFileIdCache;

// 0.15 secret redaction (agent-flagged path): the agent marks a secret it saw
// in the user's message with `[redact:<secret>]`. parseResponse / stripInlineTags
// strip the marker so nothing leaks to the user; here we wipe the literal from
// the stored inbound row(s). `db` is the module-level singleton (assigned in
// main() before any dispatcher/callback can fire), so this is safe to thread
// into createSdkCallbacks + createChannelsToolDispatcher at construction time.
function redactInbound(secret, ctx = {}) {
  if (!db || typeof db.redactSecretInChat !== 'function') return { redacted: 0 };
  return db.redactSecretInChat({ chat_id: ctx.chat_id, thread_id: ctx.thread_id, secret });
}

// recordInbound extracted to lib/handlers/record-inbound.js. Wired
// in main() once db + config + extractAttachments are available.
let recordInbound = null;


// ─── Attachment extraction ──────────────────────────────────────────
// extractAttachments + shortFileTag live in lib/handlers/extract-attachments.js.
// sanitizeFilename moved with downloadAttachments to lib/handlers/download.js.
const { extractAttachments } = require('./lib/handlers/extract-attachments');
const { createRecordInbound } = require('./lib/handlers/record-inbound');
const { createHandleSendOverIpc } = require('./lib/handlers/ipc-send');
const { createCallbackQueryHandler } = require('./lib/handlers/callback-router');
const { createHandleExtButtonCallback } = require('./lib/handlers/ext-button');
const { createDispatcher } = require('./lib/handlers/dispatcher');
const { createPollLoop } = require('./lib/handlers/poll');

// transcribeVoiceAttachments extracted to lib/handlers/voice.js.
// Wired in main() once db + tg + config are available.
let transcribeVoiceAttachments = null;

// Voice-note replies (lib/telegram/voice-reply.js). Wired in main(); stays
// inert when no TTS provider is available.
let voiceReplies = null;

// downloadAttachments extracted to lib/handlers/download.js. Wired
// in main() once config + db + dbWrite + INBOX_DIR are available.
let downloadAttachments = null;


// ─── Prompt formatting ──────────────────────────────────────────────

function resolveReplyTo(msg) {
  if (!msg.reply_to_message) return null;
  if (msg.reply_to_message.from || msg.reply_to_message.text || msg.reply_to_message.caption) {
    return { telegram: msg.reply_to_message };
  }
  const chatId = msg.chat.id.toString();
  const replyToId = msg.reply_to_message.message_id;
  const row = db ? db.getMessage(chatId, replyToId) : null;
  if (row) return { dbRow: row };
  return { replyToId };
}

// The job request the session's head turn runs (its dispatch origin), or
// undefined for a person's turn: what a voice call's task progress and its
// reply capture key on.
const headRequestIdOf = (entry) => entry?.pendingQueue?.[0]?.context?.origin?.requestId;

function formatPrompt(msg, sessionCtx, attachments = [], { sessionKey = null, voiceReply = false } = {}) {
  const chatId = msg.chat.id.toString();
  const threadId = msg.message_thread_id?.toString() || '';
  const chatConfig = config.chats[chatId];
  const topicName = threadId ? getTopicName(chatConfig, threadId) : '';
  const resolvedEff = (
    typeof activeTurnRuntimeBySession !== 'undefined' && sessionKey
      ? activeTurnRuntimeBySession.get(sessionKey)
      : null
  ) ?? (
    typeof resolveEffectiveRuntime === 'function'
      ? resolveEffectiveRuntime({ chatId, threadId: threadId || null })
      : { effective: { backend: resolvePromptBackend({ config, chatId, threadId }), provider: 'claude' } }
  );
  const effectiveBackend = resolvedEff.effective.backend;
  const effectiveProvider = resolvedEff.effective.provider;

  let polygramHistory = '';
  if (sessionKey && db) {
    const hasTargetSession = effectiveProvider === 'codex'
      ? Boolean(db.getProviderSession?.(sessionKey, 'codex:app-server')?.provider_session_id)
      : effectiveProvider === 'agy'
        ? Boolean(db.getProviderSession?.(sessionKey, 'agy:acp')?.provider_session_id)
        : Boolean(getClaudeSessionId(db, sessionKey));
    const fbState = typeof db.getSessionFallbackState === 'function'
      ? db.getSessionFallbackState(sessionKey)
      : null;
    const isProviderHandoff = Boolean(
      fbState?.last_completed_provider
      && fbState.last_completed_provider !== effectiveProvider,
    );

    if (!hasTargetSession) {
      try {
        polygramHistory = buildHistoryBlock({
          db,
          chatId,
          threadId: threadId || null,
          isolateTopics: chatConfig?.isolateTopics === true,
          excludeMsgId: msg.message_id,
          ...(isProviderHandoff ? { handoffFrom: fbState.last_completed_provider } : {}),
          logger: console,
        });
        if (polygramHistory) {
          logEvent('history-preloaded', {
            chat_id: chatId,
            thread_id: threadId || null,
            text_len: polygramHistory.length,
            session_source: isProviderHandoff ? 'handoff-fresh' : 'fresh',
          });
        }
      } catch (err) {
        console.error(`[history-preload] buildHistoryBlock failed: ${err?.message || err}`);
      }
    } else if (isProviderHandoff) {
      try {
        const lastTargetTs = effectiveProvider === 'codex'
          ? fbState.last_codex_turn_ts
          : effectiveProvider === 'agy'
            ? fbState.last_agy_turn_ts
            : fbState.last_claude_turn_ts;
        polygramHistory = buildHistoryBlock({
          db,
          chatId,
          threadId: threadId || null,
          isolateTopics: chatConfig?.isolateTopics === true,
          excludeMsgId: msg.message_id,
          limit: 25,
          ...(Number.isSafeInteger(lastTargetTs) && lastTargetTs >= 0 ? { afterTs: lastTargetTs } : {}),
          handoffFrom: fbState.last_completed_provider,
          logger: console,
        });
        if (polygramHistory) {
          logEvent('history-preloaded', {
            chat_id: chatId,
            thread_id: threadId || null,
            text_len: polygramHistory.length,
            session_source: 'handoff-delta',
          });
        }
      } catch (err) {
        console.error(`[history-preload] delta buildHistoryBlock failed: ${err?.message || err}`);
      }
    }
  }

  mailboxService?.noteHumanPrompt(sessionKey, { operator: isAutomationOperator(config, msg), newTurn: !pm?.get(sessionKey)?.inFlight, owner: mailboxHumanTurn(chatId, msg.message_id) });
  const { prefix, channel } = buildPromptParts({
    msg,
    topicName,
    sessionCtx,
    attachments,
    replyTo: resolveReplyTo(msg),
    polygramHistory: polygramHistory + (notificationService?.context(sessionKey, msg.reply_to_message?.message_id) || '') + (notificationService?.instructions(sessionKey) || '') + (mailboxService?.instructions(sessionKey) || '') + (historyService?.instructions(sessionKey) || ''),
    backend: effectiveBackend,
    // Only advertise stickers this bot actually has — empty for a bot with no
    // sticker set, so its prompt never mentions stickers.
    stickerEmojis: Object.keys(emojiToSticker),
    voiceReply,
  });
  return {
    full: `${prefix}\n\n${channel}`,
    withPassive: (block) => `${prefix}\n\n${block}\n\n${channel}`,
  };
}

// ─── Persistent Claude Process per chat (LRU-bounded) ───────────────

let pm = null; // ProcessManager, created in main()

// 0.8.0-rc.42: autosteer buffer + stale-drain DELETED. Replaced by
// pm.injectUserMessage() with native SDK priority hints. The U7 spike
// (scripts/spikes/native-queue.mjs, 2026-05-01) verified all three
// SDK priorities ('now' / 'next' / 'later') work cleanly without
// m87 rejection. The buffer/hook detour was a workaround for a
// problem the SDK no longer has.
//
// What used to live here: createAutosteerBuffer + makePostToolBatchHook
// + drainStaleAutosteerBuffer. The buffer kept user follow-ups that
// arrived mid-turn; the PostToolBatch hook drained them into
// `additionalContext` (with the <channel source="user-followup"> Channels-
// MCP framing) on each tool boundary; the stale-drain handled the
// edge case where a turn ended with zero tool calls (no hook fire,
// followups would otherwise be lost). All three are obsolete with
// native priority push.
//
// Kept: autosteeredRefs — still tracks msg_ids that received the ✍
// AUTOSTEERED ack so the trigger turn's success path can clear them.
const autosteeredRefs = createAutosteeredRefs({
  applyClear: async ({ chatId, msgId }) => {
    if (!bot) return;
    await tg(bot, 'setMessageReaction', {
      chat_id: chatId, message_id: msgId, reaction: [],
    }, { source: 'autosteer-clear', botName: BOT_NAME });
  },
  logger: { error: (m) => console.error(`[${BOT_NAME}] ${m}`) },
});

async function clearAutosteeredReactions(sessionKey) {
  return autosteeredRefs.clear(sessionKey);
}

// SDK pm spawn factory — extracted to lib/sdk/build-options.js.
// `buildSdkOptions` is wired in main() via createBuildSdkOptions(deps)
// once the runtime context (config, BOT_NAME, makeCanUseTool, logEvent)
// is available.
let buildSdkOptions = null;
let codexRuntimeController = null;
let agyRuntimeController = null;
let fallbackController = null;
const activeTurnRuntimeBySession = new Map();

function resolveClaudeFallbackBackend() {
  const botPm = config?.bot?.pm ?? config?.defaults?.pm ?? 'sdk';
  return ['cli', 'channels', 'tmux'].includes(botPm) ? 'cli' : 'sdk';
}

function isAgyControllerAvailable() {
  return Boolean(agyRuntimeController?.isAvailable?.());
}

function buildPinnedEffectiveRuntime({ chatId, threadId = null, targetProvider }) {
  const configured = resolveRuntimeDescriptor({
    config,
    chatId,
    threadId: threadId || null,
    defaultPm: 'sdk',
    logger: console,
  });
  if (configured.provider === targetProvider) {
    return {
      configured,
      effective: configured,
      runtimeOverride: null,
      isFallback: false,
      isHalfOpenCanary: false,
      pinned: true,
      reason: null,
    };
  }
  const runtimeOverride = targetProvider === 'codex'
    ? 'codex'
    : targetProvider === 'agy'
      ? 'agy'
      : resolveClaudeFallbackBackend();
  const effective = resolveRuntimeDescriptor({
    config,
    chatId,
    threadId: threadId || null,
    defaultPm: 'sdk',
    runtimeOverride,
    logger: console,
  });
  return {
    configured,
    effective,
    runtimeOverride,
    isFallback: true,
    isHalfOpenCanary: false,
    pinned: true,
    reason: fallbackController?.getStatus?.()?.providers?.[configured.provider]?.reason ?? 'provider_error',
  };
}

function mapCodexModelToClaudeFallback(codexModel) {
  if (typeof codexModel !== 'string') return null;
  const lower = codexModel.trim().toLowerCase();
  if (lower.includes('astra') || lower.includes('sol')) return 'opus';
  if (lower.includes('terra') || lower.includes('luna')) return 'sonnet';
  return null;
}

function mapAgyModelToClaudeFallback(agyModel) {
  if (typeof agyModel !== 'string') return null;
  const lower = agyModel.trim().toLowerCase();
  if (lower.includes('opus') || lower.includes('neon') || lower.includes('orchestrator')) return 'opus';
  if (lower.includes('sonnet') || lower.includes('carbon')) return 'sonnet';
  if (lower.includes('hydrogen')) return 'haiku';
  return null;
}

function resolveEffectiveRuntime({
  chatId,
  threadId = null,
  allowHalfOpenCanary = false,
  allowedProviders = null,
} = {}) {
  const configured = resolveRuntimeDescriptor({
    config,
    chatId,
    threadId: threadId || null,
    defaultPm: 'sdk',
    logger: console,
  });
  if (!fallbackController) {
    return {
      configured,
      effective: configured,
      runtimeOverride: null,
      isFallback: false,
      isHalfOpenCanary: false,
      reason: null,
    };
  }
  const agyAvail = isAgyControllerAvailable();
  const decision = fallbackController.resolveEffectiveProvider(configured.provider, {
    allowHalfOpenCanary,
    chatId,
    threadId: threadId || null,
    hasCodexController: Boolean(codexRuntimeController),
    isAgyAvailable: agyAvail,
    ...(allowedProviders ? { allowedProviders } : {}),
  });
  if (!decision.isFallback) {
    return {
      configured,
      effective: configured,
      runtimeOverride: null,
      isFallback: false,
      isHalfOpenCanary: decision.isHalfOpenCanary === true,
      reason: decision.reason ?? null,
    };
  }
  const elig = fallbackController.isFallbackEligible(chatId, threadId || null, {
    targetProvider: decision.provider,
    hasCodexController: Boolean(codexRuntimeController),
    isAgyAvailable: agyAvail,
  });
  if (!elig.eligible) {
    logEvent('provider-fallback-ineligible', {
      chat_id: String(chatId),
      thread_id: threadId || null,
      from_provider: configured.provider,
      to_provider: decision.provider,
      reason: elig.reason || 'ineligible',
    });
    return {
      configured,
      effective: configured,
      runtimeOverride: null,
      isFallback: false,
      isHalfOpenCanary: false,
      reason: elig.reason ?? null,
    };
  }
  const runtimeOverride = decision.provider === 'codex'
    ? 'codex'
    : decision.provider === 'agy'
      ? 'agy'
      : resolveClaudeFallbackBackend();
  const effective = resolveRuntimeDescriptor({
    config,
    chatId,
    threadId: threadId || null,
    defaultPm: 'sdk',
    runtimeOverride,
    logger: console,
  });
  return {
    configured,
    effective,
    runtimeOverride,
    isFallback: true,
    isHalfOpenCanary: false,
    reason: decision.reason ?? null,
  };
}

async function maybeSendFallbackChatNotice({
  sessionKey,
  chatId,
  threadId = null,
  effectiveRuntime,
  model = null,
  botInstance = null,
}) {
  if (!db || typeof db.getSessionFallbackState !== 'function' || !botInstance || !tg) return;
  if (effectiveRuntime.isHalfOpenCanary || effectiveRuntime.reason === 'both-degraded' || effectiveRuntime.reason === 'all-degraded') return;
  const existing = db.getSessionFallbackState(sessionKey);
  const currentMode = existing?.notified_mode ?? 'primary';
  const currentActiveFallback = existing?.active_fallback_provider ?? null;
  const targetMode = effectiveRuntime.isFallback ? 'fallback' : 'primary';
  const toProvider = effectiveRuntime.effective.provider;
  const targetActiveFallback = targetMode === 'fallback' ? toProvider : null;

  if (currentMode === targetMode) {
    if (targetMode === 'primary') return;
    if (currentActiveFallback === targetActiveFallback) return;
    // Migrated row already in fallback mode with NULL active_fallback_provider:
    // backfill silently without emitting a duplicate notice.
    if (currentActiveFallback == null) {
      dbWrite(() => db.upsertSessionFallbackState({
        session_key: sessionKey,
        notified_mode: 'fallback',
        active_fallback_provider: targetActiveFallback,
        updated_ts: Date.now(),
      }), 'backfill active_fallback_provider');
      return;
    }
  }

  const silentResetReasons = new Set([
    'manual-disabled',
    'fallback-disabled',
    'scope-fallback-disabled',
    'direction-disabled',
  ]);
  if (targetMode === 'primary' && silentResetReasons.has(effectiveRuntime.reason)) {
    dbWrite(() => db.upsertSessionFallbackState({
      session_key: sessionKey,
      notified_mode: 'primary',
      active_fallback_provider: null,
      updated_ts: Date.now(),
    }), 'silently reset fallback notified_mode');
    return;
  }

  const fromProvider = effectiveRuntime.isFallback
    ? (currentMode === 'fallback' && currentActiveFallback && currentActiveFallback !== toProvider
      ? currentActiveFallback
      : effectiveRuntime.configured.provider)
    : (
      [currentActiveFallback, existing?.last_completed_provider].find((p) => p && p !== toProvider)
      || (toProvider === 'claude' ? 'codex' : 'claude')
    );
  const text = effectiveRuntime.isFallback
    ? formatFallbackSwitchNotice({
      fromProvider,
      toProvider,
      reason: effectiveRuntime.reason,
      model,
    })
    : formatFallbackRecoveredNotice({
      fromProvider,
      toProvider,
    });

  dbWrite(() => db.upsertSessionFallbackState({
    session_key: sessionKey,
    notified_mode: targetMode,
    active_fallback_provider: targetActiveFallback,
    updated_ts: Date.now(),
  }), `set fallback notified_mode=${targetMode}`);
  logEvent('provider-fallback-session-switched', {
    chat_id: String(chatId),
    thread_id: threadId || null,
    session_key: sessionKey,
    from_provider: fromProvider,
    to_provider: toProvider,
    mode: targetMode,
    ...(model ? { model } : {}),
    reason: effectiveRuntime.reason || 'recovered',
  });
  await tg(botInstance, 'sendMessage', {
    chat_id: chatId,
    text,
    ...(threadId ? { message_thread_id: Number(threadId) } : {}),
  }, {
    source: 'provider-fallback-notice',
    botName: BOT_NAME,
    sessionKey,
  }).catch((err) => {
    console.error(`[${sessionKey}] fallback notice send failed: ${err.message}`);
  });
}

function buildUnavailableCodexRuntimeView({
  runtimeSelection,
  chatId,
  threadId,
  error,
  runtimeView = null,
}) {
  let candidate = null;
  if (runtimeSelection.codexEnabled) {
    try {
      candidate = resolveCodexRuntimeCandidate({
        config,
        chatId,
        threadId,
      });
    } catch {
      // The runtime button must remain available even when the saved Codex
      // model, effort, or cwd is incomplete.
    }
  }
  const model = runtimeView?.model ?? candidate?.model ?? null;
  const effort = runtimeView?.effort ?? candidate?.effort ?? null;
  const desiredSettings = (
    typeof model === 'string'
    && typeof effort === 'string'
  ) ? Object.freeze({ model, effort }) : null;
  return Object.freeze({
    ...runtimeView,
    runtime: 'codex',
    backend: runtimeSelection.backend,
    configuredPm: runtimeSelection.configuredPm,
    selectionSource: runtimeSelection.source,
    codexEnabled: runtimeSelection.codexEnabled,
    agyEnabled: runtimeSelection.agyEnabled,
    model,
    effort,
    models: runtimeView?.models ?? Object.freeze([]),
    efforts: runtimeView?.efforts ?? Object.freeze([]),
    desiredSettings: runtimeView?.desiredSettings ?? desiredSettings,
    nextTurnSettings: runtimeView?.nextTurnSettings ?? null,
    observedThreadSettings: runtimeView?.observedThreadSettings ?? null,
    activeTurnSettings: runtimeView?.activeTurnSettings ?? null,
    processStatus: 'unavailable',
    unavailableReason:
      error?.code || error?.name || 'CODEX_RUNTIME_UNAVAILABLE',
  });
}

function buildUnavailableAgyRuntimeView({
  runtimeSelection,
  chatId,
  threadId,
  error,
  runtimeView = null,
}) {
  let candidate = null;
  if (runtimeSelection.agyEnabled) {
    try {
      candidate = resolveAgyRuntimeCandidate({
        config,
        chatId,
        threadId,
      });
    } catch {
      // Runtime button stays visible even when saved AGY model/cwd is incomplete.
    }
  }
  const model = runtimeView?.model ?? candidate?.model ?? null;
  const effort = runtimeView?.effort ?? candidate?.effort ?? null;
  const desiredSettings = typeof model === 'string'
    ? Object.freeze({ model, effort: effort ?? null })
    : null;
  return Object.freeze({
    ...runtimeView,
    runtime: 'agy',
    backend: runtimeSelection.backend,
    configuredPm: runtimeSelection.configuredPm,
    selectionSource: runtimeSelection.source,
    codexEnabled: runtimeSelection.codexEnabled,
    agyEnabled: runtimeSelection.agyEnabled,
    model,
    effort,
    models: runtimeView?.models ?? Object.freeze([]),
    efforts: runtimeView?.efforts ?? Object.freeze([]),
    tier: runtimeView?.tier ?? null,
    desiredSettings: runtimeView?.desiredSettings ?? desiredSettings,
    nextTurnSettings: runtimeView?.nextTurnSettings ?? null,
    observedThreadSettings: runtimeView?.observedThreadSettings ?? null,
    activeTurnSettings: runtimeView?.activeTurnSettings ?? null,
    processStatus: 'unavailable',
    unavailableReason:
      error?.code || error?.name || 'AGY_RUNTIME_UNAVAILABLE',
  });
}

async function resolveSessionRuntimeView({
  sessionKey,
  chatId,
  threadId = null,
} = {}) {
  const runtimeSelection = resolveRuntimeDescriptor({
    config,
    chatId,
    threadId,
    defaultPm: 'sdk',
    logger: console,
  });
  const effectiveRuntime = typeof resolveEffectiveRuntime === 'function'
    ? resolveEffectiveRuntime({ chatId, threadId })
    : { isFallback: false, effective: runtimeSelection, configured: runtimeSelection };
  const runtimeMetadata = {
    runtime: runtimeSelection.runtime,
    backend: runtimeSelection.backend,
    configuredPm: runtimeSelection.configuredPm,
    selectionSource: runtimeSelection.source,
    codexEnabled: runtimeSelection.codexEnabled,
    agyEnabled: runtimeSelection.agyEnabled,
    isFallbackActive: effectiveRuntime.isFallback,
    effectiveProvider: effectiveRuntime.effective.provider,
    configuredProvider: effectiveRuntime.configured.provider,
  };
  if (runtimeSelection.runtime === 'agy') {
    if (!runtimeSelection.agyEnabled) {
      return buildUnavailableAgyRuntimeView({
        runtimeSelection,
        chatId,
        threadId,
        error: { code: 'AGY_SCOPE_DISABLED' },
      });
    }
    if (!agyRuntimeController) {
      return buildUnavailableAgyRuntimeView({
        runtimeSelection,
        chatId,
        threadId,
        error: { code: 'AGY_RUNTIME_UNAVAILABLE' },
      });
    }
    let agyView;
    try {
      agyView = await agyRuntimeController.resolveRuntimeView({
        sessionKey,
        chatId,
        threadId,
      });
    } catch (error) {
      return buildUnavailableAgyRuntimeView({
        runtimeSelection,
        chatId,
        threadId,
        error,
      });
    }
    if (!isAgyRuntimeView(agyView)) {
      return buildUnavailableAgyRuntimeView({
        runtimeSelection,
        chatId,
        threadId,
        error: { code: 'AGY_RUNTIME_VIEW_MISMATCH' },
        runtimeView: agyView,
      });
    }
    agyView = Object.freeze({
      ...agyView,
      ...runtimeMetadata,
    });
    if (typeof pm?.getModelSettingsStatus !== 'function') {
      return agyView;
    }
    let settingsStatus = null;
    try {
      settingsStatus = await pm.getModelSettingsStatus(sessionKey, { runtime: 'agy' });
    } catch {
      return agyView;
    }
    const copyAgySettings = (settings) => (
      settings && typeof settings.model === 'string'
        ? Object.freeze({
          model: settings.model,
          effort: typeof settings.effort === 'string' ? settings.effort : null,
        })
        : null
    );
    return Object.freeze({
      ...agyView,
      desiredSettings: Object.freeze({
        model: agyView.model,
        effort: agyView.effort ?? null,
      }),
      nextTurnSettings: copyAgySettings(settingsStatus?.nextTurn),
      observedThreadSettings: copyAgySettings(settingsStatus?.observedThread),
      activeTurnSettings: copyAgySettings(settingsStatus?.currentTurn),
      processStatus: settingsStatus?.outcome ?? 'not-loaded',
      unavailableReason: settingsStatus?.reason ?? null,
    });
  }
  if (runtimeSelection.runtime !== 'codex') {
    return Object.freeze({
      ...runtimeMetadata,
      ...resolveClaudeSessionTuning(config, { chatId, threadId }),
    });
  }
  if (!runtimeSelection.codexEnabled) {
    return buildUnavailableCodexRuntimeView({
      runtimeSelection,
      chatId,
      threadId,
      error: { code: 'CODEX_SCOPE_DISABLED' },
    });
  }
  if (!codexRuntimeController) {
    return buildUnavailableCodexRuntimeView({
      runtimeSelection,
      chatId,
      threadId,
      error: { code: 'CODEX_RUNTIME_UNAVAILABLE' },
    });
  }

  let runtimeView;
  try {
    runtimeView = await codexRuntimeController.resolveRuntimeView({
      sessionKey,
      chatId,
      threadId,
    });
  } catch (error) {
    return buildUnavailableCodexRuntimeView({
      runtimeSelection,
      chatId,
      threadId,
      error,
    });
  }
  if (!isCodexRuntimeView(runtimeView)) {
    return buildUnavailableCodexRuntimeView({
      runtimeSelection,
      chatId,
      threadId,
      error: { code: 'CODEX_RUNTIME_VIEW_MISMATCH' },
      runtimeView,
    });
  }
  runtimeView = Object.freeze({
    ...runtimeView,
    ...runtimeMetadata,
  });
  if (typeof pm?.getModelSettingsStatus !== 'function') {
    return buildUnavailableCodexRuntimeView({
      runtimeSelection,
      chatId,
      threadId,
      error: { code: 'CODEX_RUNTIME_UNAVAILABLE' },
      runtimeView,
    });
  }
  let settingsStatus;
  try {
    settingsStatus = await pm.getModelSettingsStatus(sessionKey);
  } catch (error) {
    return buildUnavailableCodexRuntimeView({
      runtimeSelection,
      chatId,
      threadId,
      error,
      runtimeView,
    });
  }
  const copySettings = (settings) => (
    settings
    && typeof settings.model === 'string'
    && typeof settings.effort === 'string'
      ? Object.freeze({
        model: settings.model,
        effort: settings.effort,
      })
      : null
  );
  return Object.freeze({
    ...runtimeView,
    desiredSettings: Object.freeze({
      model: runtimeView.model,
      effort: runtimeView.effort,
    }),
    nextTurnSettings: copySettings(settingsStatus.nextTurn),
    observedThreadSettings: copySettings(settingsStatus.observedThread),
    activeTurnSettings: copySettings(settingsStatus.currentTurn),
    processStatus: settingsStatus.outcome,
    unavailableReason: settingsStatus.reason ?? null,
  });
}

// A session's display hint, the one builder for every place that needs it:
// the spawn context, the CLI factory's resolver and the SDK options. The hint
// is spawn-time state compared on every message, so any difference between
// those places would respawn the session each time. Inline media are on
// because both delivery paths render them. A session that uses the mailbox
// learns where its links to other roles and messages come from.
function createTurnResultError(result) {
  const turnErr = new Error(result.error);
  if (result.errorCode) turnErr.code = result.errorCode;
  if (result.apiError) turnErr.apiError = result.apiError;
  if (result.providerErrorCode) turnErr.providerErrorCode = result.providerErrorCode;
  if (result.replaySafe === true) turnErr.replaySafe = true;
  return turnErr;
}

function sessionDisplayHint(chatId, threadId) {
  return buildPolygramDisplayHint(
    resolveRichTextEnabled(config, chatId, threadId || null),
    { inlineMedia: true, chatId, threadId: threadId || null, mailbox: mailboxService?.usesMailboxIn(chatId, threadId || null) === true },
  );
}

async function buildSpawnContext(
  sessionKey,
  {
    mutateSessionOnDrift = true,
    strictResume = null,
    effectiveRuntime = null,
  } = {},
) {
  const chatId = getChatIdFromKey(sessionKey);
  const chatConfig = config.chats[chatId];
  if (!chatConfig) return null;
  const threadId = sessionKey.includes(':') ? sessionKey.split(':')[1] : null;
  const resolvedEff = strictResume || typeof resolveEffectiveRuntime !== 'function'
    ? (() => {
      const backend = resolvePromptBackend({ config, chatId, threadId: threadId || null });
      const desc = { backend, provider: backend === 'codex' ? 'codex' : (backend === 'agy' ? 'agy' : 'claude') };
      return { configured: desc, effective: desc, runtimeOverride: null, isFallback: false };
    })()
    : (
      effectiveRuntime
      ?? (typeof activeTurnRuntimeBySession !== 'undefined' ? activeTurnRuntimeBySession.get(sessionKey) : null)
      ?? resolveEffectiveRuntime({ chatId, threadId: threadId || null })
    );
  let promptBackend = resolvedEff.effective.backend;
  let runtimeOverride = resolvedEff.runtimeOverride;
  let isFallback = resolvedEff.isFallback;

  if (promptBackend === 'agy') {
    const agyDisplayHint = typeof sessionDisplayHint === 'function'
      ? sessionDisplayHint(chatId, threadId || null)
      : null;
    if (!agyRuntimeController) {
      if (isFallback && !resolvedEff.pinned) {
        logEvent('provider-fallback-ineligible', {
          chat_id: chatId,
          thread_id: threadId || null,
          session_key: sessionKey,
          from_provider: resolvedEff.configured.provider,
          to_provider: 'agy',
          reason: 'agy-controller-unavailable',
          code: 'AGY_RUNTIME_UNAVAILABLE',
        });
        promptBackend = resolvedEff.configured.backend;
        runtimeOverride = null;
        isFallback = false;
      } else {
        const error = new Error('AGY runtime controller is not initialized');
        error.code = 'AGY_RUNTIME_UNAVAILABLE';
        throw error;
      }
    } else {
      const mergedSecretRoots = [
        ...(typeof DATA_DIR === 'string' ? [DATA_DIR] : []),
        ...(typeof ipcRuntimeDir === 'string' ? [ipcRuntimeDir] : []),
        ...(typeof CONFIG_PATH === 'string' ? [path.dirname(CONFIG_PATH)] : []),
        ...(Array.isArray(config.agy?.daemonSecretRoots) ? config.agy.daemonSecretRoots : []),
      ];
      try {
        return await buildAgySpawnContext({
          sessionKey,
          chatId,
          threadId: threadId || null,
          config,
          chatConfig,
          db,
          pm,
          runtimeController: agyRuntimeController,
          getSessionLabel,
          logEvent,
          mutateSessionOnDrift,
          runtimeOverride,
          defaultsPermissionMode: config.defaults?.permissionMode ?? null,
          childHome: typeof process !== 'undefined' ? (process.env?.HOME || null) : null,
          daemonSecretRoots: mergedSecretRoots,
          displayHint: agyDisplayHint,
        });
      } catch (agyErr) {
        const ineligibleFallbackCodes = new Set([
          'AGY_RUNTIME_ROOT_OVERLAP',
          'AGY_AGENT_PROMPT_UNAVAILABLE',
          'AGY_APPROVAL_POSTURE_INCOMPATIBLE',
          'AGY_RUNTIME_SELECTION_INCOMPLETE',
          'AGY_SCOPE_DISABLED',
          'AGY_RUNTIME_UNAVAILABLE',
          'AGY_BACKEND_NOT_CONFIGURED',
          'AGY_BINARY_NOT_FOUND',
          'AGY_BINARY_INVALID',
        ]);
        if (isFallback && !resolvedEff.pinned && ineligibleFallbackCodes.has(agyErr?.code)) {
          logEvent('provider-fallback-ineligible', {
            chat_id: chatId,
            thread_id: threadId || null,
            session_key: sessionKey,
            from_provider: resolvedEff.configured.provider,
            to_provider: 'agy',
            reason: 'agy-spawn-ineligible',
            code: agyErr.code,
          });
          promptBackend = resolvedEff.configured.backend;
          runtimeOverride = null;
          isFallback = false;
        } else {
          throw agyErr;
        }
      }
    }
  }

  if (promptBackend === 'codex') {
    const codexDisplayHint = typeof sessionDisplayHint === 'function'
      ? sessionDisplayHint(chatId, threadId || null)
      : null;
    if (!codexRuntimeController) {
      if (isFallback && !resolvedEff.pinned) {
        logEvent('provider-fallback-ineligible', {
          chat_id: chatId,
          thread_id: threadId || null,
          session_key: sessionKey,
          from_provider: resolvedEff.configured.provider,
          to_provider: 'codex',
          reason: 'codex-controller-unavailable',
          code: 'CODEX_RUNTIME_UNAVAILABLE',
        });
        if (resolvedEff.configured.backend === 'agy') {
          return await buildSpawnContext(sessionKey, {
            mutateSessionOnDrift,
            strictResume,
            effectiveRuntime: {
              ...resolvedEff,
              effective: resolvedEff.configured,
              runtimeOverride: null,
              isFallback: false,
            },
          });
        }
        promptBackend = resolvedEff.configured.backend;
        runtimeOverride = null;
        isFallback = false;
      } else {
        const error = new Error('Codex runtime controller is not initialized');
        error.code = 'CODEX_RUNTIME_UNAVAILABLE';
        throw error;
      }
    } else {
      const mergedSecretRoots = [
        ...(typeof DATA_DIR === 'string' ? [DATA_DIR] : []),
        ...(typeof ipcRuntimeDir === 'string' ? [ipcRuntimeDir] : []),
        ...(typeof CONFIG_PATH === 'string' ? [path.dirname(CONFIG_PATH)] : []),
        ...(Array.isArray(config.codex?.daemonSecretRoots) ? config.codex.daemonSecretRoots : []),
      ];
      try {
        return await buildCodexSpawnContext({
          sessionKey,
          chatId,
          threadId: threadId || null,
          chatConfig,
          db,
          pm,
          runtimeController: codexRuntimeController,
          getSessionLabel,
          logEvent,
          mutateSessionOnDrift,
          strictResume,
          runtimeOverride,
          isFallback,
          allowApprovalBypassOnFallback: typeof fallbackController !== 'undefined'
            && fallbackController?.settings?.allowApprovalBypassOnFallback === true,
          defaultsPermissionMode: config.defaults?.permissionMode ?? null,
          childHome: typeof process !== 'undefined' ? (process.env?.HOME || null) : null,
          daemonSecretRoots: mergedSecretRoots,
          displayHint: codexDisplayHint,
        });
      } catch (codexErr) {
        const ineligibleFallbackCodes = new Set([
          'CODEX_RUNTIME_ROOT_OVERLAP',
          'CODEX_AGENT_PROMPT_UNAVAILABLE',
          'CODEX_APPROVAL_POSTURE_INCOMPATIBLE',
          'CODEX_MODEL_UNAVAILABLE',
          'CODEX_EFFORT_UNAVAILABLE',
          'CODEX_RUNTIME_SELECTION_INCOMPLETE',
          'CODEX_SCOPE_DISABLED',
          'CODEX_RUNTIME_UNAVAILABLE',
        ]);
        if (isFallback && !resolvedEff.pinned && ineligibleFallbackCodes.has(codexErr?.code)) {
          logEvent('provider-fallback-ineligible', {
            chat_id: chatId,
            thread_id: threadId || null,
            session_key: sessionKey,
            from_provider: resolvedEff.configured.provider,
            to_provider: 'codex',
            reason: 'codex-spawn-ineligible',
            code: codexErr.code,
          });
          if (resolvedEff.configured.backend === 'agy') {
            return await buildSpawnContext(sessionKey, {
              mutateSessionOnDrift,
              strictResume,
              effectiveRuntime: {
                ...resolvedEff,
                effective: resolvedEff.configured,
                runtimeOverride: null,
                isFallback: false,
              },
            });
          }
          promptBackend = resolvedEff.configured.backend;
          runtimeOverride = null;
          isFallback = false;
        } else {
          throw codexErr;
        }
      }
    }
  }

  // S2: a stored session is valid ONLY for the config it was spawned
  // under. agent / cwd are spawn-identity — baked into the process at
  // spawn time, never mutable on a live session. Resolve them the
  // same way the backends do (topic override merged over chat-level)
  // and compare to the stored `sessions` row. On a normal cold spawn,
  // resolveSessionForSpawn drops a stale row and returns
  // existingSessionId:null. Runtime-switch preparation can defer that
  // deletion so a rejected replacement cannot erase the dormant session.
  // model/effort are NOT compared — they apply live via setModel /
  // applyFlagSettings with no respawn. Compatible inline-wrapper backend
  // changes preserve context; the CLI Channels boundary remains
  // invalidating. See lib/db/sessions.js for the compatibility rules.
  //
  // The drift check runs only at COLD spawn (no warm process). A warm
  // process already runs under its spawn-time config; getOrSpawn
  // returns it without using this context, so dropping its row here
  // would be premature — defer to the next cold spawn.
  const liveProcess = pm?.get(sessionKey) ?? null;
  const isColdSpawn = !processMatchesRuntime(
    liveProcess,
    'claude',
    promptBackend,
  );
  let existingSessionId;
  if (strictResume) {
    const topicConfig = getTopicConfig(chatConfig, threadId || null);
    const resolved = {
      agent: topicConfig.agent || chatConfig.agent || null,
      cwd: topicConfig.cwd || chatConfig.cwd || null,
      backend: isFallback ? promptBackend : pickBackend({ config, chatId, threadId: threadId || null, pmDefault: 'sdk' }),
    };
    const runtime = db.getProviderSession(sessionKey, 'claude:channels');
    existingSessionId = validateStrictResumeSpawn({
      strictResume,
      promptBackend,
      liveProcess,
      runtime,
      resolved,
    });
  } else if (isColdSpawn) {
    const topicConfig = getTopicConfig(chatConfig, threadId || null);
    const resolved = {
      agent: topicConfig.agent || chatConfig.agent || null,
      cwd: topicConfig.cwd || chatConfig.cwd || null,
      backend: isFallback ? promptBackend : pickBackend({ config, chatId, threadId: threadId || null, pmDefault: 'sdk' }),
    };
    const r = resolveSessionForSpawn(
      db,
      sessionKey,
      resolved,
      { mutateOnDrift: mutateSessionOnDrift },
    );
    existingSessionId = r.existingSessionId;
    if (r.drift) {
      logEvent('session-config-drift', {
        chat_id: chatId,
        thread_id: threadId || null,
        session_key: sessionKey,
        fields: r.drift.fields,
        before: r.drift.before,
        after: r.drift.after,
      });
    }
  } else {
    existingSessionId = getClaudeSessionId(db, sessionKey);
  }

  let mappedFallbackModel = null;
  if (isFallback && resolvedEff.configured.provider === 'codex') {
    const topicCfg = getTopicConfig(chatConfig, threadId || null);
    if (!topicCfg.model && !chatConfig.model) {
      mappedFallbackModel = mapCodexModelToClaudeFallback(topicCfg.codexModel || chatConfig.codexModel);
    }
  } else if (isFallback && resolvedEff.configured.provider === 'agy') {
    const topicCfg = getTopicConfig(chatConfig, threadId || null);
    if (!topicCfg.model && !chatConfig.model) {
      mappedFallbackModel = mapAgyModelToClaudeFallback(topicCfg.agyModel || chatConfig.agyModel);
    }
  }

  return {
    chatConfig,
    chatId,
    threadId: threadId || null,
    ...(isFallback ? { backend: promptBackend } : {}),
    ...(mappedFallbackModel ? { model: mappedFallbackModel } : {}),
    ...resolveClaudeSessionTuning(config, { chatId, threadId: threadId || null }),
    label: getSessionLabel(chatConfig, threadId),
    existingSessionId,
    ...(strictResume ? {
      resumePolicy: 'require-existing-session',
      expectedSessionId: strictResume.expectedSessionId,
      noWaitForCapacity: true,
    } : {}),
    // File-send outbound cap inputs: localApi (backend ceiling) + the resolved
    // per-file override (topic → chat → bot → default) from the SAME resolver
    // the inbound filter and the send() choke point use, so CliProcess's
    // pre-check + system-prompt line can't drift from actual enforcement.
    localApi: !!config.bot?.apiRoot,
    // The display hint this chat should be running under, resolved fresh on
    // every context build. It is spawn-time state (woven into the appended
    // system prompt), so a warm session only picks up a rich-text toggle if the
    // context carries the new hint for getOrSpawn to notice the drift against.
    // Built by sessionDisplayHint, as the factory-side resolver is: a
    // difference between the two is permanent drift, i.e. a respawn per message.
    displayHint: sessionDisplayHint(chatId, threadId || null),
    // Pre-resolve through the SAME backend-aware resolver origin's CliProcess used, so
    // orchestra (which now uses opts.outboundCapOverride verbatim, without its own
    // resolveFileCaps clamp) gets the backend default (2GB local / 50MB cloud) AND the
    // ceiling clamp — not a flat 100MB. resolveFileCaps always returns a number, so this
    // is always non-null and orchestra's injected fallback never fires.
    outboundCapOverride: resolveFileCaps({
      localApi: !!config.bot?.apiRoot,
      override: resolveMaxFileOverride(config, chatId, threadId || null),
    }).outBytes,
  };
}

async function getOrSpawnForChat(sessionKey) {
  const ctx = await buildSpawnContext(sessionKey);
  if (!ctx) return null;
  return pm.getOrSpawn(sessionKey, ctx);
}

async function sendToProcess(
  sessionKey,
  prompt,
  context = {},
  { onDispatched, expectedProcess = null } = {},
) {
  const entry = expectedProcess || await getOrSpawnForChat(sessionKey);
  if (!entry) throw new Error('No process for chat');
  const chatId = getChatIdFromKey(sessionKey);
  const chatConfig = config.chats[chatId];
  const timeoutMs = (chatConfig.timeout || config.defaults.timeout) * 1000;
  const maxTurnMs = (chatConfig.maxTurn || config.defaults?.maxTurn || 1800) * 1000;
  // 0.16 busy-aware ceiling: hard wall-clock backstop for a turn that keeps
  // extending while provably working (cli backend). Per-chat → default →
  // 90 min. The checkpoint never extends a turn past this.
  const maxTurnHardMs = (chatConfig.maxTurnHard || config.defaults?.maxTurnHard || 5400) * 1000;

  // CodexProcess owns a bounded cancellable queue. Commit the send into that
  // queue immediately so /stop can reject it; the full-turn stdin lock below
  // exists only to prevent Claude stream-json batching.
  if (
    entry.runtime === 'codex'
    || entry.backend === 'codex'
    || entry.runtime === 'agy'
    || entry.backend === 'agy'
  ) {
    if (
      context.codexDispatchGenerationId
      && entry.generationId !== context.codexDispatchGenerationId
    ) {
      const error = new Error(
        'Codex queue authorization belongs to a replaced generation',
      );
      error.code = 'CODEX_DISPATCH_GENERATION_CHANGED';
      throw error;
    }
    const turnP = pm.send(sessionKey, prompt, {
      timeoutMs,
      maxTurnMs,
      maxTurnHardMs,
      context,
      ...(expectedProcess ? { expectedProcess } : {}),
    });
    if (typeof onDispatched === 'function') onDispatched();
    return await turnP;
  }

  // 0.12 Phase 2.1: HeartbeatReactor binding removed for CliProcess.
  // 0.11.0-channels needed a random-cycling working-pool reactor because
  // the channels protocol gave no per-tool visibility. CliProcess (0.12)
  // now emits per-tool 'tool-use' events from hook PreToolUse (Phase 1.3),
  // so the standard rc.32 reactor cascade (THINKING → THINKING_DEEPER →
  // THINKING_DEEPEST → STALL + per-tool emoji from classifyToolName) drives
  // the reaction surface uniformly with SDK + tmux backends. Same UX, no
  // backend-specific wiring. heartbeat-reactor.js stays in tree until
  // Phase 4 deletion alongside other channels-specific dead code.

  // Hold the per-session lock across the FULL turn (write + result wait),
  // not just the stdin write. Claude's stream-json input mode batches any
  // user messages that arrive while a turn is in flight into the next
  // turn — so writing pendingB's prompt while pendingA is still being
  // worked on causes Claude to batch B+C and emit ONE result for them,
  // leaving pendingC stuck forever (reactor stuck on 👀, reply mis-routed,
  // 10-min idle timer eventually fires for the orphan).
  //
  // We tested this directly: 3 user messages written rapidly produced
  // result#1="A" and result#2="B\nC" — pending#3 never got a result.
  //
  // Holding the lock across the whole turn means Claude never has more
  // than one user message in its stdin buffer at once, so it can't batch.
  // Cost: slight latency for back-to-back user messages — the second one
  // waits for the first turn to finish before starting. The reactor on
  // the queued message stays at 👀 (QUEUED) until its turn actually
  // starts, which is the correct UX (and what the user already expects).
  const release = await stdinLock.acquire(sessionKey);
  try {
    const turnP = pm.send(sessionKey, prompt, {
      timeoutMs,
      maxTurnMs,
      maxTurnHardMs,
      context,
      ...(expectedProcess ? { expectedProcess } : {}),
    });
    // Phase 3 §4: pm.send synchronously kicks off the turn — the
    // process is now inFlight. Signal the committed-intent latch so
    // it can release; a concurrent handler will then correctly see
    // the live turn and autosteer instead of racing into a 2nd send.
    if (typeof onDispatched === 'function') onDispatched();
    return await turnP;
  } finally {
    release();
  }
}

// ─── Message dispatch ───────────────────────────────────────────────

// 0.4.8: per-session concurrent dispatch. No FIFO polygram-level queue any
// more — inbound messages immediately kick off handleMessage. Pre-work
// (attachment download, voice transcription) runs in parallel across
// messages; a per-session stdin lock (in handleMessage) orders the
// eventual pm.send writes so Claude reads user messages in arrival order
// and replies come out in the same order.
//
// We still track in-flight handleMessage calls per session so we can:
//   - emit a `queue-depth-warning` event if the count ever exceeds a
//     threshold (abnormal inbound rate, slow pre-work, stuck bot)
//   - (future) drain on shutdown if we want clean exit
// dispatcher state. The dispatcher itself (errorReplyText,
// queueWarnThreshold, dispatchHandleMessage, attemptAutoResume,
// inFlightHandlers Map) lives in lib/handlers/dispatcher.js;
// polygram owns the abortGrace + autoResumeTracker instances
// + the isShuttingDown flag and threads them in.
let isShuttingDown = false;
const abortGrace = createAbortGrace();
function markSessionAborted(sessionKey) { abortGrace.mark(sessionKey); }
function isSessionRecentlyAborted(sessionKey) { return abortGrace.isRecent(sessionKey); }
const autoResumeTracker = createAutoResumeTracker();
const contextHintShown = new Set();
let dispatchHandleMessage = null;
let dispatchExternalEvent = null;
let externalJobService = null;
let notificationService = null;
let mailboxService = null;
let historyService = null;
let voiceCallService = null;
// The bot's "/" command menu, reconciled at boot and after a chat migration.
let commandMenu = null;
let attemptAutoResume = null;
let errorReplyText = null;
let queueWarnThreshold = null;
let inFlightHandlers = null;
let getActiveHandlerCount = null;
let getActiveHandlerTargets = null;
let awaitHandlerSettlement = null;
let trackHandlerTask = null;
let recoverCodexRequest = null;

// AUTH_DISABLED (docs/AUTH_DISABLED_HANDLING_SPEC.md): dedupe/re-arm gate for
// the operator notification (dispatcher.js) + Netdata-visibility heartbeat
// counter, both process-scoped like autoResumeTracker/contextHintShown above.
// heartbeat.start() is called in main() once DATA_DIR is settled; the gate
// needs no runtime config, so it's constructed here directly.
const authDisabledGate = createAuthDisabledGate();
// Constructed in main(), not here: the heartbeat filename carries BOT_NAME (every
// bot shares DATA_DIR, which is process.cwd()), and BOT_NAME is only parsed once
// main() runs.
let authDisabledHeartbeat = null;

// rc.59: once-per-cycle gate for the contextHint. A session is added
// to this Set when the hint fires, removed when the SDK emits
// compact_boundary (so the next cycle can fire its own hint). Without
// this gate, a chat over-threshold would see the hint on every turn
// until auto-compact — noisy enough that Ivan called it out.
// Per-session lock ordering stdin writes. Module is I/O-pure.
const stdinLock = createAsyncLock();

// 0.10.0 Phase 3 §4: committed-intent latch. Serialises the
// autosteer-vs-primary decision per session so a burst of concurrent
// handleMessage calls cannot each independently mis-read `inFlight`
// and all classify themselves as primary. The first to acquire it
// for an idle session commits the primary turn and holds the latch
// until the process is inFlight; later acquirers see the live turn
// and autosteer.
const intentLock = createAsyncLock();

// Typing indicator is imported from lib/typing-indicator — it adds a
// per-chat circuit breaker with exponential backoff so a chat that
// permanently 401s (bot blocked, chat deleted) doesn't have us
// hammering sendChatAction every 4s for the full turn duration.

// ─── Response parsing (stickers, reactions) ─────────────────────────
// Implementation lives in lib/parse-response.js so tests can require it
// without starting a bot (polygram.js is a top-level script that calls
// main() at bottom). The wrapper here supplies the runtime stickerMap /
// emojiToSticker that the parser looks up against.
//
// 0.7.5: parser also recognises a literal `[sticker:NAME]` pattern in
// addition to single-emoji shortcuts. Claude reads its own past outbound
// rows on session resume, sees `[sticker:working]` (the placeholder
// deriveOutboundText synthesises for sendSticker rows), and starts
// mimicking the format as plain text. Without the new branch the
// placeholder was rendered verbatim in the chat instead of swapped for
// the actual sticker.
const {
  parseResponse: parseResponseImpl,
  stripInlineTags: stripInlineTagsImpl,
} = require('./lib/telegram/parse');
function parseResponse(text) {
  return parseResponseImpl(text, { stickerMap, emojiToSticker });
}
// rc.67: pre-processor for the streamer. Strips recognised inline
// `[sticker:NAME]` and any `[react:EMOJI]` tags BEFORE the chunk is
// committed to the bubble + DB row, so the user never sees a literal
// tag even when the turn-end finalize path doesn't manage to clean it
// (interrupt, error, hung query, edit failure, or the stickerMap-miss
// no-op branch). parseResponse continues to surface the same tags in
// `parsed.stickers[]` / `parsed.reactions[]` for outbound dispatch via
// sendInlineStickers / sendInlineReactions.
function stripInlineTagsForStreamer(text) {
  return stripInlineTagsImpl(text, { stickerMap });
}

// ─── Cron/IPC send — extracted to lib/handlers/ipc-send.js ──────────
let handleSendOverIpc = null;

// ─── Approvals ─────────────────────────────────────────────────────
// Pure UI builders live in lib/approval-ui.js for testability.
// Imported above (buildApprovalKeyboardWithAlways, approvalCardText,
// formatToolInputForCard).

// Config card UI moved to lib/handlers/config-ui.js. polygram.js
// keeps a thin formatConfigInfoText wrapper since it supplies the
// async runtime-view resolver; buildConfigKeyboard is pure and
// re-exported.
const {
  buildConfigKeyboard,
  createFormatConfigInfoText,
  MODEL_OPTIONS,
  EFFORT_OPTIONS,
  MODEL_VERSIONS_DESC,
  isAgyRuntimeView,
  isCodexRuntimeView,
} = require('./lib/handlers/config-ui');
let formatConfigInfoText = null;
// CRITICAL: these placeholders MUST exist or 'use strict' boot fails
// with ReferenceError. v4 review (commit 39) found 4 missing — restored.
// Each handler is wired in main() once its deps exist.
let handleConfigCallback = null;
let handleCodexReconciliationCallback = null;
let handleAbortIfRequested = null;
let autosteer = null;
let dispatchSlashCommand = null;
let maybeInjectEditCorrection = null;
let maybePostTurnEdit = null;
// 0.13 D5/D4: the ONE intake gate (assigned in createBot, where botUsername/
// mentionRe live) + the ONE redelivery tail (assigned in main once the
// dispatcher exists). See lib/handlers/gate-inbound.js / redeliver.js.
let gateInbound = null;
let redeliverAsFreshTurn = null;
let dropRedeliverer = null;   // 0.13 D2→D4 glue; assigned once redeliver exists

// rc.20: approvalCardText + safeParse moved to lib/approvals/ui.js.
// 0.9.0 commit 29: makeCanUseTool / handleApprovalCallback /
// resolveApprovalWaiter / dropWaiter / startApprovalSweeper extracted
// to lib/handlers/approvals.js. Wired in main() once db + bot + tg +
// approvals store are available.
let makeCanUseTool = null;
let handleApprovalCallback = null;
// 0.12 interactive questions — assigned in main() once db.raw + pm exist; the
// createSdkCallbacks onQuestionAsked closure + the callback router read it late.
let questionHandlers = null;
let rewindHandler = null;   // 0.13 /rewind (P1); late-bound, assigned in main() after pm exists
let resolveApprovalWaiter = null;
let startApprovalSweeper = null;
let cancelAllWaiters = null;

// Parse /pair-code args: /pair-code [--chat <id>] [--scope user|chat] [--ttl 10m] [--note "..."]
function parsePairCodeArgs(text) {
  const out = {};
  // Strip command, then walk flags. Notes may contain spaces; parse them last.
  let rest = text.replace(/^\/pair-code\s*/, '').trim();
  const flags = ['--chat', '--scope', '--ttl'];
  for (const flag of flags) {
    const re = new RegExp(`${flag.replace(/-/g, '\\-')}\\s+(\\S+)`);
    const m = rest.match(re);
    if (m) {
      out[flag.slice(2)] = m[1];
      rest = rest.replace(re, '').trim();
    }
  }
  const noteM = rest.match(/--note\s+"([^"]*)"|--note\s+(\S+)/);
  if (noteM) out.note = noteM[1] || noteM[2];
  return out;
}

// ─── Message handler ────────────────────────────────────────────────

async function handleMessage(sessionKey, chatId, msg, bot, dispatchContext = null) {
  const chatConfig = config.chats[chatId];
  if (!chatConfig) return;
  const text = msg.text || msg.caption || '';
  const threadId = msg.message_thread_id;
  const threadIdStr = threadId?.toString() || null;
  const botAllowsCommands = !!config.bot?.allowConfigCommands;
  const runtimeInspectionCommand = (
    botAllowsCommands
    && (
      text === '/config'
      || text === '/model'
      || text === '/effort'
    )
  );
  const effectiveRuntime = runtimeInspectionCommand
    ? {
      configured: resolveRuntimeDescriptor({
        config,
        chatId,
        threadId: threadIdStr,
        defaultPm: 'sdk',
        logger: console,
      }),
      effective: resolveRuntimeDescriptor({
        config,
        chatId,
        threadId: threadIdStr,
        defaultPm: 'sdk',
        logger: console,
      }),
      runtimeOverride: null,
      isFallback: false,
      isHalfOpenCanary: false,
      reason: null,
    }
    : (
      msg._fallbackReplayed && msg._fallbackTargetProvider
        ? buildPinnedEffectiveRuntime({
          chatId,
          threadId: threadIdStr,
          targetProvider: msg._fallbackTargetProvider,
        })
        : resolveEffectiveRuntime({
          chatId,
          threadId: threadIdStr,
          allowHalfOpenCanary: !msg._fallbackReplayed && !msg._isReplay && !text.startsWith('/'),
        })
    );
  const selectedBackend = effectiveRuntime.effective.backend;
  const selectedInboundProvider = selectedBackend === 'codex'
    ? 'codex'
    : selectedBackend === 'agy'
      ? 'agy'
      : 'claude';
  let canarySettled = false;
  const releaseActiveTurnRuntime = () => {
    if (activeTurnRuntimeBySession.get(sessionKey) === effectiveRuntime) {
      activeTurnRuntimeBySession.delete(sessionKey);
    }
    if (effectiveRuntime.isHalfOpenCanary && !canarySettled) {
      canarySettled = true;
      fallbackController?.releaseHalfOpenCanary(selectedInboundProvider);
    }
  };
  let voiceState = null;
  activeTurnRuntimeBySession.set(sessionKey, effectiveRuntime);
  try {
  if (
    msg._requiredProvider
    && msg._requiredProvider !== selectedInboundProvider
  ) {
    const error = new Error(
      `Recovery requires ${msg._requiredProvider}, but the session now selects ${selectedInboundProvider}`,
    );
    error.code = 'PROVIDER_RECOVERY_SELECTION_CHANGED';
    throw error;
  }

  // Mark the inbound row as 'dispatched' so the boot replay loop knows
  // this turn started. Cleared to 'replied' (or 'failed') when done.
  // Replays are pre-marked 'replay-attempted' by the boot loop and we
  // must NOT overwrite that — it's the one-shot guard that keeps a
  // failing-mid-flight replay from re-replaying on every subsequent boot.
  if (!msg._isReplay) {
    if (!msg._fallbackReplayed) {
      dbWrite(() => db.setInboundHandlerStatus({
        chat_id: chatId, msg_id: msg.message_id, status: 'dispatched',
      }), 'set handler_status=dispatched');
      // This write is deliberately not best-effort: provider choice is the
      // replay fence. A conflicting duplicate must stop before any provider
      // process, reservation, or RPC observes the input.
      db.recordInboundRuntimeSelection({
        session_key: sessionKey,
        bot_name: BOT_NAME,
        telegram_chat_id: String(chatId),
        telegram_message_id: String(msg.message_id),
        provider: selectedInboundProvider,
        ts: Date.now(),
      });
    }
  }

  const label = getSessionLabel(chatConfig, threadIdStr);

  const replyOpts = (tid) => ({
    reply_parameters: { message_id: msg.message_id },
    ...(tid && { message_thread_id: tid }),
  });

  // Single source of truth at module scope (MODEL_VERSIONS_DESC) — see the
  // comment there for the bump procedure.
  const MODEL_VERSIONS = MODEL_VERSIONS_DESC;

  const cmdUser = msg.from?.first_name || msg.from?.username || null;
  const cmdUserId = msg.from?.id || null;

  // Mark the inbound row terminal so boot replay doesn't pick it up
  // again. Must fire down EVERY non-throwing exit path (early returns
  // for error / NO_REPLY, streamed-reply preview-becomes-final, the
  // discard+redeliver branch, regular reply at end). Earlier versions
  // only marked at the bottom of try, so streamed-reply early returns
  // left handler_status stuck at 'dispatched' forever and the next
  // boot replayed every long turn.
  //
  // rc.59: hoisted ABOVE sendReply (was originally below all slash
  // commands) so sendReply can call it. Slash commands like /compact
  // /new /reset /model /effort all reply via sendReply but never
  // dispatched a turn, so they were leaving handler_status='dispatched'
  // forever. Boot-replay (now with rc.57's auto-derived 72-min window
  // for chats with maxTurn=3600) would then re-fire the same /compact
  // command — which post-compaction lands in a stale-session state and
  // emits "🗜️ No active session — /compact only works once a turn has
  // started." Visible duplicate-reply UX bug.
  const markHandlerStatus = (status) => dbWrite(
    () => db.setInboundHandlerStatus({
      chat_id: chatId,
      msg_id: msg.message_id,
      status,
    }),
    `set handler_status=${status}`,
  );
  const markReplied = () => markHandlerStatus('replied');

  // sendReply accepts (text, meta?) with optional extra Telegram params
  // pulled out via meta.params (kept separate so meta stays for DB tags).
  // rc.59: also calls markReplied() so slash-command paths don't leave
  // handler_status='dispatched' for boot-replay to re-fire later. All
  // 29 sendReply call sites in handleMessage are slash-command exit
  // paths — the contract "we sent a response, the inbound is handled"
  // holds for every one of them.
  const sendReply = (replyText, meta = {}) => {
    const { params: extraParams = {}, ...metaTags } = meta;
    markReplied();
    return tg(bot, 'sendMessage', {
      chat_id: chatId, text: replyText, ...replyOpts(threadId), ...extraParams,
    }, { source: 'command-reply', botName: BOT_NAME, model: chatConfig.model, effort: chatConfig.effort, ...metaTags });
  };

  if (runtimeInspectionCommand) {
    const show = text === '/effort' ? 'effort' : text === '/model' ? 'model' : 'all';
    // Resolve per-topic overrides so a topic's card shows its REAL
    // agent/model/effort, not the chat-level default — Music topic (thread 3)
    // showed "Agent: shumabit" instead of music-curation:music-curator
    // (2026-06-03). getTopicConfig returns {} when there's no active topic.
    const _cardTopicCfg = getTopicConfig(chatConfig, threadIdStr || null);
    const effectiveRichText = resolveRichTextEnabled(config, chatId, threadIdStr || null);
    let runtimeView;
    try {
      runtimeView = await resolveSessionRuntimeView({
        sessionKey,
        chatId,
        threadId: threadIdStr || null,
      });
    } catch (error) {
      console.error(
        `[${label}] config card runtime view failed: `
          + `${error?.code || error?.name || 'unknown'}`,
      );
      await sendReply('Configuration is temporarily unavailable.');
      return;
    }
    const info = await formatConfigInfoText(
      chatConfig,
      show,
      sessionKey,
      _cardTopicCfg,
      effectiveRichText,
      runtimeView,
    );
    const reply_markup = buildConfigKeyboard(
      chatConfig,
      show,
      _cardTopicCfg,
      effectiveRichText,
      runtimeView,
    );
    await sendReply(info, { params: { reply_markup } });
    if (text === '/config' && isCodexRuntimeView(runtimeView)) {
      for (const attempt of db.listUnresolvedCodexAttempts({
        session_key: sessionKey,
      })) {
        const view = buildCodexReconciliationView(attempt);
        await sendReply(view.text, {
          params: { reply_markup: view.reply_markup },
        });
      }
    }
    return;
  }
  // Slash command dispatch — extracted to lib/handlers/slash-commands.js.
  // Covers /context /compact /reload /new /reset /model /effort
  // /pair-code /pairings /unpair /pair. Returns true when handled;
  // caller short-circuits.
  if (await dispatchSlashCommand({
    text, msgId: msg.message_id, sessionKey, chatId, threadIdStr, chatConfig,
    cmdUser, cmdUserId, cmdSenderChat: !!msg.sender_chat, cmdIsBot: msg.from?.is_bot === true, label, sendReply,
    cmdIsReplay: msg._isReplay === true || msg._fallbackReplayed === true, cmdSentAt: Number.isFinite(msg.date) ? msg.date : null,
  })) return;

  // Claude-auth gate: if the native CLI login has expired, its turns wedge
  // INVISIBLY — the 401 fires inside the subprocess, never reaches the
  // classifier, and the turn degrades to a silent "⏱ went quiet" across every
  // topic. Refuse up-front with a clear message + a loud log instead of
  // spawning a doomed turn. Slash commands above don't need claude, so they
  // still work. Free check (reads the credentials file, no API call). Guarded
  // (fail-open to 'unknown' on throw): this sits on every turn's hot path, so
  // a broken health check must never itself become the silent wedge this gate
  // exists to catch. Applies to replays/redeliveries too (boot-replay,
  // drop-redeliver, edit-redelivery) — the check is a cheap stateless file
  // read, and a token can expire between an original dispatch and its later
  // redelivery, so skipping it there would silently re-wedge exactly the
  // messages most likely to hit an expired-auth window (post-restart backlog).
  // An externally authenticated CLI uses its launcher's credentials instead;
  // the host login says nothing about that route. SDK retains its native check.
  if (needsNativeClaudeAuth(config.bot, selectedBackend)) {
    let auth;
    try {
      auth = checkClaudeAuthHealth();
    } catch (err) {
      console.error(`[auth] health check failed: ${err.message}`);
      auth = { state: 'unknown' };
    }
    if (auth.state === 'expired') {
      const expIso = new Date(auth.refreshTokenExpiresAt).toISOString();
      console.error(`[auth] Claude login EXPIRED (refresh token ${expIso}) — refusing turn for ${label}; re-login on the host.`);
      logEvent('auth-expired', {
        session_key: sessionKey, chat_id: chatId, source: 'dispatch-gate',
        refresh_token_expires_at: auth.refreshTokenExpiresAt,
      });
      await sendReply('🔑 Claude login has expired and needs to be re-authenticated. Messages can\'t be processed until the login is refreshed on the host.');
      return;
    }
  }

  const t0 = Date.now();

  const sessionCtx = !pm.has(sessionKey) ? await readSessionContext(sessionKey, chatConfig.cwd) : '';

  const rawAtts = extractAttachments(msg);
  // Backend-derived inbound cap with override (topic → chat → bot → default),
  // clamped to the backend ceiling (cloud 20MB / local Bot API server 2GB).
  // resolveMaxFileOverride is the single precedence source shared with the
  // outbound send() cap and the download path; resolveFileCaps does the clamp.
  const _fileCaps = resolveFileCaps({
    localApi: !!config.bot?.apiRoot,
    override: resolveMaxFileOverride(config, chatId, threadIdStr || null),
  });
  const { accepted, rejected } = filterAttachments(rawAtts, inboundFilterOpts(_fileCaps));
  for (const { att, reason } of rejected) {
    console.log(`[${label}] attachment skipped: ${att.name} (${reason})`);
    logEvent('attachment-skipped', { chat_id: chatId, msg_id: msg.message_id, name: att.name, reason });
  }
  const token = config.bot?.token || '';

  // 0.6.0: pull persisted attachment rows (recordInbound inserted them
  // upstream). Filter to the ones that survived filterAttachments.
  // Replays / reconstructed messages may not have inserted rows yet —
  // for that path we fall back to the in-memory `accepted` list. Both
  // shapes have the same fields downloadAttachments consumes (kind,
  // file_id, file_unique_id, name, mime_type) plus optionally `id` /
  // `download_status` / `local_path` for the row variant.
  const messageId = db.getInboundMessageId({ chat_id: chatId, msg_id: msg.message_id });
  const allRows = messageId ? db.getAttachmentsByMessage(messageId) : [];
  const acceptedKeys = new Set(accepted.map((a) => a.file_unique_id || a.file_id));
  let downloadInputs;
  if (allRows.length) {
    downloadInputs = allRows.filter((r) => acceptedKeys.has(r.file_unique_id || r.file_id));
  } else {
    // Fallback for replayed turns where rows weren't persisted: synthesize
    // row-like objects so downloadAttachments treats them as never-tried.
    downloadInputs = accepted.map((a) => ({
      ...a, id: null, size_bytes: a.size,
      download_status: 'pending', local_path: null,
    }));
  }
  const downloaded = downloadInputs.length
    ? await downloadAttachments(bot, token, chatId, msg, downloadInputs)
    : [];
  // Decode JSON-encoded transcription on enriched rows so buildVoiceTags
  // can read .text/.language/.duration_sec/.provider directly.
  for (const a of downloaded) {
    if (typeof a.transcription === 'string' && a.transcription) {
      try { a.transcription = JSON.parse(a.transcription); }
      catch { /* leave as string */ }
    }
  }
  if (rejected.length) {
    const summary = rejected.map(({ att, reason }) => `${att.name}: ${reason}`).join('; ');
    try {
      await tg(bot, 'sendMessage', {
        chat_id: chatId, text: `Attachment(s) skipped: ${summary.slice(0, 300)}`,
        ...replyOpts(threadId),
      }, {
        source: 'attachment-skipped',
        botName: BOT_NAME,
        sessionKey,
        sourceMsgId: msg.message_id,
      });
    } catch (err) {
      // Surface the failure: claude is about to reply as if the photo
      // was processed (because filterAttachments dropped it before
      // download), and the user would otherwise have no signal that
      // their attachment was rejected. They'd assume claude saw it
      // and is just answering oddly.
      console.error(`[${label}] failed to notify user of skipped attachments: ${err.message}`);
      logEvent('attachment-skip-notice-failed', {
        chat_id: chatId, msg_id: msg.message_id,
        error_class: err.name || 'Error',
        rejected_count: rejected.length,
      });
    }
  }

  const voiceAck = await transcribeVoiceAttachments(downloaded, {
    chatId, msgId: msg.message_id, label, botApi: bot, threadId,
  }) || { ackEmitted: false };

  // Voice-note replies are decided before the prompt is built: a voice turn's
  // prompt tells the agent its answer will also be read aloud.
  const voiceRepliesOn = voiceReplies?.enabledFor(chatId, threadIdStr) === true;
  const voiceTurn = voiceRepliesOn && isVoiceTrigger(msg, rawAtts);
  let fallbackNoticeModel = chatConfig.model ?? null;
  if (selectedInboundProvider === 'codex') {
    try {
      fallbackNoticeModel = resolveCodexRuntimeCandidate({ config, chatId, threadId: threadIdStr })?.model ?? null;
    } catch {
      fallbackNoticeModel = null;
    }
  } else if (selectedInboundProvider === 'agy') {
    try {
      fallbackNoticeModel = resolveAgyRuntimeCandidate({ config, chatId, threadId: threadIdStr })?.model ?? null;
    } catch {
      fallbackNoticeModel = null;
    }
  }
  await maybeSendFallbackChatNotice({
    sessionKey,
    chatId,
    threadId: threadIdStr,
    effectiveRuntime,
    model: fallbackNoticeModel,
    botInstance: bot,
  });
  const wasTainted = mailboxService?.isTainted(sessionKey);
  const formatted = formatPrompt(msg, sessionCtx, downloaded, { sessionKey, voiceReply: voiceTurn });
  const stopTyping = startTyping({
    bot, chatId, threadId,
    logger: { error: (m) => console.error(`[${label}] ${m}`) },
    onEvent: (e) => logEvent(e.kind, {
      bot: BOT_NAME, chat_id: e.chat_id, ...(e.detail || {}),
    }),
  });

  const botCfg = config.bot || {};
  // Whether this chat has live previews at all. Resolved once per turn: it
  // gates every behavior this feature ADDS, so a chat that never opted in
  // behaves exactly as it did before the feature existed.
  const streamPreviewEnabled = resolveStreamPreviewEnabled(config, chatId, threadId);
  // 0.7.0: per-chat / per-bot link-preview opt-out (port from OpenClaw).
  // chat-level wins over bot-level. Default (both undefined) preserves
  // Telegram's native auto-preview behavior.
  const linkPreview = chatConfig.linkPreview != null
    ? chatConfig.linkPreview
    : botCfg.linkPreview;
  const outMetaBase = {
    source: 'bot-reply-stream',
    botName: BOT_NAME,
    sessionKey,
    sourceMsgId: msg.message_id,
    model: chatConfig.model,
    effort: chatConfig.effort,
    ...(linkPreview === false ? { linkPreview: false } : {}),
  };
  // 0.7.2: only the FIRST bubble in a turn quotes the user's message
  // via reply_parameters. When a tool-heavy turn produces multiple
  // assistant messages (each spawning its own bubble via
  // forceNewMessage), subsequent bubbles shouldn't re-quote the user
  // — the chat would show N copies of the same quoted message stacked
  // vertically. After the first send, the flag flips and subsequent
  // initial-sends omit reply_parameters.
  let firstBubbleSent = false;
  // The turn id the engine assigned at dispatch, published by its onTurnId
  // callback below. Declared at turn scope rather than beside the dispatch
  // because the streamer's own instrumentation — created before the dispatch —
  // needs to name the turn a snapshot belonged to.
  let dispatchedTurnId = null;
  // This turn's voice-reply state (opted-in chats only), created when the turn
  // is dispatched as a primary: a message folded into a running turn has no
  // turn of its own and marks the running one instead.
  voiceState = null;
  // Streaming is unconditional as of 0.4.0 — matches OpenClaw's model and
  // eliminates the "stuck at 15min typing" complaint from the non-streaming
  // code path. For short responses the streamer stays idle and we fall
  // through to the normal send path via finalize() returning streamed=false.
  // Gate rich delivery on the per-chat/topic opt-in and the process-wide
  // capability latch. Returning null forces the streamer's plain-text
  // path — same contract for "not opted in", "capability known
  // unsupported", and "content doesn't need it" (needsRichRendering
  // inside toTelegramRichBlocks handles the last one).
  // This callback covers the streamed bubble only. A turn that ends with
  // text instead of streaming it renders rich too, through the reply tool's
  // own factory reused at the non-streamed branch below — one gate, one
  // sender, one latch, so the same markdown cannot format two ways
  // depending on how the answer arrived.
  // Still plain: the non-streaming send paths — autonomous-wakeup/
  // auto-resume/autosteer via lib/telegram/process-agent-reply.js, cron/
  // IPC sends. Those render plain even when richText is on and the content
  // qualifies.
  // Re-read both controls for every flush so a config change or a
  // capability result applies to the turn already in progress.
  // Typed media resolution for rich replies. Same
  // trust boundary as reply(files): roots are the per-session staging
  // dir plus the session's spawn cwd (topic override wins, mirroring
  // getSessionSpawnIdentity) — path-set parity with the channels
  // dispatcher, which builds its roots from the same inputs. URL media
  // is disabled when a self-hosted Bot API server is configured (its
  // URL-fetch origin is unverified — see lib/telegram/rich-media.js).
  const _mediaTopicCfg = getTopicConfig(chatConfig, threadIdStr || null);
  const mediaAllowedRoots = buildAllowedRoots({
    sessionKey,
    sessionCwd: _mediaTopicCfg.cwd || chatConfig.cwd || null,
  });
  // Same shared factory the reply-tool path uses, so the two trust boundaries
  // are one piece of code. This path keeps its wider per-message ceiling: it
  // is the interactive streamer, not the reply tool, so `files:` fan-out
  // parity does not apply to it.
  const resolveRichMedia = makeRichMediaResolver({
    allowedRoots: mediaAllowedRoots,
    chatId,
    threadId,
    config,
    fileIdCache: richMediaFileIdCache,
    // Closed on every server, not only self-hosted ones. A self-hosted Bot API
    // server fetching the URL is an SSRF surface; the cloud API fetching it is
    // an exfiltration beacon that leaves no trace on this host and bypasses
    // any egress control on it. Neither display hint teaches URL media, so
    // nothing legitimate authors it.
    allowUrlMedia: false,
    maxMediaPerMessage: MAX_MEDIA_PER_MESSAGE,
    logEvent,
    botName: BOT_NAME,
  });
  const toRichPayload = (text, opts) => {
    if (richKnownUnsupported || !resolveRichTextEnabled(config, chatId, threadId)) return null;
    // Re-read per payload, like the gate above: a latch that trips on the
    // reply-tool path takes the streamer with it on the next flush.
    const payload = toTelegramRichBlocks(text, {
      ...opts,
      resolveMedia: resolveRichMedia,
      inlineStyling: !richInlineStylingUnsupported,
    });
    if (!opts.partial && payload?.usedRich) {
      return {
        ...payload,
        rescueEntries: collectMediaRescueEntries(payload.blocks),
      };
    }
    return payload;
  };
  const mediaContext = createMediaDeliveryContext({
    allowedRoots: mediaAllowedRoots,
    fileIdCache: richMediaFileIdCache,
    tg,
    bot,
    chatId,
    threadId,
    replyToMessageId: msg.message_id,
    botName: BOT_NAME,
    sessionKey,
    sourceMsgId: msg.message_id,
    logEvent: (kind, detail) => logEvent(kind, {
      chat_id: chatId, thread_id: threadId, bot: BOT_NAME, ...detail,
    }),
    setDeliveryError: () => reactor?.setState('ERROR'),
    logger: { warn: (m) => console.error(`[${label}] ${m}`) },
  });
  // Plain-path text hygiene for rich-enabled chats, by phase: a tick may end
  // mid-construct, the final edit is a finished text. See
  // createLiveTextSanitizer.
  const liveText = createLiveTextSanitizer({
    isRichEnabled: () => resolveRichTextEnabled(config, chatId, threadId),
  });
  const sanitizeLiveText = liveText.sanitize;
  const streamer = createStreamer({
    // The final edit must show the finished projection even when the bubble
    // already holds the same raw text from the last tick.
    finalDisplayDiffers: liveText.finalDisplayDiffers,
    // rc.67: pre-process every chunk to strip recognised
    // [sticker:NAME] / [react:EMOJI] tags BEFORE the bubble or DB row
    // captures them. See stripInlineTagsForStreamer above.
    transformText: stripInlineTagsForStreamer,
    toRichPayload,
    // "Still writing" on the growing bubble. The marker matches the styling
    // of what it decorates rather than what the transport can carry: rich-edit
    // records a styling verdict for any payload blocksAreStyled() calls
    // styled, and a typed node on flat content would make those verdicts —
    // strike runs reset, flatten retries paid — be about polygram's own
    // decoration. Reading the latch instead is not enough: it says what is
    // POSSIBLE, and the content is what is actually there.
    toComposingMarker: ({ blocks }) => composingMarker({ styled: blocksAreStyled(blocks || []) }),
    onRichUpgrade: () => {
      // Record the visible transition when an existing plain bubble
      // becomes rich during streaming.
      logEvent('rich-streaming-upgrade', { chat_id: chatId, thread_id: threadId, bot: BOT_NAME });
    },
    // A snapshot that lost text the reader had already seen. The streamer
    // refused it and kept the bubble on the last good one; this is the only
    // place that misuse becomes visible, since the tool ack stays ok either
    // way (an error there buys a retry loop, not a better snapshot).
    onNonCumulativeSnapshot: ({ prevLen, newLen }) => {
      logEvent('stream-noncumulative', {
        chat_id: chatId, thread_id: threadId, bot: BOT_NAME,
        session_key: sessionKey, turn_id: dispatchedTurnId,
        prev_len: prevLen, new_len: newLen,
      });
    },
    send: async (payload) => {
      const openRich = payload && typeof payload === 'object' && payload.rich;
      const hadReplyAnchor = !firstBubbleSent;
      // allow_sending_without_reply: long-running turns give the user
      // plenty of time to delete their original message. Without this
      // flag, Telegram rejects the reply with MESSAGE_NOT_FOUND and the
      // whole streamed answer is lost.
      const replyParams = hadReplyAnchor
        ? { message_id: msg.message_id, allow_sending_without_reply: true }
        : null;
      // One bubble per call whichever verb carries it, so the anchor is
      // spent here rather than once per transport — a rich open that has
      // to downgrade still quotes the user exactly once.
      firstBubbleSent = true;
      if (openRich && !richStreamOpenUnsupported) {
        // sendRichMessage is the only verb that opens a bubble rich; a
        // plain send followed by a rich edit would flicker. It never
        // throws and reports whether rich actually landed, so a refusal
        // just opens plain here and the next flush retries via the edit
        // path (which is where the plain→rich upgrade metric belongs).
        const out = await sendRichWithStylingRetry({
          sendRich: richSendMessage,
          request: {
            bot, chatId, threadId,
            blocks: payload.blocks,
            sourceText: payload.sourceText,
            replyParams,
            mediaContext,
            // The soak needs to tell a streamed open from a reply-tool send:
            // they use one verb, one latch and one renderer, but only one of
            // them has a working second attempt when it fails.
            meta: { ...outMetaBase, source: 'bot-reply-stream-open-rich' },
          },
          onStylingRejected: () => richStylingLatch?.recordStylingRejection(),
          onStylingAccepted: () => richStylingLatch?.recordHealthyOutcome(),
          logger: { error: (m) => console.error(`[${label}] ${m}`) },
        });
        if (out?.wentRich) {
          return { ...out.result, _hadReplyAnchor: hadReplyAnchor, wentRich: true };
        }
        if (out?.fallback === 'capability') {
          // Stop probing. See richStreamOpenUnsupported — the streamer's
          // rich path continues through the edit verb from the next flush.
          richStreamOpenUnsupported = true;
          logEvent('rich-stream-open-unsupported', {
            chat_id: chatId, thread_id: threadId, bot: BOT_NAME,
          });
        }
      }
      const params = {
        chat_id: chatId,
        text: sanitizeLiveText(openRich ? payload.plainText : payload),
        ...(threadId && { message_thread_id: threadId }),
      };
      if (replyParams) params.reply_parameters = replyParams;
      const res = await tg(bot, 'sendMessage', params, outMetaBase);
      return res && typeof res === 'object'
        ? { ...res, _hadReplyAnchor: hadReplyAnchor, wentRich: false }
        : res;
    },
    edit: async (messageId, payload, editOptions = {}) => {
      // The streamer emits either a plain string or a rich payload with
      // blocks and their source Markdown. Rich error classification and
      // fallback live in rich-edit.js so this wiring stays focused.
      if (payload && typeof payload === 'object' && payload.rich) {
        return richEditMessageText({
          bot, chatId, threadId, messageId,
          blocks: payload.blocks, sourceText: payload.sourceText,
          phase: payload.phase,
          mediaContext,
          hadReplyAnchor: payload.hadReplyAnchor,
          meta: outMetaBase,
        });
      }
      const text = payload;
      try {
        // Route edits through tg() so applyFormatting runs (MarkdownV2
        // + escape). Going direct to bot.api.editMessageText would
        // skip formatting and leave every edit rendering literal
        // **bold** / `code` in the bubble — which was the visible bug
        // in 0.4.2 where the initial send was formatted and every
        // subsequent edit overwrote it with plain text.
        return await tg(bot, 'editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: sanitizeLiveText(text, editOptions),
        }, { ...outMetaBase, source: 'bot-reply-stream-edit' });
      } catch (err) {
        // Stream-edit failures would otherwise be invisible — edits
        // don't insert a messages row by default (tg() does, but we
        // want the failure path specifically surfaced). Log to events.
        logEvent('telegram-edit-failed', {
          chat_id: chatId, msg_id: messageId,
          // Network errors can embed the request URL, which carries the
          // bot token — redact before persisting, matching rich-edit.js
          // and api.js's handling of the same error class.
          api_error_code: err.code || err.name || 'error',
          error_len: err.message?.length ?? 0,
          bot: BOT_NAME,
        });
        throw err;
      }
    },
    deleteMessage: async (messageId) => {
      // 0.7.0: route preview-discard through tg() so the action is
      // visible in the events log and gets the same retry/network
      // protections as other API calls. Failure is non-fatal: stale
      // bubble at chat top is acceptable when the actual reply has
      // already been redelivered as fresh chunks.
      try {
        await tg(bot, 'deleteMessage', {
          chat_id: chatId, message_id: messageId,
        }, { ...outMetaBase, source: 'bot-reply-stream-discard' });
      } catch (err) {
        console.error(`[${label}] discard preview failed: ${err.message}`);
        throw err;
      }
    },
    minChars: botCfg.streamMinChars,
    // Telegram's edit limits are per CHAT, but forum topics share one chat_id
    // and each live topic's preview edits on its own clock. With live previews
    // on, scale the interval by however many are live in this chat right now,
    // so N busy topics cost the chat the same edit budget as one — a 429 sleep
    // here would stall the turn against the tool-ack timeout. Evaluated per
    // edit because topics start and finish mid-turn.
    //
    // Without the feature the value is passed through untouched: scaling is a
    // behavior change, and a chat that never opted in must edit exactly as it
    // did before this branch.
    throttleMs: streamPreviewEnabled
      ? () => {
        const base = botCfg.streamThrottleMs != null ? botCfg.streamThrottleMs : DEFAULT_THROTTLE_MS;
        return base * Math.max(1, streamerRegistry.liveCount(chatId));
      }
      : botCfg.streamThrottleMs,
    // rc.44: preserve intermediate bubbles by default. These are
    // regular text segments the model emits across an agentic
    // multi-step turn ("Let me check..." → tool runs → "Found it.
    // Here's the answer..."). Pre-0.7.2 polygram preserved them;
    // 0.7.2 added archive-and-delete-at-turn-end for terseness.
    // rc.44 reverts to preserve-all (the 0.7.0 default). Per-chat /
    // per-bot opt-out via `preserveIntermediateBubbles: false` for
    // chats where the partner-facing UX wants only the final answer
    // (e.g. UMI Group).
    preserveIntermediateBubbles: chatConfig.preserveIntermediateBubbles != null
      ? chatConfig.preserveIntermediateBubbles
      : (botCfg.preserveIntermediateBubbles != null
        ? botCfg.preserveIntermediateBubbles
        : true),
    logger: { error: (m) => console.error(`[${label}] ${m}`) },
  });
  // streamer is registered with this turn via pm.send's context (below)

  // Reply bodies this turn has already put on screen. The turn-end
  // reconciliation reads it to tell an orphaned draft (deliver it) from one
  // whose content a reply already carried (delete it, don't say it twice).
  const deliveredTexts = [];
  // Assigned when the turn is actually dispatched (see below) — the early
  // returns above it never register, so this stays a no-op for them.
  let releaseStreamerRegistration = () => {};

  // The single answer to "the turn is over; what happens to the half-written
  // bubble?", shared by every turn-completion exit so no exit can invent its
  // own. `reason: 'no-reply'` marks the one case where the agent explicitly
  // chose silence and a draft must NOT be delivered.
  //
  // Gated on the feature: for a chat without live previews there is no `stream`
  // tool, so nothing can be holding a draft that the pre-branch code wouldn't
  // have handled — and running the new rule there would change settled
  // behavior for chats that never asked for the feature.
  const finishStreamer = createTurnSettler({
    streamer,
    deliveredTexts,
    enabled: streamPreviewEnabled,
    persistBubbleText,
    logEvent,
    chatId,
    detail: {
      chat_id: chatId, thread_id: threadId, msg_id: msg.message_id, bot: BOT_NAME,
    },
    // An orphaned draft too long for one bubble takes the same escape the
    // consume rule does: deliver the whole thing as chunks rather than leave
    // the user with a truncation.
    redeliver: async (text) => {
      // A draft is whatever had streamed, so it may stop mid-construct.
      const chunks = chunkMarkdownText(
        resolveRichTextEnabled(config, chatId, threadId) ? stripMediaMarkdown(text, { partial: true }) : text,
        TG_CHUNK_BUDGET,
      );
      const r = await deliverReplies({
        bot,
        send: (b, method, params, m) => tg(b, method, params, m),
        chatId,
        threadId,
        chunks,
        replyToMessageId: msg.message_id,
        meta: outMetaBase,
        logger: { error: (m) => console.error(`[${label}] ${m}`) },
      });
      return r.failed.length === 0;
    },
  });

  // 0.7.2: clean up bubbles superseded by forceNewMessage() — the
  // intermediate text segments that fired across a tool-heavy turn.
  // Pre-0.7.2 (since 0.7.0 multi-bubble landed) those bubbles were
  // kept; 0.7.2 added cleanup motivated by a post-0.7.1 deploy
  // screenshot of six bubbles per logical turn — terseness goal,
  // NOT OpenClaw porting. (Earlier comments mis-cited OpenClaw
  // parity; the official OpenClaw + pi-telegram model is
  // single-bubble-per-turn edited in place. Polygram's
  // multi-bubble shape is its own decision.)
  // rc.44 made preservation the default again — getArchived()
  // returns [] unless the chat opted out via
  // `preserveIntermediateBubbles: false`. This function still runs
  // unconditionally because the opt-out path needs it to fire.
  // Call AFTER finalize/discard decisions so we never delete the
  // bubble that's the final reply.
  async function cleanupArchivedBubbles() {
    const archived = streamer.getArchived?.() || [];
    if (archived.length === 0) return;
    for (const messageId of archived) {
      try {
        await tg(bot, 'deleteMessage', {
          chat_id: chatId, message_id: messageId,
        }, { source: 'bot-reply-archived-cleanup', botName: BOT_NAME });
      } catch (err) {
        // Non-fatal — message may be >48h old or already gone.
        // Operator-visible only via the events table.
        console.error(`[${label}] archived-cleanup ${messageId}: ${err.message}`);
      }
    }
    logEvent('telegram-archived-cleanup', {
      chat_id: chatId, msg_id: msg.message_id, count: archived.length,
      bot: BOT_NAME,
    });
  }

  // Status reactions on the user's message: 👀 queued → 🤔 thinking →
  // 👨‍💻 coding / ⚡ web / 🔥 tool → 👍 done / 🤯 error. Silent (no
  // notifications), updates in place, one emoji per message. Uses
  // setMessageReaction which skips the DB row (the tg() wrapper
  // short-circuits that method), so no transcript spam.
  // 0.7.4 (item I): probe the chat's available_reactions allowlist on
  // first turn (cached after). resolveEmoji uses this to pick the best
  // emoji from each state's chain that's actually permitted in this
  // group, falling back to a generic set (👍/👀/🔥) before giving up.
  const availableEmojis = await getReactionAllowlist(bot, chatId);
  const reactor = createReactionManager({
    apply: async (emoji) => {
      // rc.16: mirror the reaction onto album siblings too, so a multi-file
      // send shows the same status emoji on EVERY item, not just the anchor.
      // For a normal single message, _albumSiblingMsgIds is undefined and this
      // is exactly the prior single setMessageReaction. Anchor is awaited
      // (failure surfaces to the reactor); siblings are best-effort.
      await applyReactionToMessages({
        tg, bot, chatId,
        msgIds: [msg.message_id, ...(msg._albumSiblingMsgIds || [])],
        emoji,
        botName: BOT_NAME,
      });
    },
    availableEmojis,
    logError: (m) => console.error(`[${label}] ${m}`),
    // rc.39: emit reactor-state events for forensic post-hoc
    // reconstruction of any reaction anomaly (stuck reactions, dual
    // emojis, unexpected ERROR transitions, etc.). Sync callback —
    // logEvent is best-effort and never throws. One row per visible
    // change moment; cascade/stall/freeze auto-promotions get
    // their own `source` value so we can tell apart manual setState
    // calls from timer-driven transitions.
    onStateChange: ({ fromState, toState, fromEmoji, toEmoji, source, ts }) => {
      logEvent('reactor-state', {
        chat_id: chatId,
        msg_id: msg.message_id,
        session_key: sessionKey,
        from_state: fromState,
        to_state: toState,
        from_emoji: fromEmoji,
        to_emoji: toEmoji,
        source,
        ts,
      });
    },
  });
  // 0.12 Phase 2.1: heartbeatSetReaction adapter removed. The 0.11.0-channels
  // HeartbeatReactor is no longer bound (CliProcess uses the standard rc.32
  // reactor cascade); the adapter that fed it is now dead code.

// rc.32: skip QUEUED (👀) entirely for first-message-in-chain. Go
  // straight to THINKING (🤔). The 👀 → 🤔 two-hop didn't add
  // user-readable signal — Telegram's ✓✓ already conveys "delivered",
  // and the technical "received-but-not-started vs thinking"
  // distinction is operator-debugging context, not user UX.
  //
  // Follow-up messages during an in-flight turn still go through the
  // autosteer path (✍ AUTOSTEERED state) — that's the visual that
  // means "captured while bot is busy, will incorporate." This
  // change ONLY affects the trigger message of a fresh turn:
  // previously 👀 → (300ms timer) → 🤔, now just 🤔 immediately.
  //
  // 0.7.4 (item G) voice-ack guard preserved: if 👂 is up from
  // voice transcription, don't overwrite it. Let onFirstStream
  // promote to 🤔 when Claude actually starts work.
  //
  // Skip the 🤔 → ✍ flash for messages that are about to be
  // autosteered. willAutosteer evaluates the same pre-condition
  // tryAutosteer would.
  const feedbackEntry = pm.get(sessionKey);
  const pendingCodexFollowup = Boolean(
    feedbackEntry
    && !feedbackEntry.closed
    && feedbackEntry.inFlight
    && (
      feedbackEntry.runtime === 'codex'
      || feedbackEntry.backend === 'codex'
    ),
  );
  if (
    !voiceAck.ackEmitted
    && !pendingCodexFollowup
    && !autosteer.willAutosteer(sessionKey, chatConfig)
  ) {
    reactor.setState('THINKING');
  }

  // markReplied hoisted to top of handleMessage in rc.59 (see
  // definition near sendReply for context). Slash commands path
  // through sendReply which now calls it; all the OTHER non-throwing
  // exit paths below (NO_REPLY, streamed-reply preview-becomes-final,
  // discard+redeliver, regular reply at end) call it directly.

  // AUTOSTEER. If session is in-flight AND autosteer isn't disabled,
  // route this user message via pm.injectUserMessage instead of
  // pm.send (OpenClaw "merge into active" UX). The steered message
  // gets a ✍ reaction so the user knows it landed; the in-flight
  // turn's response covers both messages.
  //
  // Mode: chatConfig.autosteerMode = 'merge' (priority='next', default)
  // | 'queue' (priority='later'). Spike findings in
  // scripts/spikes/native-queue.mjs.
  //
  // Reaction emoji must be from Telegram's curated allowlist (~60
  // standard emoji per core.telegram.org/bots/api#availablereactions).
  // 🛞 is NOT on it (400: REACTION_INVALID). ✍ ("writing/noting")
  // is on the list and conveys "incorporating this".
  // 0.10.0 Phase 3 §4: committed-intent latch. The autosteer-vs-
  // primary decision AND the turn dispatch happen inside one
  // per-session critical section. tryAutosteer's `inFlight` read is
  // now reliable: the previous primary held this latch until its
  // pm.send made the process inFlight, so a concurrent burst can no
  // longer mis-classify followups as primary turns.
  const releaseIntent = await intentLock.acquire(sessionKey);
  let steered = { autosteered: false };
  let sendPromise = null;
  let passiveClaimOwner = null;
  let codexDispatch = null;
  let codexDispatchDecision = null;
  let acceptedAutosteerProvider = null;
  try {
    const current = pm.get(sessionKey);
    const cleanReplayDispatch = dispatchContext?.cleanReplay ?? null;
    const currentCodexGeneration = Boolean(
      current
      && !current.closed
      && typeof current.generationId === 'string'
      && (
        current.runtime === 'codex'
        || current.backend === 'codex'
      )
    );
    const liveCodexGeneration = Boolean(
      currentCodexGeneration
      && current.inFlight
    );
    requireCodexDispatchEnabled({
      config,
      chatId,
      threadId: threadIdStr || null,
      selectedProvider: selectedInboundProvider,
      liveCodexGeneration: cleanReplayDispatch
        ? currentCodexGeneration
        : liveCodexGeneration,
    });
    if (cleanReplayDispatch) {
      codexDispatch = authorizeCleanReplayDispatch({
        sessionKey,
        currentProcess: current,
        expectedProcess: cleanReplayDispatch.expectedProcess,
        reservation: cleanReplayDispatch.reservation,
        controller: codexRuntimeController,
      });
      codexDispatchDecision = 'queue';
      acceptedAutosteerProvider = 'codex';
    } else if (liveCodexGeneration) {
      if (!codexRuntimeController) {
        codexDispatchDecision = 'unavailable';
      } else {
        try {
          const dispatchClaim = codexRuntimeController.claimDispatchReservation({
            sessionKey,
            generationId: current.generationId,
            botName: BOT_NAME,
            telegramChatId: String(chatId),
            telegramMessageId: String(msg.message_id),
          });
          codexDispatch = {
            reservationId: dispatchClaim.reservationId,
            generationId: dispatchClaim.generationId,
            state: dispatchClaim.reservation?.state,
          };
          if (!dispatchClaim.claimed) {
            codexDispatchDecision = 'duplicate';
          } else {
            steered = await autosteer.tryCodexAutosteer({
              sessionKey,
              chatConfig,
              chatId,
              msg,
              prompt: formatted.full,
            });
            acceptedAutosteerProvider = 'codex';
            if (steered.outcome === 'accepted') {
              try {
                codexRuntimeController.finalizeAcceptedSteer({
                  sessionKey,
                  generationId: codexDispatch.generationId,
                  reservationId: codexDispatch.reservationId,
                  steerAttemptId: steered.attemptId,
                  targetAttemptId: steered.targetAttemptId,
                });
                codexDispatchDecision = 'accepted';
              } catch (error) {
                try {
                  codexRuntimeController.markDispatchDisposition({
                    sessionKey,
                    generationId: codexDispatch.generationId,
                    reservationId: codexDispatch.reservationId,
                    disposition: 'ambiguous',
                  });
                } catch {
                  // The generation may have changed after app-server
                  // acceptance. It is still unsafe to queue the input.
                }
                steered = { autosteered: false, outcome: 'ambiguous' };
                codexDispatchDecision = 'ambiguous';
                console.error(
                  `[${label}] Codex steer linkage failed closed: `
                    + `${error?.code || error?.name || 'unknown'}`,
                );
              }
            } else if (steered.outcome === 'ambiguous') {
              try {
                codexRuntimeController.markDispatchDisposition({
                  sessionKey,
                  generationId: codexDispatch.generationId,
                  reservationId: codexDispatch.reservationId,
                  disposition: 'ambiguous',
                });
              } catch {
                // Generation drift is itself ambiguous. Never queue.
              }
              codexDispatchDecision = 'ambiguous';
            } else if (steered.outcome === 'unavailable') {
              codexRuntimeController.markDispatchDisposition({
                sessionKey,
                generationId: codexDispatch.generationId,
                reservationId: codexDispatch.reservationId,
                disposition: 'cancelled',
              });
              codexDispatchDecision = 'unavailable';
            } else {
              // Queue mode, a definitely-not-sent steer, disabled
              // autosteer, and a turn that became idle all converge on
              // the ordinary CodexProcess queue.
              const queueEntry = pm.get(sessionKey);
              const sameQueueGeneration = (
                queueEntry
                && !queueEntry.closed
                && queueEntry.generationId === codexDispatch.generationId
              );
              if (
                sameQueueGeneration
                && ['Active', 'Idle', 'StartingTurn']
                  .includes(queueEntry.state)
              ) {
                codexRuntimeController.markDispatchDisposition({
                  sessionKey,
                  generationId: codexDispatch.generationId,
                  reservationId: codexDispatch.reservationId,
                  disposition: 'queue-authorized',
                });
                codexDispatchDecision = 'queue';
              } else if (sameQueueGeneration) {
                codexRuntimeController.markDispatchDisposition({
                  sessionKey,
                  generationId: codexDispatch.generationId,
                  reservationId: codexDispatch.reservationId,
                  disposition: 'cancelled',
                });
                codexDispatchDecision = 'unavailable';
              } else {
                try {
                  codexRuntimeController.markDispatchDisposition({
                    sessionKey,
                    generationId: codexDispatch.generationId,
                    reservationId: codexDispatch.reservationId,
                    disposition: 'ambiguous',
                  });
                } catch {
                  // The stale generation can no longer be mutated safely.
                }
                codexDispatchDecision = 'ambiguous';
              }
            }
          }
        } catch (error) {
          if (codexDispatch) {
            try {
              codexRuntimeController.markDispatchDisposition({
                sessionKey,
                generationId: codexDispatch.generationId,
                reservationId: codexDispatch.reservationId,
                disposition: 'ambiguous',
              });
            } catch {
              // Preserve the conservative classification even when the
              // durable owner changed before the transition.
            }
            codexDispatchDecision = 'ambiguous';
          } else {
            codexDispatchDecision = 'unavailable';
          }
          console.error(
            `[${label}] Codex dispatch reservation failed closed: `
              + `${error?.code || error?.name || 'unknown'}`,
          );
        }
      }
    } else {
      // Preserve Claude's synchronous injection path and timing.
      steered = autosteer.tryAutosteer({
        sessionKey,
        chatConfig,
        chatId,
        msg,
        prompt: formatted.full,
      });
      acceptedAutosteerProvider = 'claude';
    }
    steered = settleAcceptedAutosteerOwnership({
      selectedProvider: acceptedAutosteerProvider,
      steered,
      db,
      chatId,
      msgId: msg.message_id,
      sessionKey,
      logLabel: label,
      logEvent,
      logger: console,
    });
    const dispatchPrimary = shouldDispatchPrimaryAfterAutosteer({
      steered,
      codexDispatchDecision,
    });
    // A person's assistant learns here, under the latch, whether its person's
    // message starts a new turn or folds into the running one: only a new
    // turn can clear the taint another session's message left. The Claude CLI
    // folds a message into any cycle it is running, including one polygram
    // did not start (a background task finishing), so a tainted assistant
    // also needs the same idle proof external jobs use.
    let assistantIdle = true;
    if (dispatchPrimary && mailboxService?.needsIdleProof(sessionKey)) {
      assistantIdle = !current || current.closed || (current.backend === 'cli'
        ? typeof current.probeBusyState === 'function' && await current.probeBusyState().then((probe) => probe?.busy === false, () => false)
        : !current.inFlight);
    }
    mailboxService?.noteHumanDispatch(sessionKey, {
      newTurn: dispatchPrimary,
      idle: assistantIdle,
      owner: mailboxHumanTurn(chatId, msg.message_id),
      fromId: msg.from?.id ?? null,
      isBot: msg.from?.is_bot === true,
    });
    if (dispatchPrimary) {
      if (codexDispatchDecision === 'queue') {
        reactor.setState('THINKING');
      }
      // Primary turn. Kick off the dispatch and hold the latch until
      // pm.send has made the process inFlight (onDispatched). The
      // turn RESULT is awaited only AFTER the latch is released — the
      // latch covers the decision + commitment, never the whole turn
      // (that would block every autosteer).
      // Pass streamer + reactor as per-turn context; pm's callbacks
      // pick them off entry.pendingQueue[0].context.
      //
      // Registered HERE and not at creation: the early returns above (autosteer
      // fold, codex duplicate/ambiguous) abandon their streamer without ever
      // dispatching, and registering those would let a later turn's reply find
      // a preview that was never going to exist. Only for chats that have live
      // previews — an entry for a chat without them would still be counted by
      // the per-chat throttle scaling.
      //
      // dispatchedTurnId is filled by the engine's onTurnId callback below,
      // before any tool call for this turn can reach us; it lets a reply be
      // checked against the turn it actually names.
      if (streamPreviewEnabled) {
        releaseStreamerRegistration = streamerRegistry.register(sessionKey, {
          streamer, chatId, deliveredTexts,
          getTurnId: () => dispatchedTurnId,
        });
      }
      if (voiceRepliesOn) {
        voiceState = voiceReplies.beginTurn({
          sessionKey, chatId, threadId: threadId ?? null, voice: voiceTurn, target: msg.message_id,
        });
      }
      try {
        const claim = !wasTainted && msg.from && !msg.from.is_bot && !msg.sender_chat
          ? mailboxService?.claimPassive(sessionKey, { isHumanTurn: true }) : null;
        passiveClaimOwner = claim?.claimOwner ?? null;
        const prompt = claim ? formatted.withPassive(claim.block) : formatted.full;
        await new Promise((dispatched) => {
          sendPromise = sendToProcess(sessionKey, prompt, {
            // 0.13 D1 (S8): the typing controller rides the per-turn context so
            // the question lifecycle (callbacks.js onQuestionAsked/-Resumed) can
            // pause it while the bot waits on the USER and resume on the answer.
            streamer, reactor, typing: stopTyping, sourceMsgId: msg.message_id,
            codexDispatchReservationId: codexDispatch?.reservationId,
            codexDispatchGenerationId: codexDispatch?.generationId,
            // 0.7.4 (item B): fire THINKING when Claude actually starts
            // emitting — not the moment we wrote stdin.
            onFirstStream: () => reactor.setState('THINKING'),
            onTurnId: (id) => {
              dispatchedTurnId = id;
              // CLI replies name their turn; this is how they find this state.
              voiceReplies?.bindTurnId(voiceState, id);
            },
          }, {
            expectedProcess: cleanReplayDispatch?.expectedProcess ?? null,
            onDispatched: () => {
              dispatched();
              try { dispatchContext?.onDispatched?.(); } catch {}
            },
          })
            .catch((e) => ({ __sendError: e }))
            .finally(dispatched);
        });
      } catch (err) {
        // A throw between registering and the turn's own try/finally would
        // strand a 'live' entry, inflating liveCount for every other topic in
        // the chat for the life of the process.
        releaseStreamerRegistration();
        voiceReplies?.endTurn(voiceState);
        throw err;
      }
    }
  } finally {
    try {
      if (!sendPromise && passiveClaimOwner) {
        mailboxService.releasePassive(passiveClaimOwner);
        passiveClaimOwner = null;
      }
    } finally { releaseIntent(); }
    // No primary turn was dispatched, so the assistant turn noted above (if
    // any) has already ended.
    if (!sendPromise) mailboxService?.noteTurnEnd(sessionKey, mailboxHumanTurn(chatId, msg.message_id));
  }
  if (codexDispatchDecision === 'duplicate') {
    stopTyping();
    await finishStreamer();
    reactor.stop();
    const terminalDuplicateStatus = (
      codexDispatch?.state === 'settled'
        ? 'replied'
        : ['failed', 'interrupted', 'cancelled'].includes(codexDispatch?.state)
          ? 'failed'
          : codexDispatch?.state === 'ambiguous'
            ? 'codex-ambiguous'
            : null
    );
    if (terminalDuplicateStatus) {
      dbWrite(() => db.setInboundHandlerStatus({
        chat_id: chatId,
        msg_id: msg.message_id,
        status: terminalDuplicateStatus,
      }), 'restore duplicate Codex handler status');
    }
    return;
  }
  if (steered.outcome === 'accepted-persistence-ambiguous') {
    stopTyping();
    await finishStreamer();
    await reactor.clear().catch(() => {});
    reactor.stop();
    await tg(bot, 'sendMessage', {
      chat_id: chatId,
      text: 'This follow-up may have been incorporated. Please wait for the current turn to finish before retrying it.',
      ...replyOpts(threadId),
    }, {
      source: 'claude-autosteer-notice',
      botName: BOT_NAME,
    }).catch((error) => {
      console.error(
        `[${label}] failed to send Claude autosteer ambiguity notice: ${error.message}`,
      );
      logEvent('autosteer-ambiguity-notice-failed', {
        chat_id: chatId,
        msg_id: msg.message_id,
        session_key: sessionKey,
        code: error?.code || error?.name || 'unknown',
      });
    });
    return;
  }
  if (['ambiguous', 'unavailable'].includes(codexDispatchDecision)) {
    stopTyping();
    await finishStreamer();
    await reactor.clear().catch(() => {});
    reactor.stop();
    const sendCodexDispatchNotice = (notice) => tg(bot, 'sendMessage', {
      chat_id: chatId,
      text: notice,
      ...replyOpts(threadId),
    }, {
      source: 'codex-autosteer-notice',
      botName: BOT_NAME,
    });
    await sendCodexDispatchNotice(
      codexDispatchDecision === 'ambiguous'
        ? 'This follow-up may have been incorporated. Please wait for the current turn to finish before retrying it.'
        : 'I couldn’t add that follow-up while the current turn was stopping. Please send it again after the turn finishes.',
    );
    return;
  }
  if (steered.autosteered) {
    // A voice-call task running in this session now answers this message
    // too: its result is not read out in the call.
    voiceCallService?.noteAutosteer(sessionKey);
    // The running turn now also answers this voice note, by voice.
    if (voiceTurn) {
      voiceReplies.noteAutosteer(sessionKey, msg.message_id, {
        chatId, backend: pm?.getBackend?.(sessionKey) ?? null,
      });
    }
    stopTyping();
    // This turn's streamer was built before the steer decision and never
    // dispatched, so there is normally nothing to settle — but the exit runs
    // the same rule as every other, so it can't be the one that strands a bubble.
    await finishStreamer();
    // setState('AUTOSTEERED') is terminal — bypasses throttle,
    // serializes after any in-flight QUEUED apply via applyChain.
    await reactor.setState('AUTOSTEERED');
    // AUTOSTEERED is terminal; stop the reactor's STALL / TIMEOUT
    // timers so they don't pin the closure for up to 30s.
    reactor.stop();
    return;
  }

  let deliveryFinalizer = null;
  try {
    const result = await sendPromise;
    if (passiveClaimOwner) {
      const cleanTurn = Boolean(result)
        && !result.__sendError
        && !result.aborted
        && result.metrics?.resultSubtype !== 'interrupted'
        && !result.error
        && !detectWedgedSessionError(result.text);
      if (cleanTurn) mailboxService.commitPassive(passiveClaimOwner);
      else mailboxService.releasePassive(passiveClaimOwner);
      passiveClaimOwner = null;
    }
    // The turn is over: a person's assistant can no longer act on its grants.
    mailboxService?.noteTurnEnd(sessionKey, mailboxHumanTurn(chatId, msg.message_id));
    // From here on, a voice note folded into this session lands in its next
    // turn, not this one.
    voiceReplies?.noteResult(voiceState);
    // sendToProcess failures are captured (not thrown) so the latch
    // always releases; re-throw here into the existing handler.
    if (result && result.__sendError) throw result.__sendError;
    let telegramDeliveryComplete = true;
    deliveryFinalizer = createTelegramDeliveryFinalizer({
      controller: codexRuntimeController,
      sessionKey,
      result,
      queuedDispatch: (
        codexDispatchDecision === 'queue'
        && codexDispatch?.reservationId
      )
        ? {
            reservationId: codexDispatch.reservationId,
            botName: BOT_NAME,
            telegramChatId: String(chatId),
            telegramMessageId: String(msg.message_id),
          }
        : null,
      markHandlerStatus,
    });
    // Every success exit settles through here, so this is also the one place
    // a voice reply starts: after delivery is settled, only for a turn that
    // succeeded and delivered in full, and without the turn waiting for it.
    const finalizeResultDelivery = async (deliveryComplete = true) => {
      const outcome = await deliveryFinalizer.finalize(deliveryComplete);
      // The turn is delivered by now; a voice-reply fault must not turn it
      // into an error exit.
      try {
        voiceReplies?.finishTurn(voiceState, {
          bot,
          delivered: isVoiceDeliveryComplete({ deliveryComplete, outcome, result }),
        });
      } catch (voiceErr) {
        console.error(`[${label}] voice reply not started: ${voiceErr.message}`);
      }
      return outcome;
    };
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

    // 0.7.6 (item F): persist per-turn telemetry. Stream-json result
    // events carry total_cost_usd + duration_ms; sumUsage rolled up
    // input/output/cache token counts from per-message usage. One row
    // per dispatched user message; queryable via turn_metrics table.
    if (result.metrics) {
      dbWrite(() => db.insertTurnMetric({
        chat_id: chatId,
        thread_id: threadId,
        msg_id: msg.message_id,
        session_id: result.sessionId,
        bot_name: BOT_NAME,
        model: chatConfig.model,
        effort: chatConfig.effort,
        input_tokens: result.metrics.inputTokens,
        output_tokens: result.metrics.outputTokens,
        cache_creation_tokens: result.metrics.cacheCreationTokens,
        cache_read_tokens: result.metrics.cacheReadTokens,
        cost_usd: result.cost,
        duration_ms: result.duration,
        num_assistant_messages: result.metrics.numAssistantMessages,
        num_tool_uses: result.metrics.numToolUses,
        result_subtype: result.metrics.resultSubtype,
        error: result.error || null,
      }), 'insert turn_metric');
    }

    stopTyping();

    // 2026-05-13 Dina-DM incident: SDK reports result_subtype=success
    // but the "assistant text" is actually an API error JSON the SDK
    // wrapped (e.g. wedged image content block in resumed transcript).
    // Without this guard, polygram delivers the raw JSON to Telegram
    // as the bot's reply AND never resets the session — every
    // subsequent turn loops the same wedge.
    //
    // Sniff result.text for the wrapper pattern BEFORE the error/text
    // branch decisions. When detected: synthesize an Error so the
    // standard result.error path runs (classification → reset_session
    // → friendly user message → no raw-JSON delivery).
    if (!result.error && detectWedgedSessionError(result.text)) {
      const wedge = detectWedgedSessionError(result.text);
      logEvent('wedged-session-detected', {
        chat_id: chatId, session_key: sessionKey,
        kind: wedge.kind,
        // The wrapper's classification is the forensic signal; the wrapped
        // payload is provider content and stays out of the row.
        text_len: result.text.length,
      });
      // Promote the wrapped error to result.error so the existing
      // auto-recover + thrown-error machinery handles it uniformly.
      // Clear result.text so downstream delivery doesn't send the
      // raw JSON.
      result.error = result.text;
      result.text = '';
    }

    if (result.error) {
      console.error(`[${label}] Error (${elapsed}s):`, result.error);
      reactor.setState('ERROR');
      // 0.8.0 Phase 2 step 8: classifier-driven auto-recovery. If
      // the error kind has autoRecover === 'reset_session' (i.e.
      // role_ordering / context_overflow / missing_tool_input /
      // imageProcess), tell pm to reset the session NOW so the
      // user's NEXT message starts fresh — without them having
      // to type /new.
      const cls = classifyError(result.error);
      if (cls.autoRecover === 'reset_session') {
        // The process that owns any open question is going away with the
        // session. Retirement closes the row and drops what is held exactly
        // for it — that part runs synchronously, so starting it here is enough
        // to have happened before the reset. Only the card edit it leaves
        // behind is awaited, and the reset must not wait on Telegram.
        questionHandlers?.retireSession(sessionKey)
          ?.catch((err) => console.error(`[${label}] question retire failed: ${err.message}`));
        pm.resetSession(sessionKey, { reason: cls.kind })
          .catch((err) => console.error(`[${label}] auto-reset failed: ${err.message}`));
        logEvent('auto-recover', {
          chat_id: chatId, kind: cls.kind, action: 'reset_session',
        });
      }
      // 0.6.16: pre-fix, silently markReplied()+return — the user got an
      // error reaction emoji on their message but no actual reply text,
      // AND 'replied' status meant boot replay didn't re-dispatch on next
      // boot. Worst-case: shutdown-killed turn (e.g. polygram upgrade
      // mid-stream) → user sends "yes", sees 🤯, gets no answer ever,
      // the row is silently lost. Promote to a thrown error so
      // dispatchHandleMessage's catch correctly distinguishes shutdown
      // (→ 'replay-pending', boot replay retries) from runtime failure
      // (→ 'failed', user gets an apology with retry hint).
      if (!result.text) throw createTurnResultError(result);
    } else {
      // rc.10: reactor.clear() and clearAutosteeredReactions() moved
      // to AFTER deliverReplies completes (see just before
      // markReplied() below). Pre-rc.10 they fired the moment pm.send
      // returned (JSONL result event), which was ~1-3s BEFORE the
      // Telegram reply actually landed via the streamer / chunked
      // delivery path. User saw: 🤔/✍ visible → reactions cleared →
      // ~1-3s of nothing → reply bubble lands. Ivan caught this on
      // shumorobot 2026-05-15 ("both reactions disappeared, typing
      // disappeared, at some point he responded"). Deferring the
      // clears closes the visual gap.
      // rc.42: tool-less-turn stale-drain DELETED. With native priority
      // push, the SDK's input controller has the followups directly —
      // there's no buffer for us to drain. Tool-less turns just emit
      // result, the followup messages (if any) get their own SDK
      // pause to absorb at, no special handling needed.

      // Context-full live hint. After a successful turn, peek at
      // SDK's getContextUsage(); if past the threshold, post a
      // quiet hint so the user knows /new will help. OPT-IN
      // per-chat or per-bot — most chats don't want the noise.
      // Per-chat takes precedence over per-bot so admins (Ivan DM)
      // can opt in without forcing it on every other chat.
      //
      // rc.56: threshold default lowered to 70% (was 85%) because
      // the SDK auto-compacts mid-turn at ~85% — by the time
      // polygram queries getContextUsage post-turn, the percentage
      // has already dropped and the hint never fires. 70% gives
      // the user 1-3 turns of headroom before SDK compaction.
      // Configurable via `contextHintThreshold` (number, 0-100)
      // per-chat or per-bot. Same precedence rule as contextHint.
      const chatCtxHint = chatConfig.contextHint != null
        ? chatConfig.contextHint
        : config.bot?.contextHint;
      // AUTH_DISABLED re-arm (docs/AUTH_DISABLED_HANDLING_SPEC.md): only a
      // genuine, non-error turn result counts as "recovered" — slash
      // commands and other early-returns in handleMessage never reach this
      // branch, so they can't falsely clear an ongoing outage and cause the
      // operator to be re-paged before it's actually fixed.
      try { authDisabledGate.noteSuccess(); } catch (e) { console.error(`[auth] authDisabledGate.noteSuccess failed: ${e.message}`); }
      try {
        canarySettled = true;
        fallbackController?.noteProviderSuccess(selectedInboundProvider);
      } catch (e) { console.error(`[fallback] noteProviderSuccess failed: ${e.message}`); }
      if (typeof db?.upsertSessionFallbackState === 'function') {
        const completedTs = Date.now();
        dbWrite(() => db.upsertSessionFallbackState({
          session_key: sessionKey,
          last_completed_provider: selectedInboundProvider,
          ...(selectedInboundProvider === 'codex'
            ? { last_codex_turn_ts: completedTs }
            : selectedInboundProvider === 'agy'
              ? { last_agy_turn_ts: completedTs }
              : { last_claude_turn_ts: completedTs }),
          updated_ts: completedTs,
        }), 'upsert session_fallback_state');
      }
      // rc.59: gate the hint to once-per-cycle. Pre-rc.59 the hint
      // fired on EVERY turn that landed over threshold — so a user
      // saw "📚 70% full…" then "71% full…" then "72% full…"
      // turn after turn until compaction. Now: fire once when the
      // session first crosses the threshold, mark the flag, suppress
      // subsequent fires. Cleared on compact-boundary so the next
      // cycle (if it crosses again) will fire fresh.
      if (chatCtxHint === true && !contextHintShown.has(sessionKey)) {
        // 0.10.0: route through pm.getContextUsage(sessionKey) instead
        // of poking entry.query directly. The pm-level call delegates
        // to Process.getContextUsage(), which is implemented by BOTH
        // SdkProcess (via Query.getContextUsage) and TmuxProcess (via
        // JSONL message.usage snapshots). Either backend returns the
        // same shape; either throws Unsupported when no data yet.
        const threshold = chatConfig.contextHintThreshold != null
          ? chatConfig.contextHintThreshold
          : (config.bot?.contextHintThreshold != null
            ? config.bot.contextHintThreshold
            : undefined);
        pm.getContextUsage(sessionKey).then((usage) => {
          const text = maybeContextFullHint(usage, threshold != null ? { threshold } : undefined);
          if (!text) return;
          // Mark BEFORE the send so concurrent turns don't all fire
          // the hint while the first one's still in flight.
          contextHintShown.add(sessionKey);
          return tg(bot, 'sendMessage', {
            chat_id: chatId,
            text,
            ...(threadId ? { message_thread_id: threadId } : {}),
          }, { source: 'context-full-hint', botName: BOT_NAME });
        }).catch((err) => {
          // UnsupportedOperation = backend doesn't have usage data
          // (yet) — silent no-op, not an error. Other errors surface.
          if (err?.code === 'UNSUPPORTED_OPERATION') return;
          console.error(`[${label}] context-hint failed: ${err.message}`);
        });
      }
    }

    // 0.7.0: empty-response fallback (port from OpenClaw —
    // EMPTY_RESPONSE_FALLBACK at reply-CdjLMJxg.js:40323). When
    // Claude finishes WITHOUT producing any text (e.g. only tool
    // calls, or aborted before writing the assistant message), send
    // a placeholder so the user doesn't see silence with no reaction.
    // NO_REPLY is an explicit "stay silent" signal from the agent —
    // those still markReplied silently.
    if (result.text === 'NO_REPLY') {
      // Explicit silence. A half-written draft is not consent to speak, so the
      // preview is deleted rather than delivered — the one case where an
      // undelivered draft is thrown away on purpose.
      await finishStreamer('no-reply');
      voiceReplies?.skip(voiceState, 'no-reply');
      await finalizeResultDelivery();
      return;
    }
    if (!result.text) {
      // Covers BOTH exits below (tool-only completion and the empty-response
      // fallback): the turn produced no text to deliver, so whatever the
      // preview holds is the only thing written this turn.
      const settled = await finishStreamer();
      // If the preview HELD an answer and we just delivered it, the turn was
      // not empty — apologizing for silence underneath the answer the user is
      // reading is worse than saying nothing.
      const previewAnswered = settled.action === 'finalized'
        || settled.action === 'redelivered'
        || settled.action === 'finalize-failed';
      // 0.8.0-rc.7: tool-only completion is NOT an error. Under SDK
      // pm, a turn that ends after running tools (no closing text
      // block) leaves result.text empty even though the bot DID
      // respond — via tool side effects the user already saw. Don't
      // post a "No response generated" apology in that case; it's
      // confusing and it spams the chat. Just clear the reactor
      // (otherwise 👀 stays stuck — reactor.stop() doesn't remove
      // the emoji visually) and silently mark replied.
      const toolOnlyTurn = (result.metrics?.numToolUses ?? 0) > 0
        && (result.metrics?.numAssistantMessages ?? 0) > 0;
      if (previewAnswered) {
        // The preview held an answer and reconciliation just delivered it. The
        // turn produced no `result.text` only because the agent wrote into the
        // preview instead of replying — the user has their answer.
        logEvent('stream-orphan-answered-turn', {
          chat_id: chatId, msg_id: msg.message_id, bot: BOT_NAME,
          action: settled.action,
        });
        await reactor.clear().catch(() => {});
        clearAutosteeredReactions(sessionKey).catch(() => {});
        await finalizeResultDelivery();
        return;
      }
      if (toolOnlyTurn) {
        await reactor.clear().catch(() => {});
        clearAutosteeredReactions(sessionKey).catch(() => {});
        // rc.42: stale-drain removed. SDK manages absorption directly.
        logEvent('tool-only-completion', {
          chat_id: chatId, msg_id: msg.message_id, bot: BOT_NAME,
          num_tool_uses: result.metrics?.numToolUses,
          num_assistant_messages: result.metrics?.numAssistantMessages,
        });
        await finalizeResultDelivery();
        return;
      }
      // 0.7.1: if the fallback send itself fails, throw rather than
      // silently markReplied — the user gets nothing AND the inbound
      // is marked replied so boot replay won't redispatch. Same
      // anti-pattern that caused msg-10794. Promote to a thrown error
      // so dispatchHandleMessage's catch branches correctly:
      //   shutdown   → 'replay-pending' (boot replay retries)
      //   runtime    → 'failed' + user-visible apology via errorReplyText
      try {
        await tg(bot, 'sendMessage', {
          chat_id: chatId,
          text: 'No response generated. Please try again.',
          ...(threadId && { message_thread_id: threadId }),
          reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
        }, { ...outMetaBase, source: 'empty-response-fallback' });
      } catch (err) {
        reactor.setState('ERROR');
        logEvent('telegram-empty-response-fallback-failed', {
          chat_id: chatId, msg_id: msg.message_id, bot: BOT_NAME,
          error_class: err.name || 'Error',
        });
        throw new Error(`empty-response fallback send failed: ${err.message}`);
      }
      logEvent('telegram-empty-response-fallback', {
        chat_id: chatId, msg_id: msg.message_id, bot: BOT_NAME,
      });
      // 0.8.0-rc.7: clear the THINKING/QUEUED emoji on the user's
      // message so 👀 doesn't stay stuck after the apology lands.
      // reactor.stop() (in the finally block) only kills timers; it
      // does NOT remove the visible emoji. Without this clear, the
      // user sees 👀 next to their message indefinitely.
      await reactor.clear().catch(() => {});
      await finalizeResultDelivery();
      return;
    }

    // Review F#2: channels dispatcher has already delivered the reply text
    // to Telegram incrementally during the turn (each `reply` tool call
    // → dispatcher → processAndDeliverAgentText → deliverReplies). result.text
    // is the *cumulative* of those replies, kept for transcript + telemetry
    // but MUST NOT re-flow through streamer.finalize / deliverReplies — that
    // would deliver every channels turn twice. Short-circuit BEFORE the
    // parseResponse/finalize/deliver block; still clear reactor + mark
    // replied so the reactive UI elements close cleanly.
    if (result.alreadyDelivered) {
      // The CLI path delivered its replies incrementally during the turn. If a
      // preview is still live here the turn ended on a stream call (or after
      // its last reply), so settle it against what the replies actually said.
      await finishStreamer();
      logEvent('channels-turn-resolved', {
        chat_id: chatId,
        msg_id: msg.message_id,
        session_id: result.sessionId,
        duration_ms: result.duration,
        chars: result.text?.length || 0,
        replies: result.metrics?.numAssistantMessages || 0,
        bot: BOT_NAME,
      });
      reactor.clear().catch(() => {});
      clearAutosteeredReactions(sessionKey).catch(() => {});
      console.log(`[${label}] ${elapsed}s | ${result.text.length} chars | channels-delivered | ${chatConfig.model}/${chatConfig.effort}`);
      await finalizeResultDelivery();
      return;
    }

    const parsed = parseResponse(result.text);
    // 0.15: redact any agent-flagged secrets ([redact:<secret>]) from the
    // stored inbound BEFORE the reply lands. The markers are already stripped
    // from parsed.text (parseResponse) and from the streamed bubble
    // (stripInlineTags at chunk-time), so nothing leaked to the user. The
    // CLI-channels path short-circuits above at `alreadyDelivered`, so its
    // redaction fires inside the dispatcher instead — this covers the main
    // streamed-reply path (SDK + non-channels CLI).
    if (parsed.redactions && parsed.redactions.length) {
      let wiped = 0;
      for (const secret of parsed.redactions) {
        try { wiped += (redactInbound(secret, { chat_id: chatId, thread_id: threadId })?.redacted || 0); }
        catch (e) { console.error(`[${label}] [redact] agent-flagged redaction failed: ${e.message}`); }
      }
      if (wiped > 0) {
        logEvent('secret-redacted-by-agent', {
          chat_id: chatId, thread_id: threadId, msg_id: msg.message_id,
          count: wiped, backend: result?.backend || null,
        });
      } else {
        // Fail-loud: the agent flagged a secret but we found NO stored inbound
        // containing it (paraphrased value, secret older than the scan window,
        // or it lived in an attachment). Surface so it isn't a silent non-wipe.
        console.warn(`[${label}] [redact] agent flagged ${parsed.redactions.length} secret(s) but matched 0 stored rows`);
        logEvent('secret-redact-requested-no-match', {
          chat_id: chatId, thread_id: threadId, msg_id: msg.message_id,
          requested: parsed.redactions.length, backend: result?.backend || null,
        });
      }
    }
    // rc.39: intercept CLI-context canned-string leaks (`No response
    // requested.` etc.) before they reach the streamer/deliver path.
    // Replaces with an honest brief message; logs the substitution
    // for forensic post-hoc analysis of how often the leak fires.
    // See lib/telegram/sanitize-reply.js for the (narrow) allowlist
    // and rationale — the rc.37 prompt-side hint mitigation proved
    // insufficient, so this is the polygram-layer safety net.
    let cannedReplyReplaced = false;
    if (parsed.text) {
      const sanitized = sanitizeAssistantReply(parsed.text);
      if (sanitized.replaced) {
        cannedReplyReplaced = true;
        logEvent('canned-reply-suppressed', {
          chat_id: chatId,
          msg_id: msg.message_id,
          // The suppressed reply is provider content; its size is the signal.
          original_len: sanitized.original?.length ?? 0,
          backend: result?.backend || null,
        });
        parsed.text = sanitized.text;
      }
    }
    // Every branch below that has parsed.text delivers it, and a failed
    // delivery is caught at finalizeResultDelivery, so the text a voice reply
    // speaks is recorded once, here. A substituted notice is never spoken.
    if (parsed.text && !cannedReplyReplaced) {
      voiceReplies?.recordFinalText(voiceState, parsed.text, { redactions: parsed.redactions });
    }
    const outMeta = { ...outMetaBase, sessionId: result.sessionId, costUsd: result.cost };

    // 0.8.0-rc.39: send any inline stickers Claude embedded with
    // `[sticker:NAME]` markers (parseResponse stripped them from
    // parsed.text and surfaced them in parsed.stickers[]). Send AFTER
    // the text reply lands so the sticker reads as punctuation on the
    // message, not as a leading icon. Failures are logged but never
    // block the rest of the reply — a missing sticker is a soft UX
    // miss, not a turn failure.
    const sendInlineStickers = async () => {
      if (!parsed.stickers || parsed.stickers.length === 0) return;
      for (const s of parsed.stickers) {
        try {
          await tg(bot, 'sendSticker', {
            chat_id: chatId,
            sticker: s.fileId,
            ...(threadId && { message_thread_id: threadId }),
          }, { ...outMeta, stickerName: s.name, source: 'inline-sticker' });
        } catch (err) {
          console.error(`[${label}] inline sendSticker(${s.name}) failed: ${err.message}`);
        }
      }
    };

    // rc.63: agents send inline `[react:EMOJI]` tags within text replies
    // (e.g. "Да, вижу! [react:👍]"). parse-response strips the tag from
    // the visible text and surfaces the emoji in `parsed.reactions[]`.
    // Apply the FIRST one as a Telegram reaction on the user's message.
    // Most Telegram bots can place only one emoji reaction per message;
    // additional [react:] tags in the same reply are dropped silently
    // (logged for forensics but not user-visible).
    const sendInlineReactions = async () => {
      if (!parsed.reactions || parsed.reactions.length === 0) return;
      const emoji = parsed.reactions[0];
      try {
        await tg(bot, 'setMessageReaction', {
          chat_id: chatId,
          message_id: msg.message_id,
          reaction: [{ type: 'emoji', emoji }],
        }, {
          ...outMeta,
          deliveryClass: 'reply-bearing',
          source: 'inline-reaction',
          reaction: emoji,
        });
      } catch (err) {
        console.error(`[${label}] inline setMessageReaction(${emoji}) failed: ${err.message}`);
      }
      if (parsed.reactions.length > 1) {
        logEvent('inline-reactions-dropped', {
          chat_id: chatId, msg_id: msg.message_id,
          applied: emoji, dropped_count: parsed.reactions.length - 1,
        });
      }
    };

    // OpenClaw's preview-becomes-final flow:
    //
    //   1. flushDraft() — drain any pending throttled edit so the
    //      bubble's visible state is up-to-date before deciding.
    //   2. finalize(parsed.text) — try to bring the bubble to the
    //      final body. Returns rich result describing whether the
    //      preview can stand as the final reply.
    //   3a. finalEditOk:true        → preview IS final, done.
    //   3b. overflow OR !finalEditOk → discard preview, redeliver
    //      via deliverReplies(chunkMarkdownText(...)). The bubble
    //      couldn't render the full body (size or parse error), so
    //      we delete it cleanly and send the proper chunks fresh at
    //      chat bottom — no content lost, no stranded bubble.
    if (parsed.text) {
      await streamer.flushDraft();
      const fin = await streamer.finalize(parsed.text);
      if (fin.streamed) {
        if (fin.finalEditOk) {
          // Preview was successfully edited to the final text.
          // No follow-up messages needed.
          persistBubbleText(chatId, fin.msgId, fin.finalText ?? parsed.text);
          await mediaContext.flushPartialDeliveryWarning(outMetaBase);
          await sendInlineStickers();
          await sendInlineReactions();
          await cleanupArchivedBubbles();
          // Bug 2 (incident 2026-05-18): this streamed-success branch
          // returns BEFORE the rc.10 deferred-clear block at the
          // bottom of the handler — so a turn that streamed its reply
          // never cleared the reactor. If the turn went quiet
          // mid-stream long enough to trip STALL (🥱), the emoji
          // stuck. reactor.stop() in the finally only kills timers,
          // not the visible reaction. Clear here, mirroring the
          // rc.10 block — AFTER delivery so there's no visual gap.
          if (!mediaContext.deliveryIncomplete) {
            reactor.clear().catch(() => {});
          }
          clearAutosteeredReactions(sessionKey).catch(() => {});
          console.log(`[${label}] ${elapsed}s | ${result.text.length} chars | streamed | ${chatConfig.model}/${chatConfig.effort} | $${result.cost?.toFixed(4) || '?'}`);
          await finalizeResultDelivery(
            !mediaContext.deliveryIncomplete && telegramDeliveryComplete,
          );
          return;
        }
        // Preview can't hold the final body (overflow OR last edit
        // failed even after our HTML→plain fallback). Delete it and
        // send the body as proper chunks.
        let discarded = { msgId: fin.msgId, deleted: false };
        try { discarded = await streamer.discard(); }
        catch (err) { console.error(`[${label}] discard failed: ${err.message}`); }
        if (discarded.msgId != null && !discarded.deleted) {
          mediaContext.recordDeletionFailures(1);
        }
        // Rich-enabled chats may carry media markdown; plain chunks cannot
        // render it, and a raw `![cap](/abs/path)` would leak a local path.
        // Degrade the chunk text to captions before the validated media
        // entries are redelivered as ordered sidecars below.
        const redeliverText = resolveRichTextEnabled(config, chatId, threadId)
          ? stripMediaMarkdown(parsed.text)
          : parsed.text;
        const chunks = chunkMarkdownText(redeliverText, TG_CHUNK_BUDGET);
        const r = await deliverReplies({
          bot,
          send: (b, method, params, m) => tg(b, method, params, m),
          chatId,
          threadId,
          chunks,
          replyToMessageId: msg.message_id,
          meta: outMeta,
          logger: { error: (m) => console.error(`[${label}] ${m}`) },
        });
        const reason = fin.overflow ? 'overflow' : 'edit-failed';
        mediaContext.recordTextFailures(r.failed.length);
        const mediaResult = await mediaContext.rescueEntries(fin.rescueEntries, {
          trigger: reason,
          anchorFirst: chunks.length === 0 && discarded.deleted && fin.hadReplyAnchor,
          meta: outMeta,
        });
        logEvent('telegram-stream-redeliver', {
          chat_id: chatId, msg_id: msg.message_id,
          reason, chunks: chunks.length,
          delivered: r.sent.length, failed: r.failed.length,
          media_delivered: mediaResult.sent, media_failed: mediaResult.failed,
          bot: BOT_NAME,
        });
        await mediaContext.flushPartialDeliveryWarning(outMetaBase);
        await sendInlineStickers();
          await sendInlineReactions();
        await cleanupArchivedBubbles();
        // Bug 2 (incident 2026-05-18): same gap as the finalEditOk
        // branch above — this streamed-redeliver path returns before
        // the rc.10 deferred-clear block, so the reactor would stay
        // stuck. Clear it (and autosteered ✍) here, after delivery —
        // but ONLY on a clean delivery. When r.failed.length>0 the
        // The aggregate warning sets ERROR as the "look here" signal
        // for any text, media, or cleanup failure. Clearing it would
        // wipe that signal, so leave the reactor as-is in that case.
        if (!mediaContext.deliveryIncomplete) {
          reactor.clear().catch(() => {});
        }
        clearAutosteeredReactions(sessionKey).catch(() => {});
        console.log(`[${label}] ${elapsed}s | ${result.text.length} chars | streamed-redeliver(${reason}, ${chunks.length} chunks${r.failed.length ? `, ${r.failed.length} failed` : ''}) | ${chatConfig.model}/${chatConfig.effort} | $${result.cost?.toFixed(4) || '?'}`);
        await finalizeResultDelivery(
          !mediaContext.deliveryIncomplete && telegramDeliveryComplete,
        );
        return;
      }
      // Not streamed (response too short — never crossed minChars).
      // Fall through to the normal send path below.
    }

    if (parsed.reaction) {
      await tg(bot, 'setMessageReaction', {
        chat_id: chatId,
        message_id: msg.message_id,
        reaction: [{ type: 'emoji', emoji: parsed.reaction }],
      }, { ...outMeta, deliveryClass: 'reply-bearing' }).catch((err) => {
        telegramDeliveryComplete = false;
        console.error(`[${label}] setMessageReaction failed: ${err.message}`);
      });
    } else if (parsed.sticker) {
      await tg(bot, 'sendSticker', {
        chat_id: chatId,
        sticker: parsed.sticker,
        ...(threadId && { message_thread_id: threadId }),
      }, { ...outMeta, stickerName: parsed.stickerLabel }).catch((err) => {
        telegramDeliveryComplete = false;
        console.error(`[${label}] sendSticker failed: ${err.message}`);
      });
    } else if (parsed.text) {
      // A turn that ends with text instead of calling the reply tool lands
      // here. It is the same agent writing the same markdown as the reply
      // tool, so it renders through the same gate and the same sender —
      // otherwise a table is a table or a wall of pipes depending only on
      // which way the answer happened to arrive, which is not a distinction
      // the reader can see or act on.
      //
      // Text-only by construction: no allowedRoots, so media stays degraded
      // to caption text exactly as it was here before, and this path opens no
      // upload surface of its own.
      // Wrapped even though the factory is contracted not to throw: that
      // contract is convention, and its styling-retry ladder evaluates
      // blocksAreStyled/flattenStyledBlocks outside any try. A throw escaping
      // here would skip the plain arm and cost the whole reply, so this catch
      // is the difference between a flat answer and no answer.
      let richOut = null;
      try {
        richOut = makeRichDeliverText
          ? await makeRichDeliverText({ chatId, threadId })({
            text: parsed.text,
            replyToMessageId: msg.message_id,
            // Its own source, because rich-message-sent carries none and the
            // streamed rich open reports as bot-reply-stream-open-rich.
            // Without a distinct tag nothing downstream can tell this branch
            // from the other sites writing the bare streamer tag.
            meta: { ...outMeta, source: 'bot-reply-final-rich' },
          })
          : null;
      } catch (richErr) {
        // Named apart from the turn's own `err` on purpose: this is the
        // rich attempt failing, not the turn, and the completion tail is
        // located in tests by scanning for the turn handler's catch.
        console.error(`[${label}] rich delivery threw, falling back to plain: ${richErr.message}`);
        richOut = null;
      }
      if (richOut?.handled) {
        // One bubble, no chunks, nothing failed — but still report, because
        // this is the same incomplete-delivery gate the plain arm feeds and
        // it must hear from whichever arm ran.
        mediaContext.recordTextFailures(richOut.failed.length);
      } else {
        // 0.7.0: use markdown-aware chunker + deliverReplies primitive.
        // The old chunkText was newline/byte-only; chunkMarkdownText also
        // respects code-fence boundaries (closes + reopens across chunks).
        // Image markdown from a rich-enabled chat degrades to caption text
        // here too — never a raw local path in the bubble.
        //
        // The `??` arm is load-bearing: a chat with rich off declines with
        // no body at all, and chunking `undefined` would drop the reply
        // entirely for most of the fleet. Both arms strip through the same
        // call, so the delivered text is byte-identical either way.
        const shortText = richOut?.text ?? (resolveRichTextEnabled(config, chatId, threadId)
          ? stripMediaMarkdown(parsed.text)
          : parsed.text);
        const chunks = chunkMarkdownText(shortText, TG_CHUNK_BUDGET);
        const deliveryResult = await deliverReplies({
          bot,
          send: (b, method, params, m) => tg(b, method, params, m),
          chatId,
          threadId,
          chunks,
          replyToMessageId: msg.message_id,
          // Tagged like its rich sibling. Five call sites write the bare
          // 'bot-reply-stream' tag and three of them deliver reply bodies,
          // so a row carrying it says nothing about which one produced it.
          // Naming both arms makes this branch identifiable from the
          // messages table whichever way the reply went out.
          meta: { ...outMeta, source: 'bot-reply-final' },
          logger: { error: (m) => console.error(`[${label}] ${m}`) },
        });
        mediaContext.recordTextFailures(deliveryResult.failed.length);
      }
    }

    // A turn whose final output was a solo sticker/reaction skips the
    // finalize block above entirely, so a preview streamed earlier in the turn
    // would still be live here.
    await finishStreamer();
    await mediaContext.flushPartialDeliveryWarning(outMetaBase);
    await sendInlineStickers();
          await sendInlineReactions();
    await cleanupArchivedBubbles();
    // rc.10: clear progress reactions AFTER the reply has been
    // delivered so the user doesn't see a "reactions cleared, then
    // ~1-3s of nothing, then reply bubble" gap. The reply bubble
    // itself is the "done" signal; clearing the emoji simultaneously
    // with the delivery completion is the smooth UX path. Both
    // fire-and-forget — these are best-effort cleanups, not part of
    // the reply contract.
    if (!mediaContext.deliveryIncomplete) {
      reactor.clear().catch(() => {});
    }
    // 0.8.0-rc.14: also clear ✍ reactions on every follow-up
    // message that was autosteered into THIS turn — they live in
    // separate handleMessage scopes whose reactors are already GC'd.
    // rc.9 caveat: TmuxProcess.extra-turn-started re-applies ✍ if
    // there's a pending autosteer dequeue happening (NEW-TURN case),
    // and extra-turn-reply clears it again when the second reply
    // lands. So the FOLD path benefits from this deferred clear
    // without breaking NEW-TURN.
    clearAutosteeredReactions(sessionKey).catch(() => {});
    console.log(`[${label}] ${elapsed}s | ${result.text.length} chars | ${chatConfig.model}/${chatConfig.effort} | $${result.cost?.toFixed(4) || '?'}`);
    await finalizeResultDelivery(
      !mediaContext.deliveryIncomplete && telegramDeliveryComplete,
    );
  } catch (err) {
    let deliverySettlementError = null;
    try {
      await deliveryFinalizer?.failIfPending();
    } catch (settlementError) {
      deliverySettlementError = settlementError;
      logEvent('codex-telegram-delivery-failure-settlement-failed', {
        chat_id: chatId,
        msg_id: msg.message_id,
        bot: BOT_NAME,
        code: settlementError?.code || settlementError?.name || 'unknown',
      });
    }
    // If the user just aborted this session, silently finalise the stream
    // without the scary "⚠ stream interrupted" banner. The user has already
    // seen their "Остановлено." ack; adding a warning to the partial bubble
    // just reads as "something crashed".
    //
    // rc.55: SAME quiet-finalize path during shutdown. Pre-rc.55 a deploy
    // that landed mid-turn appended "⚠ stream interrupted" to whatever
    // had streamed so far — the user saw a scary symbol every time we
    // kickstart-k'd. polygram's boot-replay (rc.51) redispatches the
    // turn from the same session_id, so the recovery is automatic; the
    // user shouldn't be told "we crashed". Skip the suffix; let the
    // partial bubble stand silently. The redispatched turn streams a
    // fresh bubble with the full answer below.
    const abortedByUser = isSessionRecentlyAborted(sessionKey);
    const quietFinalize = abortedByUser || isShuttingDown;
    if (
      selectedInboundProvider === 'agy'
      && (err?.code === 'AGY_AUTH_REQUIRED' || err?.code === 'AGY_KEYRING_UNAVAILABLE' || err?.code === 'AGY_NON_SUBSCRIPTION_AUTH')
    ) {
      agyRuntimeController?.invalidateCache?.(err);
    }
    const willAttemptFallbackReplay = Boolean(
      !quietFinalize
      && !msg._isReplay
      && !msg._fallbackReplayed
      && fallbackController
      && err?.replaySafe === true
      && deliveredTexts.length === 0
      && fallbackController.wouldReplayOnFailure(selectedInboundProvider, err, {
        configuredProvider: effectiveRuntime.configured.provider,
        chatId,
        threadId: threadIdStr,
        hasCodexController: Boolean(codexRuntimeController),
        isAgyAvailable: isAgyControllerAvailable(),
      }),
    );
    if (err && typeof err === 'object') {
      err._attemptedProvider = selectedInboundProvider;
      err._configuredProvider = effectiveRuntime.configured.provider;
      err._hasDeliveredReplies = deliveredTexts.length > 0;
      err._cleanupComposingBubble = async () => {
        try { await streamer.discard?.(); } catch {}
      };
    }
    const settleErrorExit = createTurnErrorExit({
      hasDeliveredReplies: () => deliveredTexts.length > 0,
      finishStreamer,
      streamer,
      sendSuffixMessage: (text) => tg(bot, 'sendMessage', {
        chat_id: chatId,
        text,
        ...(threadId && { message_thread_id: threadId }),
      }, { ...outMetaBase, source: 'turn-error-suffix' }),
      persistBubbleText: (msgId, text) => persistBubbleText(chatId, msgId, text),
    });
    if (willAttemptFallbackReplay) {
      await streamer.discard?.().catch(() => {});
    } else if (quietFinalize) {
      await settleErrorExit(null);
      if (abortedByUser) {
        // 0.8.0-rc.13: clear the in-flight emoji on abort so the user
        // sees a clean message after their /stop ack — pre-rc.13 the
        // last 👀 / 🤔 / ✍ stayed stuck on the message indefinitely
        // because reactor.stop() (in finally) only kills timers, not
        // the visible reaction. We DON'T set 🤯/😨 (those are for
        // unexpected errors); the user just wants their stop honored.
        await reactor.clear().catch(() => {});
        // rc.14: clear ✍ on autosteered followups too (per-msg
        // reactors are already GC'd in their own handleMessage scopes).
        await clearAutosteeredReactions(sessionKey).catch(() => {});
      }
      // On shutdown, leave the reactor state as-is — boot-replay's
      // fresh dispatch will set its own reactor.
    } else {
      // 0.16: branch the bubble suffix + reactor on err.code via the pure
      // classifyTurnEndError helper (the cli TURN_TIMEOUT message is
      // `turn timeout (...)`, which does NOT match the legacy regex — branch on
      // code, not text). TURN_TIMEOUT (went quiet) / TURN_MAX_EXCEEDED (hit hard
      // cap) → TIMEOUT reactor; anything else → ERROR.
      reactor.setState(await settleTurnEndError(err, settleErrorExit));
    }
    if (deliverySettlementError) throw deliverySettlementError;
    throw err;
  } finally {
    if (passiveClaimOwner) {
      mailboxService.releasePassive(passiveClaimOwner);
      passiveClaimOwner = null;
    }
    stopTyping();
    reactor.stop();
    // The preview is settled by now on every path (a turn-completion exit or
    // the catch's finalize); drop the registry entry so a later turn on this
    // session can't find this turn's dead streamer. Removes only OUR entry —
    // a newer turn that already took the slot keeps it.
    releaseStreamerRegistration();
    voiceReplies?.endTurn(voiceState);
    // rc.38: defensive clear-on-exit for ✍ reactions. Pre-rc.38 only
    // the success path (line ~2622), the abort path (line ~2858), and
    // the tool-only-completion path (line ~2681) cleared
    // autosteeredRefs. The plain error path (`if (result.error)` →
    // throw at ~2612), the empty-response fallback failure (~2714),
    // and the streamer-overflow path could all leave ✍ reactions
    // stuck on follow-ups whose buffer entries had never been
    // drained by PostToolBatch. The clear is idempotent (the second
    // call returns 0 against an already-emptied map) so adding it
    // here covers ALL exit paths without double-clearing harm.
    clearAutosteeredReactions(sessionKey).catch(() => {});
  }
  } finally {
    voiceReplies?.endTurn(voiceState);
    releaseActiveTurnRuntime();
  }
}

// ─── Bot setup ──────────────────────────────────────────────────────

const shouldHandle = createShouldHandle({
  getConfig: () => config,
  getPairings: () => pairings,
  getBotName: () => BOT_NAME,
});

function createBot(token) {
  // Optional self-hosted Telegram Bot API server. When config.bot.apiRoot is
  // set (e.g. "http://localhost:8081" from a local `telegram-bot-api`
  // process), grammy routes all Bot API calls there instead of
  // api.telegram.org — which lifts file send/receive from cloud's 50 MB-out /
  // 20 MB-in to 2 GB both ways. Omit it (default) → cloud Telegram, unchanged.
  // The local server is a separate companion daemon; this is just the knob
  // that points polygram at it. See docs/0.12.0-file-send.md.
  const apiRoot = config.bot?.apiRoot;
  const bot = new Bot(token, {
    client: {
      // rc.15: with the local Bot API server, getFile DOWNLOADS the file
      // synchronously (server fetches it from Telegram's DC, then responds) —
      // a large lossless WAV can take >60s, so the cloud-tuned 60s timeout
      // fired before the download finished (the file still landed on the
      // server's disk, but polygram's getFile call already errored). The
      // local server is localhost, so non-download calls stay fast; the
      // higher ceiling only matters for big getFile downloads.
      timeoutSeconds: apiRoot ? 180 : 60,
      ...(apiRoot ? { apiRoot } : {}),
    },
  });
  if (apiRoot) {
    console.log(`[polygram] using local Telegram Bot API server: ${apiRoot} (2GB file limit)`);
  }
  let botUsername = '';
  // Cached once @botUsername is known — was recompiling per inbound msg.
  let mentionRe = null;

  // The filter in main() guarantees config.chats only contains chats owned
  // by BOT_NAME, so any update for a chat not in config.chats is unknown —
  // not another bot's problem.
  const knownChat = (chatId) => !!config.chats[chatId];

  // Claim a pair code from an unconfigured private chat and persist a new
  // chat entry so subsequent messages go through the normal flow. Replies
  // to the user on both success and failure. Returns the new chatConfig on
  // success, null on any failure.
  //
  // The new chat inherits cwd/agent from bot-level pairedChatDefaults if
  // present, otherwise from the first existing chat the bot owns — on the
  // reasonable assumption that paired DMs should behave like other DMs for
  // this bot. Operator can override by setting config.bots.<bot>.pairedChatDefaults.
  async function onboardPairedChat(ctx, code) {
    const chatId = ctx.chat.id.toString();
    const userId = ctx.message.from?.id;
    // Route through tg() so onboarding replies (success notice + error
    // messages) get the standard write-before-send DB row, log on
    // failure, and the same formatting policy as every other outbound.
    // Pre-0.6.8 this was bot.api.sendMessage(...).catch(() => {}) which
    // silently dropped failures: the user typed /pair, the code was
    // claimed (DB mutated), but if the "Paired" reply failed to send
    // they'd assume it didn't work and try the now-invalid code again.
    const send = (text) => tg(bot, 'sendMessage', {
      chat_id: chatId, text,
    }, { source: 'pair-onboarding', botName: BOT_NAME }).catch((err) =>
      console.error(`[${BOT_NAME}] pair-onboarding reply: ${err.message}`));

    if (!userId) {
      await send('No user id on request.');
      return null;
    }

    const res = pairings.claimCode({
      code, claimer_user_id: userId,
      chat_id: chatId, bot_name: BOT_NAME,
    });
    logEvent('pair-claim-attempt', {
      bot: BOT_NAME, user_id: userId, chat_id: chatId,
      ok: res.ok, reason: res.reason, via: 'auto-onboard',
    });

    if (!res.ok) {
      const reply = res.reason === 'rate-limited'
        ? 'Too many attempts. Try again later.'
        : 'Invalid or expired code.';
      await send(reply);
      return null;
    }

    const paired = config.bot?.pairedChatDefaults || {};
    const globals = config.defaults || {};
    const firstChat = Object.values(config.chats)[0] || {};
    const chatName = paired.name
      || (ctx.chat.username && `@${ctx.chat.username}`)
      || ctx.chat.first_name
      || `User ${userId}`;

    const cwd = paired.cwd || firstChat.cwd;
    if (!cwd) {
      logEvent('auto-onboard-failed', {
        bot: BOT_NAME, chat_id: chatId, user_id: userId,
        reason: 'no-cwd',
      });
      await send('Paired, but no working directory is configured. Ask the operator to set pairedChatDefaults.cwd.');
      return null;
    }

    const newChat = {
      name: chatName,
      bot: BOT_NAME,
      agent: paired.agent || firstChat.agent,
      model: paired.model || globals.model || 'sonnet',
      effort: paired.effort || globals.effort || 'medium',
      cwd,
      timeout: paired.timeout || globals.timeout || 600,
    };
    if (paired.requireMention != null) newChat.requireMention = paired.requireMention;

    config.chats[chatId] = newChat;
    try { saveConfig(); }
    catch (err) {
      console.error(`[${BOT_NAME}] saveConfig on auto-onboard failed: ${err.message}`);
    }
    logEvent('chat-auto-created', {
      bot: BOT_NAME, chat_id: chatId, user_id: userId,
      source: 'pair-claim', model: newChat.model, effort: newChat.effort,
    });

    const chatLabel = res.chat_id ? `chat ${res.chat_id}` : `every chat ${BOT_NAME} is in`;
    const suffix = res.note ? `\n(${res.note})` : '';
    await send(`Paired. You can use me in ${chatLabel}.${suffix}`);
    return newChat;
  }

  // 0.13 D5: the intake chain (abort → admin/pair → rewind → ownsOpenOther ‖
  // shouldHandle → question-consume → dispatch) moved verbatim into the ONE
  // gate, lib/handlers/gate-inbound.js, with a tier×stage side-effect table —
  // the edited_message path and every redelivery now run the SAME chain
  // (pre-0.13 they ran divergent subsets; the divergences were bugs — an edit
  // to "/stop" was injected into the very turn it tried to kill, an edit
  // during an open "Other" capture never became the answer, and any group
  // member's bare "stop" aborted others' turns pre-gate). Late-bound deps are
  // getters because this runs at createBot time, before main() wires the
  // dispatcher/handlers.
  gateInbound = createGateInbound({
    config,
    getBotUsername: () => botUsername,
    getMentionRe: () => mentionRe,
    pairings: { hasLivePairing: (args) => !!pairings?.hasLivePairing(args) },
    isAbortRequest,
    handleAbortIfRequested: (...a) => handleAbortIfRequested(...a),
    handleAutomationCommand: createAutomationCommandHandler({
      getSessionKey, intentLock,
      config,
      getService: () => externalJobService,
      getNotificationStatus: (sessionKey) => notificationService?.statusForSession(sessionKey) || [],
      reply: async (msg, chatId, text) => {
        await tg(bot, 'sendMessage', {
          chat_id: chatId, message_thread_id: msg.message_thread_id,
          text, reply_parameters: { message_id: msg.message_id },
        }, { source: 'automation-command', botName: BOT_NAME });
        db.setInboundHandlerStatus({ chat_id: chatId, msg_id: msg.message_id, status: 'replied' });
      },
    }),
    handleFallbackCommand: createFallbackCommandHandler({
      config,
      getController: () => fallbackController,
      logEvent,
      reply: async (msg, chatId, text) => {
        await tg(bot, 'sendMessage', {
          chat_id: chatId, message_thread_id: msg.message_thread_id,
          text, reply_parameters: { message_id: msg.message_id },
        }, { source: 'fallback-command', botName: BOT_NAME });
        db.setInboundHandlerStatus({ chat_id: chatId, msg_id: msg.message_id, status: 'replied' });
      },
    }),
    getRewindHandler: () => rewindHandler,
    isRewindCommand,
    resolveRuntime: ({ chatId, threadId }) => resolvePromptBackend({
      config,
      chatId,
      threadId: threadId || null,
    }),
    getQuestionHandlers: () => questionHandlers,
    shouldHandle,
    getSessionKey,
    dispatchHandleMessage: (...a) => dispatchHandleMessage(...a),
    bot,
    botName: BOT_NAME,
    logEvent,
    logger: console,
  });

  // Shared post-validation dispatch. Called directly for single messages
  // and for the synthesised "primary" of a media-group bundle.
  const dispatchRegularMessage = async (msg) => gateInbound(msg, { tier: 'fresh' });

  // Media-group buffer: coalesce multi-photo uploads (Telegram delivers
  // each attachment as a separate Message sharing a `media_group_id`) into
  // a single synthetic turn with all attachments merged. Timer resets on
  // every new sibling, so as long as messages arrive faster than the
  // DEFAULT_FLUSH_MS window apart they stay in the same bundle.
  mediaBuffer = createMediaGroupBuffer({
    onFlush: (messages) => {
      if (!messages || messages.length === 0) return;
      // Primary = the (usually first) message with text/caption; that's
      // where the user's actual prompt lives. Fall back to index 0 for
      // all-media-no-text groups.
      const primary = messages.find((m) => m.text || m.caption) || messages[0];
      const merged = messages.flatMap((m) => extractAttachments(m));

      // 0.6.0 attachment-table regression fix: recordInbound (called per
      // sibling on bot.on('message')) inserted each photo's row under its
      // OWN msg_id. handleMessage looks up attachments via
      // getAttachmentsByMessage(primary.message_id) — which only returns
      // the primary's row. Without re-FK'ing the siblings we'd silently
      // drop N-1 of N photos in any album, exactly the umi-assistant bug
      // the user hit (saw 1 of 2 photos sent in a Telegram album).
      const chatId = String(primary.chat.id);
      const primaryDbId = db.getInboundMessageId({
        chat_id: chatId, msg_id: primary.message_id,
      });
      const siblingMsgIds = messages
        .filter((m) => m.message_id !== primary.message_id)
        .map((m) => m.message_id);
      if (primaryDbId && siblingMsgIds.length) {
        dbWrite(() => db.reassignAttachmentsToMessage({
          chat_id: chatId,
          msg_ids: siblingMsgIds,
          target_message_id: primaryDbId,
        }), 'reassign media-group sibling attachments');
      }

      const synthetic = { ...primary, _mergedAttachments: merged };
      // rc.16: carry the album sibling msg_ids so the status reactor can mirror
      // its emoji onto every item (not just the anchor) — see the reactor
      // `apply` closure + lib/telegram/album-reactions.js.
      if (siblingMsgIds.length) synthetic._albumSiblingMsgIds = siblingMsgIds;
      // Carry the primary's text verbatim (dispatchRegularMessage re-cleans
      // the mention). Caption → text so downstream sees it uniformly.
      if (!synthetic.text && synthetic.caption) synthetic.text = synthetic.caption;
      dispatchRegularMessage(synthetic).catch((err) =>
        console.error(`[${BOT_NAME}] media-group dispatch error: ${err.message}`));
    },
  });

  bot.on('message', async (ctx) => {
    if (!isWellFormedMessage(ctx.message)) {
      logEvent('malformed-update', {
        bot: BOT_NAME,
        update_id: ctx.update?.update_id,
        reason: 'missing chat.id / message_id',
      });
      return;
    }
    const chatId = ctx.chat.id.toString();
    let chatConfig = config.chats[chatId];

    // Auto-onboarding: /pair <CODE> from an unconfigured private chat.
    // Without this, the !chatConfig drop below would silently eat pair
    // claims from DMs the operator hasn't pre-listed — defeating the
    // whole point of pair codes (which exist to grant access without
    // pre-configuration). Group chats are not auto-onboarded: they must
    // still be added to config.json by the operator, because adding a
    // group can affect multiple users.
    if (!chatConfig && ctx.chat.type === 'private') {
      const probe = (ctx.message.text || '').trim();
      const pairMatch = /^\/pair(?:@\S+)?\s+(\S+)\s*$/.exec(probe);
      if (pairMatch) {
        chatConfig = await onboardPairedChat(ctx, pairMatch[1]);
        if (!chatConfig) return;
        recordInbound(ctx.message);
        return;
      }
    }
    if (!chatConfig) return;

    // A rich message has no text of its own; give it one before anything
    // (the stored row, the gate, the prompt) reads it.
    normalizeRichInbound(ctx.message);

    // Record every inbound msg, even unaddressed ones — needed for reply-to
    // lookups and the transcript skill.
    recordInbound(ctx.message);

    // Multi-photo / album upload: Telegram delivers siblings as separate
    // Messages sharing a media_group_id. Stash each and let the buffer
    // dispatch them together 500ms after the last sibling arrives.
    if (ctx.message.media_group_id) {
      mediaBuffer.add(`${chatId}:${ctx.message.media_group_id}`, ctx.message);
      return;
    }

    await dispatchRegularMessage(ctx.message);
  });

  const handleExtButtonCallback = createHandleExtButtonCallback({
    db, ownsChat: knownChat, logEvent, botName: BOT_NAME,
  });
  bot.on('callback_query:data', createCallbackQueryHandler({
    botName: BOT_NAME,
    logEvent,
    isWellFormedCallbackQuery,
    // Read per query: most of these are wired after createBot runs.
    routes: () => ({
      extButton: handleExtButtonCallback,
      config: handleConfigCallback,
      codexReconciliation: handleCodexReconciliationCallback,
      question: questionHandlers ? (ctx) => questionHandlers.handleQuestionCallback(ctx) : null,
      mailbox: mailboxService ? (ctx) => mailboxService.handleGoCallback(ctx) : null,
      approval: handleApprovalCallback,
    }),
  }));

  bot.on('edited_message', async (ctx) => {
    if (!isWellFormedMessage(ctx.editedMessage)) {
      logEvent('malformed-update', {
        bot: BOT_NAME,
        update_id: ctx.update?.update_id,
        reason: 'edited_message missing chat.id / message_id',
      });
      return;
    }
    const chatId = ctx.editedMessage.chat.id.toString();
    if (!knownChat(chatId)) return;
    // Same rendering as a fresh message, or the upsert below would blank the
    // stored text of an edited rich message.
    normalizeRichInbound(ctx.editedMessage);
    // 0.12.0 spec §3 (HARD): read the OLD text BEFORE recordInbound overwrites the row — the
    // post-turn changed-guard compares it, and the re-dispatch quotes it in reply_to so claude sees
    // the before/after. Reading after recordInbound would yield the new text (useless).
    const oldText = db.getMessage(chatId, ctx.editedMessage.message_id)?.text ?? null;
    recordInbound(ctx.editedMessage);
    logEvent('message-edited', {
      chat_id: chatId,
      msg_id: ctx.editedMessage.message_id,
      user_id: ctx.editedMessage.from?.id || null,
    });
    console.log(`[${BOT_NAME}] edited ${chatId}/${ctx.editedMessage.message_id}`);

    // 0.13 D5: gate FIRST (tier 'edit') — the edited message's CURRENT text
    // runs the same abort/admin/question-consume/shouldHandle chain as a fresh
    // message. Closes the S11 holes: an edit-to-"stop" now ABORTS (identity-
    // gated) instead of being injected into the very turn it tries to kill; an
    // edit while that user owns an open free-text "Other" capture becomes the
    // answer; a bystander's un-addressed edit is blocked BEFORE any inject.
    // Only a 'pass' proceeds to the fold/redeliver machinery below.
    try {
      const gateRes = await gateInbound(ctx.editedMessage, { tier: 'edit' });
      if (gateRes.action !== 'pass') {
        logEvent('edit-gated', {
          chat_id: chatId, msg_id: ctx.editedMessage.message_id,
          action: gateRes.action, stage: gateRes.stage ?? null,
        });
        return;
      }
      // Claude can fold a same-message re-edit into its running turn. Codex
      // defers the edited content until the same generation is idle, then
      // re-dispatches it as a provider-pinned visible turn.
      const injected = maybeInjectEditCorrection?.(ctx.editedMessage);
      if (!injected) maybePostTurnEdit?.(ctx.editedMessage, oldText, botUsername, mentionRe);
    } catch (err) {
      console.error(`[${BOT_NAME}] edit handler error: ${err.message}`);
    }
  });

  bot.on('message:migrate_to_chat_id', async (ctx) => {
    // Defensive: Telegram's grammy filter matches when migrate_to_chat_id is
    // present, but neither value is guaranteed to be numeric / finite. If
    // this update is malformed, skip rather than writing garbage to the DB.
    const rawOld = ctx.chat?.id;
    const rawNew = ctx.message?.migrate_to_chat_id;
    const isValidId = (v) => (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'bigint';
    if (!isValidId(rawOld) || !isValidId(rawNew)) {
      logEvent('malformed-update', {
        bot: BOT_NAME,
        update_id: ctx.update?.update_id,
        reason: 'migrate_to_chat_id missing / non-numeric',
      });
      return;
    }
    const oldChatId = rawOld.toString();
    const newChatId = rawNew.toString();
    if (oldChatId === newChatId) {
      logEvent('malformed-update', {
        bot: BOT_NAME,
        update_id: ctx.update?.update_id,
        reason: 'migrate_to_chat_id equals current chat_id',
      });
      return;
    }
    console.log(`[${BOT_NAME}] chat migrated: ${oldChatId} → ${newChatId}`);
    dbWrite(() => db.logChatMigration(oldChatId, newChatId), 'log chat-migration');
    logEvent('chat-migrated', { old_chat_id: oldChatId, new_chat_id: newChatId });
    if (config.chats[oldChatId] && !config.chats[newChatId]) {
      config.chats[newChatId] = { ...config.chats[oldChatId] };
      delete config.chats[oldChatId];
      saveConfig();
      // A voice-call chat's command list belongs to its new id now.
      commandMenu?.sync();
      // Chat migration is the one legit chat-wide kill: every session
      // (every topic) under the old chat_id is stale and must restart
      // under the new chat_id. Other respawn/abort paths target a
      // single sessionKey, but here ALL sessions are invalid.
      await pm.killChat(oldChatId);
    }
  });

  bot.catch((err) => {
    const updateId = err.ctx?.update?.update_id;
    const msgId = err.ctx?.update?.message?.message_id || err.ctx?.update?.edited_message?.message_id;
    console.error(`[${BOT_NAME}] update ${updateId} msg ${msgId} error: ${err.message}`);
    logEvent('update-error', {
      bot: BOT_NAME,
      update_id: updateId,
      msg_id: msgId,
      error_class: err.name || 'Error',
    });
  });

  bot._setBotUsername = (u) => {
    botUsername = u;
    mentionRe = u ? new RegExp(`@${u}\\b`, 'g') : null;
  };

  return bot;
}

// ─── Manual polling — extracted to lib/handlers/poll.js ────────────
let pollBot = null;
let startPollWatchdog = null;
let stopPolling = null;
let awaitPollSettlement = null;

// ─── Main ───────────────────────────────────────────────────────────

async function main() {
  const daemonIdentity = createDaemonIdentity({
    mainPath: __filename,
    packageVersion: packageMetadata.version,
  });
  const cleanReplaySessionCoordinator =
    createCleanReplaySessionCoordinator();
  const cgroupOomObserver = createCgroupOomObserver();
  const invocationId = parseSystemdInvocationId();
  let abnormalProviderTermination = null;
  let codexManagerOptions = Object.freeze({
    codexHostIdentity: null,
    codexBootSessionIdentity: null,
    codexRecoveryState: Object.freeze({ status: 'clear' }),
  });
  loadConfig();

  let dbOverride;
  try {
    BOT_NAME = parseBotArg(process.argv);
    dbOverride = parseDbArg(process.argv);
  } catch (err) {
    console.error(`[fatal] ${err.message}`);
    process.exit(2);
  }
  if (!BOT_NAME) {
    console.error('[fatal] --bot <name> is required. See ops/README.md.');
    process.exit(2);
  }
  try {
    config = filterConfigToBot(config, BOT_NAME);
    validateClaudeSessionTuningConfig(config, BOT_NAME);
    // Convenience: config.bot is the current bot's EFFECTIVE config — the
    // per-bot block layered over the shared top-level `bot` block (so shared
    // fields like apiRoot survive; per-bot fields win). A plain
    // `= config.bots[BOT_NAME]` silently dropped top-level shared fields and
    // orphaned apiRoot (both bots ran on cloud, not the 2GB local server).
    config.bot = activeBotConfig(config, BOT_NAME);
    validateClaudeCliAuthSource(config.bot);
  } catch (err) {
    console.error(`[fatal] ${err.message}`);
    process.exit(2);
  }
  // After config.bot is set, so a per-bot stickersPath is honored.
  loadStickers();
  DB_PATH = dbOverride || path.join(DB_DIR, `${BOT_NAME}.db`);
  console.log(`[polygram] bot: ${BOT_NAME} (${Object.keys(config.chats).length} chats) db: ${DB_PATH}`);
  let ipcRuntimeDir;
  try {
    ipcRuntimeDir = ipcServer.ensureRuntimeDirectory();
    process.env.POLYGRAM_IPC_DIR = ipcRuntimeDir;
    ipcServer.socketPathFor(BOT_NAME);
  } catch (error) {
    console.error(
      `[fatal] IPC runtime directory is unsafe or unavailable (${error.code || 'IPC_DIR_INVALID'})`,
    );
    process.exit(2);
    return;
  }
  const sessionLauncher = process.env.ORCHESTRA_SESSION_LAUNCHER;
  const requireExistingServer = process.env.ORCHESTRA_TMUX_REQUIRE_SERVER === '1';
  // Run against a dedicated tmux server (`tmux -L <name>`) instead of the shared
  // default socket. Unset keeps today's behaviour. Env rather than config
  // because the value has to match the tmux service unit that owns that server,
  // and both are declared in the same systemd file; it is also per-app, while
  // config here is per-bot and the two bots share one server.
  const tmuxSocketName = process.env.ORCHESTRA_TMUX_SOCKET || null;
  console.log(`[polygram] session containment configured: ${sessionLauncher ? 'yes' : 'no'}`);

  // rc.50: claim our PID file BEFORE binding the bot token. If a
  // prior daemon (orphan from a botched restart) is still running,
  // SIGTERM/SIGKILL it first. Two daemons sharing one Telegram bot
  // token + SQLite DB caused the rc.50 incident's user-visible
  // damage; this stops the cascade at boot.
  PID_PATH = path.join(DB_DIR, `${BOT_NAME}.pid`);
  const pidClaim = processGuard.claimPidFile(PID_PATH, { logger: console });
  if (pidClaim.priorAction !== 'no-prior') {
    console.log(`[orphan-guard] prior=${pidClaim.priorPid ?? '?'} action=${pidClaim.priorAction}`);
  }

  // 0.10.0: after claimPidFile kills the orphan daemon, sweep any
  // `polygram-<bot>-*` tmux sessions it left behind. Tmux sessions
  // outlive their parent process — without this, the new daemon's
  // TmuxProcess.start() hits EEXIST on session spawn for any chat
  // routed to pm:'tmux'. See lib/tmux/orphan-sweep.js for rationale.
  let sweepResult = null;
  let sweepError = null;
  try {
    // Sweep must look for polygram's session prefix — orchestra's default runner
    // filters 'orchestra-<bot>-', which would never match our 'polygram-<bot>-'
    // sessions (dead safety net + EEXIST on cli respawn of a leaked session).
    sweepResult = await sweepTmuxOrphans({
      botName: BOT_NAME,
      runner: createTmuxRunner({
        logger: console,
        sessionPrefix: 'polygram',
        requireExistingServer,
        socketName: tmuxSocketName,
      }),
      socketName: tmuxSocketName,
      logger: console,
    });
    if (sweepResult.swept.length > 0) {
      console.log(`[orphan-sweep] killed ${sweepResult.swept.length} stale tmux session(s)`);
    }
  } catch (err) {
    sweepError = err;
    console.warn?.(`[orphan-sweep] failed: ${err.message}`);
  }
  // CLI sessions write a 0600 mcp-config (bridge secret, configured MCP server
  // headers) that a clean teardown removes; a killed daemon leaves it behind.
  // Files whose session socket still accepts belong to a live daemon (another
  // bot under the same user) and stay. Best-effort: never blocks boot.
  try {
    await sweepStaleMcpConfigs({ sessionPrefix: 'polygram', logger: console });
  } catch (err) {
    console.warn?.(`[mcp-config-sweep] failed: ${err.message}`);
  }
  // When we are forbidden from creating the tmux server, an unreachable one is
  // terminal: every tmux-backed turn would fail while systemd still reported
  // this unit healthy. Decide before the DB is opened or any inbound is polled.
  {
    const verdict = classifyOrphanSweep({
      sweep: sweepResult,
      error: sweepError,
      requireExistingServer,
    });
    if (verdict.fatal) {
      console.error(
        `[fatal] tmux server required but unusable (${verdict.reason}). `
        + `Start the tmux service${tmuxSocketName ? ` (socket '${tmuxSocketName}')` : ''} before this bot.`,
      );
      process.exit(2);
      return;
    }
  }

  try {
    db = dbClient.open(DB_PATH);
    console.log(`[db] opened ${DB_PATH}`);
    try {
      const activeCodexLeases = db.listCodexLeases({ activeOnly: true });
      const startupRecovery = await resolveCodexStartupRecovery(pidClaim, {
        claimThrowsOnSurvivingPredecessor:
          processGuard.CLAIM_PID_FILE_THROWS_ON_SURVIVING_PREDECESSOR === true,
        hasPersistedOwnership: activeCodexLeases.length > 0,
        supervisorGraceMs: processGuard.CODEX_SUPERVISOR_GRACE_MS,
      });
      codexRuntimeController = createCodexRuntimeController({
        config,
        db,
        sessionLauncher,
        defaultDaemonSecretRoots: [
          DATA_DIR,
          ipcRuntimeDir,
          path.dirname(CONFIG_PATH),
          path.join(process.env.HOME || DATA_DIR, '.claude'),
        ],
        logger: console,
        startupRecovery,
      });
    } catch (error) {
      codexRuntimeController = null;
      console.warn(
        `[codex] runtime unavailable; Claude remains enabled: ${error.message}`,
      );
    }
    if (codexRuntimeController) {
      try {
        const codexBoot = codexRuntimeController.initialize();
        codexManagerOptions = codexBoot.managerOptions;
        if (codexBoot.recovery.status !== 'clear') {
          console.warn(
            `[codex] runtime recovery blocked at boot (${codexBoot.recovery.reason || 'unknown'})`,
          );
        }
      } catch (error) {
        console.warn(
          `[codex] runtime unavailable; Claude remains enabled: ${error.message}`,
        );
      }
    }
    if (config.agy && typeof config.agy === 'object') {
      try {
        agyRuntimeController = createAgyRuntimeController({
          config,
          defaultDaemonSecretRoots: [
            DATA_DIR,
            ipcRuntimeDir,
            path.dirname(CONFIG_PATH),
          ],
          logger: console,
        });
        const agyBoot = await agyRuntimeController.initialize();
        if (agyBoot.ok) {
          console.log(
            `[agy] runtime ready: v${agyBoot.receipt.version}, tier=${agyBoot.receipt.tier.name} (${agyBoot.receipt.tier.id}), models=${agyBoot.receipt.models.length}`,
          );
        } else {
          console.warn(
            `[agy] runtime unavailable at boot (${agyBoot.error?.code || agyBoot.reason || 'unknown'}); other runtimes remain enabled`,
          );
        }
      } catch (error) {
        agyRuntimeController = null;
        console.warn(
          `[agy] runtime unavailable; other runtimes remain enabled: ${error.message}`,
        );
      }
    }
    deliveryBarrier = createDeliveryBarrier();
    tg = createSender(db, console, config, deliveryBarrier);
    richMediaFileIdCache = createMediaFileIdCache();
    // ONE latch decision for both rich paths. They set the same flag, so a
    // counter owned by either would let that path latch on its first bare
    // 404 while the other still believed two were required.
    // One strike counter; verdicts follow the evidence — per verb for a bare
    // 404 or a missing method, both verbs for a rejection of the shared
    // rich_message field.
    const richCapabilityLatch = createRichCapabilityLatch({
      isExplicit: isRichCapabilityErrorExplicit,
      isFieldRejection: isRichMessageFieldRejection,
      setUnsupported: (verb) => {
        if (verb === 'send') richSendKnownUnsupported = true;
        else richKnownUnsupported = true;
      },
    });
    richStylingLatch = createRichStylingLatch({
      setUnsupported: () => {
        richInlineStylingUnsupported = true;
        logEvent('rich-styling-latched', { bot: BOT_NAME });
        console.warn('[telegram] inline styling disabled for this process — '
          + 'a styled payload was refused and the same content landed flattened, twice');
      },
    });
    richEditMessageText = createRichEditor({
      tg,
      botName: BOT_NAME,
      logEvent,
      redactBotToken,
      isRichCapabilityError,
      isRichContentError,
      isRichLimitError,
      getRichKnownUnsupported: () => richKnownUnsupported,
      setRichKnownUnsupported: () => { richKnownUnsupported = true; },
      getApiRoot: () => config.bot?.apiRoot || null,
      stripUrlCreds: stripUrlCredentials,
      // One editor serves stream ticks, the streamer's final rich edit and its
      // rescue, and the edit tool: only a tick may end mid-construct, so the
      // plain fallback projects by the edit's phase.
      sanitizeFallbackText: projectStreamedText,
      capabilityLatch: richCapabilityLatch,
      // The SAME verdict the reply-tool path feeds. One renderer, one
      // server, one answer — a latch reachable from only one path would let
      // the other keep authoring payloads this server has already refused.
      onStylingRejected: () => richStylingLatch?.recordStylingRejection(),
      onStylingAccepted: () => richStylingLatch?.recordHealthyOutcome(),
    });
    richSendMessage = createRichSender({
      tg,
      botName: BOT_NAME,
      logEvent,
      redactBotToken,
      isRichCapabilityError,
      isRichCapabilityErrorExplicit,
      isRichContentError,
      isRichLimitError,
      getRichKnownUnsupported: () => richSendKnownUnsupported,
      setRichKnownUnsupported: () => { richSendKnownUnsupported = true; },
      getApiRoot: () => config.bot?.apiRoot || null,
      stripUrlCreds: stripUrlCredentials,
      // api.js leaves sendRichMessage untracked so a failed attempt can't
      // leave a row the plain fallback then duplicates; the sender persists
      // its own row, on success only.
      insertSentRow: (row) => db.insertMessage(row),
      capabilityLatch: richCapabilityLatch,
    });
    pairings = createPairingsStore(db.raw);
    approvals = createApprovalsStore(db.raw);
    const migration = migrateJsonToDb(db, SESSIONS_JSON_PATH, config.chats);
    if (migration.renamed) {
      console.log(`[db] sessions.json → ${migration.reason} (${migration.imported} imported)`);
    }
    const stale = db.markStalePending(60_000, BOT_NAME);
    if (stale.changes) console.log(`[db] marked ${stale.changes} stale pending rows as failed (bot=${BOT_NAME})`);
    const inboxRetentionMs = (config.defaults?.inboxRetentionDays || 30) * 86_400_000;
    const swept = sweepInbox(INBOX_DIR, inboxRetentionMs);
    if (swept.swept) {
      console.log(`[inbox] swept ${swept.swept} files (${(swept.bytes / 1_048_576).toFixed(1)} MiB) older than ${inboxRetentionMs / 86_400_000}d`);
      db.logEvent('inbox-swept', { files: swept.swept, bytes: swept.bytes, retention_days: inboxRetentionMs / 86_400_000 });
    }
    db.logEvent('polygram-start', lifecycleDetail({
      migration: migration.reason,
      imported: migration.imported,
    }, invocationId, daemonIdentity));
    if (cgroupOomObserver.startup.status === 'unavailable') {
      console.warn(`[oom-observer] unavailable (${cgroupOomObserver.startup.reason}); handled shutdown signals will retain clean-restart behavior`);
      db.logEvent('oom-observer-unavailable', { reason: cgroupOomObserver.startup.reason });
    }
  } catch (err) {
    console.error(`[db] FATAL: ${err.message}`);
    console.error('Bridge cannot run without a DB (Phase 2: DB is source of truth).');
    process.exit(1);
  }

  // #3 events-table retention. Prune on boot (the primary path — daemons rarely
  // live to the 24h tick given deploy cadence) + a 24h .unref()'d interval as
  // insurance for long-uptime daemons. Validation failures DISABLE pruning and
  // log loud — a retention config typo must never take down the bot, so this
  // lives outside the DB-fatal try/catch above. pruneEvents writes no event
  // rows; we emit the audit event here from its result.
  let eventsRetentionPolicy = null;
  try {
    eventsRetentionPolicy = resolveRetentionPolicy(config);
    validatePolicy(eventsRetentionPolicy);
  } catch (err) {
    console.error(`[events-retention] invalid policy — pruning DISABLED: ${err.message}`);
    eventsRetentionPolicy = null;
  }
  const runEventsPrune = (trigger) => {
    if (!eventsRetentionPolicy) return;
    try {
      const res = pruneEvents(db.raw, Date.now(), eventsRetentionPolicy);
      if (res.skipped) {
        console.log(`[events-retention] skipped (${trigger}): ${res.reason}`);
        db.logEvent('events-prune-skipped', { reason: res.reason, trigger });
      } else if (res.dryRun) {
        console.log(`[events-retention] DRY-RUN (${trigger}) would delete ${res.preview.total} (default ${res.preview.default}, diag ${res.preview.diagnostic}, cap ${res.preview.cap})`);
        db.logEvent('events-prune-preview', { ...res.preview, trigger });
      } else if (res.deleted.total > 0) {
        console.log(`[events-retention] pruned ${res.deleted.total} (default ${res.deleted.default}, diag ${res.deleted.diagnostic}, cap ${res.deleted.cap}) ${res.before}→${res.after}`);
        db.logEvent('events-pruned', { ...res.deleted, before: res.before, after: res.after, trigger });
      }
    } catch (err) {
      console.error(`[events-retention] prune failed (${trigger}): ${err.message}`);
    }
  };
  if (eventsRetentionPolicy && eventsRetentionPolicy.enabled) {
    setImmediate(() => runEventsPrune('boot'));
    setInterval(() => runEventsPrune('interval'), 24 * 3_600_000).unref?.();
  }
  scheduleCodexRetention({ db, logEvent, logger: console });

  // #5 secret redaction — background sweep (deterministic floor). Conservative:
  // DISABLED unless config.defaults.secret_sweep.enabled; dryRun defaults ON, so
  // the first deploy logs what it WOULD redact for review before enforcement.
  // Boot + interval, like events-retention. Failures log loud, never fatal.
  const secretSweepCfg = resolveSecretSweepConfig(config);
  const runSecretSweep = (trigger) => {
    if (!secretSweepCfg.enabled) return;
    try {
      const res = sweepSecrets(db.raw, {
        now: Date.now(), batchSize: secretSweepCfg.batchSize,
        maxPerRun: secretSweepCfg.maxPerRun, dryRun: secretSweepCfg.dryRun,
      });
      // Log every run that actually processed messages (so the polygram log
      // shows how many were scanned + how many secrets wiped/flagged); after the
      // backfill, idle interval runs scan 0 new rows and stay quiet.
      if (res.scanned > 0) {
        const cap = res.reachedCap ? ` | HIT maxPerRun cap — ${res.remaining} row(s) still unscanned past this run` : '';
        console.log(`[secret-sweep] ${secretSweepCfg.dryRun ? 'DRY-RUN ' : ''}(${trigger}) scanned ${res.scanned} msg, WIPED ${res.redactions} secret(s) in ${res.redactedMsgs} msg, flagged ${res.flagged} ${JSON.stringify(res.ruleCounts)}${cap}`);
        db.logEvent('secret-sweep', { ...res, trigger });
      }
    } catch (err) {
      console.error(`[secret-sweep] FAILED (${trigger}): ${err.message}`);
      try { db.logEvent('secret-sweep-failed', { trigger, error_class: err.name || 'Error' }); } catch {}
    }
  };
  if (secretSweepCfg.enabled) {
    setImmediate(() => runSecretSweep('boot'));
    setInterval(() => runSecretSweep('interval'), secretSweepCfg.intervalMs).unref?.();
  }

  // Claude-auth health monitor — a FREE credentials-file check (no API call, no
  // model spawn). An expired refresh token makes the CLI 401 silently and wedges
  // native CLI turns; the handleMessage gate refuses turns + tells the user,
  // and this surfaces the same state loudly in the operator logs at boot + every
  // 30 min, warning a few days ahead so re-login happens before it breaks.
  const runAuthCheck = (trigger) => {
    try {
      if (!hasNativeClaudeRuntime(config)) return;
      const auth = checkClaudeAuthHealth();
      const expIso = auth.refreshTokenExpiresAt ? new Date(auth.refreshTokenExpiresAt).toISOString() : 'n/a';
      if (auth.state === 'expired') {
        console.error(`[auth] (${trigger}) Native Claude login EXPIRED (refresh token ${expIso}) — native-auth turns are being refused; re-login on the host.`);
        logEvent('auth-expired', { source: 'monitor', trigger, refresh_token_expires_at: auth.refreshTokenExpiresAt });
      } else if (auth.state === 'expiring') {
        console.warn(`[auth] (${trigger}) Native Claude login expires in ${auth.daysLeft}d (${expIso}) — re-login soon.`);
        logEvent('auth-expiring', { source: 'monitor', trigger, days_left: auth.daysLeft, refresh_token_expires_at: auth.refreshTokenExpiresAt });
      } else if (auth.state === 'unknown') {
        console.warn(`[auth] (${trigger}) Claude credentials check inconclusive: ${auth.reason}`);
      }
    } catch (err) {
      console.error(`[auth] health check failed (${trigger}): ${err.message}`);
    }
  };
  runAuthCheck('boot');
  setInterval(() => runAuthCheck('interval'), 30 * 60_000).unref?.();

  // AUTH_DISABLED Netdata-visibility heartbeat (docs/AUTH_DISABLED_HANDLING_SPEC.md,
  // Layer 3.3) — writes <DATA_DIR>/heartbeat-<botName>.json every 60s with the
  // authDisabledGate's occurrence counter. File-only (no HTTP server in this
  // repo to hang a /healthz route on); wiring the file into an actual Netdata
  // alert is a separate VPS-side ops change, out of scope here.
  fallbackController = createProviderFallbackController({
    config,
    db,
    logEvent,
    ...(agyRuntimeController ? { agyProbeAuth: (opts) => agyRuntimeController.probeAuth(opts) } : {}),
    isAgyAvailableFn: () => isAgyControllerAvailable(),
    notifyAdmin: (text) => {
      const adminChatId = config.bot?.adminChatId ?? config.bot?.approvals?.adminChatId;
      if (!adminChatId || !bot || !tg) return;
      tg(bot, 'sendMessage', {
        chat_id: adminChatId,
        text: `${text} (bot: ${BOT_NAME})`,
      }, { source: 'provider-fallback-admin', botName: BOT_NAME }).catch((err) => {
        console.error(`[fallback] admin notify failed: ${err.message}`);
      });
    },
    logger: console,
  });
  fallbackController.start();

  authDisabledHeartbeat = createHeartbeat({
    dataDir: DATA_DIR,
    botName: BOT_NAME,
    authDisabledGate,
    fallbackController,
  });
  authDisabledHeartbeat.start();

  // 0.8.0 Phase 1 step 11 + rc.50: defensive uncaughtException +
  // unhandledRejection handlers. The new pm wraps every Query
  // iteration in try/catch so SDK throws never leak — but if a
  // callback ever does throw async (canUseTool body, onResult
  // handler, etc.) the rejection could escape. Node's default is
  // process exit; we log + persist + survive so other chats keep
  // running.
  //
  // rc.50 hardening (after the PID-6335 orphan-storm incident):
  //   1. Both handlers wrap their loggers in try/catch — pre-rc.50,
  //      a bare console.error inside the uncaughtException handler
  //      threw EIO when stdout was wired to a destroyed pty. That
  //      re-fired the same handler infinitely, hijacking the event
  //      loop and preventing the SIGHUP shutdown drain from running.
  //   2. Storm circuit breaker: same message firing >100× in 5s →
  //      panic exit(2). Lets launchd restart cleanly instead of
  //      letting the process zombie at ~12k EIO/sec writing to DB.
  // Lives in lib/process-guard.js.
  processGuard.installSafetyHandlers({
    logger: console,
    logEvent: (kind, detail) => { try { db.logEvent(kind, detail); } catch {} },
    botName: BOT_NAME,
  });

  const cap = config.maxWarmProcesses || DEFAULT_MAX_WARM_PROCS;

  // 0.9.0: single pm. SDK ProcessManager is the only impl after the
  // CLI pm + dual-pm router were deleted (see lib/pm-router.js
  // header comment for the migration history).
  // 0.9.0 commit 19: SDK lifecycle callbacks live in lib/sdk/callbacks.js;
  // factory threads the runtime context in via DI. onRespawn dropped
  // earlier — SDK pm applies /model + /effort live so there's no
  // drain event to hook.
  //
  // Wire-order: sdkCallbacks destructures `bot` at call time and
  // its onCompactBoundary closure captures that local binding. Must
  // run AFTER `bot = createBot(...)` below — see "Order encoded
  // below" further down. The pmOpts construction is split: cap+db
  // here, ...sdkCallbacks merged in once bot is alive. v4-rc.2 had
  // this in the wrong order — post-compact reply crashed with
  // "Cannot read properties of null (reading 'api')".
  const pmOpts = {
    cap,
    db,
    logger: console,
  };

  // 0.9.0 wiring order matters here. The factories destructure
  // their `pm` / `bot` deps by value at call time; the closures
  // they return then reference those CAPTURED references at every
  // future call. So `pm` and `bot` must be assigned BEFORE the
  // factory that consumes them runs — late-rebinding the
  // module-level `let pm` doesn't propagate into the factory's
  // captured local. v3 architecture review caught this as a
  // production-blocking bug after commit 29.
  //
  // Order encoded below:
  //   1. bot = createBot(token)              — needed by approvals + abort
  //   2. createApprovals(...)                — provides makeCanUseTool
  //   3. createBuildSdkOptions(...)          — uses makeCanUseTool
  //   4. pm = new ProcessManagerSdk(...)     — uses buildSdkOptions
  //   5. handler factories that need pm/bot  — see them as live refs

  bot = createBot(config.bot.token);

  // 0.13 D3: session-scoped feedback for cycles with NO pending turn
  // (ScheduleWakeup, fireUserMessage self-checks, injected messages picked up
  // as their own cycle) — typing for the cycle's duration + a 🤔 anchored to
  // the picked-up message when the input ledger names one.
  const sessionFeedback = createSessionFeedback({
    bot, tg, getChatIdFromKey, getThreadIdFromKey, botName: BOT_NAME,
    logEvent, logger: console,
  });

  const sdkCallbacks = createSdkCallbacks({
    db, dbWrite, config, bot, botName: BOT_NAME, tg, logEvent, sessionFeedback,
    deliveryBarrier,
    classifyToolName, announce, shouldAnnounce, contextHintShown,
    extractAssistantText, getChatIdFromKey, getThreadIdFromKey,
    // F#23: enable parse/sanitize/sticker/react on the autonomous-wakeup path.
    // Pre-fix the handler did raw tg(sendMessage) and `[sticker:NAME]`,
    // `[react:EMOJI]`, `No response requested.` all leaked as literal text.
    parseResponse, sanitizeAssistantReply, chunkMarkdownText, deliverReplies,
    processAndDeliverAgentText,
    // 0.15: wipe agent-flagged secrets ([redact:<secret>]) from the stored
    // inbound on the autonomous-wakeup path too.
    redactInbound,
    // 0.12 interactive questions: 'question-asked' (claude called the ask tool)
    // → render the Telegram keyboard. Late-bound; questionHandlers is assigned below.
    renderQuestion: (payload) => questionHandlers?.renderAsk(payload),
    // The API-error notice for a cycle with no pending turn stays quiet during
    // shutdown and right after the user's /stop.
    getIsShuttingDown: () => isShuttingDown,
    isSessionRecentlyAborted,
    logger: console,
  });
  sdkCallbacks.onAbnormalTermination = (_sessionKey, evidence) => {
    if (abnormalProviderTermination !== null) return;
    abnormalProviderTermination = Object.freeze({
      backend: evidence?.backend ?? null,
      event: evidence?.event ?? null,
      exitCode: evidence?.exitCode ?? null,
    });
    logEvent('abnormal-provider-termination', {
      bot: BOT_NAME,
      ...abnormalProviderTermination,
    });
  };
  // 0.10.0: sdkCallbacks (the polygram-side lifecycle handlers — status
  // reactor, stream chunk → bubble edit, etc.) move from the underlying
  // SDK pm to the generic ProcessManager. The SDK pm gets legacyCallbacks
  // (a bridge that re-emits events on per-Process EventEmitters); the
  // generic pm subscribes to those EventEmitters and forwards to
  // sdkCallbacks. Same code path; one extra hop for the abstraction.

  ({
    makeCanUseTool,
    handleApprovalCallback,
    resolveApprovalWaiter,
    startApprovalSweeper,
    cancelAllWaiters,
  } = createApprovals({
    config, db, bot, botName: BOT_NAME, tg, logEvent,
    approvals, getChatIdFromKey, logger: console,
  }));

  // 0.12 interactive questions: store + handlers + timeout sweep. answerQuestion
  // is late-bound to pm (a tap can land minutes later, pm is live by then).
  const questionStore = createQuestionStore(db.raw);
  questionHandlers = createQuestionHandlers({
    questions: questionStore, tg, bot, botName: BOT_NAME, logEvent,
    answerQuestion: (sk, tc, result) => pm.answerQuestion(sk, tc, result),
    // A question's photo may come only from where reply(files) uploads from:
    // the session's staging dir and its cwd (the live process's, else the
    // configured topic or chat cwd).
    photoRoots: ({ sessionKey, chatId, threadId }) => {
      const chatCfg = config.chats[chatId] || {};
      const topicCfg = getTopicConfig(chatCfg, threadId == null ? null : String(threadId));
      return buildAllowedRoots({
        sessionKey,
        sessionCwd: pm.get(sessionKey)?.sessionCwd || topicCfg.cwd || chatCfg.cwd || null,
      });
    },
    logger: console,
  });
  // A question whose answer was held in memory cannot be completed by this
  // process: the exact value went with the one that died. Cancel those rows
  // here — before replay, redelivery, provider recovery, polling or any other
  // path can act on them — so none is ever answered from a marker.
  // A failure here is fatal on purpose. Rows this could not cancel would meet
  // replay and inbound traffic with an answer no live process can complete, so
  // startup stops instead of admitting messages behind an open fence.
  try {
    await questionHandlers.reconcileMarkedQuestionsAtBoot(questionStore.listOpen(BOT_NAME));
  } catch (e) {
    console.error(`[${BOT_NAME}] question boot reconciliation failed; refusing to admit traffic: ${e.message}`);
    throw e;
  }

  // Resolve expired questions with {timedout} so claude never hangs on an ignored ask.
  setInterval(() => {
    try {
      for (const row of questionStore.sweepTimedOut()) {
        questionHandlers.expireQuestion(row).catch((e) => console.error(`[${BOT_NAME}] question expire: ${e.message}`));
      }
    } catch (e) { console.error(`[${BOT_NAME}] question sweep: ${e.message}`); }
  }, 30_000).unref?.();

  // 0.13 /rewind: detect + operator/ownership gate + turn-end defer + confirm (P1), backed by
  // the copy-only transcript-fork executor (P2/P3: fork → repoint the session → kill → delete
  // orphaned bot messages). channels/cli only; the fork mechanism was proven in P0.6.
  // See docs/0.13-rewind-design.md.
  const executeRewind = createRewindExecutor({
    db, pm, tg, bot, botName: BOT_NAME, logEvent, logger: console,
    retireQuestionSession: (sessionKey) => questionHandlers?.retireSession(sessionKey),
  });
  rewindHandler = createRewindHandler({
    pm, tg, bot, botName: BOT_NAME, logEvent, logger: console, executeRewind,
  });
  buildSdkOptions = createBuildSdkOptions({
    config,
    displayHint: sessionDisplayHint,
    botName: BOT_NAME,
    childHome: CHILD_HOME,
    makeCanUseTool,
    logEvent,
    logger: console,
  });
  transcribeVoiceAttachments = createTranscribeVoiceAttachments({
    config, db, dbWrite, tg, logEvent,
    transcribeVoice, isVoiceAttachment,
    botName: BOT_NAME, logger: console,
  });
  {
    const voiceCfg = config.bot?.voice || config.voice;
    if (voiceCfg?.enabled) {
      const provider = voiceCfg.provider || 'openai';
      const model = provider === 'openai' ? `/${voiceCfg.openai?.model || OPENAI_DEFAULT_MODEL}` : '';
      console.log(`[polygram] voice: ${provider}${model} enabled`);
    }
    // Voice-note replies need a TTS provider (voice.reply.provider naming a
    // registered one) and a per-chat voiceReplies opt-in. Without a provider
    // the feature is off and text replies are unaffected.
    const replyCfg = voiceCfg?.reply || null;
    const ttsProvider = resolveTtsProvider(replyCfg);
    voiceReplies = createVoiceReplies({
      getConfig: () => config,
      synthesize: ttsProvider
        ? (text, { dir }) => synthesizeSpeech(text, { provider: ttsProvider, config: replyCfg, dir })
        : null,
      tg,
      sendChatAction: (b, chatId, threadId) => b.api.sendChatAction(
        chatId, 'record_voice', threadId != null ? { message_thread_id: Number(threadId) } : {},
      ),
      logEvent,
      logger: console,
      botName: BOT_NAME,
    });
    if (ttsProvider) {
      console.log(`[polygram] voice replies: ${ttsProvider.name} available (per-chat voiceReplies opt-in)`);
    } else if (replyCfg || hasVoiceRepliesOptIn(config)) {
      const why = replyCfg?.provider
        ? `TTS provider "${String(replyCfg.provider).slice(0, 40)}" is not available`
        : 'no TTS provider configured (voice.reply.provider)';
      console.log(`[polygram] voice replies: disabled, ${why}`);
    }
  }
  downloadAttachments = createDownloadAttachments({
    config, db, dbWrite, inboxDir: INBOX_DIR, logger: console,
  });
  // 0.10.0: one ProcessManager, holds Process instances (SdkProcess
  // today; TmuxProcess too in Phase 2). Factory mints the right
  // subclass per-chat based on config.chats[X].pm. Lifecycle events
  // (init / close / stream-chunk / result / tool-use / etc.) emit
  // from each Process; the pm forwards to sdkCallbacks.
  // tmux backend runner — one per daemon, shared across all TmuxProcess
  // instances. Construction is cheap (no system call until first
  // spawn/send). Only used if any chat in config has pm:'tmux'.
  const tmuxRunner = createTmuxRunner({
    logger: console,
    sessionPrefix: 'polygram',
    requireExistingServer,
    socketName: tmuxSocketName,
  });
  const claudeTmuxRunner = createClaudeTmuxRunner(tmuxRunner);
  // Verify the pinned claude CLI binary is present. The tmux
  // backend spawns this exact binary by absolute path (see
  // lib/claude-bin.js + TmuxProcess.start) — it never resolves
  // `claude` through $PATH, so the CLI auto-updater can't drift
  // it. This boot check is informational: it tells the operator
  // up-front which binary the tmux backend will use, and warns
  // (non-fatal — SDK-backed chats don't need it) if it's missing.
  // A missing binary still hard-fails per-chat at TmuxProcess.start.
  // 0.11.0: binCheck reused for channels backend wiring below.
  let pinnedClaudeBin = null;
  {
    // 0.17: vendor a polygram-owned copy of the pinned binary so claude's
    // auto-pruner (keeps only ~3 newest, deletes the rest) can't take cli chats
    // down. Spawns from ~/.local/share/polygram/claude-bin/<version>, immune to
    // pruning. Self-heals on boot (copy from the system install, else install).
    // orchestra's claude-bin defaults its vendor dir to ~/.local/share/orchestra;
    // point it at polygram's EXISTING vendored dir so boot reuses the pinned binary
    // that's already there (no 223 MB re-vendor / `claude install` network call).
    if (!process.env.ORCHESTRA_CLAUDE_VENDOR_DIR) {
      process.env.ORCHESTRA_CLAUDE_VENDOR_DIR = require('node:path').join(require('node:os').homedir(), '.local', 'share', 'polygram', 'claude-bin');
    }
    const { CLAUDE_CLI_PINNED_VERSION, ensureVendoredClaudeBin } = require('@shumkov/orchestra').claudeBin;
    const binCheck = ensureVendoredClaudeBin(CLAUDE_CLI_PINNED_VERSION, { logger: console });
    if (binCheck.ok) {
      console.log(
        `[polygram] CliProcess pinned to claude CLI v${CLAUDE_CLI_PINNED_VERSION}: ${binCheck.path}`
        + `${binCheck.vendored ? ' (vendored)' : ''}`,
      );
      pinnedClaudeBin = binCheck.path;
      // CliProcess checks `claude --help` before passing newer flags; the
      // probe is synchronous and takes up to a few seconds, so run it here
      // while boot already blocks instead of on the first chat's spawn.
      const { supportsClaudeFlag } = require('@shumkov/orchestra').claudeBin;
      supportsClaudeFlag(pinnedClaudeBin, '--system-prompt-snapshot', { logger: console });
    } else {
      console.warn(`[polygram] WARNING: ${binCheck.reason}`);
    }
  }
  // The reply-tool text-delivery chain. Two independent decisions about the
  // same reply, in the order that makes them independent:
  //
  //   1. The live preview. Only it knows whether a bubble is already on screen
  //      holding this answer, so it gets first refusal — when it consumes, the
  //      reply IS that bubble (the streamer's own toRichPayload renders rich
  //      there, so consuming loses nothing).
  //   2. Rich delivery. Everything the preview did not consume — an interim
  //      status, a late reply, a body too long for one bubble, a chat with no
  //      preview at all — flows here, and then to the chunked path.
  //
  // Neither feature may switch the other off, which a single strategy slot
  // could not express.
  // Built before the chain rather than inline in it, because the interactive
  // turn path reuses this exact instance for its non-streamed replies. See
  // the makeRichDeliverText declaration for why it must be one instance.
  // Injected rather than imported by the dispatcher: rich-media.js requires
  // the dispatcher module, so the reverse direction would be a require cycle.
  makeRichDeliverText = createRichDeliveryFactory({
    bot,
    sendRich: (args) => richSendMessage(args),
    isRichTextEnabled: (chatId, threadId) => resolveRichTextEnabled(config, chatId, threadId),
    getRichKnownUnsupported: () => richSendKnownUnsupported,
    // No config knob: the automatic flatten-and-retry below IS the control,
    // and it needs no operator to notice anything. A knob would add a state
    // where styling is off while the server accepts it, which nothing in
    // the system can detect or correct.
    isInlineStylingEnabled: () => !richInlineStylingUnsupported,
    onStylingRejected: () => richStylingLatch?.recordStylingRejection(),
    onStylingAccepted: () => richStylingLatch?.recordHealthyOutcome(),
    redactError: redactBotToken,
    // Media for one reply. The envelope itself (no URL media, the `files:`
    // fan-out ceiling, the shared stat) lives in rich-media.js so it is
    // pinned by behavior rather than by this literal — nothing executes
    // this file. `allowedRoots` arrives per call from the dispatcher, which
    // computed it once and validates `files:` against that very array, so a
    // path the reply tool may upload is exactly a path image syntax may
    // upload. The interactive path passes none, so it renders text-only.
    makeMediaWiring: makeReplyMediaWiring({
      config,
      fileIdCache: richMediaFileIdCache,
      logEvent,
      botName: BOT_NAME,
    }),
  });
  const makeDeliverText = composeDeliverTextFactories([
    createDeliverTextFactory({
      registry: streamerRegistry,
      logEvent,
      persistBubbleText,
      logger: console,
      botName: BOT_NAME,
      // A consumed reply is finalized by the streamer, which resolves media
      // against the interactive path's roots and ceilings rather than this
      // call's. Rather than let the same reply obey different rules depending
      // on whether a preview happened to be live, media renders only where
      // the reply tool's own gates apply — here it degrades to its caption,
      // exactly as it does on any other path that cannot upload it.
      projectConsumedText: (text, { chatId, threadId }) => (
        resolveRichTextEnabled(config, chatId, threadId) ? stripMediaMarkdown(text) : text
      ),
    }),
    makeRichDeliverText,
  ]);

  // The edit tool's counterpart to the reply chain above. An agent that posts
  // a checklist through `reply` gets a rich bubble; without this it could
  // never tick an item off, because every edit re-sent that bubble as flat
  // text. Same renderer, same per-chat gate, same capability latch — the EDIT
  // verb's latch, which is the one richEditMessageText itself consults.
  const richEditStrategy = createRichEditStrategy({
    editRich: ({ chatId, threadId, messageId, blocks, sourceText }) => richEditMessageText({
      bot, chatId, threadId, messageId, blocks, sourceText,
      // A tool edit is a finished bubble, not a streaming tick.
      phase: 'final',
      // No mediaContext on purpose: this path renders media-stripped text, so
      // there is nothing to preflight, evict or rescue. Media in an edit
      // degrades to caption text, exactly as on every other path that cannot
      // upload it.
    }),
    isRichTextEnabled: (chatId, threadId) => resolveRichTextEnabled(config, chatId, threadId),
    getRichKnownUnsupported: () => richKnownUnsupported,
    isInlineStylingEnabled: () => !richInlineStylingUnsupported,
    redactError: redactBotToken,
    logger: console,
  });

  // 0.11.0: channels backend wiring. Used when a chat opts in via
  // `pm: 'channels'` config. Falls back to SDK gracefully if the pinned
  // claude binary isn't present (see factory.js — channelsClaudeBin
  // missing triggers a loud warn + SDK fallback).
  const channelsToolDispatcher = createChannelsToolDispatcher({
    bot,
    send: tg,
    chunkText: chunkMarkdownText,
    deliverReplies: deliverRepliesTracked,
    makeDeliverText,
    // Review F#1: required so [sticker:NAME] / [react:EMOJI] / canned-string
    // (`No response requested.`) protections fire on channels replies too.
    parseResponse,
    sanitizeAssistantReply,
    // 0.15: wipe agent-flagged secrets ([redact:<secret>]) from the stored
    // inbound on the CLI-channels reply path (handleMessage short-circuits at
    // `alreadyDelivered` before its own redact block, so it must fire here).
    redactInbound,
    redactError: redactBotToken,
    // Chat-level text hygiene for the chunked path. Deliberately independent
    // of the rich strategy below: a rich-enabled chat must never render a
    // local path, including when that strategy cannot be built or fails.
    // A reply that is nothing BUT unrenderable media degrades to a line
    // saying so rather than to silence.
    projectFallbackText: (text, { chatId, threadId }) => {
      if (!resolveRichTextEnabled(config, chatId, threadId)) return text;
      const stripped = stripMediaMarkdown(text);
      if (stripped.trim()) return stripped;
      logEvent('deliver-media-only-degraded', { chat_id: chatId, thread_id: threadId, bot: BOT_NAME });
      return MEDIA_ONLY_FALLBACK_TEXT;
    },
    richEdit: richEditStrategy,
    // An edit rewrites the bubble; nothing revisited its row, so the
    // transcript kept whatever the original send captured — a checklist would
    // be stored unticked forever. Same helper the streamer finalizes with.
    persistEditedText: persistBubbleText,
    // A delivered final reply: for the turn's voice reply to read aloud, and
    // for a live voice call's task whose turn it answers.
    onFinalReplyDelivered: (info) => {
      // Each consumer on its own: one that throws must not starve the other.
      try { voiceReplies?.onFinalReplyDelivered(info); } catch (err) { console.error(`[voice-reply] final-reply record failed: ${err.message}`); }
      // The channels reply tool often names no turn: the session's head turn
      // (its dispatch origin's request id) says which job it answers.
      try { voiceCallService?.onFinalReplyDelivered({ ...info, requestId: headRequestIdOf(pm?.get(info.sessionKey)) }); } catch (err) { console.error(`[voice-call] final-reply record failed: ${err.message}`); }
    },
    logEvent,
    logger: console,
  });
  const channelsClaudeBin = pinnedClaudeBin;
  assertExternalClaudeCliReady(config.bot, { sessionLauncher, pinnedClaudeBin });

  const orchestraProcessFactory = createProcessFactory({
    config,
    spawnFn: buildSdkOptions,
    db,
    logger: console,
    tmuxRunner: claudeTmuxRunner,
    sessionLauncher,
    botName: BOT_NAME,
    // channels backend
    toolDispatcher: channelsToolDispatcher,
    // Which optional bridge tools this dispatcher can honor. Resolved per spawn
    // so `stream` (the live-preview tool + its prompt section) rolls out per
    // chat/topic; off by default.
    toolDispatcherCapabilities: (chatId, threadId) => ({
      stream: resolveStreamPreviewEnabled(config, chatId, threadId),
    }),
    channelsClaudeBin,
    // orchestra identity — polygram's names so behavior is byte-identical to the
    // copied engine. bridge/tmux/hook/attachment prefixes, product/surface prose,
    // the SDK backend (injected), and the default backend all match polygram's.
    sessionPrefix: 'polygram',
    bridgeServerName: 'polygram-bridge',
    appDataDir: require('node:path').join(require('node:os').homedir(), '.polygram'),
    attachmentBase: require('node:path').join(require('node:os').tmpdir(), 'polygram-attachments'),
    productName: 'polygram',
    surfaceName: 'Telegram',
    pmDefault: 'sdk',
    // The CLI append-system-prompt's FIRST block — origin hard-required this into every
    // CliProcess. Without it, cli chats lose the Telegram table/markdown display rules.
    // A resolver (not a static string) so each cli-backed chat gets its own richText
    // state — orchestra's factory calls this per spawn with the spawning chat/topic.
    // inlineMedia: the reply tool renders media blocks, so the syntax the hint
    // teaches is syntax this backend delivers. The guidance is per-path for
    // exactly that reason — it is the throttle on how much media agents
    // author, and it may only be on where delivery can honor it.
    //
    // Enabling it with the code, rather than staging it behind a separate
    // switch, is deliberate: the RELEASE is the throttle. Media ships only
    // after the text-only rich path has soaked in production, so a chat that
    // turns richText on gets code and guidance in the same instant by design.
    //
    // The hint also describes media in a chat whose send capability has since
    // latched off, where replies degrade to plain text and captions. Accepted:
    // the latch is process-lifetime and rare, and the alternative — rebuilding
    // the system prompt on a capability change — would respawn live sessions.
    displayHint: sessionDisplayHint,
    autoCompactWindow: (chatId, threadId) =>
      resolveClaudeSessionTuning(config, { chatId, threadId }).autoCompactWindow,
    promptCacheTtl: (chatId, threadId) =>
      resolveClaudeSessionTuning(config, { chatId, threadId }).promptCacheTtl,
    // Backend-default outbound cap fallback (per-spawn buildSpawnContext override
    // normally supersedes this; kept so any context-less spawn still gets the backend
    // default rather than orchestra's neutral 100MB).
    maxOutboundFileBytes: resolveFileCaps({ localApi: !!config.bot?.apiRoot }).outBytes,
    codexClientFactory: codexRuntimeController?.clientFactory,
    codexCheckpointSink: codexRuntimeController?.checkpointSink,
    codexExpectedStaticProfile: codexRuntimeController?.resolveReceipt,
    codexHostIdentity: codexManagerOptions.codexHostIdentity,
    codexBootSessionIdentity: codexManagerOptions.codexBootSessionIdentity,
  });
  const processFactory = (sessionKey, spawnContext) => {
    const proc = orchestraProcessFactory(sessionKey, spawnContext);
    if (proc?.runtime === 'codex') {
      codexRuntimeController.registerProcess(proc, {
        expectedProviderGenerationId:
          spawnContext.expectedProviderGenerationId ?? null,
      });
    } else if (proc?.runtime === 'agy') {
      proc.on('agy-permission-denied', (info) => {
        logEvent('agy-permission-request-denied', {
          session_key: sessionKey,
          chat_id: spawnContext.chatId ? String(spawnContext.chatId) : null,
          thread_id: spawnContext.threadId ?? null,
          request_id: info?.id ?? null,
          tool_call_id: info?.toolCallId ?? null,
          outcome: info?.outcome ?? 'cancelled',
        });
      });
    }
    return proc;
  };
  // Route in-process approval prompts through the SAME canUseTool plumbing
  // that SDK chats use:
  //   - SdkProcess: SDK callbacks fire 'approval-required' via its own
  //                 canUseTool wiring (Anthropic SDK feature).
  //   - CliProcess (0.12): two paths emit this shape:
  //                 1. Channels bridge perm_req (experimental channel
  //                    permission API). Currently doesn't fire for
  //                    regular MCP tool calls (rc.9 finding).
  //                 2. Hook Notification on chats with non-bypass
  //                    permissionMode (0.12 Phase 4.5). respond() pipes
  //                    the verdict back via tmux send-keys "1"/"3"+Enter.
  // makeCanUseTool handles admin card, chat_tool_decisions persistence,
  // and timeout race — all reused from SDK.
  // 0.13 D2: 'input-dropped' → redeliver once via the D4 tail. Stable wrapper:
  // pm spread-copies the callbacks object at construction, and the redeliver
  // tail is wired later in main() — the wrapper late-binds it.
  sdkCallbacks.onInputDropped = (sessionKey, payload) => dropRedeliverer?.(sessionKey, payload);

  // A voice call's task shows the caller what its turn is doing (its
  // progress in call_status), from the same events as the status reactions.
  // The event belongs to the session's head turn; its dispatch origin names
  // the job request it runs, so only a task's own turn counts (CLI and Codex
  // alike). Late-bound: the voice call service is created after pm.
  const noteCallActivity = (sessionKey, activity, entry) => {
    const requestId = headRequestIdOf(entry);
    if (typeof requestId !== 'string' || !requestId.startsWith('voice-call:')) return;
    try { voiceCallService?.noteActivity(sessionKey, { ...activity, requestId }); } catch (err) { console.error(`[voice-call] activity record failed: ${err.message}`); }
  };
  const reactToToolUse = sdkCallbacks.onToolUse;
  sdkCallbacks.onToolUse = (sessionKey, toolName, entry) => {
    noteCallActivity(sessionKey, { tool: toolName }, entry);
    return reactToToolUse(sessionKey, toolName, entry);
  };
  const streamChunk = sdkCallbacks.onStreamChunk;
  sdkCallbacks.onStreamChunk = (sessionKey, partial, entry) => {
    noteCallActivity(sessionKey, { writing: true }, entry);
    return streamChunk(sessionKey, partial, entry);
  };

  sdkCallbacks.onApprovalRequired = async (sessionKey, payload) => {
    const { toolName, toolInput, id, respond } = payload || {};
    if (typeof respond !== 'function') return;
    try {
      const canUseTool = makeCanUseTool(sessionKey);
      // 0.12 Phase 4: normalizeTuiToolInput was a TmuxProcess-specific
      // adapter that converted pane-scraped tool-input STRINGS into
      // structured objects. CliProcess + SdkProcess both deliver
      // structured tool_input directly (from channels permission_request
      // notification or SDK canUseTool callback) — no normalization
      // needed. Pass toolInput through as-is.
      const decision = await canUseTool(toolName, toolInput, { toolUseID: id });
      const verdict = decision?.behavior === 'allow' ? 'allow' : 'deny';
      await respond(verdict, decision?.message);
    } catch (err) {
      console.error(`[approval-required] ${sessionKey} ${toolName} → ${err.message}`);
      // Fail-closed: deny with the error as feedback.
      try { await respond('deny', `approval-flow error: ${err.message}`); }
      catch { /* swallow */ }
    }
  };

  pm = new ProcessManager({
    processFactory,
    db,
    logger: console,
    callbacks: sdkCallbacks,
    budget: cap,
    maxCodexSessions: Number.isSafeInteger(config.codex?.maxSessions) && config.codex.maxSessions >= 1
      ? config.codex.maxSessions
      : 4,
    maxAgySessions: Number.isSafeInteger(config.agy?.maxSessions) && config.agy.maxSessions >= 1
      ? config.agy.maxSessions
      : 4,
    ...codexManagerOptions,
  });
  // formatConfigInfoText MUST be wired BEFORE createHandleConfigCallback
  // — the latter destructures formatConfigInfoText from its deps at
  // call time and captures the value (closure-by-value). v4 reviewer
  // caught this as the same class as the v3 BLOCKER.
  formatConfigInfoText = createFormatConfigInfoText({
    resolveRuntimeView: resolveSessionRuntimeView,
  });
  handleConfigCallback = createHandleConfigCallback({
    config, db, dbWrite, pm, intentLock, getSessionKey,
    formatConfigInfoText, buildConfigKeyboard, saveConfig,
    resolveRuntimeView: resolveSessionRuntimeView,
    prepareRuntimeSelection: async ({
      sessionKey,
      chatId,
      threadId,
      runtime,
    }) => {
      if (runtime === 'agy') {
        if (!agyRuntimeController) {
          const error = new Error('AGY runtime preflight is unavailable');
          error.code = 'AGY_RUNTIME_UNAVAILABLE';
          throw error;
        }
        const candidateView = await agyRuntimeController.resolveCandidateRuntimeView({
          sessionKey,
          chatId,
          threadId,
        });
        // Validate approval posture, root separation, and role prompt before
        // persisting the runtime switch to config.json.
        const chatConfig = config.chats[String(chatId)];
        await buildAgySpawnContext({
          sessionKey,
          chatId: String(chatId),
          threadId: threadId || null,
          config,
          chatConfig,
          db,
          pm,
          runtimeController: agyRuntimeController,
          getSessionLabel,
          logEvent,
          mutateSessionOnDrift: false,
          runtimeOverride: 'agy',
          defaultsPermissionMode: config.defaults?.permissionMode ?? null,
          childHome: typeof process !== 'undefined' ? (process.env?.HOME || null) : null,
          daemonSecretRoots: [
            ...(typeof DATA_DIR === 'string' ? [DATA_DIR] : []),
            ...(typeof ipcRuntimeDir === 'string' ? [ipcRuntimeDir] : []),
            ...(typeof CONFIG_PATH === 'string' ? [path.dirname(CONFIG_PATH)] : []),
            ...(Array.isArray(config.agy?.daemonSecretRoots) ? config.agy.daemonSecretRoots : []),
          ],
          displayHint: typeof sessionDisplayHint === 'function'
            ? sessionDisplayHint(chatId, threadId || null)
            : null,
        });
        return candidateView;
      }
      if (runtime !== 'codex' || !codexRuntimeController) {
        const error = new Error('Codex runtime preflight is unavailable');
        error.code = 'CODEX_RUNTIME_UNAVAILABLE';
        throw error;
      }
      return codexRuntimeController.resolveCandidateRuntimeView({
        sessionKey,
        chatId,
        threadId,
      });
    },
    discardRuntimeSelection: (sessionKey) => (
      codexRuntimeController?.discardCandidateRuntime(sessionKey) ?? false
    ),
    buildSpawnContext,
    getChatMember: (chatId, userId) => bot.api.getChatMember(chatId, userId),
    onManualRuntimeSwitch: (sessionKey) => {
      if (typeof sessionKey === 'string' && sessionKey.length > 0 && typeof db?.upsertSessionFallbackState === 'function') {
        dbWrite(() => db.upsertSessionFallbackState({
          session_key: sessionKey,
          notified_mode: 'primary',
          active_fallback_provider: null,
          updated_ts: Date.now(),
        }), 'reset fallback notified_mode on manual switch');
      }
    },
    botName: BOT_NAME, logger: console,
  });
  handleCodexReconciliationCallback = createHandleCodexReconciliationCallback({
    config, db, intentLock, getSessionKey, logger: console,
  });
  handleAbortIfRequested = createHandleAbort({
    pm, bot, tg, logEvent, isAbortRequest,
    markSessionAborted, clearAutosteeredReactions, getSessionKey,
    retireQuestionSession: (sessionKey) => questionHandlers?.retireSession(sessionKey),
    // A stop in a session the mailbox delivers to holds admission until the
    // stop finishes, so the next queued message cannot start mid-stop. The
    // operator's stop in a configured destination that is not a role pauses
    // it durably instead; the pause takes the same lock, so it never also holds.
    holdAutomationAdmission: (sessionKey, { msg, chatId, threadId } = {}) => (mailboxService?.receivesMail(sessionKey)
      && !(externalJobService && stopPausesAutomation({ config, getSessionKey, isRole: !!mailboxService.roleForSession(sessionKey), msg, chatId, threadId }))
      ? intentLock.acquire(sessionKey) : null),
    pauseAutomation: ({ msg, chatId, threadId, sessionKey }) => {
      if (externalJobService && stopPausesAutomation({ config, getSessionKey, isRole: !!mailboxService?.roleForSession(sessionKey), msg, chatId, threadId })) {
        return pauseAutomationSession({ service: externalJobService, intentLock, sessionKey, paused: true });
      }
    },
    botName: BOT_NAME, logger: console,
  });
  autosteer = createAutosteerHandlers({
    config, pm, autosteeredRefs, logEvent,
  });
  maybeInjectEditCorrection = createEditCorrectionInjector({
    pm, db, getSessionKey, config, logEvent, logger: console,
  });
  recordInbound = createRecordInbound({
    db, dbWrite, config, botName: BOT_NAME, extractAttachments,
  });
  handleSendOverIpc = createHandleSendOverIpc({
    config, bot, tg, botName: BOT_NAME, sendRich: (args) => richSendMessage(args),
    // editMessageMedia/Caption and deleteMessage may touch only a message the
    // same IPC sender sent; each deletion is recorded in the events table.
    getMessage: (chatId, msgId) => db.getMessage(chatId, msgId),
    logEvent,
  });
  ({
    dispatchHandleMessage,
    dispatchExternalEvent,
    attemptAutoResume,
    errorReplyText,
    queueWarnThreshold,
    inFlightHandlers,
    getActiveHandlerCount,
    getActiveHandlerTargets,
    awaitSettlement: awaitHandlerSettlement,
    trackTask: trackHandlerTask,
  } = createDispatcher({
    config, db, dbWrite, tg, botName: BOT_NAME, logEvent,
    handleMessage, sendToProcess,
    awaitSessionRecovery: (sessionKey, receipt) => (
      cleanReplaySessionCoordinator.wait(sessionKey, receipt)
    ),
    recoverCodex: (input) => {
      if (typeof recoverCodexRequest !== 'function') {
        const error = new Error('Exact Codex recovery path is unavailable');
        error.code = 'CODEX_RECOVERY_UNAVAILABLE';
        throw error;
      }
      return recoverCodexRequest(input);
    },
    classifyError, isAutoResumable,
    abortGrace, autoResumeTracker,
    chunkMarkdownText, deliverReplies,
    chunkBudget: TG_CHUNK_BUDGET,
    getIsShuttingDown: () => isShuttingDown,
    getOomObservation: () => cgroupOomObserver.sample(),
    authDisabledGate,
    fallbackController,
    hasCodexController: () => Boolean(codexRuntimeController),
    isAgyAvailable: () => isAgyControllerAvailable(),
    logger: console,
  }));
  const resolveExternalTarget = createExternalJobTargetResolver({
    config, getSessionKey,
    resolveBackend: ({ chatId, threadId }) => resolvePromptBackend({ config, chatId, threadId }),
  });
  const externalRuntime = createExternalJobRuntime({
    getMailbox: () => mailboxService,
    config, pm, intentLock, getSessionKey,
    resolveBackend: ({ chatId, threadId }) => {
      const eff = resolveEffectiveRuntime({ chatId, threadId });
      if (
        eff.isFallback
        && eff.effective.backend !== 'cli'
        && eff.effective.backend !== 'codex'
        && eff.effective.backend !== 'agy'
      ) {
        return eff.configured.backend;
      }
      return eff.effective.backend;
    },
    isPaused: (sessionKey) => externalJobService.isPaused(sessionKey),
    isShuttingDown: () => isShuttingDown,
    needsAuth: (backend) => needsNativeClaudeAuth(config.bot, backend),
    checkAuth: checkClaudeAuthHealth,
    awaitSessionRecovery: (sessionKey) => cleanReplaySessionCoordinator.wait(sessionKey, null),
    // A Codex job turn has no Telegram reply to finalize, so the runtime
    // settles its ledger attempt directly once the turn resolves.
    settleResult: (sessionKey, result, disposition) => {
      if (!codexRuntimeController) {
        throw Object.assign(new Error('A Codex result cannot be settled without its runtime controller'), { code: 'CODEX_DELIVERY_CONTROLLER_MISSING' });
      }
      return codexRuntimeController.settleTelegramDelivery(sessionKey, result, { disposition });
    },
    onProviderSuccess: ({ sessionKey, provider }) => {
      fallbackController?.noteProviderSuccess(provider);
      if (typeof db?.upsertSessionFallbackState === 'function') {
        const ts = Date.now();
        dbWrite(() => db.upsertSessionFallbackState({
          session_key: sessionKey,
          last_completed_provider: provider,
          ...(provider === 'codex'
            ? { last_codex_turn_ts: ts }
            : provider === 'agy'
              ? { last_agy_turn_ts: ts }
              : { last_claude_turn_ts: ts }),
          updated_ts: ts,
        }), 'upsert session_fallback_state (external job)');
      }
    },
    onProviderFailure: ({ job, sessionKey, chatId, threadId, provider, error, replaySafe }) => {
      if (!fallbackController) return { shouldRetryOnFallback: false };
      const fbFailure = fallbackController.noteProviderFailure(provider, error);
      if (!fbFailure.triggered) {
        return { shouldRetryOnFallback: false };
      }
      const configured = resolveRuntimeDescriptor({
        config,
        chatId,
        threadId: threadId || null,
        defaultPm: 'sdk',
        logger: console,
      });
      const agyAvail = isAgyControllerAvailable();
      const eff = fallbackController.resolveEffectiveProvider(configured.provider, {
        chatId,
        threadId: threadId || null,
        hasCodexController: Boolean(codexRuntimeController),
        isAgyAvailable: agyAvail,
      });
      if (eff.provider === provider) return { shouldRetryOnFallback: false };
      const targetBackend = eff.provider === 'codex'
        ? 'codex'
        : eff.provider === 'agy'
          ? 'agy'
          : resolveClaudeFallbackBackend();
      if (targetBackend !== 'cli' && targetBackend !== 'codex' && targetBackend !== 'agy') {
        return { shouldRetryOnFallback: false };
      }
      const elig = fallbackController.isFallbackEligible(chatId, threadId || null, {
        targetProvider: eff.provider,
        hasCodexController: Boolean(codexRuntimeController),
        isAgyAvailable: agyAvail,
      });
      if (!elig.eligible) {
        logEvent('provider-fallback-ineligible', {
          chat_id: String(chatId),
          thread_id: threadId || null,
          session_key: sessionKey,
          from_provider: provider,
          to_provider: eff.provider,
          reason: elig.reason || 'ineligible',
        });
        return { shouldRetryOnFallback: false };
      }
      if (replaySafe === true && !job.fallbackReplayed) {
        logEvent('provider-fallback-replay', {
          chat_id: String(chatId),
          session_key: sessionKey,
          from_provider: provider,
          to_provider: eff.provider,
          reason: fbFailure.reason || 'provider_error',
          replay_safe: true,
        });
        return { shouldRetryOnFallback: true };
      }
      logEvent('provider-fallback-replay-skipped-side-effects', {
        chat_id: String(chatId),
        session_key: sessionKey,
        from_provider: provider,
        to_provider: eff.provider,
        reason: fbFailure.reason || 'provider_error',
        replay_safe: replaySafe === true,
      });
      return { shouldRetryOnFallback: false };
    },
    getOrSpawnForChat, sendToProcess, logEvent, logger: console,
  });
  // Live voice calls (/talk and IPC call_validate, call_submit, call_status,
  // call_end). Built before the external job service because it wraps that
  // service's dispatch to capture its tasks' results. grammy's botInfo
  // throws until getMe has run, so the username reads as unknown until then.
  voiceCallService = createVoiceCallService({
    config, db, getSessionKey,
    resolveBackend: ({ chatId, threadId }) => resolvePromptBackend({ config, chatId, threadId }),
    getBotUsername: () => { try { return bot?.botInfo?.username ?? null; } catch { return null; } },
    getJobs: () => externalJobService,
    tg, bot, botName: BOT_NAME,
    getRole: (sessionKey) => mailboxService?.roleInfo?.(sessionKey) ?? null,
    getRoles: () => mailboxService?.listRoles?.() ?? [],
    hasBackgroundWork: (sessionKey) => pm?.get(sessionKey)?.hasActiveBackgroundWork?.() === true,
    logEvent, logger: console,
  });
  const jobPresence = createJobPresence({
    bot, tg, botName: BOT_NAME, getAllowlist: (chatId) => getReactionAllowlist(bot, chatId), logEvent, logger: console,
  });
  externalJobService = createExternalJobService({
    config, db, botName: BOT_NAME, resolveTarget: resolveExternalTarget,
    dispatch: voiceCallService.observeDispatch(createExternalJobDispatch({
      dispatchExternalEvent: (origin, run) => dispatchExternalEvent(origin, run),
      runtime: externalRuntime,
      getHistory: () => historyService,
      getNotifications: () => notificationService,
      getMailbox: () => mailboxService,
      // While a job's turn runs its chat shows typing, and the card it came
      // from gets the status reactions a human message gets.
      getPresence: () => jobPresence,
      // The job-turn rule is worded for what the target's backend posts.
      getBackend: ({ chatId, threadId }) => resolveEffectiveRuntime({ chatId, threadId }).effective.backend,
      logger: console, logEvent,
    })),
    checkInactive: externalRuntime.checkInactive,
    recoverInactive: externalRuntime.recoverInactive,
    prepareReport,
    // Reports render like a normal non-streamed final reply: the same rich
    // renderer in a rich-enabled chat, text-only (no media roots), else HTML.
    deliverPart: createReportDelivery({
      bot, tg, botName: BOT_NAME, logger: console,
      // The same link-preview opt-out as a normal reply: chat level, then bot.
      linkPreview: (chatId) => (config.chats?.[String(chatId)]?.linkPreview != null
        ? config.chats[String(chatId)].linkPreview
        : config.bot?.linkPreview),
      deliverRich: ({ chatId, threadId, text, meta }) => (makeRichDeliverText
        ? makeRichDeliverText({ chatId, threadId })({ text, meta })
        : { handled: false }),
    }),
  });
  // A notification consumer's tool command does not carry the IPC directory,
  // which a Codex shell needs, so its destinations stay Claude CLI only and a
  // Codex consumer fails loudly at boot instead of failing every tool call.
  notificationService = createNotificationService({
    config, db, botName: BOT_NAME, jobs: externalJobService, bot, tg,
    resolveTarget: createExternalJobTargetResolver({
      config, getSessionKey, backends: ['cli'],
      resolveBackend: ({ chatId, threadId }) => resolvePromptBackend({ config, chatId, threadId }),
    }),
  });
  mailboxService = createMailboxService({
    config, db, botName: BOT_NAME, jobs: externalJobService, resolveTarget: resolveExternalTarget, bot, tg,
    ipcDir: ipcRuntimeDir, sendRich: (args) => richSendMessage(args),
    resolveBackend: ({ chatId, threadId }) => resolvePromptBackend({ config, chatId, threadId }), getSessionKey,
  });
  // A person's assistant may also read the topic of a role its person can
  // reach; the mailbox owns that membership answer.
  historyService = createHistoryService({ config, db, botName: BOT_NAME, ipcDir: ipcRuntimeDir,
    canReadTopic: (sessionKey, place) => mailboxService?.canReadRoleTopic(sessionKey, place) ?? false,
    readsRoleTopics: (sessionKey) => mailboxService?.isAssistant(sessionKey) ?? false });
  // 0.12.0 post-turn edit re-delivery: constructed AFTER dispatchHandleMessage is assigned (above).
  // Claude keeps its same-message fold behavior. Codex defers edits to the
  // exact live generation's idle boundary and then re-dispatches them as
  // provider-pinned turns. The on-edit 👀 acknowledges the deferred action.
  maybePostTurnEdit = createEditRedelivery({
    pm, config, getSessionKey, shouldHandle, dispatchHandleMessage, bot,
    react: (chatId, msgId) => applyReactionToMessages({
      tg, bot, chatId, msgIds: [msgId], emoji: '👀', botName: BOT_NAME,
    }).catch(() => {}),
    logEvent, logger: console,
  });
  // 0.13 D4: the ONE redelivery tail — boot-replay (below) and the P3
  // drop-redeliverer converge on it (once-only + _isReplay + redelivery-tier
  // gate + 👀 ack + dispatch). startup-auto-retry deliberately stays a
  // same-process re-dispatch (its error path must SURFACE the friendly reset
  // reply, which the _isReplay tag would suppress); compact-replay stays a
  // system re-push outside the user-message gate (design §6.7).
  redeliverAsFreshTurn = createRedeliver({
    gateInbound: (...a) => gateInbound(...a),
    dispatchHandleMessage, getSessionKey, config, db, dbWrite,
    react: (chatId, msgId) => applyReactionToMessages({
      tg, bot, chatId, msgIds: [msgId], emoji: '👀', botName: BOT_NAME,
    }).catch(() => {}),
    bot, logEvent, logger: console,
  });
  recoverCodexRequest = async ({
    sessionKey,
    chatId,
    msg,
    bot: recoveryBot,
    providerRecovery,
  }) => {
    if (providerRecovery?.provider !== 'codex') {
      return { ok: false, reason: 'provider recovery is not exact Codex' };
    }
    await handleMessage(
      sessionKey,
      String(chatId),
      {
        ...msg,
        _isReplay: true,
        _requiredProvider: 'codex',
        _codexAutoResume: true,
      },
      recoveryBot,
    );
    return { ok: true };
  };
  dropRedeliverer = createDropRedeliverer({
    db, redeliver: redeliverAsFreshTurn, logEvent, logger: console,
  });
  ({ pollBot, startPollWatchdog, stopPolling, awaitPollSettlement } = createPollLoop({
    db, dbWrite, config, botName: BOT_NAME,
    isWellFormedMessage, getTopicName,
    logger: console,
  }));
  dispatchSlashCommand = createSlashCommands({
    releaseSessionPassive: (key) => mailboxService?.releaseSessionPassive(key),
    config, db, dbWrite, pm, intentLock, pairings, parsePairingTtl,
    contextHintShown, formatContextReply, getClaudeSessionId,
    getOrSpawnForChat, parsePairCodeArgs,
    modelVersionsDesc: MODEL_VERSIONS_DESC, saveConfig,
    resolveRuntimeView: resolveSessionRuntimeView,
    botName: BOT_NAME, logEvent, logger: console,
    retireQuestionSession: (sessionKey) => questionHandlers?.retireSession(sessionKey),
    voiceCalls: voiceCallService,
  });
  console.log('[polygram] using SDK ProcessManager');

  console.log(`polygram (LRU cap=${cap}, SQLite source of truth)`);
  console.log(`Chats: ${Object.entries(config.chats).map(([id, c]) => `${c.name} (${c.model}/${c.effort})`).join(', ')}`);

  // rc.48: validate per-topic config + isolateTopics relationship.
  // Per-topic SdkOptions overrides only take effect when each topic
  // gets its own SDK Query (isolateTopics: true). Without isolation
  // the Query is fixed at first-spawn time; subsequent topic-scoped
  // messages share that Query regardless of topic-level overrides.
  for (const [chatId, chatCfg] of Object.entries(config.chats)) {
    if (!chatCfg.topics || typeof chatCfg.topics !== 'object') continue;
    const overrideTopics = Object.entries(chatCfg.topics)
      .filter(([, t]) => t && typeof t === 'object'
        && Object.keys(t).some((k) => k !== 'name'));
    if (overrideTopics.length === 0) continue;
    if (chatCfg.isolateTopics !== true) {
      const ids = overrideTopics.map(([id]) => id).join(', ');
      console.warn(`[${BOT_NAME}] WARN: chat ${chatId} (${chatCfg.name}) has topic overrides on topic_ids=${ids} but isolateTopics is not true — overrides will be IGNORED. Set isolateTopics: true to make per-topic config take effect.`);
      logEvent('topic-override-without-isolation', {
        chat_id: chatId, name: chatCfg.name, topic_ids: ids,
      });
    }
  }

  // bot was created earlier in main() — see the wiring-order block
  // around the factory creations.

  // Graceful shutdown: stop accepting new inbound, drain in-flight pendings
  // up to SHUTDOWN_DRAIN_MS, then mark anything still unfinished so boot
  // replay picks it up. Prevents "Sorry, I couldn't process that message"
  // from showing on every restart.
  const SHUTDOWN_DRAIN_MS = 30_000;
  const shutdown = async ({
    continuationAuthorized = false,
    trigger = 'signal',
    restartRequestId = null,
    qualificationExpectation,
  } = {}) => {
    if (isShuttingDown) return;
    const shutdownObservation = cgroupOomObserver.sample();
    // Sample in-flight work at SIGNAL time, alongside the OOM observation and
    // before anything below can change it. The drain's own `in_flight` is
    // measured after the wait, and after a lost bridge has already rejected
    // every pending handler — so it reads 0 whether the daemon was busy or
    // idle, and cannot answer "how much work did this restart cost?".
    const inFlightAtSignal = countInFlight(inFlightHandlers);
    isShuttingDown = true;
    notificationService?.stop();
    mailboxService?.stop();
    externalJobService?.stop();
    console.log(`\nShutting down (${trigger})...`);
    // 1. Stop accepting new inbound first so nothing new queues behind the drain.
    stopPolling();
    const awaitIngressSettlement = ({ timeoutMs } = {}) => (
      awaitPollSettlement({ timeoutMs })
    );

    // Resolve open questions before provider settlement. Authorized deploys
    // register the card edit and cancel the row without answering the retiring
    // provider; ordinary stops keep the existing answer-and-await behavior.
    try {
      const openQuestions = questionStore.listOpen?.(BOT_NAME) || [];
      const shutdownNotice = 'Bot is restarting — this question was cancelled. It may be re-asked in a moment.';
      // Each row is disposed on its own: one that throws must not take the
      // rows after it, nor the drop of everything held in memory, with it.
      for (const row of openQuestions) {
        try {
          if (continuationAuthorized) {
            questionHandlers.beginShutdownDisposition(row, { message: shutdownNotice });
          } else {
            // eslint-disable-next-line no-await-in-loop
            await questionHandlers.expireQuestion(row, {
              status: 'cancelled', reason: 'restart', wakeOwed: true, message: shutdownNotice,
            });
          }
        } catch (err) {
          console.error(`[shutdown] question ${row.id} disposition failed: ${err.message}`);
        }
      }
      if (openQuestions.length) {
        logEvent('shutdown-questions-cancelled', { count: openQuestions.length });
      }
    } catch (err) {
      console.error(`[shutdown] question expiry failed: ${err.message}`);
    } finally {
      // Nothing exact survives the process on purpose, whatever any single row
      // did on the way out.
      try { questionHandlers.discardAll(); }
      catch (err) { console.error(`[shutdown] question context drop failed: ${err.message}`); }
    }

    // 1.6 Album siblings still buffered (arrived <flushMs before shutdown,
    //     never dispatched) sit at handler_status NULL — invisible to both
    //     the drain below (not in inFlightHandlers) and recordCleanShutdown
    //     (only re-marks dispatched/processing). Mark them replay-pending so
    //     boot treats them like any interrupted turn: crash → recovered,
    //     deliberate restart → the visible skip notice.
    //
    //     takeAllForShutdown() (not peekAll()) atomically cancels each
    //     group's pending flush timer as it reads it (review: adversarial)
    //     — a live timer firing during the drain below could otherwise
    //     self-flush a group already marked replay-pending here, double-
    //     processing it. Each group is coalesced onto ONE primary row,
    //     mirroring onFlush's own primary-selection + attachment-reassign
    //     logic above (review: correctness) — marking every sibling
    //     individually meant a crash recovered an album as N fragmented
    //     single-photo turns instead of the one multi-photo turn the live
    //     path guarantees.
    try {
      const groups = mediaBuffer?.takeAllForShutdown() || [];
      let markedCount = 0;
      for (const { messages } of groups) {
        if (!messages || messages.length === 0) continue;
        const primary = messages.find((m) => m.text || m.caption) || messages[0];
        const chatId = String(primary.chat.id);
        const siblingMsgIds = messages
          .filter((m) => m.message_id !== primary.message_id)
          .map((m) => m.message_id);
        if (siblingMsgIds.length) {
          const primaryDbId = db.getInboundMessageId({ chat_id: chatId, msg_id: primary.message_id });
          if (primaryDbId) {
            dbWrite(() => db.reassignAttachmentsToMessage({
              chat_id: chatId, msg_ids: siblingMsgIds, target_message_id: primaryDbId,
            }), 'shutdown-media-buffer-reassign');
          }
        }
        dbWrite(() => db.setInboundHandlerStatus({
          chat_id: chatId, msg_id: primary.message_id, status: 'replay-pending',
        }), 'shutdown-media-buffer');
        markedCount += 1;
      }
      if (markedCount) {
        logEvent('shutdown-media-buffer-marked', { count: markedCount });
      }
    } catch (err) {
      console.error(`[shutdown] media-buffer replay-mark failed: ${err.message}`);
    }

    // 2. Drain in-flight handlers. Wait for inFlightHandlers to empty or
    //    SHUTDOWN_DRAIN_MS to elapse. pm handlers resolve naturally when
    //    result events arrive; the dispatcher's .finally decrements.
    let drainElapsed = 0;
    if (!continuationAuthorized) {
      const drainStart = Date.now();
      while (inFlightHandlers.size > 0) {
        if (Date.now() - drainStart >= SHUTDOWN_DRAIN_MS) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      drainElapsed = Date.now() - drainStart;
    }

    // 3. A clean stop closes both output boundaries before persisting any
    //    recovery intent. The ProcessManager receipt is the only authority for
    //    which CLI turn was still active; replay rows alone cannot establish
    //    that fact.
    let pmRetired = false;
    let forceCrashReason = abnormalProviderTermination
      ? 'provider-process-terminated'
      : null;
    let resumeIntents = [];
    if (shutdownObservation?.detected === true) {
      try {
        await settleCrashShutdown({
          pm,
          deliveryBarrier,
          awaitIngressSettlement,
          awaitHandlerSettlement,
          settlementTimeoutMs: SHUTDOWN_DRAIN_MS,
        });
      } catch (err) {
        console.error(`[shutdown] crash settlement failed: ${err.message}`);
      }
      pmRetired = true;
    } else {
      try {
        const retirement = await prepareCleanRetirement({
          pm,
          deliveryBarrier,
          awaitIngressSettlement,
          awaitHandlerSettlement,
          settlementTimeoutMs: SHUTDOWN_DRAIN_MS,
          continuationAuthorized,
          qualificationExpectation,
        });
        if (qualificationExpectation !== undefined) {
          logEvent('clean-restart-qualification-observed', buildQualificationEvent({
            botName: BOT_NAME,
            daemonIdentity,
            restartRequestId,
            expectation: qualificationExpectation,
            observation: retirement.qualification,
          }));
        }
        pmRetired = true;
        const projected = continuationAuthorized ? buildResumeIntents({
          snapshots: retirement.snapshots,
          policyVersion: CLEAN_RESUME_POLICY_VERSION,
          resolveSourceMessageId: ({ sessionKey, sourceMsgId }) => {
            const chatId = getChatIdFromKey(sessionKey);
            const messageId = db.getInboundMessageId({
              chat_id: chatId,
              msg_id: sourceMsgId,
            });
            if (!messageId) return null;
            const row = db.getInboundMessageById(messageId);
            const chatConfig = config.chats[row?.chat_id];
            const rowSessionKey = row && chatConfig
              ? getSessionKey(
                row.chat_id,
                row.thread_id == null ? null : String(row.thread_id),
                chatConfig,
              )
              : null;
            return row?.bot_name === BOT_NAME && rowSessionKey === sessionKey
              ? messageId
              : null;
          },
        }) : { resumeIntents: [], snapshots: retirement.snapshots };
        resumeIntents = projected.resumeIntents.filter((intent) => (
          intent.interruptedProviderTurnId == null
            ? config.bot?.resumeInterruptedCliTurns === true
            : config.bot?.resumeInterruptedCodexTurns === true
        ));
        for (const snapshot of projected.snapshots) {
          logEvent('clean-retirement-snapshot', {
            bot: BOT_NAME,
            session_key: snapshot.sessionKey,
            source_msg_id: snapshot.sourceMsgId ?? null,
            source_message_id: snapshot.sourceMessageId ?? null,
            policy_version: CLEAN_RESUME_POLICY_VERSION,
            eligible: snapshot.eligible === true,
            reason: snapshot.reason ?? null,
          });
        }
      } catch (err) {
        forceCrashReason = err?.code === 'POLL_OFFSET_PERSISTENCE_FAILED'
          ? 'poll-offset-persistence-failed'
          : err?.code === 'POLL_SETTLEMENT_TIMEOUT'
            ? 'poll-settlement-timeout'
            : 'clean-retirement-failed';
        console.error(`[shutdown] clean retirement failed: ${err.message}`);
        pmRetired = true;
      }
    }
    const remaining = countInFlight(inFlightHandlers);

    // 4. Persist only after the old delivery/process boundary is closed and
    //    every dispatcher-owned continuation has settled. Any uncertainty is
    //    recorded crash-like, which clears stale intents and keeps ordinary
    //    original-message replay available.
    if (db) {
      try {
        const res = persistShutdownDisposition({
          db,
          botName: BOT_NAME,
          observation: shutdownObservation,
          resumeIntents,
          continuationAuthorized,
          forceCrashReason,
        });
        if (res.clean) {
          for (const intent of resumeIntents) {
            logEvent('clean-resume-intent-recorded', {
              bot: BOT_NAME,
              session_key: intent.sessionKey,
              source_message_id: intent.sourceMessageId,
              policy_version: intent.policyVersion,
            });
          }
        }
        logEvent('shutdown-drain', lifecycleDetail({
          bot: BOT_NAME,
          in_flight: remaining,
          in_flight_at_signal: inFlightAtSignal,
          replay_marked: res.replayMarked,
          elapsed_ms: drainElapsed,
          clean: res.clean,
          shutdown_reason: res.shutdownReason,
          restart_trigger: trigger,
          continuation_authorized: continuationAuthorized === true,
          resume_intents_recorded: res.intentsRecorded ?? 0,
          restart_request_id: trigger === 'deploy-ipc'
            ? restartRequestId
            : null,
          ...(res.oomKillDelta != null ? { oom_kill_delta: res.oomKillDelta } : {}),
        }, invocationId, daemonIdentity));
        console.log(`[shutdown] ${res.clean ? 'clean' : 'crash-like'} shutdown recorded (${res.shutdownReason}); ${inFlightAtSignal} in-flight at signal, drained ${drainElapsed}ms, ${remaining} still in-flight, ${res.replayMarked} marked replay-pending`);
      } catch (err) {
        console.error(`[shutdown] persistence failed: ${err.message}`);
        try {
          const fallback = db.recordCrashShutdown({ botName: BOT_NAME });
          logEvent('shutdown-persistence-fallback', {
            bot: BOT_NAME,
            replay_marked: fallback.replayMarked,
            error_class: err.name || 'Error',
          });
        } catch (fallbackErr) {
          console.error(
            `[shutdown] could not invalidate clean recovery state: ${fallbackErr.message}`,
          );
        }
      }
    }

    // 5. Remaining shutdown: approvals sweeper, IPC, resolve hook waiters,
    //    kill pm subprocesses, close DB.
    if (approvalSweepTimer) clearInterval(approvalSweepTimer);
    fallbackController?.stop();
    authDisabledHeartbeat?.stop();  // null if we shut down before main() armed it
    if (ipcCloser) ipcCloser.close().catch(() => {});
    try { fs.unlinkSync(ipcServer.secretPathFor(BOT_NAME)); } catch {}
    // Reject every parked canUseTool waiter so the SDK doesn't
    // hang on a dangling approval Promise. v4 review caught this:
    // commit 29 moved the Map into lib/handlers/approvals.js; the
    // old `approvalWaiters` reference here would ReferenceError
    // mid-shutdown and prevent pm/DB cleanup.
    if (cancelAllWaiters) cancelAllWaiters('cancelled', 'polygram shutting down');
    if (pm && !pmRetired) await pm.shutdown().catch(() => {});
    if (db) {
      try {
        db.logEvent('polygram-stop', lifecycleDetail({}, invocationId, daemonIdentity));
        db.raw.close();
      } catch {}
    }
    // rc.50: release our PID file claim so the next boot doesn't try
    // to kill us. releasePidFile is idempotent and only deletes the
    // file when its content matches our PID — a new daemon that
    // already claimed the slot is left alone.
    if (PID_PATH) processGuard.releasePidFile(PID_PATH);
    setTimeout(() => process.exit(0), 100);
  };
  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());
  // rc.28: also catch SIGHUP. The shumabit deploy path runs polygram
  // inside `tmux new-session`; on `launchctl kickstart -k` the
  // shumabit-start launcher does `tmux kill-session -t polygram`
  // FIRST, then `pkill polygram --bot` 1s later. tmux kill-session
  // closes polygram's controlling pty → SIGHUP, not SIGTERM. Without
  // this listener, the shutdown drain never fires; in-flight rows
  // never flip to 'replay-pending'; boot-replay still picks them up
  // via the 'dispatched' status (3-min window), but anything that's
  // been mid-tool-use longer than the replayWindowMs gets silently
  // dropped. Surface symptom: bot stops responding after deploy on
  // long agent runs (the §7.4 incident).
  process.on('SIGHUP', () => shutdown());

  try {
    // Fresh per-boot secret, persisted 0600 for same-UID readers (cron
    // scripts, hook); also exported to spawned Claude processes via env.
    const ipcSecret = ipcServer.writeSecret(BOT_NAME);
    process.env.POLYGRAM_IPC_SECRET = ipcSecret;
    const foregroundCanaryAuthorizer = createForegroundCanaryAuthorizer({
      botName: BOT_NAME,
      daemonIdentity,
      config,
      tokenSecret: ipcSecret,
      getActiveHandlerCount: () => getActiveHandlerCount(),
      getActiveHandlerTargets: () => getActiveHandlerTargets(),
      getForegroundCanaryTarget: (input) => (
        db.getForegroundCanaryTarget(input)
      ),
    });
    const requestDeployRestart = createDeployRestartHandler({
      getIsShuttingDown: () => isShuttingDown,
      getPid: () => process.pid,
      foregroundCanaryAuthorizer,
      persistForegroundCanaryAuthorization: (detail) => (
        db.logEvent('foreground-canary-target-authorized', detail)
      ),
      shutdown,
      logger: console,
    });
    ipcCloser = await ipcServer.start({
      path: ipcServer.socketPathFor(BOT_NAME),
      secret: ipcSecret,
      handlers: createIpcHandlers({
        externalJobs: externalJobService,
        notifications: notificationService,
        mailbox: mailboxService,
        history: historyService,
        voiceCalls: voiceCallService,
        botName: BOT_NAME,
        daemonIdentity,
        getInFlightHandlers: () => inFlightHandlers,
        // A restart also kills work no handler accounts for (a background
        // shell, Claude still working after its turn was resolved), so the
        // busy pre-flight counts those sessions too.
        getBackgroundSessions: () => listWorkingSessions(pm, { inFlightHandlers }),
        handleSendOverIpc: (req) => handleSendOverIpc(req),
        requestForegroundCanaryTarget: (req) => (
          foregroundCanaryAuthorizer.probe(req)
        ),
        inspectCleanRestartQualification: () => (
          pm.inspectCleanRestartQualification(undefined)
        ),
        requestDeployRestart,
      }),
      logger: console,
    });
  } catch (err) {
    console.error(`[ipc] failed to start: ${err.message}`);
  }
  approvalSweepTimer = startApprovalSweeper();

  // Boot replay: re-dispatch any inbound turns that were interrupted by
  // the previous polygram's shutdown or crash. These are rows marked
  // 'dispatched', 'processing', or 'replay-pending' (set by the SIGTERM
  // handler) — all within the last `replayWindowMs` so we don't
  // resurrect ancient work. Dedupe against already-sent outbound
  // replies in case the previous instance DID answer before dying.
  //
  // rc.57: auto-derive replayWindowMs from max(maxTurn) * 1.2 when not
  // explicitly set. Pre-rc.57 the default was 3 min — but chats with
  // long agent tasks (Shumabit@UMI maxTurn=3600 = 60 min) would have
  // their interrupted turns silently dropped because the turn was
  // typically older than 3 min when polygram restarted. Discovery
  // context: msg 151 in Shumabit@UMI thread :24 on 2026-05-05 was
  // sent at 01:55:14, polygram restarted for rc.56 at 02:17 (22 min
  // later). msg 151 was 'replay-pending' but boot-replay's 3-min
  // window discarded it; the agent's 7-hour Xero task was abandoned.
  // Auto-derive: 1.2 × max(chatConfig.maxTurn) across all chats,
  // floored at 3 min (legacy default), capped at 2 hours (sanity).
  const cleanRecoveryTasksBySession = new Map();
  try {
    const chatIds = Object.keys(config.chats);
    if (chatIds.length > 0) {
      const replayWindowMs = resolveReplayWindowMs(config);

      // 0.14: classify by RESTART INTENT. Read-and-clear the clean-shutdown
      // marker and claim continuation intents FIRST. If that transaction
      // cannot commit, boot must stop: proceeding could run ordinary crash
      // replay behind an unclaimed continuation intent.
      const sourceSessionKey = (row) => {
        const chatConfig = config.chats[row?.chat_id];
        if (!row || !chatConfig) return null;
        return getSessionKey(
          row.chat_id,
          row.thread_id == null ? null : String(row.thread_id),
          chatConfig,
        );
      };
      let cleanRecovery;
      try {
        cleanRecovery = await startCleanRestartRecovery({
          db,
          botName: BOT_NAME,
          maxAgeMs: 2 * (replayWindowMs || 3 * 60 * 1000),
          olderThanMs: replayWindowMs || 30 * 60 * 1000,
          supportedPolicyVersions: SUPPORTED_CLEAN_RESUME_POLICY_VERSIONS,
          sessionKeyForSource: sourceSessionKey,
          trackTask: trackHandlerTask,
          onClaim: (kind, claim) => {
            logEvent(
              kind === 'stranded'
                ? 'clean-resume-intent-stranded'
                : 'clean-resume-intent-claimed',
              {
                bot: claim.bot_name,
                session_key: claim.session_key,
                source_message_id: claim.source_message_id,
                policy_version: claim.policy_version,
                reason: claim.reason || undefined,
              },
            );
          },
          executeClaim: (claim, { onReady }) => executeCleanResumeClaim(claim, {
            enabled: claim.interrupted_provider_turn_id == null
              ? config.bot?.resumeInterruptedCliTurns === true
              : config.bot?.resumeInterruptedCodexTurns === true,
            loadSource: (messageId) => db.getInboundMessageById(messageId),
            sessionKeyForSource: sourceSessionKey,
            loadRuntimeSession: (sessionKey, activeClaim) => (
              db.getProviderSession(
                sessionKey,
                activeClaim.interrupted_provider_turn_id == null
                  ? 'claude:channels'
                  : 'codex:app-server',
              )
            ),
            resolveStrictSpawnContext: async ({ claim: activeClaim, runtime }) => {
              try {
                return {
                  ok: true,
                  context: await buildSpawnContext(activeClaim.session_key, {
                    strictResume: {
                      expectedGenerationId: activeClaim.session_generation_id,
                      expectedSessionId: runtime.provider_session_id,
                      ...(activeClaim.interrupted_provider_turn_id == null
                        ? {}
                        : {
                            expectedInterruptedTurnId:
                              activeClaim.interrupted_provider_turn_id,
                            expectedSpawnProfileId:
                              activeClaim.interrupted_spawn_profile_id,
                          }),
                    },
                  }),
                };
              } catch (error) {
                return { ok: false, reason: error.code || 'session-config-drift' };
              }
            },
            strictSpawn: async ({ sessionKey, context }) => {
              const entry = await pm.getOrSpawn(sessionKey, context);
              return {
                process: entry,
                attestation: typeof entry?.getResumeAttestation === 'function'
                  ? entry.getResumeAttestation()
                  : entry?.resumeAttestation,
              };
            },
            discardSpawn: ({ sessionKey, process: rejectedProcess, reason }) => (
              pm.retireExpectedProcess(sessionKey, rejectedProcess, reason)
            ),
            sendContinue: ({
              sessionKey,
              text,
              sourceMsgId,
              expectedProcess,
              onDispatched,
            }) => (
              sendToProcess(sessionKey, text, createCleanResumeTurnContext({
                sourceMsgId,
                threadId: getThreadIdFromKey(sessionKey),
              }), { expectedProcess, onDispatched })
            ),
            deliverResult: async ({ claim: activeClaim, source, text }) => {
              const delivered = await processAndDeliverAgentText({
                text,
                bot,
                tg,
                chatId: source.chat_id,
                threadId: source.thread_id,
                replyToMessageId: source.msg_id,
                source: 'clean-resume-reply',
                meta: {
                  botName: BOT_NAME,
                  sessionKey: activeClaim.session_key,
                  sourceMsgId: source.msg_id,
                },
                parseResponse,
                sanitizeAssistantReply,
                chunkMarkdownText,
                deliverReplies,
                chunkBudget: TG_CHUNK_BUDGET,
                logEvent,
                sessionKey: activeClaim.session_key,
                logger: console,
                redactInbound,
              });
              const failures = (delivered.deliverResult?.failed?.length || 0)
                + delivered.auxiliaryFailures;
              const visible = (delivered.deliverResult?.sent?.length || 0)
                + delivered.stickersSent
                + delivered.reactionsApplied;
              return {
                ok: failures === 0 && visible > 0 && !delivered.emptiedByStrategy,
                ambiguous: failures > 0 || delivered.deliveryAmbiguous,
              };
            },
            settleProviderDelivery: ({
              claim: activeClaim,
              result,
              disposition,
            }) => codexRuntimeController.settleTelegramDelivery(
              activeClaim.session_key,
              result,
              { disposition },
            ),
            sendNotice: async ({ source, text, ambiguous }) => {
              if (!source) throw new Error('clean resume source message is missing');
              await tg(bot, 'sendMessage', {
                chat_id: Number(source.chat_id),
                text,
                ...(source.thread_id
                  ? { message_thread_id: Number(source.thread_id) }
                  : {}),
              }, {
                source: ambiguous
                  ? 'clean-resume-uncertain-notice'
                  : 'clean-resume-notice',
                botName: BOT_NAME,
                sessionKey: sourceSessionKey(source),
                sourceMsgId: source.msg_id,
                plainText: true,
              });
            },
            complete: ({ sourceMessageId, status }) => {
              const completion = db.completeCleanRestartRecovery({
                sourceMessageId,
                status,
              });
              if (completion.changes !== 1) {
                const error = new Error(
                  `clean recovery source ${sourceMessageId} lost terminal ownership`,
                );
                error.code = 'CLEAN_RECOVERY_TERMINAL_CONFLICT';
                throw error;
              }
              return completion;
            },
            logEvent,
            onReady,
          }),
          onTaskError: (error, claim) => {
            logEvent('clean-resume-task-failed', {
              bot: claim.bot_name,
              session_key: claim.session_key,
              source_message_id: claim.source_message_id,
              policy_version: claim.policy_version,
              reason: error.code || 'unexpected-recovery-error',
            });
            console.error(
              `[clean-resume] ${claim.session_key || 'unknown'}: ${error.message}`,
            );
          },
        });
        for (let index = 0; index < cleanRecovery.claims.length; index += 1) {
          const sessionKey = cleanRecovery.claims[index].session_key;
          const task = cleanRecovery.tasks[index];
          const tasks = cleanRecoveryTasksBySession.get(sessionKey) || [];
          tasks.push(task);
          cleanRecoveryTasksBySession.set(sessionKey, tasks);
        }
      } catch (err) {
        const fatal = new Error(
          `clean restart recovery claim failed; automated recovery is fenced: ${err.message}`,
        );
        fatal.code = 'CLEAN_RECOVERY_CLAIM_FAILED';
        throw fatal;
      }
      const cleanShutdown = cleanRecovery.clean;

      const candidates = db.getReplayCandidates({ chatIds, ...(replayWindowMs && { olderThanMs: replayWindowMs }) });

      // Cleanup pass: a candidate with a COMPLETED turn (turn_metrics, not just
      // an ack-bubble — rc.51, the rc.50 msg-12158 lesson) was already answered.
      // Mark it terminal 'replied' and exclude it from the plan (recovered nor
      // announced). Single pass → reuse the result as the dedup predicate.
      const completed = new Set();
      for (const row of candidates) {
        if (db.hasCompletedTurnFor({ chat_id: row.chat_id, msg_id: row.msg_id })) {
          completed.add(`${row.chat_id}/${row.msg_id}`);
          db.setInboundHandlerStatus({ chat_id: row.chat_id, msg_id: row.msg_id, status: 'replied' });
        }
      }
      const hasCompletedTurn = (row) => completed.has(`${row.chat_id}/${row.msg_id}`);

      // Notice eligibility (H5): never announce admin/slash or abort-shaped rows
      // (the crash path's redelivery gate never re-executes them either). An
      // attachment-only message (no text, e.g. a screenshot) IS announceable.
      const announceable = (row) => {
        const t = (row.text || '').trim();
        if (!t) return true;
        if (typeof isAbortRequest === 'function' && isAbortRequest(t)) return false;
        if (ADMIN_CMD_RE.test(t) || PAIR_CLAIM_RE.test(t)) return false;
        return true;
      };

      // Reconstruct a minimal grammy-like Message for the crash-path
      // re-dispatch (the shape dispatchRegularMessage expects; attachments via
      // the media-group shortcut so the normal download path re-fetches).
      const reconstruct = (row) => {
        const msg = {
          chat: { id: Number(row.chat_id), type: row.chat_id.startsWith('-') ? 'supergroup' : 'private' },
          message_id: row.msg_id,
          from: { id: row.user_id, first_name: row.user },
          text: row.text || '',
          date: Math.floor(row.ts / 1000),
          ...(row.thread_id && { message_thread_id: Number(row.thread_id) }),
          ...(row.reply_to_id && { reply_to_message: { message_id: row.reply_to_id } }),
        };
        const attRows = db.getAttachmentsByMessage(row.id);
        if (attRows.length) {
          msg._mergedAttachments = attRows.map((a) => ({
            kind: a.kind, name: a.name, mime_type: a.mime_type,
            size: a.size_bytes, file_id: a.file_id, file_unique_id: a.file_unique_id,
          }));
        }
        return msg;
      };

      const providerRecoveries = new Map();
      const recoveryKey = (row) => `${row.chat_id}\u0000${row.msg_id}`;
      const getProviderRecovery = (row) => {
        const sessionKey = sourceSessionKey(row);
        if (!sessionKey) {
          const missing = {
            provider: 'unknown',
            reason: 'session-configuration-missing',
          };
          providerRecoveries.set(recoveryKey(row), missing);
          return missing;
        }
        const evidence = db.getReplayProviderRecovery({
          sessionKey,
          botName: BOT_NAME,
          telegramChatId: String(row.chat_id),
          telegramMessageId: String(row.msg_id),
        });
        providerRecoveries.set(recoveryKey(row), evidence);
        return evidence;
      };

      const plan = classifyReplay({
        candidates,
        cleanShutdown,
        hasCompletedTurn,
        announceable,
        getProviderRecovery,
      });

      let cleanCodexScheduled = 0;
      let executionPlan = plan;
      if (cleanShutdown && (plan.recoverCodex?.length || 0) > 0) {
        const cleanReplaySchedule = scheduleCleanCodexReplaySessions({
          candidates: plan.recoverCodex,
          getSessionKey: sourceSessionKey,
          getContinuationTasks: (sessionKey) => (
            cleanRecoveryTasksBySession.get(sessionKey) || []
          ),
          coordinator: cleanReplaySessionCoordinator,
          recover: async (row, { receipt: recoveryReceipt }) => {
              const msg = reconstruct(row);
              msg._requiredProvider = 'codex';
              let resolveAdmission;
              const admitted = new Promise((resolve) => {
                resolveAdmission = resolve;
              });
              const redelivery = await redeliverAsFreshTurn({
                chatId: row.chat_id,
                msg,
                source: 'boot-replay-codex-clean',
                preMark: null,
                onGateBlocked: () => db.setInboundHandlerStatus({
                  chat_id: row.chat_id,
                  msg_id: row.msg_id,
                  status: 'replay-skipped',
                }),
                prepareDispatch: async () => {
                  const expectedProcess = await pm.getOrSpawn(
                    sessionKey,
                    await buildSpawnContext(sessionKey),
                  );
                  if (
                    !expectedProcess
                    || expectedProcess.closed
                    || pm.get(sessionKey) !== expectedProcess
                    || (
                      expectedProcess.runtime !== 'codex'
                      && expectedProcess.backend !== 'codex'
                    )
                  ) {
                    const error = new Error(
                      'Clean Codex replay lost its exact process before rearm',
                    );
                    error.code = 'CODEX_CLEAN_REPLAY_PROCESS_CHANGED';
                    throw error;
                  }
                  const replayReceipt = db.prepareCodexCleanReplay({
                    source: {
                      botName: BOT_NAME,
                      telegramChatId: String(row.chat_id),
                      telegramMessageId: String(row.msg_id),
                    },
                    sessionKey,
                    currentGeneration: {
                      generationId: expectedProcess.generationId,
                    },
                    expectedEvidence:
                      providerRecoveries.get(recoveryKey(row)),
                    owner: {
                      stableHostId: expectedProcess.hostIdentity,
                      bootSessionId: expectedProcess.bootSessionIdentity,
                    },
                    ts: Date.now(),
                  });
                  return Object.freeze({
                    recoveryReceipt,
                    cleanReplay: Object.freeze({
                      expectedProcess,
                      reservation: Object.freeze({
                        reservationId: replayReceipt.reservationId,
                        generationId: replayReceipt.generationId,
                      }),
                    }),
                    onDispatched: () => resolveAdmission({
                      status: 'dispatched',
                    }),
                  });
                },
              });
              if (!redelivery.ok) {
                return redelivery.terminal
                  ? { status: 'gate-terminal' }
                  : {
                      status: 'failed',
                      reason: redelivery.reason || 'redelivery-refused',
                    };
              }
              const handlerSettled = Promise.resolve(redelivery.task).then(
                () => ({
                  status: 'failed',
                  reason: 'handler-settled-before-admission',
                }),
                (error) => ({
                  status: 'failed',
                  reason: error?.code || 'handler-failed-before-admission',
                }),
              );
              return Promise.race([admitted, handlerSettled]);
          },
          trackTask: trackHandlerTask,
          onOutcome: ({ sessionKey, outcome }) => {
            logEvent('codex-clean-replay-session', {
              session_key: sessionKey,
              status: outcome.status,
              admitted_count: outcome.admitted,
              terminal_count: outcome.terminal,
              deferred_count: outcome.deferred,
              reason: outcome.reason || undefined,
            });
          },
        });
        cleanCodexScheduled = cleanReplaySchedule.scheduled;
        executionPlan = { ...plan, recoverCodex: [] };
      }

      const result = await executeReplayPlan({
        plan: executionPlan,
        deps: {
          // CRASH path — unchanged: through the unified redelivery tail (D5 gate
          // at tier 'redelivery', 'replay-attempted' one-shot pre-mark, ack).
          recover: async (row) => {
            const chatConfig = config.chats[row.chat_id];
            if (!chatConfig) return { ok: false };
            const backend = resolvePromptBackend({
              config,
              chatId: row.chat_id,
              threadId: row.thread_id == null ? null : String(row.thread_id),
            });
            const selected = backend === 'codex'
              ? 'codex'
              : backend === 'agy'
                ? 'agy'
                : 'claude';
            const recorded = providerRecoveries.get(recoveryKey(row))?.provider || 'claude';
            if (selected !== recorded || selected === 'codex') return { ok: false };
            const msg = reconstruct(row);
            msg._requiredProvider = selected;
            return redeliverAsFreshTurn({
              chatId: row.chat_id, msg,
              source: 'boot-replay', preMark: 'replay-attempted',
            });
          },
          recoverCodex: async (row) => {
            const chatConfig = config.chats[row.chat_id];
            if (!chatConfig) return { ok: false };
            const selected = resolvePromptBackend({
              config,
              chatId: row.chat_id,
              threadId: row.thread_id == null ? null : String(row.thread_id),
            }) === 'codex'
              ? 'codex'
              : 'claude';
            if (selected !== 'codex') {
              logEvent('codex-replay-deferred', {
                chat_id: row.chat_id,
                thread_id: row.thread_id ?? null,
                msg_id: row.msg_id,
                reason: 'runtime-selection-changed',
              });
              return { ok: false };
            }
            const msg = reconstruct(row);
            msg._requiredProvider = 'codex';
            return redeliverAsFreshTurn({
              chatId: row.chat_id,
              msg,
              source: 'boot-replay-codex',
              preMark: 'replay-attempted',
            });
          },
          // CLEAN path — one visibility notice per (chat, thread). plainText so
          // no markdown/HTML parse on a boot send.
          sendNotice: async (g) => {
            const n = g.items.length;
            const text = `↺ Restarted — I didn't auto-resume ${n} message${n > 1 ? 's' : ''} you sent just before. If any still need a reply, send it again.`;
            const res = await tg(bot, 'sendMessage', {
              chat_id: Number(g.chat_id), text,
              ...(g.thread_id ? { message_thread_id: Number(g.thread_id) } : {}),
            }, { source: 'boot-replay-notice', plainText: true });
            return { ok: true, messageId: res?.message_id };
          },
          markSkipped: (row) => db.setInboundHandlerStatus({ chat_id: row.chat_id, msg_id: row.msg_id, status: 'replay-skipped' }),
          logEvent,
        },
      });

      if (candidates.length > 0) {
        console.log(`[replay] ${cleanShutdown ? 'clean restart' : 'crash'} — recovered ${result.recovered}, scheduled ${cleanCodexScheduled}, skipped ${result.skipped}, noticed ${result.noticed}${result.noticeFailed ? `, notice-failed ${result.noticeFailed}` : ''}${result.deferred ? `, deferred ${result.deferred}` : ''}`);
        logEvent('replay-on-boot', {
          bot: BOT_NAME, clean: cleanShutdown,
          recovered_count: result.recovered,
          skipped_count: result.skipped,
          codex_scheduled_count: cleanCodexScheduled,
          noticed_count: result.noticed,
          notice_failed_count: result.noticeFailed,
          deferred_count: result.deferred || 0,
          total: candidates.length,
        });
      }
    }
  } catch (err) {
    if (err.code === 'CLEAN_RECOVERY_CLAIM_FAILED') throw err;
    console.error(`[replay] boot replay failed: ${err.message}`);
  }

  // Handle compact-command events that were never paired with a
  // compact-boundary (a deploy or crash interrupted them before the SDK
  // processed them). Recovery re-pushes the same /compact line into a
  // freshly-spawned (resumed) session, invisibly — the same pattern as
  // boot-replay for inbound messages.
  //
  // Requirements for a silent retry:
  //   1. The command line is recoverable — from the inbound message row the
  //      event points at, or from an older event that still stored it — and
  //      it normalizes to a real /compact command. Otherwise the user gets
  //      the "please retry" message instead.
  //   2. The chat is still configured (config.chats[chat_id] exists).
  //   3. The session has a saved claude_session_id we can resume.
  //
  // Dedupe: if multiple orphans for the same session_key (e.g. user
  // ran /compact twice in quick succession before a deploy), retry
  // only the MOST RECENT — older ones are obsolete.
  //
  // Scan window matches replayWindowMs — anything older than the
  // bot's expected long-turn ceiling is stale.
  try {
    const orphansAll = db.findOrphanedCompactCommands({
      olderThanMs: resolveReplayWindowMs(config) ?? 30 * 60 * 1000,
    });
    // Dedupe per-session_key, keep the most recent (highest ts).
    const orphansLatest = new Map();
    for (const o of orphansAll) {
      orphansLatest.set(o.session_key, o);
    }
    let replayed = 0;
    let surfacedFallback = 0;
    let deferred = 0;
    const recoverCompact = async (o) => {
      const chatCfg = config.chats[o.chat_id];
      if (!chatCfg) return;
      const threadId = o.thread_id ? Number(o.thread_id) : null;
      const savedSessionId = getClaudeSessionId(db, o.session_key);

      // Silent retry path: only when the stored line is provably a compact
      // command AND there is a session_id to resume into. The line comes back
      // from storage, so it is normalized and validated before it is fired at
      // a live session — a mention-suffixed command is accepted in its
      // normalized form, anything else is refused and surfaced instead.
      const replayCommand = normalizeCompactCommand(o.text);
      if (replayCommand && savedSessionId) {
        try {
          const entry = await pm.getOrSpawn(
            o.session_key,
            await buildSpawnContext(o.session_key),
          );
          // 0.10.0 P0.4: route through Process.fireUserMessage so both
          // SDK and tmux backends work. Pre-0.10.0-P0.4 reached into
          // entry.inputController.push directly — broken on tmux.
          if (!entry || typeof entry.fireUserMessage !== 'function') {
            throw new Error('Process.fireUserMessage not available');
          }
          const ok = entry.fireUserMessage(replayCommand);
          if (!ok) {
            throw new Error('fireUserMessage refused (closed or empty content)');
          }
          logEvent('compact-replay', {
            chat_id: o.chat_id,
            thread_id: o.thread_id,
            session_key: o.session_key,
            original_ts: o.ts,
            text_len: replayCommand.length,
            user_id: o.user_id,
          });
          replayed += 1;
          return;
        } catch (err) {
          console.error(`[compact-replay] ${o.session_key}: ${err.message} — falling back to surface`);
          // fall through to surface fallback below
        }
      }

      // Fallback: surface the "please retry" message. Happens when the hint
      // could not be recovered, when the stored line is not a compact
      // command, or when the silent retry failed.
      try {
        await tg(bot, 'sendMessage', {
          chat_id: o.chat_id,
          text: '🗜️ Last `/compact` was interrupted by a polygram restart before it could finish. Run `/compact` again (with the same hint if you had one) to retry.',
          ...(threadId ? { message_thread_id: threadId } : {}),
        }, { source: 'compact-failed-restart', botName: BOT_NAME });
        logEvent('compact-failed-restart', {
          chat_id: o.chat_id,
          thread_id: o.thread_id,
          session_key: o.session_key,
          original_ts: o.ts,
          user_id: o.user_id,
          reason: replayCommand ? 'spawn-failed' : (o.text ? 'not-a-compact-command' : 'no-recoverable-text'),
        });
        surfacedFallback += 1;
      } catch (err) {
        console.error(`[compact-orphan-surface] ${o.session_key}: ${err.message}`);
      }
    };
    for (const o of orphansLatest.values()) {
      const recoveryTasks = cleanRecoveryTasksBySession.get(o.session_key);
      if (recoveryTasks?.length) {
        deferred += 1;
        trackHandlerTask(
          Promise.all(recoveryTasks)
            .then((results) => (
              results.every((result) => result?.status === 'replied')
                ? recoverCompact(o)
                : undefined
            ))
            .catch((err) => {
              console.error(`[compact-replay] ${o.session_key}: deferred recovery failed: ${err.message}`);
            }),
        );
        continue;
      }
      await recoverCompact(o);
    }
    if (replayed + surfacedFallback + deferred > 0) {
      console.log(`[compact-orphan] silent-replayed=${replayed}, surfaced-fallback=${surfacedFallback}, deferred=${deferred}`);
    }
  } catch (err) {
    console.error(`[compact-orphan-handler] failed: ${err.message}`);
  }

  // An ask a restart cut off: the old process was killed, so the agent never
  // got the ask's result and the turn had already ended (the CLI backgrounds a
  // long ask). Wake each such session once with that result, after any clean
  // resume of the same session has settled so the two never race a spawn. A
  // session with no saved Claude conversation is not woken: the spawn would
  // be a blank session that knows nothing of the ask.
  try {
    for (const task of scheduleRestartWakes({
      handlers: questionHandlers,
      spawn: async (sessionKey) => pm.getOrSpawn(sessionKey, await buildSpawnContext(sessionKey)),
      hasSavedSession: (sessionKey) => Boolean(getClaudeSessionId(db, sessionKey)),
      recoveryTasksFor: (sessionKey) => cleanRecoveryTasksBySession.get(sessionKey),
      logger: console,
    })) trackHandlerTask(task);
  } catch (err) {
    console.error(`[question-restart-wake] failed: ${err.message}`);
  }

  externalJobService.start();
  notificationService.start();
  mailboxService.start();
  logEvent('polygram-admission-open', lifecycleDetail({
    bot: BOT_NAME,
  }, invocationId, daemonIdentity));
  console.log(`[${BOT_NAME}] Starting...`);
  // The command menu is a convenience: boot never waits for Telegram here,
  // and a failed sync only logs.
  commandMenu = createCommandMenu({ getApi: () => bot.api, config, label: BOT_NAME, logger: console });
  commandMenu.sync();
  const pollPromise = pollBot(bot).catch(err => {
    console.error(`[${BOT_NAME}] Fatal:`, err.message);
  });

  const watchdogTimer = startPollWatchdog(bot, { logEvent });
  process.once('exit', () => clearInterval(watchdogTimer));

  await pollPromise;
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
