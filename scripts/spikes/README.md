# Real-Claude compatibility gates

These scripts exercise the installed Claude executable and are not run
by `npm test`: they require authenticated Claude access, tmux for CLI
scenarios, and API tokens.

## Pinned-version matrix

`claude-2.1.283-matrix.json` is the auditable old/new contract. It
keeps the adapter comparison on `claude-sonnet-4-6` at medium effort,
runs every `2.1.220` comparator before `2.1.283`, and finishes with two
candidate-only cells: a projection proving that `opus` resolves to
`claude-opus-5-5`, and the system-prompt snapshot contract.

Behaviour that legitimately differs between CLI releases is declared per
attested CLI version under `expectations` (wrapper provenance, delayed-MCP
modes with and without the auto-background opt-in, subagent `task_updated` count, CLI-contract `task_reminder` count,
the `opus` resolution, and the Workflow size default with the byte anchors
that prove it in that exact binary). Every cell is judged by the entry for
the version its executable attested, never by whether it sits on the old or
candidate side. A version without an entry blocks the matrix before any
run starts. Moving the pin means adding the new version's entry and
dropping the one that is no longer compared.

The legacy/default matrix holds the installed SDK constant (`sdkVersion` in the
manifest). The separate .322 acceptance manifest instead declares exact
`sdkRuntimes.old/candidate` identities and requires `--old-sdk-root <absolute SDK
package directory>` and `--candidate-sdk-root <absolute SDK package directory>`.
A gate-only Node24 preload resolves both ESM and CJS SDK imports to that side's
attested package without editing package pins. The same recorded gate source
runs actual .283/.283 and .322/.322 pairs. Persisted load proofs and source hashes
are checked after every child and again before accepting retained evidence.
The b796 crossed old-SDK/new-CLI failure remains FAIL. See the
[matched-pair spec](../../docs/CLAUDE_MATCHED_SDK_GATE_SPEC.md) for the source-backed
.322 task lifecycle policy and required distinct-agent attribution witness.

For the pending .283/.322 evaluation, the separate
`claude-2.1.322-discovery.json` contains provisional candidate expectations.
Select it with `--manifest /absolute/path/to/claude-2.1.322-discovery.json`
and `--version candidate`. Discovery rejects unfiltered runs and
`--accept-run` before creating artifacts or launching a child; its summaries
are non-authoritative. The selected absolute path and exact content hash
are runner-owned child inputs. The default accepted manifest is unchanged.
See [the expectation dossier](../../docs/claude-322-discovery-dossier.md)
before requesting provider calls. A separate reviewed `claude-2.1.322-matrix.json` now describes acceptance
expectations after observation. It requires the candidate background MCP cell,
which failed discovery; the manifest does not claim compatibility or permit a
pin change. A full unfiltered comparison must run on its recorded signed gate
commit. Keep the default accepted manifest unchanged.

The local API-error and mailbox stubs put only bypass consent into each
fresh project's `.claude/settings.local.json`, which is included by
`--setting-sources project,local`. Explicit Channels-unavailable output
reports `BLOCKED` (exit 2) before sending a prompt. These fixtures still
need supported Channels account/feature authorization; a local model stub
does not enable that prerequisite. Use isolated HOME, Keychain/network
denial and a private tmux server for credential-free preparation. The two local
stubs support explicit `--keep-artifacts` to retain only their owned fixture and
project files, plus hook snapshots through the recorded pre-shutdown cutoff;
resource shutdown still runs. Existing authenticated local-stub starts remain
BLOCKED when the CLI rejects Channels for the fixture provider presentation.

Preserve and attest the old executable outside both mutable binary
trees before running the candidate. Then run:

```sh
node scripts/spikes/run-claude-gate-matrix.mjs \
  --old-bin /absolute/path/to/claude-2.1.220 \
  --candidate-bin /absolute/path/to/claude-2.1.283 \
  --artifact-base /absolute/private/artifact-directory
```

