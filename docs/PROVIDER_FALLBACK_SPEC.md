# Provider Fallback & Universal Codex Enablement

Status: Reviewed (multi-agent review folded in)
Date: 2026-12-01
Repos: `@shumkov/orchestra` (base `v0.14.0` → `0.15.0`) + `polygram` (base `v0.65.0` → `0.66.0`)

## Problem

1. **Manual runtime selection is artificially gated by `codexEnabled`.**
   When Claude exhausts account/pool quota (as happened on `shumabit` on 2026-12-01 with `CLAUDE_API_ERROR` / `rate_limit`), operators cannot switch affected chats (such as `UMI production planning` topic `142` / `prices`) to Codex via `/config` because `codexEnabled` defaults to `false` per chat/topic and `codexModel` / `codexEffort` have no deployment-level defaults.
2. **Codex is currently single-session per bot daemon.**
   Both Orchestra (`ProcessManager._codexLease`) and Polygram SQLite (`codex_daemon_lease WHERE singleton = 1`) enforce at most one live Codex generation per daemon. Idle Codex processes are never LRU-evicted (`_evictLRU` skips them). While one chat holds the lease (even idle), every other chat attempting Codex fails with `CODEX_DAEMON_GENERATION_BUSY`. Neither universal Codex selection nor fleet-wide fallback can work until a daemon supports multiple concurrent Codex sessions.
3. **No automatic provider fallback or recovery.**
   When all Claude accounts in CLIProxy exhaust quota or return hard provider errors, every Claude-configured chat fails manually until an operator intervenes. Operators want a daemon-wide fallback state machine that lazily switches chats onto Codex on their next turn (never waking idle chats), automatically replays a zero-side-effect failed turn onto Codex so work is not interrupted, notifies each chat once when it switches, monitors Claude recovery through the local proxy, and lazily switches affected chats back to Claude once healthy.
4. **Codex sessions ignore per-chat role prompts (`agent`) and cross-runtime history.**
   - `lib/codex/spawn-context.js` hardcodes `agent: null`, so Codex drops role personas (`shumabit-builder`, `shumabit-photoroom`, `assistant`, `admin`, `music-curation:music-curator`, `umi-assistant`, etc.) that Claude loads via `lib/agents/loader.js`.
   - `polygram.js` checks `getClaudeSessionId(db, sessionKey)` before preloading `<polygram-history>`, so switching Claude → Codex starts a fresh Codex thread with no conversation history, and switching back Codex → Claude resumes a stale Claude transcript unaware of turns that happened on Codex.

## Goals

1. **Multi-session Codex per daemon (`orchestra` + `polygram`).**
   Lift the daemon-wide `singleton = 1` Codex lease to per-`sessionKey` leases with a configurable concurrency cap (`maxCodexSessions`, default `4` in Polygram, `1` default in Orchestra for backwards compatibility) and deadlock-free verified async idle eviction (`_strictRetire`), preserving durability, containment, and clean-restart qualification invariants.
2. **Codex available everywhere by default when `config.codex` is configured.**
   Remove the need for per-chat `codexEnabled: true` boilerplate while preserving explicit `codexEnabled: false` opt-out, enforcing group-admin/operator authorization on `cfg:runtime:*` switches in non-private chats, and leaving `allowConfigCommands` / command-menu boundaries untouched. Supply deterministic default/mapped `codexModel` and `codexEffort` when not explicitly set.
3. **Role prompts (`developerInstructions`) for Codex.**
   Load the chat/topic `agent` via a hardened `lib/agents/loader.js` and pass its resolved system prompt (plus Codex Telegram display hint) to Codex app-server via native `developerInstructions` on both `thread/start` and `thread/resume`.
4. **Cross-runtime history continuity.**
   Preload recent SQLite chat history on fresh threads for ANY provider namespace, and inject a bounded delta `<polygram-history>` block whenever a session resumes a provider after turns ran on the other provider.
5. **Lazy, daemon-wide provider fallback with seamless same-turn replay and proxy recovery monitoring.**
   - Track provider health (`claude`, `codex`) at daemon scope without mutating persisted per-chat `pm` config.
   - Switch chats **lazily on their next turn** — idle chats are never woken or notified.
   - Auto-replay a failed turn onto the fallback provider **only when zero user-visible/tool side effects are proven** (at most once per message/job).
   - Notify a chat once on switch-to-fallback and once on switch-back-to-primary.
   - Monitor degraded provider recovery via lightweight loopback proxy probe (or single-flight half-open timer when no proxy config is available), with `Retry-After` respect and anti-flapping backoff.
   - Work across foreground Telegram messages, external jobs, and mailbox wake turns.
   - Provide operator-only `/fallback` controls, typed telemetry events, heartbeat visibility, and deduped admin DM alerts.

## Non-Goals

- Changing `allowConfigCommands` or partner-chat bot command-menu visibility.
- Reading CLIProxy's root-owned management secret key (`/opt/umi/cliproxy/config.yaml`) from the unprivileged `shumabit` user.
- Automatic fallback for the ElevenLabs custom-LLM talker (`lib/talk/server.js`) — out of scope for this spec; voice-call *chat tasks* (`lib/voice-call/tasks.js`) benefit automatically via external-jobs fallback.
- Relaxing `assertRootSeparation` in `lib/codex/runtime-profile.js` (chats whose `cwd` overlaps `codex.home` or `daemonSecretRoots`, e.g. `shumorobot` topics with `cwd = ~`, fail Codex eligibility gracefully rather than weakening root separation).
- Replaying a turn that already executed side-effecting tools, sent interim replies, or folded follow-up messages.

---

## Chosen Design

### Phase 1: Multi-Session Codex (`orchestra` + `polygram`)

#### 1.1 Per-session lease table (`migrations/035-codex-session-leases.sql`)

Keep `codex_runtime_identity (singleton = 1)` daemon-wide. Replace `codex_daemon_lease (singleton = 1)` with `codex_session_leases`:

```sql
CREATE TABLE codex_session_leases (
  session_key TEXT PRIMARY KEY,
  generation_id TEXT UNIQUE REFERENCES codex_generations(generation_id) ON DELETE SET NULL,
  stable_host_id TEXT NOT NULL,
  boot_session_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('clear', 'active', 'quarantined')),
  quarantine_reason TEXT,
  acquired_ts INTEGER,
  updated_ts INTEGER NOT NULL,
  released_ts INTEGER
);
```

