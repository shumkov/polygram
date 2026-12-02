# Restart, wake and shutdown-card recovery

Three defects seen on 2026-12-02 in Shumabit's photoroom role topic
(`-1004462674958:576`). Times are UTC.

## Evidence

From `shumabit.db` (`external_jobs`, `events`) and the service journal:

| Time | What happened |
| --- | --- |
| 08:22 | Job 898 (`mailbox:m_18dd…`) starts a long turn. |
| 08:46 | Job 899 (`mailbox:m_ba2b…`) is queued behind it ("Session is busy"). |
| 09:52:27 | The 90-minute hard ceiling resolves job 898's turn while Claude is still working. The idle probe fails, so the job is `succeeded` with `inactive=0`. |
| 09:52:29 | `cli-bg-work-detected`; 09:52:30 `bg-work-status running`. |
| 09:52:53 | Signal restart. Its busy check would have answered 0: `in_flight` counts only dispatcher handlers. |
| 09:53:41 | `process-close` of the photoroom CLI. Its work dies with it. |
| 10:43:35 | Job 914 (`m_8835…`, wake) queued: "Previous turn inactivity is not confirmed". |
| 11:26:02 | Deploy restart: "Shutting down (deploy-ipc)". |
| 11:26:17 | `mailbox_submit` of `m_dfd8…` commits its message and job 920. Its card post fails with `DELIVERY_FENCED`. |
| 11:59:13 | A human message spawns the session; job 898 becomes `inactive`. |
| 12:00:52 | Job 899 waits behind the human turn; 914 and 920 wait behind 899. |

No message was lost: jobs 899, 914 and 920 are queued and run once the
session goes idle. What was lost: three hours of delivery, the running work,
and the card of `m_dfd8…`.

## Defect 1: the busy check ignores work no handler accounts for

`buildBusySnapshot` counts only the dispatcher's in-flight handlers. A Claude CLI
session can still be working with no handler: a `run_in_background` shell that
outlived its turn, or Claude still streaming after the ceiling resolved its
turn. The deploy helper and the `shumabit-control` restart proof both read
this check (`polygram-ipc <bot> busy` → `in_flight`).

**Fix.** The busy op also counts every session with no handler whose live
process is still working (`listWorkingSessions(pm, { inFlightHandlers })` in
`lib/queue-utils.js`):

- Orchestra's pin `hasActiveBackgroundWork()` is set. Orchestra sets it only on
  its 5-second watchdog tick once a turn has ended, so a check just after a
  turn ends would miss a fresh shell. A deploy waiting on a busy turn checks
  exactly then.
- So each such Claude CLI process is also probed now (`probeBusyState()`, at
  most 1 s). It counts when Claude is streaming, when a background shell is
  showing, when no pane was captured, or when the probe throws or times out. A
  pre-flight must not guess idle. A probe that could not answer is logged
  (`[busy] <session> counts as working: …`), so a wedged pane holding a
  deploy can be told from real work.
- A process in a turn no handler counts (`inFlight`) is working too.
- Other backends (Codex, SDK) cannot be probed, so they count their turn and
  pin alone. Closed processes count as none. Sessions with handlers are never
  probed. The busy op copies the handler map in the same step the probes skip
  its sessions, so a handler that ends during the probes is still counted.

Snapshot shape:

- `in_flight` is what a restart would interrupt: the handler count plus one
  per working session with no handler.
- Such a session is listed as `{ session_key, in_flight: 1, background: true }`.
- `polygram-ipc <bot> busy` still prints only `{ bot, in_flight }`. The deploy
  helper needs no change and reads the new count.
- The shutdown's `inFlightAtSignal` sample stays handler-only. It measures what
  the restart cost in turns, not what a pre-flight should wait for.

**Rejected: resume the work after a restart.** The work dies with its process.
Rerunning a background job is not idempotent: a long review may already have
written half its output. Its turn had also already ended
(`clean-retirement-snapshot`: `no-active-turn`), so no continuation intent
exists to replay. Waiting is the safe default. An operator who accepts the
loss uses `--emergency-restart-busy`.

**Effects.**

