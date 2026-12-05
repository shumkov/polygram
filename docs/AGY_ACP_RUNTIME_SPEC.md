# Antigravity (`agy`) Subscription Runtime & 3-Way Provider Fallback Spec

Status: Reviewed (3-agent security, architecture, and fallback/DB reviews folded in)
Date: 2026-12-03
Repos: `@shumkov/orchestra` (base `v0.16.1` → `0.17.0`) + `polygram` (base `v0.74.1` → `0.75.0`)
Verified CLI snapshot: `agy 1.5.20` (macOS arm64; ACP protocol version 1)

---

## 1. Problem & Goal

Polygram currently supports two agent provider families:
- **Claude** (`sdk` API backend and `cli` tmux/Channels subscription backend), and
- **Codex** (`codex` native `codex app-server` backend via CLIProxy).

We want to add **Google Antigravity (`agy`)** as a first-class, subscription-backed third runtime (`pm: "agy"`) across `@shumkov/orchestra` and `polygram`, supporting:
1. **Strict subscription billing (no API key or Vertex PAYGO):** uses the user's cached Google OAuth subscription (`oauth-personal`: Google AI Pro / Ultra, or `oauth-business` subscription), never silently falling back to pay-per-token `GEMINI_API_KEY` or Vertex ADC billing.
2. **Both deployment targets:** local macOS (`shumorobot`, Apple Keychain) and headless Linux VPS (`shumabit` / `umi-assistant`, D-Bus Secret Service keyring + `agy acp --login`).
3. **Full interactive parity for trusted chats:** live streaming, session resume (`agy:acp` namespace), dynamic model & thinking-level (`/config`, `/model`, `/effort`) selection with live switching (including Orchestrator models with no thinking-level picker), role system prompts (`agent`), cross-runtime `<polygram-history>`, non-destructive `/stop`, `/context`, `/compact`, external jobs, mailbox, and voice-call task execution.
4. **3-way automatic provider fallback (`/fallback`):** generalize the existing binary `Claude ↔ Codex` fallback state machine and DB schema to support `Claude / Codex / AGY` with configurable priority order, lazy per-chat switching, zero-side-effect same-turn replay, and recovery probing.
5. **Hard trusted-chat permission gate (v1):** `agy` runs with `--dangerously-skip-permissions` and is unconditionally restricted to `bypassPermissions` scopes with empty `bot.approvals.gatedTools`. Non-bypass chats (including agent frontmatter `permissionMode`), gated-tool bots, and `allowApprovalBypassOnFallback` can **never** unlock `agy`.

---

## 2. Verified Protocol Facts (`agy 1.5.20`)

Observed directly against `/Users/ivanshumkov/.local/bin/agy` (`1.5.20`) with zero LLM generation calls:

- **`agy acp`** speaks **Agent Client Protocol (ACP) v1** newline-delimited JSON-RPC 2.0 over `stdio` (`--stdio` default).
- **`initialize` response advertises:**
  - `protocolVersion: 1`
  - `agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" }`
  - `agentCapabilities.sessionCapabilities`: `resume`, `close`, `load`, `list`, `additionalDirectories`
  - `agentCapabilities.promptCapabilities`: `image: true`, `audio: false`, `embeddedContext: true`
  - `agentCapabilities._meta.antigravity`: `{ tier: true, systemPrompt: { append: true } }`
  - `authMethods`: `oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`
- **`session/new` response returns:**
  - `sessionId` (UUID string)
  - `models.availableModels`: flat list of `(modelId, name)` pairs covering every valid model+thinking-level combination (e.g. `gemini-4-neon-{low,medium,high,xhigh}`, `gemini-4-carbon-{low,medium,high}`, `gemini-4-hydrogen-{low,medium,high,xhigh}`, `gemini-pro-orchestrator-{neon,carbon,argon}`, `claude-opus-5-5-{low,medium,high}`, `claude-sonnet-5-5-{low,medium,high}`)
  - `configOptions`:
    - `id: "model"` (`category: "model"`): canonical base model slugs
    - `id: "thought_level"` (`category: "thought_level"`): model-dependent (`low|medium|high|xhigh` on Neon/Hydrogen; `low|medium|high` on Carbon/Claude; **`null` / omitted on Orchestrator models**)
    - `id: "mode"` (`category: "mode"`): `default | accept-edits | auto | plan`
  - `_meta.antigravity.tier`: e.g. `{ name: "Google AI Ultra", id: "g1-ultra-lite-tier", upgradeUri: "..." }`
- **Isolated `--gemini-dir` verified with strict minimal env:**
  - Running `/Users/ivanshumkov/.local/bin/agy acp --gemini-dir=<dedicated_dir> --app-data-dir=polygram-agy --dangerously-skip-permissions --disable-telemetry` with minimal env `{ HOME, PATH: '/usr/bin:/bin', USER, TMPDIR, AGY_CLI_DISABLE_AUTO_UPDATE: '1' }` successfully authenticates against Apple Keychain (`Google AI Ultra`, 20 models), creates only `config/` and `polygram-agy/` inside `<dedicated_dir>`, and **does NOT load `~/.gemini/settings.json`** (preventing host GUI MCP servers such as `cua`/`cua-driver`, personal hooks, or personal `modelProvider` overrides from leaking into bot sessions) while still reading workspace `AGENTS.md`, `GEMINI.md`, and `.agents/skills/` from `cwd`.
- **`session/new` & `session/resume` accept:**
  - `cwd` (absolute path), `mcpServers: []`, and `_meta: { antigravity: { systemPrompt: { append: "<instructions>" } } }`.
  - Resuming a nonexistent UUID returns JSON-RPC error `code: -32603`, `message: "Failed to read session <uuid>; retry, or load it with session/load"`.
  - Missing credentials return JSON-RPC error `code: -32000` (`Authentication required`).