- **Migration behavior:** Copy any existing `active`/`quarantined` row from `codex_daemon_lease` into `codex_session_leases` using `codex_generations.session_key` for its `generation_id`. If an active/quarantined row has no matching `codex_generations` row, fail migration cleanly rather than dropping an active fence. Drop `codex_daemon_lease`.
- **Invariants:**
  - `PRIMARY KEY (session_key)` guarantees at most one live or quarantined generation per `sessionKey`, preventing two processes from opening the same Codex thread (`codex_rollout::writer_lock`).
  - `UNIQUE (generation_id)` binds each lease row to a single generation.
- **DB call sites updated (`lib/db.js`, `lib/db/codex-*.js`):**
  - `createCodexGeneration` (`lib/db.js:973`): count `codex_session_leases` rows instead of `codex_daemon_lease`.
  - `acquireCodexLease`: accept `session_key` (or derive from `codex_generations` by `generation_id`); check/upsert only `WHERE session_key = ?`.
  - `assertCodexCheckpointOwner`, `recordCodexCheckpoint` (`containment-entered`), `markCodexContainment`, `retireCodexGeneration`, `settleCodexStoppedGeneration`, `rearmCodexCleanReplay`, `prepareCodexCleanReplay` (`lib/db.js:3074`): resolve the lease row by `generation_id = ?` and verify `lease.session_key === generation.session_key`.
  - `getCodexLease(sessionKey)`: returns the row for `sessionKey` (or `null`); reject missing `sessionKey` explicitly so no caller accidentally reads an arbitrary row.
  - `listCodexLeases({ activeOnly = false } = {})`: returns all lease rows (or only `status IN ('active', 'quarantined')`).
  - `settleCodexFailedGeneration` (`lib/db/codex-failed-generation.js:120-130`): when `!generation` with `allow_missing_generation: true`, look up `codex_session_leases WHERE session_key = ?` (or `generation_id = ?`); accept `{ advanceBootIdentity = true }` so boot-batch recovery advances `codex_runtime_identity.last_boot_session_id` **once** after all surviving leases settle (preventing the 1st call from invalidating `last_boot_session_id` for the 2nd call).
  - `reconstructCodexRecovery` (`lib/db/codex-reconciliation.js`): load all rows with `status IN ('active', 'quarantined')`. Validate host/boot/generation/provider integrity across every row (fail closed with `integrity-blocked` if any row is corrupt). If any non-clear rows exist and `!(exclusive_daemon_ownership && supervisor_grace_elapsed)` → return `recovery-blocked` with `leases: [...]`. Otherwise settle every surviving row in one transaction with `{ advanceBootIdentity: false }`, then advance `codex_runtime_identity.last_boot_session_id` once.
  - `lib/db/codex-retention.js`: point `NOT EXISTS` subqueries at `codex_session_leases`.
- **Polygram callers updated:**
  - `lib/handlers/slash-commands.js` (`/new`, `/reset`): check `db.getCodexLease(sessionKey)` instead of daemon-wide lease.
  - `lib/codex/diagnostics.js`: aggregate across `listCodexLeases()` (`ok` when 0 non-clear, `fail` if any quarantined, `warn` with active count when ≥1 active).
  - `lib/codex/runtime-controller.js` (`initialize()`, `resolveCodexStartupRecovery`): accept `hasPersistedOwnership` (preserving compatibility with `persistedLeaseStatus`) and inspect `db.listCodexLeases({ activeOnly: true })` instead of 0-arg `db.getCodexLease()`.
  - `polygram.js`: pass `hasPersistedOwnership: db.listCodexLeases({ activeOnly: true }).length > 0` to `resolveCodexStartupRecovery`.

#### 1.2 Shared `CODEX_HOME` provisioning serialization (`lib/codex/runtime-controller.js`, `lib/codex/runtime-profile.js`)

Verified against pinned `codex-cli 0.167.2`: multiple `codex app-server --strict-config --stdio` processes safely share one workspace `CODEX_HOME` (per-thread `thread-writer-locks/<thread_id>.lock`, WAL SQLite with `busy_timeout`, no daemon socket). To eliminate Polygram's own provisioning races:
- Serialize `runtimeProfileBuilder.prepare(...)` per canonical `codexHome` via an in-memory per-key `AsyncLock` in `lib/codex/runtime-controller.js`.
- Make `ensurePrivateDirectory`, `provisionBaseConfig`, and `inspectInstructionBinding` in `lib/codex/runtime-profile.js` handle `EEXIST` idempotently by re-statting and re-attesting the existing path.

#### 1.3 Orchestra `ProcessManager` multi-session Codex & containment amendment (`@shumkov/orchestra`)

**Security amendment to `docs/plans/2026-07-26-002-codex-native-macos-beta-amendment.md`:**
Original single-lease isolation predated per-generation `app-server-supervisor.mjs` PGID supervision and `managed-group-empty` proof. Each `CodexAppServerClient` now owns an isolated detached supervisor PGID and per-thread writer lock; `setsid`/detached servers remain explicitly unsupported. Quarantine scope is therefore split by fault class rather than weakened:

- **Per-session quarantine (`this._codexLeases.get(sessionKey).quarantined = true`):** in-progress `ContainmentFailed` that settles via `managed-group-empty` on that generation's PGID. Unrelated sessions remain operational.
- **Workspace/`codexHome`-wide block (`this._blockedCodexHomes.add(codexHome)`):** shared-profile integrity faults (`CODEX_OWNED_CONFIG_DRIFT`, `CODEX_OWNED_HOOKS_DRIFT`, `CODEX_INSTRUCTION_BINDING_DRIFT`).
- **Daemon-wide block (`this._codexDaemonBlocked`):** unverified cleanup (`CODEX_PROCESS_CLOSE_TIMEOUT`, `CODEX_PROCESS_CLEANUP_UNVERIFIED`, `CODEX_RETIREMENT_VERIFICATION_FAILED`), binary/launcher mismatch (`CODEX_BINARY_MISMATCH`, `CODEX_SESSION_LAUNCHER_MISMATCH`), DB durability failure (`CODEX_DURABILITY_FAILED`), or boot integrity failure.

