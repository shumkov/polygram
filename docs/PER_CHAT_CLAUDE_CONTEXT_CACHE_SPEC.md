# Per-Chat/Topic `autoCompactWindow` & `promptCacheTtl` Spec

**Tracking:** `shumkov/polygram#184` (milestone `0.64.0`) + companion `@shumkov/orchestra` release (`0.14.0`)
**Status:** Reviewed (all security, concurrency/failure-mode, and simplicity/fit review must-fixes folded)

## 1. Problem

On `umi-vps`, Claude CLI `2.1.322` gives Opus sessions a 1M context window (`preTokens ~968K` before auto-compaction), and proxy auth (`ANTHROPIC_AUTH_TOKEN`) causes Claude Code to misidentify subscription sessions as API-key mode, silently downgrading prompt cache TTL from `1h` to `5m`. Over 4.6 days (2026-11-26 to 2026-11-30), 96.2% of `umi-vps` Claude quota burn (~$10K Opus-equivalent) came from input context size (`cache_creation` 50.3%, `cache_read` 45.9%), with 92.6% of `cache_creation` coming from cold 5-minute TTL misses on 400K–940K contexts.

Polygram currently has no way to configure Claude CLI's auto-compact ceiling or prompt cache TTL per bot, per chat, or per forum topic. Different chats have different needs: routine operational DMs benefit from `autoCompactWindow: "200k"`–`"250k"` and `promptCacheTtl: "1h"`, heavy topics may want `"350k"`–`"400k"`, and rarely-woken roles may prefer `promptCacheTtl: "5m"`.

## 2. Chosen Approach & Why

Add **typed Claude session tuning options** (`autoCompactWindow` and `promptCacheTtl`) across `@shumkov/orchestra` (`0.14.0`) and `polygram` (`0.64.0`):

1. **Polygram config, validation & inheritance (`lib/claude-session-tuning.js`):**
   - Supported at `defaults`, `bot` / `bots.<name>`, `chats.<id>`, and object-form `chats.<id>.topics.<tid>` (when `isolateTopics === true`; bare string topic entries like `"100": "Orders"` are safely skipped).
   - Inheritance: `topic (if isolateTopics === true) → chat → config.bot (activeBotConfig) → config.defaults → null`.
   - Explicit `"auto"` at an inner scope terminates inheritance and resolves to `null`.
   - Fail-fast boot validation in `polygram.js` **before** `activeBotConfig` overwrites raw `config.bot`.