- **Live configuration & lifecycle:**
  - `session/set_config_option` switches `model` and `thought_level` live without respawning.
  - `session/update` streams `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `usage_update` (`{ used, size }`), `config_option_update`, and `available_commands_update` (including `compact`).
  - `session/cancel` cancels an active turn; `session/close` closes a session.
- **v1 Steering boundary:**
  - Concurrent `session/prompt` wire settlement (whether the steering RPC blocks until turn end or settles primary early) has not been exercised with a live model call. To avoid `intentLock` deadlocks or split-turn queue corruption, **v1 queues follow-up messages cleanly via `AgyProcess.pendingQueue`** (`injectUserMessage()` returns `false`; `steerTurn()` returns `{ outcome: 'unavailable', reason: 'not-supported-v1' }`). Mid-turn steering can be enabled in a focused follow-up once live wire behavior is verified.

---

## 3. Alternatives Considered & Rejected

| Approach | Why Chosen / Rejected |
|---|---|
| **`agy acp` (JSON-RPC v1 stdio) with isolated `--gemini-dir`** | **CHOSEN.** Official structured protocol; uses cached Google OAuth subscription directly; single long-lived child per session; native `session/resume`, `session/set_config_option`, `session/cancel`, `usage_update`, `/compact`, `systemPrompt.append`, dynamic catalog + tier introspection; isolated `--gemini-dir` prevents `~/.gemini/settings.json` GUI MCP/hook/provider bleed and keeps Telegram sessions out of personal `agy /resume`. |
| `agy acp` sharing `~/.gemini` | **Rejected.** `~/.gemini/settings.json` on operator Macs declares GUI-control MCP servers (`cua`, `cua-driver`) and hooks, and may hold `modelProvider: "gemini"` or `oauth_creds.json`. Sharing it exposes host GUI control to `--dangerously-skip-permissions` chats. |
| `agy -p --input-format stream-json --output-format stream-json` | **Rejected.** No live `set_config_option`, no `systemPrompt.append`, no `session/cancel` RPC, no tier/catalog introspection. |
| Antigravity Python SDK (`google-antigravity`) | **Rejected.** Authenticates via `GEMINI_API_KEY` or Vertex AI/ADC (API billing, not personal Google AI subscription) and introduces a cross-language Python runtime bridge. |
| Interactive `agy` TUI in `tmux` | **Rejected.** Reintroduces fragile TUI scraping/paste/banner coupling. |
| Direct Gemini REST API (`@google/genai`) | **Rejected.** Pay-per-token API billing, cannot use Google AI subscription, and discards Antigravity's built-in tools/skills/harness. |

---

## 4. Architecture & Interface Design

### 4.1 Orchestra Layer (`@shumkov/orchestra` `0.17.0`)

#### 4.1.1 `lib/agy/acp-client.js` — `AgyAcpClient`
A bounded, fail-closed NDJSON JSON-RPC 2.0 client over `agy acp` stdio:

- **Spawn arguments (equals-form flags prevent leading-dash injection):**
  ```text
  <binary> acp --stdio --dangerously-skip-permissions --gemini-dir=<home> --app-data-dir=<appDataDir> [--disable-telemetry]
  ```
- **Closed allowlisted environment (NEVER inherit+strip):**
  - Build child `env` from scratch containing ONLY:
    - `HOME` (validated non-empty string, no NUL/control chars)
    - `PATH` (validated `commandPath` — non-empty colon-separated absolute directory paths, no empty segments, no `.`, no NUL/control chars; defaults to `/usr/bin:/bin` for `--version` probe)
    - `USER`, `LOGNAME`, `TMPDIR`, `LANG`, `TZ`, `TERM` (each optional, validated control-char-free)
    - `LC_*` (validated control-char-free values only)
    - `AGY_CLI_DISABLE_AUTO_UPDATE: '1'` (prevents binary self-update mid-daemon-life)
    - On Linux ONLY:
      - `DBUS_SESSION_BUS_ADDRESS`: forwarded ONLY if matching `/^unix:path=(\/[A-Za-z0-9._\/-]+)$/` (blocks `unixexec:`, `tcp:`, etc.).
      - `XDG_RUNTIME_DIR` and `GNOME_KEYRING_CONTROL`: forwarded ONLY if canonical absolute paths owned by `process.getuid()` with `(mode & 0o077) === 0` (`0700`).
  - Because `env` is a closed allowlist, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GEMINI_BASE_URL`, `AGY_ADC_AUTH`, `AGY_LLM_GATEWAY_*`, `AGY_ACP_ENABLE_GATEWAY_AUTH`, `AGY_CDE_*`, `CLOUDSDK_*`, `GOOGLE_CLOUD_*`, `GOOGLE_APPLICATION_CREDENTIALS`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `NODE_OPTIONS`, `TELEGRAM_BOT_TOKEN`, `POLYGRAM_*`, `ANTHROPIC_API_KEY`, and `OPENAI_API_KEY` can NEVER enter the child environment.
- **Process-group lifecycle & safe teardown:**
  - Spawn with `detached: true` on POSIX so child tools live in their own PGID.
  - Share a single `closePromise` across concurrent `close()`/`kill()` calls.
  - Before awaiting exit, resume/destroy any paused `stdout`/`stderr` streams to prevent pipe-backpressure deadlocks.
  - Guard `process.kill(-pid, ...)` strictly: only signal when `Number.isSafeInteger(pid) && pid >= 2` AND the leader has NOT already exited/been reaped (avoiding PGID reuse races); catch `ESRCH`; SIGTERM → bounded `3s` wait → SIGKILL.
- **Framing & bounds:**
  - Line-delimited JSON-RPC 2.0 on `stdout`. Max single line size `4 MiB` (`maxLineBytes`); oversized line or malformed JSON faults the client (`AGY_PROTOCOL_ERROR`).
  - Outbound JSON-RPC frames also enforce `<= maxLineBytes` (`4 MiB`).
  - `stderr` captured in a bounded `64 KiB` rolling buffer for internal error classification (never written to DB telemetry or user replies).
  - Control RPC timeout `30s` (`initialize`, `session/new`, `session/resume`, `session/set_config_option`, `session/close`).
- **Inbound server-to-client requests (fail-closed, never hang):**
  - Validate JSON-RPC `id` (string or safe integer).
  - If `session/request_permission` arrives despite `--dangerously-skip-permissions`:
    - Pick the first option in `params.options` whose `kind === 'reject_once' || kind === 'reject_always'` and whose `optionId` is a bounded non-empty string (`<= 256` bytes, no control chars); reply `{ outcome: { outcome: 'selected', optionId } }`, else reply `{ outcome: { outcome: 'cancelled' } }`.
    - Emit `'permission-denied'` event (telemetry `agy-permission-request-denied`) as a policy anomaly.
  - Any other server request receives JSON-RPC `-32601` (`Method not found`) immediately.

#### 4.1.2 `lib/agy/preflight.js` — `preflightAgyRuntime` & Validation Helpers
Validates binary, dedicated home, subscription-only settings, and live auth/catalog without running any LLM turn:

1. **Binary attestation (`assertAgyBinary`):**
   - Non-empty absolute path, no NULs/control chars, canonical (`fs.realpathSync(binary) === binary`, no symlinks), regular file (`lstat.isFile()`, `nlink === 1`), owned by `0` (root) or `process.getuid()`, `(mode & 0o022) === 0` (not group/world-writable), `(mode & 0o111) !== 0` (executable).
   - Walk ancestor directories up to `/`: every directory owned by `0` or `process.getuid()` and `(mode & 0o022) === 0` (allowing only root-owned OS compatibility symlinks such as macOS `/var -> private/var`).
   - Run `<binary> --version` with `env: { PATH: '/usr/bin:/bin' }`, `timeout: 10_000`, `maxBuffer: 4096`; verify exit 0 and parse semver version string.
2. **Dedicated home (`home` = `--gemini-dir`) & `appDataDir` validation:**
   - `appDataDir`: must match `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` and MUST NOT equal `'antigravity-cli'`. Default `'polygram-agy'`.
   - `home` (`geminiDir`): required canonical absolute directory path (e.g. `~/.agy-polygram`), mode `0700`, owned by `process.getuid()`, safe ancestor dirs (created `0700` if absent under an already-safe parent, never following symlinks).
   - `commandPath`: validated non-empty colon-separated absolute directory paths (no empty segment, no `.`, no NUL/control chars).
