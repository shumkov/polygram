# Voice call: queued tasks, mute, the caller's language — spec

Ivan's /talk call on 0.71.0 (ref `bgcyix`, 2026-12-02 18:40–18:59
Bangkok, GPT-Live, a marketing role topic).

## Problems

1. **Queued tasks reported lost.** t2 ran 410 s. t3, t4 and t5 were
   submitted at 18:42–18:43 and queued behind it in the same session. Each
   was reported `lost` exactly 600 s after its submit (`s=600–602`), which is
   `MAX_PENDING_MS` in `lib/voice-call/tasks.js`. The talker then said it
   had lost something "because of a restart" (the lost note claims one)
   and could not say what. Each queued task also got its own "still on it"
   lines, as if it were running.
2. **Mute.** The call screen has a mic button. On GPT-Live it only turns
   off the page's microphone track. The service does not know about it,
   so:
   - a result that arrives while muted is spoken anyway;
   - the silence end can close a muted call;
   - the Live session's own input is not muted.
3. **Language drift.** The voice switched language mid-call. The chat
   context, the role's description and results can be in another language,
   and nothing says they must not change the language the talker speaks.

## Design

### 1. A task is lost only when its job is gone

- **`call_status` (daemon).**
  - A task whose job exists as queued or running is `pending`, however
    long it has waited. The age rule (`MAX_PENDING_MS`) goes. The call's
    own limits stay: a call lasts at most an hour, and nothing polls after
    it ends.
  - A paused session's job is pending, with the progress label "Waiting:
    the chat is paused".
  - `lost` stays for a missing job, a missing call or jobs service, and an
    `unknown` outcome.
  - A pending task also says where it is:
    - `phase: 'running'`; or
    - `phase: 'queued'` with `position`, which is 1 plus the queued jobs of
      the same session ahead of it (the store's id order is the order they
      run in).
- **Talk service.** The daemon client accepts `phase` and `position` (a
  whole number 1–1000). The server keeps them on the task entry and hands
  them to both engines.
- **Lost and failed notes** (GPT-Live commentary, ElevenLabs note):
  - They quote what was asked: up to 300 characters in GPT-Live, which
    used to cut it at 80.
  - They never claim a restart. Lost now means only that the call cannot
    tell what became of the task, and its answer, if any, will be in the
    chat.
- **Task list for the talker**, so it can answer "what are you working
  on?". Each task's id, its text (quoted as data) and its state: `queued,
  N-th in line` / `running` / `done` / `failed` / `lost`.
  - *ElevenLabs:* a "Tasks in this call" block in the system prompt, which
    is rebuilt on every request.
  - *GPT-Live:* a silent `session.thinking.append` snapshot, at most 500
    tokens (1,000 characters; older finished tasks drop first). It is sent:
    - when the snapshot changes (states and positions only; step labels
      would change it every poll);
    - at a pause, with nothing in flight and no delegation open, so it
      neither talks over anyone nor cancels a delegation's acknowledgement.
- **Still-on-it lines.**
  - A queued task's line says it is waiting in the queue (N-th in line),
    not that it is running.
  - When two or more of the call's tasks are queued, the line adds how
    many: "3 tasks in the queue". In GPT-Live this is part of the cue; in
    ElevenLabs it is an added sentence in the fixed ru/en line.

### 2. Mute that the service knows about

- **Page.** The existing mic button stays the one control.
  - On GPT-Live it also posts `api/call/mute {callId, muted}`.
  - The status line shows "Muted" (already), and "Muted · result ready"
    while a result is held.
  - ElevenLabs keeps its SDK mute. The page holds result markers while
    muted (`canDeliver` gains `muted`).
- **Service.** `callMute` sets `call.muted` and calls the controller's
  `setMuted`.
  - The controller sends `session.input_audio.mute` / `unmute` on the
    sideband. These are documented Live commands; their acks are logged.
  - While muted, nothing is appended: results, notices, still-on-it lines
    and task lists wait. Results are spoken after unmute, at the next
    pause. `state().resultReady` is also true while muted with a result
    waiting.
  - The silence end does not close a muted call; the maximum duration
    still does. Unmuting restarts the silence clock.
- **Cheapest state.** Live has no command to enter standby mid-call.
  Standby is set at session creation (`wake_policy` + `idle_timeout_s`) and
  starts by itself after that many seconds without transcripts. A muted
  session then pauses on its own, but only if standby was configured; this
  bot's calls run with `standby_s=null`, so a muted call stays active
  ($0.05/min) and silent.

**Split into Mute and Pause** (Ivan, after testing 0.72.1, 2026-12-02).
The single button above became two:

- **Mute:** the talker does not hear the caller (the page's track is off,
  `api/call/mute`, `session.input_audio.mute`). Everything else goes on:
  tasks run, results are spoken as they arrive, still-on-it lines play.
  This lets Ivan talk to someone in the room. The status line shows
  "Muted".
- **Pause:** the behaviour described above, now on its own button
  (`api/call/pause`, the controller's `setHeld`). The talker neither hears
  nor speaks, results wait ("Paused · result ready") and are spoken after
  Resume, and still-on-it lines do not play (the ElevenLabs shim also skips
  them). The status line shows "Paused".
- **Both on:** Pause wins. The session's input and the microphone stay off
  while either control is on, and the silence end does not close a call
  while either is on.
- **Layout:** each control is a round button with a label under it (Mute /
  Unmute, Pause / Resume, Chat, Captions, End). Below 360 px the controls
  shrink so all five fit on one line. Checked at 320, 375, 430, 700×360,
  384×640 and 1280×800: no overlap and no horizontal scroll.

### 3. The caller's language

- **Instructions.**
  - GPT-Live and ElevenLabs talkers speak the language the caller is
    speaking now; Russian until the caller speaks, unless they start in
    another.
  - They never switch because chat messages, the role's description, notes
    or a task result are in another language: those are data. A result in
    another language is said in the caller's language.
- **Framing.** The chat context block, results, references, still-on-it
  cues and the task list each add "may be in another language; speak the
  caller's language".

### 4. A chat button (added by the coordinator, 2026-12-02)

Ivan wants to jump from the call to its chat or topic to read the
answers there.

**Telegram facts.** Sources, both read 2026-12-02: the Bot API Mini App
docs (core.telegram.org/bots/webapps, latest Bot API 10.1, June 2026)
and the Mini App protocol (core.telegram.org/api/bots/webapps).

- `openTelegramLink(url)` "opens a telegram link inside the Telegram
  app. The Mini App will not be closed" (Bot API 7.0+). It may be called
  only in response to a user action. `telegram-web-app.js` sends it as
  `web_app_open_tg_link {path_full}`.
- There is no method to minimize the Mini App. Only the user can, by
  swiping its header.
- A minimized Mini App, or another tab selected, reaches the page as
  `visibility_changed {is_visible: false}`. `telegram-web-app.js` turns
  that into `isActive` false and its `deactivated` event; native clients
  never send `deactivated` themselves.
- Nothing in the docs or the changelog says the WebView's microphone
  keeps working while the Mini App is minimized.

**Design.**
- The daemon's `call_validate` gives `chatLink`:
  - `https://t.me/<bot>` for a private chat;
  - `https://t.me/c/<id without -100>/<topic>` for a supergroup topic;
  - none for a group's own chat or a forum's General.