- A shell that never ends (a dev server) holds every deploy until the operator
  decides.
- The deploy skill's checks that treat `in_flight == 0` as quiet, and the
  historical failed-deploy bridge's `== 1` ("sole live handler"), now refuse
  while any role runs such work. That bridge script is not to be rerun anyway.
- The release that ships this fix is still gated by the old daemon's count.

## Defect 2: a closed session never proves its last job finished

A job that ended while its session was not provably idle keeps `inactive=0`.
The claim rule then holds every later job of that session until something
proves the old turn is over. `checkInactive` proves it only from a live
process (or, for Codex, the no-process status): "missing process state … is
insufficient" (`EXTERNAL_JOBS_API.md`). After the restart closed the process,
nothing respawned it. The mailbox's recovery loop (`unrecoveredJobs` →
`prepareRecovery`) covers only `unknown` jobs, and job 898 was `succeeded`.
The queue stayed blocked until a human message spawned the session.

A queued job with no blocker on a closed session already spawns it:
`dispatchTurn` calls `getOrSpawnForChat`. The blocker is the gap.

**Fix.** In `drain()`, the service wakes the blocked session when all of these
hold:

- `checkInactive` fails for a job that ended (`succeeded`, `failed`,
  `interrupted`);
- a job of the same session is queued;
- that session is not paused.

The wake is `recoverInactive(job, confirm)`, the path `prepareRecovery` uses.
It awaits session recovery, takes the session's intent lock, and rechecks
route, pause, shutdown and auth. It spawns a closed session and confirms
inactivity only from a positive idle probe: the positive evidence the API
requires. The next pass claims the queued job.

- `recoverInactive` now probes a live CLI process instead of passing it to
  `getOrSpawnForChat`. Orchestra's `getOrSpawn` kills and respawns an idle CLI
  process whose spawn settings drifted. That would end any background work its
  last turn left running, both for this wake and for the mailbox's existing
  recovery of unknown jobs. Only a session with no live CLI process (none, or
  one left on another backend) goes through `getOrSpawnForChat`.
- An `unknown` job keeps its owner's explicit recovery: the mailbox's
  `unrecoveredJobs` loop, or a notification consumer's `notification_reinspect`.
- One wake per session runs at a time. It runs beside the pass (the pass
  never waits for a spawn) and counts against `maxConcurrent`, because a spawn
  can wait minutes for an LRU slot. Its end schedules a pass: a confirmed
  wake's claims its job, and the freed slot may serve another session. An
  unconfirmed wake backs off from 1 to 30 minutes (as the mailbox's own
  recovery does), since a pass also runs on every submit and settled turn.
- `tick()` also waits for the wakes it started.
- Only a queued job triggers a wake. A restart alone spawns nothing, and nor
  does a session with no waiting work.

**Rejected: treat "no process after boot recovery" as idle.** The documented
invariant forbids it.

**Rejected: widen the mailbox's `unrecoveredJobs` loop to ended jobs.** It
would spawn every such session at boot, whether or not mail waits. It would
also leave other job kinds stuck.

## Defect 3: a card committed during shutdown is never posted

During a deploy's shutdown the IPC server still accepts `mailbox_submit`. The
message and its job commit, so the delivery survives. The card post then meets
the delivery barrier's fence. It is logged and forgotten, and `target_card`
stays NULL. Nothing posts it after the restart, so the role's topic never shows
the message, and the delivered prompt has no card link.

**Fix.** The mailbox records the cards it owes:

- Migration `040-mailbox-card-owed.sql` adds
  `mailbox_messages.card_owed INTEGER NOT NULL DEFAULT 0`, and
  `SCHEMA_VERSION` goes from 39 to 40. Without the bump, `runMigrations`
  returns early on a database already at 39.
- `mirror(row)` sets `card_owed=1` when it queues the target card.
- When the card's step runs, it first checks whether the mailbox has stopped.
  Shutdown calls `mailboxService.stop()` before the fence goes up. If it has
  stopped, the step posts nothing (neither the card nor, later, its sender's
  copy) and the card stays owed. A target post that started before the stop
  is not owed again, so its sender's copy still goes out from this daemon.