The runner stops on the first `FAIL` or `BLOCKED` cell. A driver that
proves its own precondition absent exits 3 with a `NOT-APPLICABLE`
sanitized result; that cell is reported separately (`notApplicableCount`),
does not stop the run, and is accepted only for the snapshot cell. Use
`--version old|candidate` and `--scenario <id>` only for diagnosis or
an explicit rerun; a filtered summary is marked non-authoritative.
The artifact base must be a dedicated absolute directory with mode 0700;
the runner never changes permissions on an existing directory.

After reviewing and accepting a complete authoritative `PASS`, delete
the private evidence while retaining each `sanitized-result.json` and
the matrix summary. The acceptance pass also removes the isolated gate
sessions from Claude's external `~/.claude/projects/` store; their exact
gate-owned cwds are recorded privately and preflighted before deletion:

```sh
node scripts/spikes/run-claude-gate-matrix.mjs \
  --old-bin /absolute/path/to/claude-2.1.220 \
  --candidate-bin /absolute/path/to/claude-2.1.283 \
  --artifact-base /absolute/private/artifact-directory \
  --accept-run <run-prefix>
```

The matrix covers:

- current Orchestra `CliProcess` readiness, reply, fold/queue,
  multiline input, interruption, warm continuation, and file reply;
- native Workflow direct delivery and forced direct-failure fallback
  after launch-turn closure, with foreign-topic checks;
- delayed MCP twice per version: without `CLAUDE_AUTO_BACKGROUND_TASKS`, the
  path production runs (declared foreground on both `2.1.220` and `2.1.283`),
  and with the opt-in (declared native background). The runner clears any
  inherited value, applies only the manifest's opt-in (which must be common
  to both sides), derives each driver's `--expected-mode` from the attested
  version's expectations, and correlates the task/tool-use lifecycle. A
  version may waive the opt-in path, with a required one-line reason, as
  `known-regression` (a deterministic upstream failure) or `not-gated` (too
  unreliable to gate). A waived cell is not scheduled, and every matrix
  summary lists it under `waivedCells`; acceptance requires that exact list
  plus every other cell. Both pinned versions waive it: `2.1.283` fails the
  backgrounded task deterministically, and on `2.1.220` Sonnet 4.6 sometimes
  answers the completion notification with thinking only. Production never
  sets the opt-in, so the default path runs on both versions and can never be
  waived;
- SDK PostToolBatch, subagent attribution, resume, compaction, and
  tool-less completion;
- worker-wrapper provenance on both sides and the separate Opus 5.5
  production-default projection. The public SDK does not emit the Workflow
  size default, so that projection binds the declared value to the
  version's semantic anchors in the exact SHA-attested candidate
  executable. From `2.1.283` the default is plan-dependent (`medium`, or
  `small` on Pro plans); the anchors cover both the documented text and the
  Pro branch. The expected `medium` assumes the gate account is not on a Pro
  plan; a run from a Pro account would need `small` declared instead;
- the system-prompt snapshot contract through Orchestra's `CliProcess`.
  Each leg spawns with display hint A, answers one turn, strictly resumes
  the same session with display hint B, and reports which hint the prompt
  carries. `system-prompt-snapshot-launcher.mjs` rewrites Orchestra's
  `--system-prompt-snapshot off` to `on` before exec-ing the provenance
  wrapper. The control leg records and resumes with the snapshot on. The
  test leg records with it on, then resumes through the normal launch
  (snapshot off), as a restarted production chat does, and must see B. The
  cell passes when the control still sees A; when the control also sees B,
  recording is not active for the account and the cell is `NOT-APPLICABLE`
  instead of `PASS`. Both transcripts and the leg markers stay private, and
  the matrix re-derives both observed hints from them on validation and
  acceptance.