3. **Subscription-only `settings.json` guard (`assertSubscriptionOnlySettings`):**
   - Inspect `<home>/settings.json`, `<home>/<appDataDir>/settings.json`, `<home>/<appDataDir>/cli/settings.json`, and `<cwd>/.gemini/settings.json` (when `cwd` is known).
   - If any file exists and sets a non-subscription `modelProvider` (e.g. `gemini`, `vertex`, `gcp`, `agent-platform`, `gateway`), `enableAdc === true`, non-empty `gcp`, or `selectedType === 'gemini-api-key'`, **fail closed with `AGY_NON_SUBSCRIPTION_AUTH`** (runs in BOTH `preflightAgyRuntime` and `AgyProcess.start()`).
4. **Live ACP handshake (zero LLM calls):**
   - Spawn `AgyAcpClient`, run `initialize` (verify `protocolVersion === 1` and `agentCapabilities.sessionCapabilities?.resume`).
   - Run `session/new` (`cwd`, `mcpServers: []`).
     - `-32000` (`Authentication required`) → throw `AGY_AUTH_REQUIRED` with `replaySafe = true` and platform-specific remediation.
     - Keyring lock / D-Bus error in message or stderr → throw `AGY_KEYRING_UNAVAILABLE` with `replaySafe = true`.
   - **Require subscription tier:** verify `typeof result._meta?.antigravity?.tier?.id === 'string' && result._meta.antigravity.tier.id.trim().length > 0` (and reject non-subscription/PAYGO/API-key indicators) — otherwise throw `AGY_NON_SUBSCRIPTION_AUTH`.
   - Parse model catalog from `result.configOptions` (`id === 'model'`) + `result.models.availableModels`:
     - For each base model `{ value, name }`: match `availableModels` entries where `modelId === value` or `modelId.startsWith(value + '-')`; extract `supportedEfforts` from valid suffixes (`low`, `medium`, `high`, `xhigh`, `max`) in canonical order.
     - Models with no effort suffixes (e.g. `gemini-pro-orchestrator-*`) receive `supportedEfforts: []`, `defaultEffort: null`.
     - Other models receive `defaultEffort` = `'high'` if supported, else `'medium'`, else first supported effort.
   - Run `session/close` and close client cleanly.
5. Return frozen preflight receipt:
   ```js
   Object.freeze({
     runtime: 'agy',
     binary,
     version,
     home,
     appDataDir,
     tier: Object.freeze({ id: tier.id, name: tier.name || tier.id }),
     supportsSystemPromptAppend: Boolean(init._meta?.antigravity?.systemPrompt?.append),
     models, // frozen array of { model, name, supportedEfforts, defaultEffort }
     checkedAt,
   })
   ```

#### 4.1.3 `lib/process/agy-process.js` — `AgyProcess extends Process`
Implements the Orchestra `Process` contract strictly matching `ProcessManager` and `lib/sdk/callbacks.js`:

- **Identity & weight:** `this.runtime = 'agy'`, `this.backend = 'agy'`, `this.state = 'Idle'` (after start), `get cost() { return 2; }`.
- **Exposed settings properties (for `ProcessManager.getModelSettingsStatus`):**
  - `this.activeTurnSettings` (`{ model, effort } | null`)
  - `this.admittingTurnSettings` (`{ model, effort } | null`)
  - `this.desiredSettings` (`{ model, effort }`)
  - `this.observedThreadSettings` (`{ model, effort } | null`)
  - `this.generationId` (UUID per process start)
- **Lifecycle (`start(opts)`):**
  - Validates `assertSubscriptionOnlySettings({ home, appDataDir, cwd })` and `systemPrompt` (`<= 64 KiB`, no `[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]` control chars).
  - Spawns `AgyAcpClient`, runs `initialize`.
  - Attaches session:
    - `_meta`: `{ antigravity: { systemPrompt: { append: systemPrompt } } }` when `systemPrompt` is non-empty and supported.
    - If `existingSessionId` is provided: attempts `session/resume({ sessionId: existingSessionId, cwd, mcpServers: [], ...meta })`.
    - If `session/resume` fails with an explicit session-not-found / unreadable-session error (matching `/failed to read session|session .*not found|does not exist|no such session/i` AND NOT matching auth/keyring/transport errors): logs `agy-resume-fallback`, emits `'session-reset'`, and creates a fresh session via `session/new`.
    - Verifies subscription tier `_meta.antigravity.tier?.id` is present on the attached session (else closes and throws `AGY_NON_SUBSCRIPTION_AUTH`).
  - Applies initial `model` via `session/set_config_option(configId: 'model', value: model)` (if different from current) and `thought_level` via `session/set_config_option(configId: 'thought_level', value: effort)` ONLY when the target model has `supportedEfforts.length > 0` and `effort != null`.
  - Sets `this.providerSessionId = sessionId`, `this.claudeSessionId = sessionId`.
  - Emits `'init'` with `{ sessionId, runtime: 'agy', backend: 'agy', model, effort, tierId }`.