- Otherwise the step clears the flag as the post starts. A post that started
  is never owed again, because it may have reached Telegram (a lost receipt,
  or a daemon killed mid-send).
- If the daemon exits before the step runs, the flag stays set.
- `start()` (once per daemon) takes each owed row in commit order, clears its
  flag (so a card the mirror no longer posts is not owed forever) and calls
  `mirror(row)`. That posts the target card, then the sender's copy as
  configured, and records `target_card`. The IPC server opens before the
  mailbox starts, so a message can be accepted, and its card queued, first:
  rows this daemon already mirrored are skipped. A row that fails to mirror
  is logged and does not stop the others or the start.
- Boot runs `externalJobService.start()` and `mailboxService.start()` in one
  synchronous step, and the drain's first pass waits for `setImmediate`. So
  the pending card is registered before the queued delivery is dispatched: the
  delivery waits for the card (up to `cardWaitMs`) and carries its link.
- A failure to set or clear the flag is logged and never blocks delivery or
  the other posts.

**Rejected: detect `DELIVERY_FENCED` and owe the card again.** `sendRichCard`
falls back to HTML after a failed rich attempt whose outcome may be unknown.
A fenced fallback therefore does not prove that nothing was sent.

**Rejected: refuse mailbox writes once shutdown starts.** agent-org would
retry a transient refusal on its next tick. But agents' own `mailbox_send` and
`mailbox_reply` in a deploy's retirement window would fail too, where today
their message is durable.

**Gap left open:** a post that started before shutdown and was then fenced is
lost, as today. The fence goes up only after ingress and handler settlement,
so that window is short.

## Failure modes

- A wake whose spawn fails or stays unproven is logged by `recoverInactive`
  and retried with a 1 to 30 minute backoff.
- A paused session, a changed route, shutdown or an expired login refuses the
  wake, as it does for `prepareRecovery`.
- Busy over-reporting: stuck work or a failing pane probe holds deploys. This
  is by design, and the operator overrides it.
- A card owed by a message whose mirror is now off is cleared at start and not
  posted.

## Tests

Each red test fails on the code before the fix for the stated reason. Guards
pin a choice and pass on both.

1. `tests/ipc-cli.test.js` (red): the `polygram-ipc <bot> busy` command the
   deploy helper runs prints `in_flight: 1` for a session whose background work
   outlived its turn.
2. `tests/ipc.test.js` (red): the production handler set lists that session
   as `background: true`. A source test pins the `polygram.js` wiring.
3. `tests/queue-utils.test.js` (red): snapshot arithmetic, and
   `listWorkingSessions`. It covers a shell not yet pinned, a pinned shell, a
   turn with no handler, streaming, and probes that cannot answer (logged).
   Idle, closed and SDK processes are excluded, and sessions with handlers are
   never probed.
4. `tests/mailbox-delivery.test.js`:
   - (red) after a job ends without an inactivity proof and no process
     remains, a later wake to that role is delivered. Before the fix it stays
     queued and no recovery runs. Nothing is woken while no work waits.
   - (red) an unconfirmed wake waits a minute before it tries again.
   - (red) a slot freed by an unconfirmed wake serves another session at
     once, not at the minute timer.
   - (guard) an `unknown` delivery is never woken over by the drain.
5. `tests/external-jobs-runtime.test.js` (red): recovery probes a live CLI
   process without respawning it, and spawns a closed one or one left on
   another backend.
6. `tests/mailbox-mirror.test.js`:
   - (red) a card committed during shutdown is posted once by the next
     daemon, with its sender's copy and `target_card`.
   - (red) a card the stopped daemon never reached is posted by the next one,
     but one whose post had started is not.
   - (red) a sender's copy follows a target post that started before the
     stop.
   - (red) a card queued before `start()` is not posted again as owed.
   - (guard) a card that failed any other way is not re-posted.

## Verification beyond unit tests

After deploy:

- `polygram-ipc shumabit busy` reports `in_flight ≥ 1` while a role runs a
  background shell with no turn.
- No job stays "Previous turn inactivity is not confirmed" while its session
  has no process.
- Jobs 899, 914 and 920 from the incident are delivered.