For every old/new cell, the runner also compares privacy-safe normalized
lifecycle evidence. Cells use strict shape equality by default. The CLI
contract runs twice per version and compares its same-version results before
all four old/new pairings. Each run must first match the manifest's exact
35-row session-pivotal and 21-row transport-hook baselines. The
session-pivotal projection leaves out `total_tokens_reminder` attachments:
the service injects these context-usage reminders a varying number of times
even on an unchanged binary, and nothing downstream reads them. Every other
attachment stays pivotal.
Context attachments a version writes once per session are declared under
that version's `passiveSessionAttachmentCounts`: each type must occur exactly
its declared count anywhere in the session stream and is then removed, so a
missing, duplicated, or renamed record fails while its racy position does not.
Both versions must count the same types. `2.1.283` counts `instructions`,
`session_context`, `date`, `credential_org`, `remote_session_change`,
`environment`, `model`, and `deferred_tools_record` once each; Claude writes
them while the first channel prompt arrives, so real runs place them before
or after it. `2.1.220` counts each as zero. These rows are passive (no parser
event comes from them), so they need no removal proof. The nested Opus
Workflow additionally counts the version's `opusPassiveSessionAttachmentCounts`
(`auto_mode`, the bypass-mode steer Claude adds for Opus, once on `2.1.283`);
the Sonnet cells never accept it. SDK semantic comparisons ignore
`commands_changed`, an ambient notice whose presence after a query's init
depends on when Claude's command catalogue finishes loading.
Rows that are identical to others elsewhere in a stream are instead declared
under `projectedInsertions`, keyed by the policy's `baselineId`, as exact
index and record pairs that must sit at exactly that index before removal.
`2.1.283` declares the `UserPromptSubmit` it now fires for the prompt folded
into the third CLI turn; `2.1.220` declares none. Each run may then
remove exactly the number of reviewed `task_reminder` rows its version declares
(one on both `2.1.220` and `2.1.283`); either version may also remove at most
one interrupt-correlated `hook_cancelled`. One source-bound composite proof must
show that every removed row's parser push is empty, every retained input line
emits the same event batch, and final flush is unchanged. The runner
independently checks the private transcript hash. Unknown or malformed
normalized rows, missing/false/stale proof evidence, and any other projected
difference fail the gate.

Every run requires `CLAUDE_GATE_BIN` and
`CLAUDE_GATE_EXPECTED_VERSION`; the matrix runner supplies those plus
unique run ids and both CLI/SDK selectors. Versions that declare
`wrapperRequired` also use `CLAUDE_CODE_PROCESS_WRAPPER` to attest Claude
self-spawns.

## Other operational spikes

These remain standalone and are not part of the pinned-version
compatibility matrix:

```sh
CLAUDE_GATE_BIN=/absolute/path/to/the/pinned/claude \
CLAUDE_GATE_EXPECTED_VERSION=x.y.z \
CLAUDE_GATE_ARTIFACT_BASE=/absolute/private/artifact-directory \
node scripts/spikes/clean-restart-resume.mjs
node scripts/spikes/auth-expired.mjs  # DESTRUCTIVE: revokes OAuth
node scripts/spikes/boot-replay.mjs   # DAEMON ONLY: kill mid-turn + restart
```

`cli-api-error-stub.mjs` runs the pinned CLI under `CliProcess` against a
local HTTP stub (500 / 401 / 500-then-success), pointed at it through the
same launcher seam production uses for CLIProxy. It makes no paid call. It
checks that a turn whose model request keeps failing ends promptly with
`CLAUDE_API_ERROR`. Re-run it on every pin bump, because it depends on CLI
behaviour that is not a compatibility contract:
- the `StopFailure` hook and its `error` enum;
- `prompt_id` shared across a turn and its folds but new for a queued prompt;
- several queued prompts run as one query, ended under the last `prompt_id`,
  with their UserPromptSubmit lines written in order;
- `agent_id` only on sub-agent events;
- no `StopFailure` on a recovered retry or a C-c.

It copies the pinned binary into its own temp dir, removed at exit. Never
point `ORCHESTRA_CLAUDE_VENDOR_DIR` at the daemon's live
`~/.local/share/polygram/claude-bin`: vendoring deletes every other version
in that directory, so a run against a candidate pin would delete the deployed
binary.

Modes and flags are listed in its header. Cover at least
`--mode fail --max-retries 5 --inject --followup`,
`--mode fail --max-retries 5 --inject --inject-count 3`, `--mode flaky`,
`--mode subagent` and `--mode fail --interrupt-after 5000`. See
`docs/0.41-cli-api-error-surfacing-spec.md`.