- **Exact EventEmitter contracts (matching `callbacks.js`):**
  - `'turn-start'` — emitted on turn start.
  - `'stream-chunk'` — emits **cumulative** `turn.accumulatedText` (NOT raw deltas! Telegram's streamer replaces bubble text on every chunk).
  - `'thinking'` — emits with **zero arguments** (`this.emit('thinking')`; `ProcessManager._wireCallbacks` appends `proc` as arg 2 for `onThinking(sessionKey, entry)`).
  - `'tool-use'` — emits single string `toolName` (`this.emit('tool-use', toolName)`).
  - `'compact-boundary'` — emitted when an internal `/compact` turn completes.
  - `'idle'` — emitted when a turn completes and `pendingQueue` is empty.
  - `'close'` — emits `(code)` once on shutdown.
- **Turn execution (`send(prompt, opts)`):**
  - Serialized single-turn queue (`pendingQueue`, default cap `50`).
  - Applies any updated `desiredSettings` (`model`, and `thought_level` when supported) before dispatching `session/prompt`.
  - Sends `session/prompt({ sessionId, prompt: [{ type: 'text', text: prompt }] })`.
  - Tracks per-turn `accumulatedText` (capped at `4 MiB`), `hadSideEffects` (flips `true` on first `tool_call` notification OR first non-empty `agent_message_chunk`), `numToolUses`, `numAssistantMessages`, and latest `usage_update` (`{ used, size }`).
  - Resolves with canonical `PmSendResult`:
    ```js
    {
      text: turn.accumulatedText,
      sessionId: this.providerSessionId,
      providerSessionId: this.providerSessionId,
      runtime: 'agy',
      backend: 'agy',
      cost: 0,
      duration,
      error: null,
      stopReason: promptResult?.stopReason ?? 'end_turn',
      metrics: {
        inputTokens, outputTokens, cacheCreationTokens: 0, cacheReadTokens: 0,
        numAssistantMessages, numToolUses, resultSubtype: 'success',
      },
    }
    ```
  - **Structured error classification on turn failure:**
    - `AGY_AUTH_REQUIRED` (`-32000`, `authentication required`, `unauthenticated`, `token expired`)
    - `AGY_KEYRING_UNAVAILABLE` (`keyring`, `secret service`, `keychain`, `dbus`)
    - `AGY_NON_SUBSCRIPTION_AUTH` (missing tier / non-subscription config)
    - `AGY_QUOTA_EXHAUSTED` (`RESOURCE_EXHAUSTED`, `429`, `quota`, `rate limit`, `usage limit`, `credits exhausted`)
    - `AGY_PROVIDER_TRANSIENT` (`500`/`502`/`503`/`504`, `UNAVAILABLE`, `INTERNAL`, `overloaded`)
    - `AGY_CONTEXT_OVERFLOW` (`context length`, `token limit`, `prompt too long`)
    - `AGY_TURN_TIMEOUT` (turn timer expired → sends `session/cancel`)
    - `INTERRUPTED` (`stopReason === 'cancelled'` or `/stop`)
    - `AGY_PROCESS_EXITED` (unexpected child exit)
    - Attaches `err.replaySafe = !turn.hadSideEffects`, `err.providerErrorCode`, and optional `err.retryAfterMs` (bounded integer ms when extractable).
- **Non-destructive `/stop` (`interrupt()`):**
  - Sends `session/cancel({ sessionId })` notification and awaits active turn settlement up to `10s`. Escalates to `kill('interrupt-timeout')` only on timeout; otherwise keeps the warm session alive.
- **Live model & effort switching (`selectModelSettings({ model, effort })`):**
  - Accepts `effort: null` for models with `supportedEfforts.length === 0` (Orchestrator).
  - Validates `(model, effort)` against the live session catalog.
  - If idle: invokes `session/set_config_option` immediately for `model` and (if `effort != null`) `thought_level`, updating `desiredSettings` & `observedThreadSettings`, returning `{ outcome: 'updated-live', currentTurn: null, nextTurn: { model, effort } }`.
  - If in-flight: stores `desiredSettings` for the next admitted turn, returning `{ outcome: 'updated-live', currentTurn: activeTurnSettings, nextTurn: { model, effort } }`.
- **Context usage (`getContextUsage()`):**
  - If a `usage_update` (`{ used, size }`) with `size > 0` has been observed, returns `{ totalTokens: used, maxTokens: size, percentage: (used / size) * 100, model: this.model }` (exact shape expected by `lib/context-format.js`).
  - Before any `usage_update` arrives, throws `UnsupportedOperationError('getContextUsage', 'agy')` (handled cleanly by `/context`).
- **Compaction (`fireUserMessage(text)`):**
  - Synchronous hot-path safe (never throws): returns `false` if `this.closed || this.inFlight || this.pendingQueue.length > 0`.
  - Otherwise enqueues an internal non-streaming turn in `pendingQueue` (holding `inFlight = true` so concurrent user messages queue cleanly behind compaction, suppressing `'stream-chunk'`/`'autonomous-assistant-message'`, emitting `'compact-boundary'` on completion, and catching errors internally).
- **Steering (v1):**
  - `injectUserMessage()` returns `false`.
  - `steerTurn()` returns `{ outcome: 'unavailable', reason: 'not-supported-v1' }`.
- **Reset & shutdown:**
  - `resetSession()`: sends `session/close` (best effort, 2s cap) and calls `kill('reset-session')`.
  - `kill(reason)`: idempotent, drains `pendingQueue`, best-effort `session/close` (1s cap), terminates detached process group safely, emits `'close'`.

#### 4.1.4 `ProcessManager` & `factory.js` Updates (`@shumkov/orchestra`)
- **`factory.js`:**
  - Extend `ctx.runtime` allowlist to `null | 'claude' | 'codex' | 'agy'`.
  - Add `createAgyProcess`: validates `ctx.agyOptions` (`binary`, `home`, `appDataDir`, `commandPath`, `cwd`, `model`, `effort`, `modelCatalog`, optional `systemPrompt`, `existingSessionId`, `disableTelemetry`) directly — no unnecessary `spawnProfileId` receipt ceremony — and throws `AGY_BACKEND_NOT_CONFIGURED` on invalid config (never silently falling back to Claude SDK).
- **`process-manager.js`:**
  - `_desiredIdentity(spawnContext)` & `_identityFor(proc)` & `_spawnFresh` `actualRuntime`: extend from binary `claude|codex` to `claude|codex|agy` (`spawnProfileId: null` for `agy`).
  - Allow `effort === null` in `requireModelSettings` and `copySettings` (for models with no effort picker like Orchestrator).
  - Add `maxAgySessions` option (default `4` in Polygram, `4` in Orchestra) and synchronous `_agyReservations = new Set()`:
    - Before spawning a new AGY proc, reserve a slot synchronously; if live AGY count + reservations `>= maxAgySessions`, pick oldest strictly idle AGY victim (not in `_lifecycleGates`, `!inFlight`, `pendingQueue.length === 0`) and retire it inside `this._withInternalLifecycleGate(victimKey, ...)` after re-checking idleness (never holding any lock across `await`). If none idle, throw `AGY_SESSION_CAP_REACHED`.
  - `getModelSettingsStatus(sessionKey, opts)` & `selectModelSettings(sessionKey, settings, opts)`: accept optional `{ runtime }` so cold `'agy'` sessions check AGY capacity instead of leaking Codex recovery/lease/block checks.
  - `interrupt(sessionKey)`: route `'agy'` through `_invokeOptional('interrupt')` (non-destructive cancel).
  - `getOrSpawn` warm reuse: if `existing.runtime === 'agy'` and `spawnContext.modelSettings` differs from active settings, invoke `existing.selectModelSettings()` inline.

---

### 4.2 Polygram Layer (`polygram` `0.75.0`)

#### 4.2.1 Configuration Schema (`config.json` / `config.example.json`)
Top-level optional `agy` block:

```json
{
  "agy": {
    "binary": "/Users/you/.local/bin/agy",
    "home": "/Users/you/.agy-polygram",
    "appDataDir": "polygram-agy",
    "maxSessions": 4,
    "commandPath": "/Users/you/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    "defaultModel": "gemini-4-neon",
    "defaultEffort": "high",
    "disableTelemetry": true,
    "daemonSecretRoots": [
      "/Users/you/.polygram",
      "/Users/you/.claude",
      "/Users/you/.codex",
      "/Users/you/.gemini"
    ]
  }
}
```

Per-bot / per-chat / per-topic fields (`topic > chat > bot > defaults`):
- `pm`: `'sdk' | 'cli' | 'codex' | 'agy'`
- `agyEnabled`: boolean opt-out (can only narrow, NEVER override the approval-posture safety gate!).
- `agyModel`: e.g. `"gemini-4-neon"`, `"gemini-4-carbon"`, `"gemini-4-hydrogen"`, `"gemini-pro-orchestrator-neon"`, `"claude-opus-5-5"`.
- `agyEffort`: `"low" | "medium" | "high" | "xhigh" | "max"` or omitted/`null` (for Orchestrator models).

#### 4.2.2 Runtime Descriptor, Hard Approval Gate & Model Mapping (`lib/runtime-config.js`)
- Add `PM_DESCRIPTORS.agy`: `{ provider: 'agy', runtime: 'agy', backend: 'agy', sessionNamespace: 'agy:acp', promptMode: 'agy' }`.
- Extend `processMatchesRuntime`, `resolvePmChoice`, `resolveRuntimeDescriptor`, `resolveRuntimeConfig`, and `stableRuntimeConfigIdentity` for `'agy'` (`modelField: 'agyModel'`, `effortField: 'agyEffort'`).
- **Hard approval gate in `resolveAgyEnabled(config, chatId, threadId)`:**
  - **Immediately return `false` BEFORE calling `resolveBoolOverride`** whenever:
    - `!config?.agy`, OR
    - `Array.isArray(config?.bot?.approvals?.gatedTools) && config.bot.approvals.gatedTools.length > 0`, OR
    - effective `permissionMode` (`topic > chat > defaults ?? 'bypassPermissions'`) `!== 'bypassPermissions'`.
  - Only when all three pass, evaluate `resolveBoolOverride(config, 'agyEnabled', chatId, threadId, true)`. Explicit `agyEnabled: true` can NEVER widen past the gate.
- Deterministic pre-preflight model/effort mapping when `agyModel` / `agyEffort` are unset:
  1. Explicit `topic > chat > bot > defaults` `agyModel` / `agyEffort`.
  2. Config `fallback.toAgyModelMap` or built-in default map (`opus`/`gpt-6-astra`/`gpt-5.6-sol` → `gemini-4-neon`/`high`; `sonnet`/`gpt-5.6-terra` → `gemini-4-carbon`/`medium`; `haiku`/`gpt-5.6-luna` → `gemini-4-hydrogen`/`low`).
  3. Top-level `config.agy.defaultModel` / `defaultEffort` (default `gemini-4-neon` / `high`).
  4. Intersect/clamp against the live authenticated catalog; if the model has `supportedEfforts.length === 0`, resolve `effort: null`.
- Also add `mapAgyModelToClaudeFallback` (mirroring `mapCodexModelToClaudeFallback`: `neon`/`opus-5-5` → `opus`, `carbon`/`sonnet-5-5` → `sonnet`, `hydrogen` → `haiku`).

#### 4.2.3 AGY Runtime Controller, Spawn Context & Diagnostics (`lib/agy/`)
- **`lib/agy/runtime-controller.js` (`createAgyRuntimeController`):**
  - Single-flight preflight lock shared between `initialize()`, `prepareSession()`, and `probeAuth({ forceFresh: true })` (preventing concurrent boot/probe races).
  - Caches receipt for `15m` TTL; invalidated on `AGY_AUTH_REQUIRED` / `AGY_KEYRING_UNAVAILABLE` or `forceFresh: true`.
  - Non-fatal boot degradation: if `preflightAgyRuntime` fails at boot, logs a clear warning and sets `state = 'unavailable'` — Claude and Codex continue running normally.
  - Exposes `isAvailable()`, `initialize()`, `prepareSession(...)`, `resolveRuntimeView(...)`, `resolveCandidateRuntimeView(...)`, `probeAuth({ forceFresh: true })`.
- **`lib/agy/spawn-context.js` (`buildAgySpawnContext`):**
  - Enforces **unconditional approval-posture check on ALL spawns** (direct `pm: "agy"`, manual `cfg:runtime:agy`, AND fallback):
    - `gatedTools.length === 0`
    - `resolveEffectivePermissionMode(topic > chat > agentPermissionMode > defaults) === 'bypassPermissions'` (throws `AGY_APPROVAL_POSTURE_INCOMPATIBLE` otherwise, before `cfg:runtime:agy` calls `saveConfig()`).
  - Enforces **`assertAgyRootSeparation(agyHome, cwd, mergedDaemonSecretRoots)`** (throws `AGY_RUNTIME_ROOT_OVERLAP` if `cwd` overlaps `agyHome`, `DATA_DIR`, `CONFIG_PATH` dir, `ipcRuntimeDir`, `~/.gemini`, or configured `daemonSecretRoots`).
  - Loads role prompt via hardened `lib/agents/loader.js` (`strict: true`, `maxBytes: 64 * 1024`, `forbiddenRoots: [...mergedDaemonSecretRoots, agyHome, userGeminiDir]`) + `appendDisplayHint`, checking `FORBIDDEN_INSTRUCTION_CTRL_RE` and `<= 64 KiB`.
  - Resolves persisted `agy:acp` session ID via `resolveProviderSessionForSpawn` (`AGY_SPAWN_IDENTITY_FIELDS = ['agent', 'cwd']`).
- **`lib/agy/diagnostics.js`:**
  - Extends `scripts/doctor.js` (`polygram-doctor`) to report binary path/version/SHA-256, dedicated home mode, Linux D-Bus keyring status, subscription-only settings check, live auth status, subscription tier name/id, and available model count.

#### 4.2.4 Database Migration (`migrations/042-agy-runtime-and-fallback.sql`) & `lib/db.js`
Runs inside `runMigrations()`'s single `BEGIN IMMEDIATE` transaction (do NOT emit `PRAGMA foreign_keys = OFF`; verified zero inbound FKs point to these 4 tables). Bump `SCHEMA_VERSION = 42` in `lib/db.js`:

1. **`agent_runtime_sessions`** (rebuild preserving all columns including `generation_id`, `spawn_profile_id`):
   - `namespace CHECK(namespace IN ('claude:inline', 'claude:channels', 'codex:app-server', 'agy:acp'))`
   - `provider CHECK(provider IN ('claude', 'codex', 'agy'))`
   - **Recreate BOTH indexes:** `idx_agent_runtime_sessions_provider` AND `UNIQUE INDEX idx_agent_runtime_sessions_generation_id`.
2. **`inbound_runtime_selections`** (rebuild preserving all columns including `fallback_from_provider`, `fallback_ts`):
   - `provider CHECK(provider IN ('claude', 'codex', 'agy'))`
   - `fallback_from_provider CHECK(fallback_from_provider IN ('claude', 'codex', 'agy'))`
   - **Recreate index:** `idx_inbound_runtime_session`.
3. **`session_fallback_state`** (rebuild):
   - `last_completed_provider CHECK(last_completed_provider IN ('claude', 'codex', 'agy'))`
   - Add `last_agy_turn_ts INTEGER`
   - Add `active_fallback_provider TEXT CHECK(active_fallback_provider IN ('claude', 'codex', 'agy'))`
   - Backfill existing rows: `active_fallback_provider = CASE WHEN notified_mode = 'fallback' THEN last_completed_provider ELSE NULL END`.
4. **`provider_health`** (rebuild):
   - `provider TEXT PRIMARY KEY CHECK(provider IN ('claude', 'codex', 'agy'))`
   - `manual_override TEXT CHECK(manual_override IN ('force_target', 'disable_fallback'))`
   - Migrate existing `041` manual overrides cleanly:
     - `claude.manual_override = 'force_fallback'` → upsert `codex.manual_override = 'force_target'`, clear `claude`
     - `codex.manual_override = 'force_fallback'` → upsert `claude.manual_override = 'force_target'`, clear `codex`
     - If any row has `'disable_fallback'`, upsert `'agy'` with `'disable_fallback'` too.

Update `lib/db.js`, `lib/db/sessions.js`, and `lib/handlers/replay-disposition.js`:
- Widen all `['claude', 'codex']` allowlists (`PROVIDER_NAMESPACES`, `providerSessionParams`, `recordInboundRuntimeSelection`, `transitionInboundRuntimeSelectionForFallback`, `getProviderHealth`, `upsertProviderHealth`, `upsertSessionFallbackState`) to include `'agy'` / `'agy:acp'`.
- `getReplayProviderRecovery`: handle `selection.provider === 'claude' || selection.provider === 'agy'` identically (including `hasUnsafeCodexEvidence` guard when `fallback_from_provider === 'codex'`), returning `{ provider: selection.provider, kind: 'selected', selection }`.
- `lib/handlers/replay-disposition.js`: return `{ provider: 'agy', action: 'legacy' }` for `evidence?.provider === 'agy'`.
- `lib/db/sessions.js`: add `AGY_ACP_NAMESPACE = 'agy:acp'`, update `sessionNamespaceFor` and `resolveProviderSessionForSpawn`.
- `lib/sdk/callbacks.js`: `onInit` persists AGY rows to `agent_runtime_sessions` (`namespace: 'agy:acp', provider: 'agy'`) and skips legacy `sessions`.

#### 4.2.5 3-Way Automatic Provider Fallback (`lib/ops/provider-fallback.js`)
Generalize to `ALL_PROVIDERS = ['claude', 'codex', 'agy']`:

- **Config & backwards compatibility:**
  - `enabled`: defaults `true` when `Boolean(config.codex) || Boolean(config.agy)`.
  - `order`: optional array of providers from `ALL_PROVIDERS` (default `['claude', 'codex', 'agy']`).
  - When `order` is NOT explicitly set, continue honoring explicit `direction: 'claude-to-codex'` (only `claude` may fail over) or `'codex-to-claude'` (only `codex` may fail over) even if `config.agy` is present.
- **Unified candidate-selection helper** (shared by `resolveEffectiveProvider` AND `wouldReplayOnFailure`):
  - Accepts `{ configuredProvider, attemptedProvider, chatId, threadId, hasCodexController, isAgyAvailable, allowedProviders }`.
  - Respects `manual_override`:
    - `'disable_fallback'` (normalized across all 3 rows on boot) → stay on `configuredProvider`.
    - `'force_target'` on provider `T`:
      - If `T === configuredProvider`: return `{ provider: configuredProvider, isFallback: false, isHalfOpenCanary: false, reason: null }` (no self-fallback notice!).
      - Else if `T` is in `allowedProviders` (if specified) and `isFallbackEligible(..., { targetProvider: T })`: return `{ provider: T, isFallback: true, reason: 'manual_override' }` (overrides `T.state === 'degraded'`, matching existing behavior).
  - Automatic health routing:
    - If `configuredProvider` is healthy (or half-open canary acquired) → stay on `configuredProvider`.
    - Otherwise iterate `order` excluding `configuredProvider` (and excluding `attemptedProvider` during `wouldReplayOnFailure` simulation) and pick the **first** candidate that is configured, healthy, in `allowedProviders`, and `isFallbackEligible(..., { targetProvider: candidate })`.
    - If none → stay on `configuredProvider` (no ping-pong).
- **Eligibility (`isFallbackEligible`):**
  - Explicit `if (targetProvider === 'agy')` gate:
    - Requires `isAgyAvailable` (live availability, NOT merely non-null controller!).
    - **NEVER honors `allowApprovalBypassOnFallback`**: always requires `gatedTools.length === 0` AND `resolveEffectivePermissionMode(topic > chat > agentPermissionMode > defaults) === 'bypassPermissions'`.
    - Requires `resolveAgyEnabled(config, chatId, threadId)` and non-empty `cwd`.
- **AGY error classification (`classifyFallbackTrigger('agy', err)`):**
  - **Hard (threshold 1):** `AGY_AUTH_REQUIRED` (`authentication_failed`), `AGY_KEYRING_UNAVAILABLE` (`keyring_unavailable`), `AGY_QUOTA_EXHAUSTED` (`rate_limit`), or message matching `RESOURCE_EXHAUSTED` / `429` / `quota` / `rate limit` / `usage limit` / `authentication required`.
  - **Transient (threshold 2 within 2m):** `AGY_PROVIDER_TRANSIENT` (`500`/`502`/`503`/`504`, `UNAVAILABLE`, `INTERNAL`, `overloaded`).
  - **Never trips fallback (`NEVER_FALLBACK_CODES`):** `AGY_NON_SUBSCRIPTION_AUTH`, `AGY_SESSION_CAP_REACHED`, `AGY_PROTOCOL_ERROR`, `AGY_CONTEXT_OVERFLOW`, `AGY_MODEL_UNAVAILABLE`, `AGY_EFFORT_UNAVAILABLE`, `AGY_SCOPE_DISABLED`, `AGY_AGENT_PROMPT_UNAVAILABLE`, `AGY_APPROVAL_POSTURE_INCOMPATIBLE`, `AGY_RUNTIME_ROOT_OVERLAP`, `AGY_BACKEND_NOT_CONFIGURED`, `INTERRUPTED`.
- **AGY recovery probing vs half-open canary:**
  - `AUTH_DEGRADE_REASONS = new Set(['authentication_failed', 'keyring_unavailable'])`.
  - `canBackgroundProbe(provider, row)`:
    - For `'claude'` / `'codex'`: `hasProxyProbeConfig(provider)`.
    - For `'agy'`: `AUTH_DEGRADE_REASONS.has(row.reason)` AND `typeof agyProbeAuth === 'function'`.
  - `runSingleProbe('agy')`: runs `agyRuntimeController.probeAuth({ forceFresh: true })`. Calls `markHealthy('agy', { via: 'auth-probe' })` **ONLY** if `row.state === 'degraded'` AND `AUTH_DEGRADE_REASONS.has(row.reason)`. If degraded for quota/5xx, keeps `'agy'` degraded and reports auth-ready + quota-degraded status (preventing false recovery!).
  - For quota/5xx degradation on `'agy'`, `canBackgroundProbe` is `false`, so the existing **single-flight half-open canary** fires after `probe_interval_ms` (respecting bounded `err.retryAfterMs` and doubling `probe_interval_ms` up to `maxProbeIntervalMs` when a half-open canary fails!).
  - Boot order in `polygram.js`: initialize `agyRuntimeController` BEFORE calling `fallbackController.start()`.
  - Generalize `releaseHalfOpenCanary`, `stop()`, `getStatus()`, `getHeartbeatSnapshot()`, `humanizeReason` (`keyring_unavailable`), `formatFallbackStatusText` (rendering only configured providers), and `markDegraded` admin alerts across `ALL_PROVIDERS`.
- **Max-1-replay & 2nd-failure UX:**
  - Retain max 1 cross-provider replay per message/job (`!msg._fallbackReplayed`, `fallback_from_provider IS NULL`).
  - If the replayed 2nd attempt ALSO fails with a fallback-triggering error, still call `noteProviderFailure(attemptedProvider, err)`, do NOT replay a 2nd time, and if a 3rd healthy eligible provider now exists (`eff.provider !== attemptedProvider`), inform the user that their next message will continue on `eff.provider`.
- **3-way chat notices (`maybeSendFallbackChatNotice`):**
  - Skip only when `currentMode === targetMode && (existing?.active_fallback_provider ?? null) === targetActiveProvider`.
  - If `currentMode === 'fallback' && targetMode === 'fallback' && existing.active_fallback_provider == null`: silently backfill `active_fallback_provider = toProvider` (no duplicate post-migration notice).
  - On `fallback → fallback` hop (e.g. `codex → agy`): emit notice with `fromProvider = existing.active_fallback_provider` and update `active_fallback_provider = toProvider`.
  - On recovery (`fallback → primary`) and manual `/config` switch: set `fromProvider = existing.active_fallback_provider || (existing.last_completed_provider !== toProvider ? existing.last_completed_provider : null)` and clear `active_fallback_provider = null`.
- **Operator `/fallback` command:**
  - `/fallback [status | force claude | force codex | force agy | auto | off | probe [claude|codex|agy]]`.
  - `force <P>` rejects unconfigured targets BEFORE mutating any DB row, and updates all 3 `provider_health` rows atomically in one transaction.

#### 4.2.6 Cross-Runtime History & Remaining Integration Call Sites
- **`lib/history-preload.js:72`:** widen `VALID_HANDOFF_PROVIDERS` to `new Set(['claude', 'codex', 'agy'])`.
- **`polygram.js`:**
  - `formatPrompt` (`hasTargetSession` checks `db.getProviderSession(sessionKey, 'agy:acp')` for `'agy'`; `lastTargetTs` reads `last_agy_turn_ts`; `recordTurnCompletion` writes `last_agy_turn_ts`).
  - `buildPinnedEffectiveRuntime`, `resolveEffectiveRuntime`, `buildSpawnContext`, `selectedInboundProvider`, `fallbackNoticeModel` (uses AGY candidate model, never Claude `opus`), `sendToProcess` (`'agy'` bypasses `stdinLock` like Codex so `pm.drainQueue` works on `/stop`), `prepareRuntimeSelection` (supports `'agy'`), `recover` (matches recorded `'claude'` or `'agy'` provider).
- **`lib/handlers/config-ui.js` & `config-callback.js` & `slash-commands.js`:**
  - `RUNTIME_OPTIONS`: add `{ backend: 'agy', label: 'AGY' }` (shown when `runtimeView?.agyEnabled === true`).
  - Support `effort: null` cleanly for Orchestrator models (hide effort buttons, format `model` without `/null`, delete `agyEffort` on switch).
  - Show subscription tier name (`Google AI Ultra` / `Google AI Pro`) and 3-way fallback banner in `/config`.
  - `/context` works on `agy` (`pm.getContextUsage()`); `/compact` checks `db.getProviderSession(sessionKey, 'agy:acp')` and invokes `entry.fireUserMessage(text)`; `/reload`, `/new`, `/model`, `/effort`, `/stop` work on `agy`; `/rewind` in `lib/rewind/rewind.js` refuses `runtime === 'agy'`.
- **`lib/handlers/edit-correction.js` & `edit-redelivery.js`:**
  - `edit-correction.js`: skip sync `injectUserMessage` for `'agy'` (like `'codex'`).
  - `edit-redelivery.js`: defer-until-idle on `'agy'` rather than assuming `injectUserMessage` succeeded.
- **`lib/external-jobs/runtime.js`, `dispatch.js`, `voice.js`, `lib/mailbox/service.js`, `lib/turn-final-text.js`, `lib/ops/foreground-canary-target.js`:**
  - `JOB_BACKENDS = ['cli', 'codex', 'agy']`.
  - `isIdle`: for `'agy'`, check `!entry.closed && !entry.inFlight && entry.pendingQueue.length === 0`.
  - `checkInactive` & `recoverInactive`: handle `'agy'` alongside `'codex'`.
  - `attemptedProvider`: map `'agy' → 'agy'` (not `'claude'`), and map `INTERRUPTED` → `'interrupted'` for `'agy'`.
  - `dispatch.js`, `voice.js`, `mailbox/service.js:90,139`, `turn-final-text.js:101`: treat all non-`'cli'` backends (`'codex'` and `'agy'`) as inline-text backends (`NO_REPLY` job reporting; no reply-tool instructions).
  - `foreground-canary-target.js`: widen `PROVIDERS` to `new Set(['claude', 'codex', 'agy'])`.
- **`lib/agy/shared-context.js` (Shared Memory, Rules & Skills Parity):**
  - While `config.agy.home` (`--gemini-dir`) isolates AGY from host `settings.json` / `mcp_config.json` (blocking `cua` / host GUI MCP servers), AGY still participates in the **same shared knowledge space** (both read and write) as Claude Code and Codex:
  - **User rules & skills (`syncAgySharedWorkspace`, default `shareUserConfig: true`):**
    - Symlinks `<agy.home>/GEMINI.md` → first existing canonical user rules file (`agy.rulesFile`, `~/.gemini/GEMINI.md`, `~/.agents/AGENTS.md`, or `~/.claude/CLAUDE.md`) without overwriting an operator-authored regular file.
    - Symlinks `<agy.home>/config/skills` → first existing user skills directory (`agy.skillsDir`, `~/.gemini/config/skills`, `~/.claude/skills`, or `~/.agents/skills`) without overwriting an operator-authored real directory.
  - **Shared learned memory (`resolveSharedMemoryBlock`, default `shareMemory: true`):**
    - Computes the canonical git common-dir slug (`~/.claude/projects/<slug>/memory/MEMORY.md`), matching Claude Code and `~/.agents/bin/agent-memory-context` (worktrees share the main checkout's memory).
    - Injects a bounded `<shared-memory source="~/.claude/projects/<slug>/memory" agent-written="true">` block directly into `_meta.antigravity.systemPrompt.append` at session start (even if `MEMORY.md` does not yet exist) with explicit write-back conventions so AGY reads topic files and contributes durable memories back to the exact same store used by Claude and Codex.
  - **Project fallbacks for Claude-only repos:**
    - When `<cwd>/AGENTS.md` and `<cwd>/GEMINI.md` are absent, injects `<cwd>/CLAUDE.md` as `<project-instructions source="CLAUDE.md">`.
    - When `<cwd>/.agents/skills/` is absent and `<cwd>/.claude/skills/` exists, injects a compact `<project-skills source=".claude/skills">` index.
- **`lib/prompt.js`:**
  - `resolvePromptBackend`: call `requireAgyEnabled` when `descriptor.backend === 'agy'`.
  - `polygramInfo`: add `backend === 'agy'` inline delivery + trusted workspace/command policy notice.
- **`lib/error/classify.js` & `lib/db/event-detail-schema.js`:**
  - Add `AGY_*` error shapes + `^AGY_[A-Z0-9_]+$` short-circuit catch-all + `classifyTurnEndError` (`agyTimeout`).
  - Log telemetry strictly via `tier: receipt.tier?.id` (token, no spaces), `provider: 'agy'`, `backend: 'agy'`, `error_code` / `provider_error_code` — never prose, stderr, or filesystem paths.
- **`lib/telegram/bot-commands.js` & `docs/bot-commands-spec.md`:**
  - Show `/fallback` in operator menu when `fallback.enabled || config.codex || config.agy`.

---

## 5. Headless Linux VPS & macOS Keyring Setup (Operational Contract)

1. **macOS (`shumabook` / `shumorobot`):**
   - `agy` at `/Users/ivanshumkov/.local/bin/agy` (`1.5.20`, `Google AI Ultra`).
   - Grant Keychain Access "Always Allow" **scoped strictly to `agy`'s own keychain item** so `launchd` background sessions read credentials silently.
   - Use dedicated `home: "/Users/ivanshumkov/.agy-polygram"` (`0700`) so `~/.gemini/settings.json` (including `cua`/`cua-driver` GUI MCPs) is never loaded by bot chats.
2. **Linux headless VPS (`umi-vps` / `shumabit`, `umi-assistant`):**
   - Install immutable `agy` Linux x64 binary (`root:root 0755`, no symlinks).
   - Provision a **dedicated Secret Service keyring collection for `shumabit` containing ONLY `agy`'s OAuth credential** (never co-locate bot tokens, Xero keys, or SSH keys in that keyring), with systemd user D-Bus socket exported via `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/<uid>/bus` and `0700` `XDG_RUNTIME_DIR`.
   - Authenticate once over SSH via `agy acp --login`.
   - Verify with `polygram-doctor` (runs zero-token `preflightAgyRuntime`).

---

## 6. Failure Modes & Mitigations

| Failure Mode | Mitigation |
|---|---|
| `agy` binary missing or keyring locked at boot | `agyRuntimeController.initialize()` degrades gracefully (`state: 'unavailable'`); Claude and Codex continue unaffected. |
| Accidental API-key / Vertex PAYGO billing | Closed allowlisted child `env` + `assertSubscriptionOnlySettings` (`settings.json`) + mandatory `_meta.antigravity.tier.id` check (`AGY_NON_SUBSCRIPTION_AUTH`). |
| Host `~/.gemini/settings.json` GUI MCPs (`cua`) leaking to bot chats | Dedicated `0700` `--gemini-dir` (`config.agy.home`) + `--app-data-dir=polygram-agy` completely isolates bot sessions from personal `~/.gemini/`. |
| Approval posture downgrade to `--dangerously-skip-permissions` | Hard return `false` in `resolveAgyEnabled`, unconditional enforcement in `buildAgySpawnContext` & `prepareRuntimeSelection` (including agent frontmatter `permissionMode`), and `isFallbackEligible` never honors `allowApprovalBypassOnFallback` for AGY. |
| Unexpected `session/request_permission` or unknown server RPC | Validated immediate cancel/deny + `agy-permission-request-denied` event; `-32601` for unknown methods. |
| Orchestrator model with no `thought_level` | `supportedEfforts: []`, `effort: null` handled end-to-end across Orchestra, config UI, callbacks, and slash commands. |
| Stale persisted `agy:acp` session ID | Matches verified `-32603` / `Failed to read session` pattern (excluding auth/keyring/transport errors) and falls back to `session/new`. |
| Orphaned child processes or PGID reuse | Detached process group + guarded `kill(-pid)` (`pid >= 2`, only before leader exit/reap) + shared `closePromise` + stream cleanup. |
| `/fallback probe agy` falsely clearing quota exhaustion | `probeAuth({ forceFresh: true })` marks healthy ONLY when degraded for `authentication_failed` / `keyring_unavailable`; quota/5xx relies on half-open canary. |
| Migration `042` on live production DB | Atomic rebuild preserving all columns, rows, all 3 indexes (`UNIQUE generation_id`), migrating `force_fallback` / `disable_fallback`, backfilling `active_fallback_provider`, bumping `SCHEMA_VERSION = 42`. |

---

## 7. Phased Implementation & Verification Plan

### Phase 1 — `@shumkov/orchestra` (`0.17.0`)
1. Implement `lib/agy/acp-client.js`, `lib/agy/preflight.js`, `lib/process/agy-process.js`.
2. Wire `'agy'` into `lib/process/factory.js`, `lib/process/process-manager.js`, and `index.js`.
3. Comprehensive offline test suite with a synthetic fake ACP stdio server covering all protocol paths, event emitter contracts, env allowlisting, binary/settings attestation, `effort: null`, `getContextUsage`, `/compact`, `interrupt`, `replaySafe`, `maxAgySessions` LRU eviction, and `replaceRuntime`.

### Phase 2 — `polygram` (`0.75.0`)
1. Migration `042-agy-runtime-and-fallback.sql` + `lib/db.js` + `lib/db/sessions.js` + `lib/handlers/replay-disposition.js`.
2. `lib/runtime-config.js`, `lib/agy/{runtime-controller,spawn-context,diagnostics}.js`.
3. Generalized 3-way `lib/ops/provider-fallback.js` + `polygram.js` + `lib/sdk/callbacks.js` + `lib/prompt.js` + `lib/error/classify.js` + `lib/history-preload.js` + `lib/db/event-detail-schema.js`.
4. UI/commands/features: `config-ui.js`, `config-callback.js`, `slash-commands.js`, `rewind.js`, `edit-correction.js`, `edit-redelivery.js`, `external-jobs/*`, `mailbox/service.js`, `turn-final-text.js`, `foreground-canary-target.js`, `bot-commands.js`, `docs/bot-commands-spec.md`, `scripts/doctor.js`, `config.example.json`.
5. Comprehensive offline test suite covering migration `041 → 042`, hard approval gates, config UI & Orchestrator `effort: null`, 3-way fallback & replay & `probeAuth` safety, cross-runtime history, external jobs/mailbox on AGY, and `polygram-doctor`.

### Phase 3 — Verification & Rollout Gates
- Offline verification (this task): full `npm test` in both `orchestra` and `polygram` + multi-agent actual-diff review.
- Zero-token local verification: `preflightAgyRuntime` against local `/Users/ivanshumkov/.local/bin/agy` (`1.5.20`).
- Live provider smoke test & npm publish / VPS deployment: only upon explicit user go.