2. **Unified ambient-env semantics across CLI and SDK:**
   - `undefined` (legacy Orchestra callers like `water` that do not pass these options): untouched (omit `-e` on CLI; do not modify `childEnv` on SDK).
   - `null` (Polygram's resolved unset OR `"auto"`): actively clears ambient env on **both** CLI (`-e CLAUDE_CODE_AUTO_COMPACT_WINDOW=` / `-e CLAUDE_CODE_PROMPT_CACHE_TTL=`) and SDK (`delete childEnv.CLAUDE_CODE_*`). Polygram config is always the single source of truth; no separate `explicitAuto*` / `_clear*` flags needed.
   - Concrete value (`100_000..1_000_000` / `'5m' | '1h'`): sets exact env var on both CLI (`tmux new-session -e`) and SDK (`childEnv`).
   - Verified: neither `polygram-*-claude-proxy` (`launcher.py.j2`) nor `claude-session-scope.sh.j2` strips `CLAUDE_CODE_AUTO_COMPACT_WINDOW` or `CLAUDE_CODE_PROMPT_CACHE_TTL`, and Claude CLI `2.1.322` parses `""` as unset without warnings. (Note: empty env does not override host `~/.claude/settings.json`; to force `"5m"` on a role when host `settings.json` has `"1h"`, set `promptCacheTtl: "5m"` on that role.)
3. **Orchestra typed pass-through (`@shumkov/orchestra@0.14.0`):**
   - Add typed `autoCompactWindow` (`undefined | null | integer 100_000..1_000_000`) and `promptCacheTtl` (`undefined | null | '5m' | '1h'`) to `createProcessFactory`, `CliProcess`, `_spawnTmuxClaude`, `reloadReasonsFor`, and `_maybeProactiveCompactionWarn`.
   - Fail-closed Codex isolation: add `'autoCompactWindow'` and `'promptCacheTtl'` to `FORBIDDEN_CODEX_CONTEXT_FIELDS` in `orchestra/lib/process/factory.js`.
4. **Polygram SDK & `/config` UI consistency:**
   - Wire into `lib/sdk/build-options.js` (`childEnv`), exclude `NON_SDK_KEYS = new Set(['agent', 'autoCompactWindow', 'promptCacheTtl'])` across **all three** tiers (`defaults`, `chatConfig`, `topicConfig`) in `lib/agents/loader.js` (`composeSdkOptions`), and surface effective values in `/config` (`show === 'all' && !isCodexRuntimeView(runtimeView)`) via `resolveSessionRuntimeView`.

### Alternatives Rejected

- **Generic `claudeEnv` map in Orchestra:** Wider env-injection surface across consumers (`water`), loses typed validation at the Orchestra boundary, and prevents `CliProcess._maybeProactiveCompactionWarn` from scaling its context denominator.
- **Passing via `--settings` (`hook-settings.js`) / `options.settings`:** Loses to ambient `CLAUDE_CODE_*` env vars on precedence, and `--settings` cannot express `"auto"` to override `~/.claude/settings.json`.
- **Global `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` in systemd:** Cannot vary per chat/topic or per bot under the shared `tmux-owner` server on `umi-vps`.

## 3. Exact Schema, Normalization & Precedence

### 3.1 `autoCompactWindow`
Verified against Claude CLI `2.1.322` (`PAe(e, { bareThousands: false })`, min `100_000`, max `1_000_000`):
- `undefined` / `null`: inherit from next outer scope.
- `"auto"` (case-insensitive, trimmed): stop inheritance; resolve to `null`.
- Safe integer (`Number.isSafeInteger(n)`) in `[100_000, 1_000_000]`, OR string matching `/^\s*(\d+(?:\.\d+)?)\s*([km])?\s*$/i` whose rounded token value is a safe integer in `[100_000, 1_000_000]` (e.g. `"200k"` → `200000`, `"350K"` → `350000`, `"0.5m"` → `500000`, `"1m"` → `1000000`).
- Anything else (bare `"200"`, `< 100_000`, `> 1_000_000`, `NaN`, boolean, object, bad suffix): fail fast at boot with descriptive config path.
- Normalized to canonical integer tokens everywhere internally so `"200k"` and `200000` never trigger false reloads.

### 3.2 `promptCacheTtl`
Verified against Claude CLI `2.1.322` (`H.enum(["5m", "1h"])`):
- `undefined` / `null`: inherit from next outer scope.
- `"auto"` (case-insensitive, trimmed): stop inheritance; resolve to `null`.
- `"5m"` | `"1h"` (trimmed lowercase): valid.
- Anything else: fail fast at boot with descriptive config path.

## 4. Orchestra Contract (`@shumkov/orchestra@0.14.0`)

Files touched in `/Users/ivanshumkov/Projects/shumkov/orchestra`:
1. **`lib/process/cli-process.js`**:
   - Constructor options: `autoCompactWindow` and `promptCacheTtl` default to **`undefined`** (NOT `= null`!) so legacy callers like `water` see zero behavior change.
   - Validate defensively when `!== undefined`: `autoCompactWindow` must be `null` or a safe integer in `[100_000, 1_000_000]`; `promptCacheTtl` must be `null`, `'5m'`, or `'1h'`; throw `TypeError` otherwise.
   - Store `this.autoCompactWindow` and `this.promptCacheTtl`.
   - `_spawnTmuxClaude`:
     ```js
     const envExtras = { CLAUDE_CODE_RESUME_THRESHOLD_MINUTES: '525600' };
     if (this.autoCompactWindow !== undefined) {
       envExtras.CLAUDE_CODE_AUTO_COMPACT_WINDOW =
         this.autoCompactWindow === null ? '' : String(this.autoCompactWindow);
     }
     if (this.promptCacheTtl !== undefined) {
       envExtras.CLAUDE_CODE_PROMPT_CACHE_TTL =
         this.promptCacheTtl === null ? '' : this.promptCacheTtl;
     }
     ```
   - `reloadReasonsFor(spawnContext)`: returns `[]` while `this.inFlight || this.closed`. Otherwise:
     - If `spawnContext?.autoCompactWindow !== undefined && spawnContext.autoCompactWindow !== this.autoCompactWindow` → push `'auto-compact-window'`.
     - If `spawnContext?.promptCacheTtl !== undefined && spawnContext.promptCacheTtl !== this.promptCacheTtl` → push `'prompt-cache-ttl'`.
   - `_maybeProactiveCompactionWarn` (`cli-process.js:5806-5825`): call `contextPct(usage.total, this.autoCompactWindow ?? undefined)` (`contextPct` defaults to `DEFAULT_WINDOW_TOKENS` when `undefined`).
2. **`lib/process/factory.js`**:
   - Add `'autoCompactWindow'` and `'promptCacheTtl'` to `FORBIDDEN_CODEX_CONTEXT_FIELDS` (`:52-69`) so any accidental leak onto a Codex context throws `CodexBackendNotConfiguredError`.
   - Accept optional `autoCompactWindow` and `promptCacheTtl` resolvers on `createProcessFactory` (static value or `(chatId, threadId, config) => ...`).
   - Precedence MUST check **`!== undefined`** (NEVER `typeof` / `!= null` / `??`), so `ctx.autoCompactWindow === null` cleanly overrides a non-null factory resolver without respawn thrashing:
     ```js
     const resolvedAutoCompactWindow = ctx?.autoCompactWindow !== undefined
       ? ctx.autoCompactWindow
       : resolveFactoryOption(autoCompactWindow, chatId, threadId, chatConfig);
     ```
     (Same for `promptCacheTtl`.)
   - Pass resolved values only into `new CliProcess(...)` (Codex early return at `:525-543` untouched).
3. **`lib/tmux/tmux-runner.js`** (defense-in-depth):
   - Validate `envExtras` keys against `/^[A-Za-z_][A-Za-z0-9_]*$/` and ensure values are strings containing no `\0` (rejecting `undefined` so `VAR=undefined` can never be emitted).
4. **`lib/process/process-manager.js`** (observability nit):
   - Include `from_auto_compact_window`/`to_auto_compact_window` and `from_prompt_cache_ttl`/`to_prompt_cache_ttl` on `cli-config-reload` telemetry when those reasons fire.
5. Bump `package.json` version `0.13.2` → `0.14.0`.

## 5. Polygram Integration (`shumkov/polygram#184`)

Files touched in `/Users/ivanshumkov/Projects/shumkov/polygram`:
1. **`lib/claude-session-tuning.js`** (new pure module):
   - `parseAutoCompactWindow(raw, pathLabel)` and `parsePromptCacheTtl(raw, pathLabel)` using `Number.isSafeInteger` and strict regex/enum checks.
   - `validateClaudeSessionTuningConfig(rawConfig, botName)`: runs at boot **before** `activeBotConfig` overwrites `config.bot`. Validates `rawConfig.defaults`, `rawConfig.bot`, `rawConfig.bots?.[botName]`, and the active bot's `chats[*]` plus object-form `topics[*]` (using `Object.hasOwn` and skipping legacy bare string topic entries like `"100": "Orders"`).
   - `resolveClaudeSessionTuning(config, { chatId, threadId })`: walks `topic (only if threadId != null && chat?.isolateTopics === true && Object.hasOwn(chat.topics || {}, String(threadId))) → chat → config.bot → config.defaults → null`. Returns `{ autoCompactWindow, promptCacheTtl }` (`null` for unset or `"auto"`).
2. **`polygram.js`**:
   - Call `validateClaudeSessionTuningConfig(config, BOT_NAME)` at boot before `config.bot = activeBotConfig(...)` (`:3748`).
   - In `buildSpawnContext` (`:968-1000`, Claude branch only — after Codex early return at `:880-899`): attach resolved `autoCompactWindow` and `promptCacheTtl` (`number | null`, `'5m' | '1h' | null`) to `spawnCtx`.
   - Pass matching resolver callbacks to `createProcessFactory` (`:4497`).
   - Do **NOT** add either field to `SPAWN_IDENTITY_FIELDS` (`lib/db/sessions.js:242`) — changing window or cache TTL preserves `claude_session_id` across `--resume`.
3. **`lib/sdk/build-options.js` & `lib/agents/loader.js`**:
   - In `buildSdkOptions`: apply resolved `autoCompactWindow` / `promptCacheTtl` to `childEnv` — set string value when concrete, `delete childEnv.CLAUDE_CODE_*` when `null` (unified with CLI). Note: `SdkProcess` does not implement `wouldReloadFor`, so `pm: 'sdk'` sessions pick up changes on next cold spawn / `/new` / restart.
   - In `lib/agents/loader.js` (`composeSdkOptions`): use shared `NON_SDK_KEYS = new Set(['agent', 'autoCompactWindow', 'promptCacheTtl'])` across **all three** copy sites (`defaults` `:374`, `chatConfig` `:395-401`, and `topicConfig` `:409-413`).
4. **`lib/handlers/config-ui.js` & `resolveSessionRuntimeView`**:
   - Resolve `{ autoCompactWindow, promptCacheTtl }` inside `resolveSessionRuntimeView` (which already receives `{ sessionKey, chatId, threadId }` at all 3 call sites, avoiding `config-callback.js:792`'s `chatId` drop on Claude topics).
   - Display effective `autoCompactWindow` (e.g. `250k` or `auto`) and `promptCacheTtl` (`1h`, `5m`, or `auto`) in `formatConfigInfoText` **only** when `show === 'all' && !isCodexRuntimeView(runtimeView)` (hidden on Codex, `/model`, and `/effort`).
5. **`package.json`**:
   - Bump `@shumkov/orchestra` pin once `0.14.0` is published.

## 6. Verification Plan

1. **Orchestra unit tests (`orchestra`):**
   - `CliProcess`: accepts `undefined`, `null`, safe int `100_000..1_000_000`, `'5m'`, `'1h'`; rejects invalid values with `TypeError`.
   - `_spawnTmuxClaude`: omits `-e` when `undefined` (legacy `water`), sets `-e CLAUDE_CODE_*=''` when explicit `null`, sets exact strings when concrete.
   - `tmux-runner.js`: rejects invalid `envExtras` keys, `undefined`, and `\0` values.
   - `factory.js`: `ctx.autoCompactWindow === null` overrides a non-null factory resolver with zero respawn drift; Codex context with `autoCompactWindow` or `promptCacheTtl` throws `CodexBackendNotConfiguredError`.
   - `reloadReasonsFor`: detects `'auto-compact-window'` and `'prompt-cache-ttl'`, ignores `undefined`, returns `[]` while `inFlight`.
   - `_maybeProactiveCompactionWarn`: scales percentage denominator to `autoCompactWindow`.
2. **Polygram unit & integration tests (`polygram`):**
   - `lib/claude-session-tuning.js`: parser edge cases (`200000`, `"200k"`, `"0.5m"`, `"1M"`, `"auto"`, rejects `"200"`, `50000`, `2000000`, `"2h"`, `NaN`, booleans); inheritance (`topic > chat > config.bot > defaults > null`); `"auto"` terminates inheritance; `isolateTopics: false` ignores topic overrides.
   - Boot validator validates raw `bot` + `bots[BOT_NAME]` before merge and skips legacy string topic entries (`topics["100"] = "Orders"`).
   - `buildSpawnContext` populates Claude `spawnCtx` and leaves Codex `spawnCtx` untouched.
   - `buildSdkOptions` sets concrete values and deletes `childEnv` keys on `null`; `composeSdkOptions` excludes both keys across `defaults`, `chatConfig`, and `topicConfig`.
   - `/config` UI renders tuning on Claude `show === 'all'`, preserves topic tuning on `config-callback.js` re-render, and hides tuning on Codex / `/model` / `/effort`.
3. **Production verification (after Orchestra + Polygram deploy to `umi-vps`):**
   - Inspect `/proc/<pid>/environ` of live Claude CLI processes for exact `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and `CLAUDE_CODE_PROMPT_CACHE_TTL`; confirm `ephemeral_1h_input_tokens > 0` and earlier auto-compaction on capped chats.