**Manager data structures & deadlock-free capacity eviction:**
- Replace `this._codexLease` with `this._codexLeases = new Map()` (`sessionKey → lease`), `this._blockedCodexHomes = new Set()`, `this._codexDaemonBlocked = null`, and `this.maxCodexSessions` (constructor option; default `1` in Orchestra, Polygram passes `config.codex?.maxSessions ?? 4`).
- Sync `_evictLRU()` continues to skip Codex processes (so Codex never bypasses `_strictRetire`).
- **Deadlock-free slot reservation loop (NO lock held across `await`):**
  - `_codexSlotLock` is NEVER held while awaiting `_withInternalLifecycleGate(victimKey, ...)`, preventing AB-BA deadlocks between session A evicting session B and session B entering its own lifecycle gate.
  - Loop up to `this.maxCodexSessions + 1` iterations inside `_spawnFresh` / `_replaceRuntimeLocked`:
    1. Synchronously check under `_codexSlotLock` (no `await` inside):
       - Reject if `!this._codexRecoveryReady` (`CODEX_RECOVERY_NOT_READY`), `this._codexDaemonBlocked`, `this._blockedCodexHomes.has(codexHome)`, or `this._codexLeases.has(sessionKey)` (`CODEX_DAEMON_GENERATION_BUSY`).
       - If `this._codexLeases.size < this.maxCodexSessions`: reserve `this._codexLeases.set(sessionKey, reservation)`, exit lock, and proceed.
       - Otherwise pick the oldest candidate `victimKey` where `proc && proc.state === 'Idle' && !this._strictSwitchBlocked(proc) && !this._lifecycleGates.has(victimKey) && !lease.quarantined`. If none exists, throw `CODEX_DAEMON_GENERATION_BUSY`.
    2. **After exiting `_codexSlotLock`**, retire `victimKey` via `this._withInternalLifecycleGate(victimKey, async () => { /* re-check strictly Idle before calling this._killLocked(victimKey, 'codex-lru-evict') */ })`.
    3. Re-enter loop to re-check capacity and reserve slot.
- `_codexLeaseMatches(proc, generationId)` looks up `this._codexLeases.get(proc?.sessionKey)`.
- `retireForCleanRestart` reads `this._codexLeases.get(sessionKey)` per session so all live Codex sessions retire cleanly in parallel.
- `_classifyModelSettingsTarget(sessionKey)` checks `this._codexLeases.get(sessionKey)`; returns `'unavailable'/'containment'` if daemon-blocked or this session's lease is quarantined; returns `'daemon-busy'` only if `this._codexLeases.size >= this.maxCodexSessions` and no strictly idle slot exists; otherwise `'not-loaded'` / `'loaded'`.
- **`inspectCleanRestartQualification(expectation, { requireFence })`:**
  - When `expectation?.expectedGenerationDigest` is provided: match the exact lease in `this._codexLeases.values()` (returns `'generation-drift'` or `'no-codex-generation'` if absent).
  - When `expectation === undefined`: `0` leases → `'no-codex-generation'`; `1` lease → inspect that lease (identical to current behavior); `>1` leases → return `'multiple-codex-generations'` (added to `OUTCOME_CODES` in `lib/ops/clean-restart-qualification.js`) so the closed qualification schema never hides a busy second Codex generation.

#### 1.4 Zero-side-effect & error-typing metadata (`@shumkov/orchestra`)

- **`CliProcess` (`lib/process/cli-process.js`):**
  - Track per-turn `_hadToolCall` on `pending`: flipped `true` ONLY when `pending.seen === true` and a non-stream `PreToolUse` / `PostToolUse` hook fires (including `ev.toolName === 'Agent'`, which is how Claude signals subagents; excluding `isStreamToolHook`). When `pendingTurns.size > 1`, fail closed by marking all `seen` pendings `_hadToolCall = true` (since hooks carry no `turn_id`).
  - Track `foldedCount` on `pending` (incremented whenever another user message is folded/autosteered into this turn).
  - On **both** `_settleTurnApiError` (`:3687-3696`) AND `_rejectPendingTurnsAuthDisabled` (`:5853-5893`), attach:
    - `err.replyCount = pending.replies.length`
    - `err.hadToolCall = Boolean(pending._hadToolCall)`
    - `err.foldedCount = pending._foldedCount || 0`
    - `err.replaySafe = (pending.replies.length === 0 && !pending._hadToolCall && (pending._foldedCount || 0) === 0)`
- **`SdkProcess` (`lib/process/sdk-process.js`):**
  - On `msg.type === 'result'` error resolution (`:468-488`), attach `replaySafe: !head.firstAssistantSeen`.
  - In `_failAllPendings(err)` (`:907-915`), reject each queued pending with a per-pending error carrying `replaySafe: !p.firstAssistantSeen` (cloning/wrapping `err` when `pendingQueue.length > 1` so one pending's `firstAssistantSeen` never pollutes another's).
  - In `polygram.js:2641-2674`, preserve `result.replaySafe`, `result.providerErrorCode`, and `result.providerErrorMessage` onto the thrown Error.
- **`CodexProcess` + `app-server-client.js` (`@shumkov/orchestra`):**
  - Update `projectNotification` `'error'` (`app-server-client.js:942`) and `projectTurn` (`:1316`) to project bounded structured error fields (`codexErrorInfo` kind/httpStatusCode, bounded `message`, optional `resetsAt`) instead of `{ present: true }`.
  - Track `hadSideEffects` per turn on `CodexProcess` (true once any non-user item, tool/command event, or assistant delta text arrives).
  - Keep `CodexProcess._resolveTurn` resolving on `status === 'failed'` (preserving durable Codex delivery settlement), attaching `{ providerErrorCode, providerErrorMessage, replaySafe: !hadSideEffects }` on `result`.

---

### Phase 2: Universal Codex Selection, Role Prompts & Cross-Runtime History

#### 2.1 Default-on Codex when `config.codex` is configured

- **`resolveBoolOverride(config, key, chatId, threadId = null, defaultValue = false)` (`lib/config-override.js`):**
  - Add optional `defaultValue = false` parameter so callers can cleanly express default-on flags without duplicating precedence logic.
- **`resolveCodexEnabled(config, chatId, threadId)` (`lib/runtime-config.js`):**
  - If `!config?.codex` → return `false` (Claude-only installations stay untouched).
  - Otherwise return `resolveBoolOverride(config, 'codexEnabled', chatId, threadId, true)` (enabled everywhere by default; explicit `codexEnabled: false` still works as opt-out).
- **Actor authorization for manual runtime switching (`lib/handlers/config-callback.js`):**
  - Manual config permissions (`allowConfigCommands` and `lib/telegram/bot-commands.js`) stay unchanged.
  - Because `codexEnabled` now defaults to `true` in `allowConfigCommands: true` bots (including groups like `UMI Group`), `cfg:runtime:*` callbacks in non-private chats (`chat.type !== 'private'`) MUST authorize the actor before preflight/mutation: allow only `isAutomationOperator(config, actor)` OR verified Telegram chat administrators via `bot.api.getChatMember(chatId, actorId)` (`status ∈ {'creator', 'administrator'}`), rejecting bots and `sender_chat`, fail-closed on API error. Private chats keep current single-user behavior.