`mailbox-two-roles.mjs` runs two role sessions as pinned CLIs under
`CliProcess` against the real mailbox, external-jobs and IPC stack over a temp
SQLite DB. Its dedicated tmux server (`tmux -L pgmbx`) starts without
`POLYGRAM_IPC_DIR` / `POLYGRAM_IPC_SECRET`, as when the daemon does not own the
tmux server, so the agent's injected `msg.js` command must work on its own.
- `--model stub` (default, no paid call) scripts every turn through a local
  `/v1/messages` stub that runs the exact injected command. It checks:
  the envelope reaching the target, role stamping, ask → reply → a quoting
  asker turn, one notice for a silent target, the `maxDepth` refusal, one
  mirror post per message, and overlapping turns in two sessions.
- `--model real` uses the machine's Claude login with haiku and synthetic
  prompts. It checks one ask, exactly one reply, no acknowledgement
  ping-pong, and prints turn and token counts. It exits 2 (skipped) when the
  login is unavailable.

It keeps the pinned binary, cwds, hook files, the DB and the bridge's log
mirror (via the bridge's HOME) in a mode-0700 temp dir. The IPC directory lives
under the home directory, because Polygram's IPC refuses temporary
directories. Both are removed at exit, together with the sessions'
`~/.claude/projects` entries. Run it before deploying mailbox changes and on
every pin bump. See `docs/session-mailbox-spec.md`.

`codex-mailbox.mjs` runs one session on the pinned Codex binary under
Orchestra's `CodexProcess`, provisioned with polygram's production profile
(`polygram-trusted`, `inherit = "none"`, the IPC directory as a daemon-secret
root), against the real mailbox, external-jobs runtime and IPC over a temp
SQLite DB; the other session is a recording stand-in. The model is a loopback
Responses provider with a synthetic key (no credentials, no model call) that
scripts code-mode `exec_command` calls with the exact injected `msg.js`
command. It checks `directory` and an ask from a Codex turn, a reply and an
ask running as Codex job turns (Codex replying with the job's command), a job
deferring while a Codex turn runs, and a superseded command being refused.
Pass `--binary <pinned codex>` and `--probe-root <non-temporary dir>`. Run it
before deploying mailbox changes and on every Codex pin bump. See
`docs/CODEX_MAILBOX_SPEC.md`.

`clean-restart-resume.mjs` is the opt-in, authenticated gate for the
clean-restart resume-plus-`continue` rollout. It verifies the exact installed
Orchestra contract, retires a live eight-step CLI turn after step five, strictly
resumes the same Claude session, and checks that only steps six through eight
run. It also rejects reply-bearing output, pending/ambiguous delivery, and a
missing JSONL. Config drift is deterministic Polygram policy covered by the
clean-resume coordinator and source-wiring tests. The gate consumes model usage
and leaves private evidence beneath the supplied mode-0700 artifact directory.

`talk-page-layout.mjs` checks the voice call Mini App page in headless
Chrome at phone sizes from 320 to 430 px wide, portrait and landscape, and in
Telegram Desktop's 480×800 Mini App frame: the
call starts by itself against a stub voice client, the stage is driven at
full voice level, nothing it draws touches the canvas edge, and the stage,
its status line and an open task's chip stay inside the viewport and above
the call buttons. With `--persona <dir>` (a directory from
`polygram-talk-persona`) it checks the persona screen in place of the orb:
the user's and the agent's voices draw waves, a task opens, and a
screenshot is kept for each state. It needs a local Chrome (`--chrome <path>`, `CHROME_BIN`,
or Playwright's chrome-headless-shell) and no network; screenshots go to
`--out`.

Conventions:

- Each script prints **PASS** or **FAIL** at the end and `process.exit`s
  with 0 / 1 accordingly.
- Reviewable results contain event shapes, counts, hashes, versions,
  and checksums only. Raw streams and session files stay mode 0600
  beneath mode-0700 run directories.
- Side-effects (cwds, OAuth token state) are documented in the file
  header.
- Tests that mutate production state (auth-expired, boot-replay) are
  marked DESTRUCTIVE and require explicit confirmation.