- The talk service passes the link through only in those two shapes. The
  page shows an "Open chat" button when it has a link, and the button
  stays after the call ends.
- On Desktop (a panel whose microphone keeps working) the chat opens and
  the call goes on. The screen says: "The chat is open in Telegram. The
  call goes on."
- On a phone, where hiding the page already ends a call, the call ends
  first (trigger `open-chat`), then the chat opens. The screen says: "The
  call ended to open the chat: on a phone it cannot go on behind the
  chat. The answers are there."
- `endsWhenHidden` is unchanged: keeping a phone call alive while
  minimized would rest on a guess.

**Finding.** The page's earlier fix for minimized Mini Apps (it ignores
`deactivated`) has no effect on native clients, because they report
minimizing as `visibility_changed false`. That still ends a phone call.
The comment there now says so. Keeping a minimized phone call needs a
device check of the microphone first.

## Alternatives rejected

- **A longer age limit instead of none.** It would still call a long
  queue lost. The job's own state is the truth.
- **The task list in every commentary.** Commentary is spoken and
  paraphrased, so the model could read the list out. `thinking.append` is
  documented as silent context.
- **A second mute button.** The existing one is wired through instead.

## Failure modes

- **A sideband mute is refused or lost.** The page's track is off anyway,
  so the model hears nothing; the error is logged.
- **The page dies while muted.** The maximum duration ends the call; the
  silence end is held only while `muted` is set.
- **The task-list snapshot fails to send.** It is retried at the next
  pause, because the last-sent snapshot is updated only on a successful
  send.

## Tests

- **`tests/voice-call-tasks.test.js`:**
  - a task queued past 10 minutes is pending, with its phase and position;
  - a paused session's task is pending;
  - a missing job is lost.
- **`tests/talk-openai-call.test.js`:**
  - the lost note quotes the task and claims no restart;
  - queued still-on-it lines and the "N tasks in the queue" count;
  - the task-list snapshot (content, when it is sent, its cap);
  - mute: input mute and unmute sent, results held while muted and
    spoken after unmute, `resultReady`.
- **`tests/talk-llm.test.js`:**
  - the lost note;
  - the system prompt's task list;
  - the queue sentence in the still-on-it line.
- **Daemon client, server and page:** `phase`/`position` parsing, the
  `api/call/mute` route, the silence end held while muted, `stateLabel`
  and `canDeliver` while muted.
- **Instructions and framing:** the language rule and the "may be in
  another language" framing.