- **Deterministic pre-preflight Codex model/effort resolution (`lib/runtime-config.js`):**
  - `resolveCodexRuntimeCandidate` runs BEFORE `modelCatalog.preflight()`, so it MUST NOT depend on `modelCatalog`. Precedence:
    1. Explicit `topic.codexModel` → `chat.codexModel` → `bot.codexModel` → `defaults.codexModel` (same for `codexEffort`).
    2. Deterministic mapping from the chat/topic's effective Claude `model` and `effort` via `config.fallback?.claudeToCodexModelMap` (or built-in default map):
       - `opus` → `{ model: 'gpt-5.6-sol', effort: 'high' }`
       - `sonnet` → `{ model: 'gpt-5.6-sol', effort: 'medium' }`
       - `haiku` → `{ model: 'gpt-5.6-luna', effort: 'low' }`
       - Effort clamping: Claude `max` → `xhigh`; explicit Claude effort overrides mapped default when valid (`low|medium|high|xhigh`).
    3. Safe fallback default: `gpt-5.6-sol` / `high`.
  - When preflight runs, `modelCatalog` validates the resolved pair as today. Any chat (like `prices`) immediately shows `[Claude] [Codex]` on `/config` and switches cleanly with zero per-chat `codexModel` / `codexEffort` config.

#### 2.2 Explicit `runtimeOverride` threading (preserving immutable persisted `pm`)

Because automatic fallback NEVER mutates persisted `config.chats[chatId].pm`, an explicit optional `runtimeOverride` (`'cli' | 'sdk' | 'codex' | null`) is threaded cleanly through:
- `resolveEffectiveRuntimeDescriptor({ config, chatId, threadId, defaultPm, fallbackController })` → computes `{ configured, effective, isFallbackActive, fallbackReason }`.
- `resolveRuntimeConfig`, `resolveCodexRuntimeRequest`, `runtimeController.prepareSession`, `buildCodexSpawnContext`, and `resolvePromptBackend` (all call sites in `polygram.js`, including `formatPrompt` at `polygram.js:641` so `<polygram-info>` ALWAYS carries the executing runtime's delivery contract!).
- Orchestra `factory.js` (`createProcessFactory`): when `ctx.runtime === 'claude'` and persisted `pm === 'codex'`, resolve backend via explicit `ctx.backend` or `config.bot?.pm || pmDefault` — NEVER falling through to `'sdk'` by accident!

#### 2.3 Role system prompts (`developerInstructions`) for Codex

Verified directly against pinned `codex-cli 0.167.2` JSON schema: both `ThreadStartParams` and `ThreadResumeParams` natively accept `developerInstructions` (additive developer-tier instructions layered on top of Codex's built-in `baseInstructions` and workspace `AGENTS.md`).

- **Unified size & character cap (`64 * 1024` bytes = `MAX_TEXT_BYTES`):**
  - `app-server-client.js:87, 897` enforces `MAX_TEXT_BYTES = 64 * 1024` on echoed `collaborationMode.settings.developer_instructions`. Keeping request and projection unified at **64 KiB** (~16k tokens) guarantees Codex's echoed `thread/settings/updated` never faults with `CODEX_PROTOCOL_ERROR`.
  - Reject control characters matching `[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]` (preserving `\t`, `\n`, `\r`) in `app-server-client.js` and `factory.js`.
- **Orchestra changes:**
  - `lib/codex/protocol-schema.json`: add `"developerInstructions"` to `optional` params of `thread/start` and `thread/resume`.
  - `lib/codex/app-server-client.js`: validate and forward optional `developerInstructions` in `projectRequestParams` (`:2176-2210`).
  - `lib/process/factory.js:331-339`: validate and forward `ctx.developerInstructions` into `proc.spawnOptions` (NOT in `FORBIDDEN_CODEX_CONTEXT_FIELDS`).
  - `lib/process/codex-process.js:650-656`: include `developerInstructions` in both `thread/start` and `thread/resume` RPC payloads when present.
- **Hardened `lib/agents/loader.js`:**
  - Canonicalize resolved agent and `@`-import paths with `realpathSync`.
  - **Forbid absolute `@`-import paths** and any canonical target outside `[canonicalCwd, canonicalHomeClaudeDir, canonicalPluginInstallRoot]` or inside `daemonSecretRoots` / `codexHome` (preventing secret exfiltration or `/dev/zero` DoS from a workspace-writable `.claude/agents/*.md`).
  - Require regular non-symlink files via `lstatSync` before `readFileSync`, cap recursion depth at `8`, cap cumulative UTF-8 bytes at `64 * 1024`, key `visited` on canonical realpath, and include `homeDir` in `cacheKey`. (Note: `loader.js` caches loaded bundles in memory until `clearCache()` / SIGHUP / restart.)
- **Polygram Codex spawn wiring (`lib/codex/spawn-context.js`, `lib/codex/runtime-controller.js`, `lib/db/sessions.js`):**
  - Resolve `effectiveAgent = topicConfig?.agent || chatConfig?.agent || null` (`topic > chat`, matching `lib/sdk/build-options.js:96`).
  - Load `agentBundle` via `lib/agents/loader.js` with `{ homeDir: childHome, cwd: runtime.cwd, daemonSecretRoots, codexHome, logger }`.
  - Compose `developerInstructions = appendDisplayHint(agentBundle?.systemPrompt || '', buildPolygramDisplayHint(richText, { inlineMedia: false, chatId, threadId }))` (omitting Claude reply-tool-only `inlineMedia` paragraphs).
  - **Fail closed when `effectiveAgent` is configured:** if `loadAgent` fails OR composed `developerInstructions` exceeds `64 * 1024` bytes, log `agent-load-failed` and **refuse Codex spawn / mark `provider-fallback-ineligible`** rather than silently stripping or truncating role boundaries (critical for partner bots like `umi-assistant` running under `polygram-trusted`).
  - Forward `developerInstructions` on BOTH normal spawns (`spawn-context.js:117-128`) AND `strictResume` (`spawn-context.js:54-69`).
  - Persist actual `agent: effectiveAgent` in `lib/codex/runtime-controller.js:1426` (replacing hardcoded `agent: null`).
  - Add `'agent'` to `CODEX_SPAWN_IDENTITY_FIELDS` (`['agent', 'cwd']`) in `lib/db/sessions.js` and fix `lib/db/sessions.js:172-174` to compare `before.agent !== after.agent` (catching agent removal as well as change).

#### 2.4 Cross-runtime history continuity

- **Fix target-provider session check (`polygram.js:604-631`):**
  - Check `db.getProviderSession(sessionKey, sessionNamespaceFor(effectiveRuntime))` instead of `getClaudeSessionId(db, sessionKey)`.
- **Track per-session provider history & notice state (`migrations/036-provider-fallback-state.sql`):**
  ```sql
  CREATE TABLE session_fallback_state (
    session_key TEXT PRIMARY KEY,
    last_completed_provider TEXT CHECK(last_completed_provider IN ('claude', 'codex')),
    last_claude_turn_ts INTEGER,
    last_codex_turn_ts INTEGER,
    notified_mode TEXT NOT NULL DEFAULT 'primary' CHECK(notified_mode IN ('primary', 'fallback')),
    notified_provider TEXT,
    updated_ts INTEGER NOT NULL
  );

  CREATE TABLE provider_health (
    provider TEXT PRIMARY KEY CHECK(provider IN ('claude', 'codex')),
    status TEXT NOT NULL CHECK(status IN ('healthy', 'degraded')),
    reason TEXT,
    degraded_since INTEGER,
    recovered_at INTEGER,
    next_probe_at INTEGER,
    probe_interval_ms INTEGER,
    manual_override TEXT CHECK(manual_override IN ('force_fallback', 'disable_fallback')),
    updated_ts INTEGER NOT NULL
  );

  ALTER TABLE inbound_runtime_selections ADD COLUMN fallback_from_provider TEXT;
  ```
- **Preload rules (`lib/history.js`, `lib/history-preload.js`, `polygram.js`):**
  - Add optional `afterTs` (`Number.isSafeInteger(afterTs) && afterTs >= 0`, SQL `AND ts > ?`) to `history.recent(...)` and `buildHistoryBlock(...)`, preserving existing `allowedChatIds` and `scopeThread: isolateTopics === true` isolation.
  - **Case A — Target provider has NO saved session (fresh thread):** preload last `15` messages within `7d` (now working for Codex too!).
  - **Case B — Target provider RESUMES an existing session, AND `last_completed_provider` is a valid provider `!== effectiveRuntime.provider`:** preload messages with `ts > lastTurnTsForTargetProvider` (capped at `25` messages, `excludeMsgId: msg.message_id`), formatted strictly via `formatRow` (`xmlEscape`) inside `<polygram-history ... handoff_from="${lastCompletedProvider}">...</polygram-history>`.
  - **Case C — Same provider continuing an existing session:** no preload.

---

### Phase 3: Provider Health & Lazy Fallback State Machine

#### 3.1 Configuration (`config.fallback` / `bots.<name>.fallback`)

```json
{
  "fallback": {
    "enabled": true,
    "direction": "claude-to-codex",
    "claudeProxyConfigFile": "/etc/polygram/shumabit-claude-proxy.json",
    "claudeProbeModel": "claude-haiku-4-5",
    "codexProbeModel": "gpt-5.6-luna",
    "probeIntervalMs": 180000,
    "maxProbeIntervalMs": 900000,
    "probeTimeoutMs": 15000,
    "transientFailureThreshold": 2,
    "transientFailureWindowMs": 120000,
    "flapWindowMs": 600000,
    "fallbackOnAuthDisabled": true,
    "claudeToCodexModelMap": {
      "opus": { "model": "gpt-5.6-sol", "effort": "high" },
      "sonnet": { "model": "gpt-5.6-sol", "effort": "medium" },
      "haiku": { "model": "gpt-5.6-luna", "effort": "low" }
    }
  }
}
```

- `enabled`: defaults to `true` when `config.codex` is configured on the bot (`fallback.enabled: false` disables globally; per-chat/topic `fallbackEnabled: false` disables for a specific scope via `resolveBoolOverride(config, 'fallbackEnabled', chatId, threadId, true)`).
- `direction`: `'claude-to-codex'` (v1 default — keeps v1 focused and avoids unexercised Codex→Claude probe complexity), `'codex-to-claude'`, or `'both'` (the state machine and `provider_health` table are provider-keyed so `'both'` works cleanly whenever opted in).
- `claudeProxyConfigFile`: optional absolute path to the existing CLIProxy client config (`{ enabled, base_url, client_key }`). If omitted, recovery uses single-flight half-open probing.

#### 3.2 State Machine (`lib/ops/provider-fallback.js`)

```mermaid
stateDiagram-v2
    [*] --> healthy
    healthy --> degraded: hard exhaustion (1x) or transient (2x/2m) or /fallback force
    degraded --> degraded: probe fails (Retry-After + backoff on flap)
    degraded --> healthy: proxy probe 200 OK or half-open canary succeeds or /fallback auto
```

**Error classification for tripping fallback (`classifyFallbackTrigger(provider, err)`):**
- **Hard exhaustion (trip immediately, threshold = 1):**
  - Claude: `CLAUDE_API_ERROR` with `apiError ∈ {'rate_limit', 'billing_error', 'authentication_failed', 'account_on_hold', 'cloud_credential_error'}`; SDK string-classified `rateLimit`, `billing`, `authExpired`; `AUTH_DISABLED` when `fallbackOnAuthDisabled !== false` (still triggers admin `authDisabledGate` alert!).
  - Codex (when `direction` includes `codex-to-claude`): `CODEX_AUTH_UNAVAILABLE`, `CODEX_RPC_ERROR` with `rpcCode === 429`, or `providerErrorCode ∈ {'UsageLimitExceeded', 'RateLimitExceeded', 'Unauthorized', 'rate_limit', 'rate_limit_exceeded', 'insufficient_quota'}`.
- **Transient outage (trip at `transientFailureThreshold = 2` within `transientFailureWindowMs = 120_000`):**
  - Claude: `CLAUDE_API_ERROR` with `apiError ∈ {'server_error', 'overloaded'}`; SDK `transient5xx`.
  - Codex: `providerErrorCode ∈ {'InternalServerError', 'HttpConnectionFailed', 'ResponseStreamConnectionFailed'}` or 5xx `CODEX_RPC_ERROR`.
- **Never trips fallback:**
  - `invalid_request`, `contextOverflow`, `imageProcess`, `roleOrdering`, `missingToolInput`, `max_output_tokens`, `timeout`, `INTERRUPTED`, `CODEX_DURABILITY_FAILED`, `CODEX_PROTOCOL_ERROR`, `CODEX_THREAD_UNAVAILABLE`, `CODEX_DAEMON_GENERATION_BUSY`, `CODEX_RUNTIME_ROOT_OVERLAP`.
- **Both-degraded guard:** `getEffectiveProvider(configuredProvider)` redirects ONLY if `configuredProvider` is degraded/forced, `direction` permits the transition, AND the target provider is configured and `'healthy'`. If both are degraded, stay on `configuredProvider` (no ping-pong).

#### 3.3 Hardened Proxy Recovery Probing

Runs **only** while a provider is `'degraded'` (and not manually locked via `/fallback force`). Zero background traffic while healthy. All probe calls (timer and `/fallback probe`) coalesce through a **single-flight** promise per provider.

1. **Config & file validation (`claudeProxyConfigFile`):**
   - Open with `O_RDONLY | O_NOFOLLOW`, regular file `<= 4096` bytes, `stat.nlink === 1`, `stat.uid ∈ {0, process.getuid?.()}`, `(stat.mode & 0o022) === 0` (permits VPS `0640` and macOS `0644` while rejecting group/world-writable files), plus non-symlink / non-group-or-world-writable parent directory walk.
   - Enforce loopback HTTP (`127.0.0.1`, `localhost`, `[::1]`) and `CLIENT_KEY_SHAPE`; re-read on each probe so rotation needs no restart.
2. **HTTP request & response safety:**
   - Claude probe: `POST <base_url>/v1/messages`, `redirect: 'manual'`, `AbortSignal.timeout(probeTimeoutMs)`, headers `Authorization: Bearer <client_key>`, `anthropic-version: 2023-06-01`, `content-type: application/json`, body `{ model: claudeProbeModel, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }`.
   - Codex probe (only when `direction` includes `codex-to-claude`): `POST <codex.proxy.baseUrl>/responses`, `redirect: 'manual'`, `Authorization: Bearer <key>`, body `{ model: codexProbeModel, input: 'ping', max_output_tokens: 16 }`.
   - Always `await res.body?.cancel().catch(() => {})` — never buffer unbounded bodies, never log keys, bodies, raw headers, or raw fetch error messages.
   - **Success requires:** `res.status === 200` AND JSON `content-type` (`application/json`). Any `3xx` redirect, non-200, or non-JSON response counts as probe failure.
   - **`Retry-After` parsing (NaN-safe):** reject raw header > 64 bytes; parse non-negative integer seconds (`0..86400` → `deltaMs = s * 1000`) or HTTP-date (`deltaMs = Date.parse(raw) - now`); ignore if `!Number.isFinite(deltaMs)`; compute `delayMs = Math.min(maxProbeIntervalMs, Math.max(currentInterval, Math.max(0, deltaMs)))` and `nextProbeAt = now + delayMs`.
3. **Half-open fallback (when no proxy config is available):**
   - After `currentInterval` elapses in `'degraded'`, allow ONE single-flight canary turn (`halfOpenProbeInFlight = true`) to try the primary provider; concurrent turns stay on fallback while the canary is in flight. Canary success → `'healthy'`; trigger failure → immediately back to `'degraded'` + auto-replay that turn on fallback.
4. **Anti-flapping backoff:**
   - Default `probeIntervalMs = 180_000` (3 min). Re-degrading within `flapWindowMs` (10 min) doubles `currentInterval` (`3m → 6m → 12m`, cap `15m`). Resets to `probeIntervalMs` after staying `'healthy'` for `flapWindowMs`.

#### 3.4 Lazy Per-Session Switching, Eligibility & Chat Notices

- **Eligibility guard (`isFallbackEligible(config, chatId, threadId)`):**
  - Returns `false` (logging `provider-fallback-ineligible`) if:
    - `resolveBoolOverride(config, 'fallbackEnabled', chatId, threadId, true)` is `false`;
    - target is `'codex'` and `!resolveCodexEnabled(config, chatId, threadId)` or `!codexRuntimeController`;
    - target is `'codex'` and effective Claude `permissionMode !== 'bypassPermissions'` or non-empty `config.bot?.approvals?.gatedTools` (refusing silent downgrade of Claude tool approvals into `polygram-trusted` unless `allowApprovalBypassOnFallback: true` is explicitly set);
    - target is `'codex'` and preflight/profile check fails with `CODEX_RUNTIME_ROOT_OVERLAP` or `agent-load-failed` (gracefully degrades back to configured provider instead of crashing).
- **Lazy switch on turn arrival:**
  - Idle sessions are NEVER touched when global fallback activates or recovers.
  - On the next turn (foreground Telegram, external job, or mailbox wake):
    - `buildSpawnContext` builds for `effectiveRuntime` (using mapped model/effort when on fallback, and `developerInstructions` when on Codex).
    - `pm.getOrSpawn` sees runtime identity drift and calls `pm.replaceRuntime` automatically.
    - **External jobs fix (`lib/external-jobs/runtime.js:254-257`):** when an existing live process has `current.backend !== backend`, check `isIdle(current, current.backend)` — if busy, defer; if idle, proceed to `getOrSpawnForChat` so `pm.replaceRuntime` switches it lazily instead of failing the job!
- **One-time chat notices (deduped via `session_fallback_state`):**
  - Transition `notified_mode: 'primary' → 'fallback'`: send ONE concise English notice into the chat/topic:
    `⚡ Claude is temporarily unavailable (rate limit) — switched this chat to Codex (gpt-5.6-sol).`
  - Transition `notified_mode: 'fallback' → 'primary'`: send ONE concise notice on the first turn back:
    `✅ Claude is back — switched this chat back from Codex to Claude.`
  - Chats with zero turns during an outage stay `notified_mode = 'primary'` and receive **zero** wakeups and **zero** notices.
  - Manual `/config` runtime changes reset `notified_mode = 'primary'`.

#### 3.5 Same-Turn Seamless Auto-Replay

- **Durable inbound fence transition (`lib/db.js`):**
  - Add `transitionInboundRuntimeSelectionForFallback({ bot_name, telegram_chat_id, telegram_message_id, from_provider, to_provider, ts })`:
    - Allows at most ONE transition per message (`fallback_from_provider IS NULL`, `provider = from_provider`).
    - When `from_provider === 'codex'`, verifies zero Codex `write-attempted`/`response-observed` attempts or `steer-accepted` reservations exist for that message.
    - Updates `provider = to_provider, fallback_from_provider = from_provider, updated_ts = ts`.
  - Update `getReplayProviderRecovery` (`lib/db.js:2818-2825`) so a `'claude'` selection with `fallback_from_provider = 'codex'` and only `prepared`/`cancelled` Codex evidence is accepted cleanly.
- **Foreground Telegram (`lib/handlers/dispatcher.js` + `polygram.js`):**
  - On a fallback-triggering error:
    1. Call `fallbackController.noteProviderFailure(attemptedProvider, err)`.
    2. Check **replay gate** (ALL required):
       - `!msg._fallbackReplayed` (hard max 1 cross-provider replay per message).
       - `!getIsShuttingDown()` and `!abortGrace.isRecent(sessionKey)`.
       - `fallbackController.getEffectiveProvider(configuredProvider) !== attemptedProvider` AND `isFallbackEligible(...)`.
       - **Zero side effects proven:** `err.replaySafe === true` AND `!hasDeliveredReplies` (if a composing/preview bubble was started with no real text, clean/delete it before replay).
    3. If safe:
       - Call `db.transitionInboundRuntimeSelectionForFallback(...)`.
       - Log `provider-fallback-replay` (typed fields only).
       - Do NOT send the Claude rate-limit error copy and do NOT mark inbound `'failed'`.
       - Re-dispatch `{ ...msg, _fallbackReplayed: true }` through `dispatchHandleMessage`.
    4. If NOT replay-safe:
       - Global fallback still trips (so the NEXT turn switches to Codex).
       - Log `provider-fallback-replay-skipped-side-effects`.
       - Reply: `⚠️ Claude hit a rate limit after starting work on this message, so I didn't auto-replay it to avoid duplicate actions. Your next message will automatically continue on Codex.`
- **External jobs & Mailbox (`lib/external-jobs/runtime.js`, `lib/external-jobs/service.js`, `lib/external-jobs/store.js`):**
  - Preserve `sendError.code`, `sendError.apiError`, `sendError.replaySafe` AND check `result.error` + `result.providerErrorCode` + `result.replaySafe` for Codex failed turns.
  - On a fallback-triggering error with `replaySafe === true` and `!job._fallbackReplayed`: trip `fallbackController`, return `{ deferred: true, reason: 'provider-fallback-retry', replaySafe: true }`.
  - Update `external-jobs/service.js:63` + `store.js`: when `result?.deferred && (result.replaySafe === true || !store.work(job.id).turnId)`, clear `turnId` on the work row (marking `fallback_replayed = 1` so max 1 retry per job), call `store.defer(...)`, and immediately `schedule()` a drain tick on the fallback provider.
  - If `!replaySafe`: retain fail-closed `outcome = 'unknown'` so side-effecting jobs are never double-executed.

#### 3.6 Operator Controls & Observability

- **Operator-only `/fallback` command (`lib/handlers/gate-inbound.js`):**
  - Routed at the top of `gate-inbound.js` identically to `/automation` (`gate-inbound.js:109-112`):
    - Reject every `tier !== 'fresh'` (`edit` and `redelivery` → `{ action: 'blocked', stage: 'fallback' }`).
    - Works independently of `config.bot.allowConfigCommands` (so operator can control `umi-assistant` too).
    - Authorized strictly via `isAutomationOperator(config, msg)` (`lib/external-jobs/runtime.js:317-320`: positive safe integer `operatorUserId ?? adminChatId`, `!msg.sender_chat`, `!msg.from?.is_bot`, `Number(msg.from?.id) === operator`). Non-operator `/fallback` messages are refused/consumed at the gate and never reach the LLM.
    - Excluded from `lib/telegram/bot-commands.js`.
  - Subcommands:
    - `/fallback` | `/fallback status`: health of Claude & Codex, manual override, last/next probe times, active fallback sessions.
    - `/fallback force codex` | `/fallback force claude`: manual fallback lock until `/fallback auto`.
    - `/fallback auto` | `/fallback off`: clear manual override and return to automatic health-based routing.
    - `/fallback probe`: run single-flight probe immediately and report result.
- **`/config` card (`lib/handlers/config-ui.js`):**
  - Show `⚡ Active via fallback: Codex (configured: Claude)` when running via fallback.
- **Heartbeat (`lib/ops/heartbeat.js`):**
  - Add `fallbackActive: boolean`, `degradedProviders: string[]`.
- **Telemetry (`lib/db/event-detail-schema.js`):**
  - Register typed-only schemas (tokens, IDs, ints, booleans — never raw prose, URLs, keys, or raw headers) for `provider-fallback-activated`, `provider-fallback-recovered`, `provider-fallback-probe`, `provider-fallback-session-switched`, `provider-fallback-replay`, `provider-fallback-replay-skipped-side-effects`, `provider-fallback-ineligible`.
- **Admin DM alerts:**
  - Target `config.bot?.adminChatId ?? config.bot?.approvals?.adminChatId` (catching send errors gracefully). Send ONE DM when a provider enters `'degraded'` and ONE DM when it recovers.

---

## Failure Modes & Mitigations

| Failure Mode | Mitigation |
|---|---|
| Two chats fallback to Codex concurrently | Per-`sessionKey` leases + deadlock-free `_codexSlotLock` + per-`codexHome` provisioning lock prevent `CODEX_DAEMON_GENERATION_BUSY` and `.polygram-hooks.lock` / `EEXIST` races. |
| 5th chat falls back while 4 Codex sessions are warm | Async verified `_strictRetire` evicts oldest strictly `Idle` Codex session without holding `_codexSlotLock` across `await`. Only throws `CODEX_DAEMON_GENERATION_BUSY` if all 4 are actively mid-turn. |
| Unverified cleanup or shared-config drift in 1 Codex session | Fault-class quarantine: shared config/hooks drift blocks that `codexHome`; unverified cleanup/binary/durability fault blocks daemon-wide; clean `managed-group-empty` stays per-session. |
| Non-admin group member tries `cfg:runtime:codex` | Actor check on `cfg:runtime:*` in non-private chats verifies operator or Telegram chat admin via `getChatMember` (fail-closed). |
| Fallback drops Claude tool approvals or partner agent role | Chats with `permissionMode !== 'bypassPermissions'` or `gatedTools`, or failed/oversized `agent` prompt load, fail closed as `provider-fallback-ineligible`. |
| Workspace agent `.md` uses `@/etc/...` or symlink escape | Hardened `lib/agents/loader.js` forbids absolute `@`-imports and canonical targets outside workspace/home/plugin roots or inside `daemonSecretRoots`/`codexHome`, caps depth ≤ 8 and size ≤ 64 KiB. |
| Both Claude and Codex exhausted simultaneously | Both-degraded guard stays on configured provider without ping-ponging; surfaces error + notifies admin once. |
| Infinite replay loop or duplicate side effects | `_fallbackReplayed: true` (max 1 replay), `transitionInboundRuntimeSelectionForFallback` (max 1 DB transition), strict `replaySafe === true` (0 replies, 0 tool calls, 0 folded messages). |
| Provider flapping or malformed `Retry-After` header | Exponential backoff (`3m → 6m → 12m`, cap `15m`) inside 10m flap window; `Retry-After` capped at 64 bytes and `NaN`-safe relative delay arithmetic; `redirect: 'manual'` + body cancellation. |
| Daemon restarts mid-outage | `provider_health` table persists degraded state across restarts; boot triggers immediate single-flight probe. |

---

## Alternatives Rejected

1. **Mutating `config.json` `pm` on every chat during an outage:** Loses configured primary runtime per chat, risks config write races, and breaks lazy switching.
2. **Requiring CLIProxy `/v8/management/credentials` for recovery:** `/opt/umi/cliproxy/config.yaml` is `root:10002 0640` (not readable by `shumabit`), and CLIProxy does not proactively refresh setup-token / 7-day quota without a live request.
3. **Keeping `singleton = 1` Codex lease and serializing all chats through 1 Codex process:** Head-of-line blocks 28+ chats and concurrent external jobs (`maxConcurrent: 4`).
4. **Injecting role prompts via `AGENTS.md` / `AGENTS.override.md` inside `CODEX_HOME`:** Multiple chats share one workspace `CODEX_HOME` (`shumabit-claude`) with different roles; native per-thread `developerInstructions` is cleaner and supported by `codex-cli 0.167.2`.

---

## Test & Verification Plan

### Orchestra (`@shumkov/orchestra`)
1. **Multi-session Codex:** 2+ concurrent Codex sessions with `maxCodexSessions = 4`; fault-class quarantine (per-session vs `codexHome`-wide vs daemon-wide); deadlock-free async idle eviction at capacity (including concurrent contention test); `CODEX_DAEMON_GENERATION_BUSY` when all slots active; `retireForCleanRestart` with multiple live Codex sessions; `inspectCleanRestartQualification` with digest selector and 0/1/>1 leases without selector.
2. **`developerInstructions`:** schema accepts optional `developerInstructions` on `thread/start` and `thread/resume`; enforces 64 KiB cap and rejects C0/DEL control chars; forwards exact string through `factory.js` → `CodexProcess` → JSON-RPC.
3. **`replaySafe` & structured errors:** `CliProcess` (`_settleTurnApiError` + `_rejectPendingTurnsAuthDisabled`) with `seen` hook gating, `pendingTurns.size > 1` fail-closed, `foldedCount` guard; `SdkProcess` (`result` errors + multi-pending `_failAllPendings`); `CodexProcess` + `app-server-client.js` structured `turn.error` projection and `replaySafe`; `factory.js` `ctx.backend` override when persisted `pm === 'codex'`.

### Polygram (`polygram`)
1. **Migrations `035` & `036` + DB:** migrate active/quarantined `codex_daemon_lease` into `codex_session_leases` (and fail closed on orphaned row); multi-row boot reconciliation advances `last_boot_session_id` once; `/new` in session A while session B holds Codex lease; concurrent `prepareSession` sharing one `CODEX_HOME`; `transitionInboundRuntimeSelectionForFallback` max-1 transition & Codex evidence guard.
2. **Universal Codex, auth & role prompts:** `resolveCodexEnabled` default-on when `config.codex` present / `false` when absent / respects explicit `false`; `cfg:runtime:*` group-admin/operator check rejects non-admin group member; `prices`-style chat shows `[Claude] [Codex]` and resolves deterministic mapped model/effort; hardened `lib/agents/loader.js` rejects absolute/`..`/symlink/secret-root `@`-imports; `buildCodexSpawnContext` passes `developerInstructions` on both normal spawn and `strictResume`, fails closed on broken/oversized agent, persists `agent`, and resets thread on `agent` drift/removal.
3. **Cross-runtime history:** Claude → Codex preloads recent chat history even when `sessions.claude_session_id` exists; Codex → Claude injects XML-escaped delta `<polygram-history>` respecting `isolateTopics` and `allowedChatIds`.
4. **Fallback state machine, proxy probe & replay (TDD red → green):**
   - Claude `rate_limit` (`replaySafe: true`) trips fallback, posts ONE notice, transitions inbound selection, replays on Codex, delivers answer without error copy, passes Codex `<polygram-info>` contract.
   - Claude `rate_limit` (`replaySafe: false`) trips fallback, skips replay, notifies user next message uses Codex.
   - Lazy switch on 2nd chat + zero wakeup/notice on 3rd idle chat.
   - Proxy probe (`redirect: 'manual'`, `Retry-After` valid + `NaN` + oversized, `429` → stays degraded, `200` JSON → recovers, anti-flap backoff, single-flight coalescing, file ownership/mode checks).
   - Recovery switches active fallback chats back lazily with ONE notice; idle and manually-Codex chats get zero notices.
   - Both-degraded guard, approval-posture ineligibility, `CODEX_RUNTIME_ROOT_OVERLAP` graceful skip.
   - External job hitting `CLAUDE_API_ERROR (rate_limit, replaySafe: true)` clears `turnId`, defers, and retries onto Codex (switching warm idle Claude process cleanly instead of failing/wedging).
   - `/fallback status | force codex | auto | probe` operator-only gating on `tier === 'fresh'` only, independent of `allowConfigCommands`.

---

## Rollout & Production Notes

1. **Release order:** `@shumkov/orchestra` `0.15.0` → `polygram` `0.66.0` (consuming exact `@shumkov/orchestra@0.15.0`).
2. **VPS production config (`/home/shumabit/polygram/config.json`):**
   - Both `shumabit` (`/home/shumabit/shumabit-claude`) and `umi-assistant` (`/home/shumabit/shumabit-partners`) have clean non-overlapping `cwd`s and readable `/etc/polygram/<bot>-claude-proxy.json` files (`root:shumabit 0640`).
   - Add `fallback.claudeProxyConfigFile` per bot and optional `codex.maxSessions: 4`.
3. **Mac `shumorobot` caveat (`~/.polygram/config.json`):**
   - `Music` (`~/Music/curator`) and `Orchestra` (`~/Projects/shumkov/polygram.codex-support-estimate`) have clean `cwd`s and work on Codex immediately.
   - `General`, `Admin`, and `3528` currently use `cwd: "/Users/ivanshumkov"`, which overlaps `codex.home` (`~/.codex-polygram`) and `daemonSecretRoots` (`~/.polygram`, `~/.claude`, `~/.codex`). Until their `cwd` is moved to a dedicated workspace directory (e.g. `~/shumorobot-workspace`), Codex fallback gracefully skips them (`provider-fallback-ineligible`) rather than weakening root separation.
