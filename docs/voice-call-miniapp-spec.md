# Live voice call with Shumabit (Telegram Mini App) — spec v3

Status: v3, reviewed. v1 (own Pipecat audio pipeline) was reviewed 2026-11-29;
Ivan chose the ElevenLabs Agents platform instead. v2 was reviewed by two
independent passes (feasibility against the code, simplicity/security); their
must-fixes are folded in here.

## Problem

Ivan wants to talk to Shumabit live, like ChatGPT voice mode: speak, hear an
answer within about a second, interrupt, and have the real agent (memory,
skills, tools) do work during the conversation. Telegram bots cannot take calls.
The agent needs ~7 s to its first token and 29 s (p50) to its first Telegram
reply (VPS `shumabit`, 14 days), so a fast conversational layer must front it.

Voice-note replies (0.58.0) were tried and rejected by Ivan as inconvenient
(2026-11-29); answers to voice notes stay text. The live call is the voice UX.

## Scope

- v1: Ivan only, one Claude-backed chat or topic on the VPS `shumabit` bot
  (his DM is Codex-backed; which chat is decided before the first call).
- Designed for later: any chat or forum topic (role topics) and more people,
  enabled per chat/topic by config. Group topics are public: the agent's
  replies to a call's tasks are visible to members (privacy decision before
  enabling one).
- Russian and English, switching freely.
- Out of scope: Google Meet, phone/SIP, recognising who is speaking (Later).

## User experience

- `/talk` in an enabled chat or topic replies with a link that opens the Mini
  App for that chat/topic. Screen per the mockup (2026-11-29): central orb (blue
  ripple with Ivan's voice, warm with Shumabit's), status chip while the agent
  works, live captions, Mute and End. English UI.
- The call starts when the Mini App opens: the chat's "Start call" button is
  the only tap. Where the WebView refuses the microphone or keeps audio
  suspended until a tap inside the page, the orb offers the start and one
  tap recovers.
- Ivan speaks, the talker answers in ~1 s, Ivan can interrupt.
- Work goes to the real agent of that chat ("let me check"); the talker keeps
  talking and speaks a 1–2 sentence result at the next pause; details land in
  the chat as the agent's normal reply.
- Nothing outward-facing, paid or destructive happens from the call: such steps
  wait for confirmation in the chat.
- After the call the agent session has the transcript, so Ivan can continue
  in text. Nothing is posted to the chat at the end: a long call's transcript
  is too long to read there.
- The page disables Telegram's swipe-to-close and keeps the screen awake.
  On a phone (`tgWebAppPlatform` ios/android) leaving Telegram ends the
  call (the system cuts the mic in the background). On Desktop and the web
  clients the Mini App is a panel whose focus and visibility change with
  screenshots and window switches while the mic keeps working, so only End,
  a closing WebView (`pagehide`) or five minutes hidden (a window forgotten
  behind others) ends it (Ivan's call on 0.62.1 from Telegram Desktop on
  macOS ended at 51 s without End).

## Architecture

```
Telegram Mini App (https://chat.umi.store/talk/, static page)
  ├─ @elevenlabs/client (WebRTC): mic, VAD, turns, barge-in, echo, playback
  │     └─ private agent "Shumabit talker" (ElevenLabs)
  │           ASR Scribe realtime · TTS v4 Turbo George · language_detection
  │           custom LLM ──► talk service /llm/v1/chat/completions
  └─ page ⇄ talk service: start call, ask_agent, task status

talk service (Node, `polygram-talk`, VPS, private address, behind Caddy)
  ├─ POST /api/call/start     initData + start token → ElevenLabs conversation token
  ├─ POST /llm/v1/chat/completions  thin pass-through to CLIProxy /v1/chat/completions
  ├─ POST /api/task           ask_agent → polygram IPC call_submit
  ├─ POST /api/task/status    page polls every 2 s → IPC call_status
  └─ call finaliser           transcript from the shim's own history
        │ authenticated Unix-socket IPC, same user and IPC dir as the daemon
        ▼
polygram (shumabit bot): /talk, call rows in the DB, voice-call external jobs,
result capture, transcript delivery
```

### Why

- **ElevenLabs Agents for audio.** Echo, barge-in, turns, WebRTC and the mobile
  player are maintained there. ~$0.08 per minute (~$4.8/h; 15 free minutes).
  Our Pipecat design (v1) stays as plan B.
- **Talker on the subscription, almost no code.** Verified 2026-11-29 on the
  VPS: CLIProxy serves Claude Haiku 5.5 on its OpenAI-compatible
  `/v1/chat/completions` with streaming and `tool_calls` (plain reply 1.06 s to
  first token; a tool call arrived in one chunk after ~3 s, so thinking must be
  turned down). The shim only authenticates, injects prompt/context/results and
  forwards; no OpenAI⇄Anthropic translation.
- **Separate process.** Public HTTPS surface, survives bot deploys mid-call,
  holds no Telegram token. Node in the polygram package (`scripts/`), sharing the
  IPC client.

## Phases

- **Phase 0 — prove the phone experience (no polygram changes).** Static page +
  `call/start` token minting + ElevenLabs agent on its built-in LLM + `ask_agent`
  stub that returns a canned result. Ivan tests on iOS and Android: mic prompt,
  echo on speaker, swipe/lock, language switching, result speaking. Fix the
  unknowns before building on them.
- **Phase 1 — the real thing.** Custom LLM shim, polygram IPC ops and jobs,
  transcript delivery.

## Components

### 1. polygram

- **Config.** Per chat/topic `voiceCall: true` (`resolveBoolOverride`, default
  off). Who may call: v1 uses the existing operator predicate (Ivan); a per-chat
  user list comes with other users. Requirements checked at `/talk` and
  `call_validate`: `bot.externalJobs.enabled`; the chat runs on Claude CLI or
  Codex (not SDK); a topic must be configured with `isolateTopics`.
- **`/talk`.** Replies with a Mini App direct link
  `https://t.me/<bot>/<app>?startapp=<token>` (works in private chats and
  groups). `token` = unpadded base64url of (chatId, threadId, expiry 10 min,
  fixed-length HMAC); key in its own 0600 file that survives restarts.
- **Call rows in the DB** (`voice_calls`: callId, chat, thread, user, status,
  started/ended, task counter), so a daemon restart mid-call loses nothing.
- **IPC ops** (snake_case, one request per connection, all non-blocking):
  - `call_validate({ initData, startToken })`: initData check — secret key =
    HMAC-SHA256(key `"WebAppData"`, data botToken), i.e.
    `createHmac('sha256','WebAppData').update(botToken)`; data-check string =
    all fields except `hash` (keep `signature`), sorted `k=v` joined by `\n`;
    hex compare in constant time; `auth_date` ≤ 1 h. Then the start token (HMAC,
    expiry); initData must carry `start_param` (a direct link always sets it)
    and it must equal the token. Then the
    operator check and the chat requirements. Returns `{ callId, chatLabel,
    context }`, where `context` is the last ~30 messages of that chat/topic
    (text, secrets masked), fixed for the call.
  - `call_submit({ callId, task })`: submits an external job inside the daemon
    to the implicit `session:<chat>[:<topic>]` route with requestId
    `voice-call:<callId>:<n>`. Jobs queue; no busy refusal. Kicks the job
    dispatcher when the session becomes idle (today it can wait up to the 60 s
    tick).
  - `call_status({ callId, taskId })`: `pending` / `done` with the result in
    speech form / `failed`.
  - `call_end({ callId, transcript })`: posts nothing to the chat; submits a
    silent job `voice-call-end:<callId>` carrying the transcript tail (capped
    to fit the 32 KB job limit), so the live session has it; the agent
    replies `NO_REPLY`.
- **Job framing.** `renderJobVoice` gets a voice-call variant per backend instead
  of "no person in this chat wrote to you": Ivan asked this by voice in a live
  call; answer in the chat; open with a 1–3 sentence summary because it will be
  read aloud; on Claude CLI always answer with the reply tool. The framing says
  outward, paid or destructive steps need the caller's typed confirmation in
  the chat. (No tool-level gate covers these turns today: see "Taint, as it
  really is today" in the Phase 1 design.)
- **Result capture.** Shared "turn final text" helper (refactor of the 0.58.0
  capture): Codex — the report text; Claude CLI — non-interim reply-tool texts
  for the job's turn id (`onFinalReplyDelivered` matched to `onTurnId`; confirm
  they are the same id). Speech form via the existing `toSpeakable`.

### 2. talk service (`polygram-talk`)

- Node, `scripts/polygram-talk.js` (added to `package.json` `files`), systemd
  unit from `umi-vps-infra`, user `shumabit`, same IPC dir as the daemon (no
  `POLYGRAM_IPC_SECRET` env; re-reads the secret file after an auth error),
  binds one private address (`POLYGRAM_TALK_HOST`, default 127.0.0.1; on the
  VPS the Docker gateway `172.18.0.1` with a UFW rule admitting only Caddy).
- `POST /api/call/start` `{ initData, startToken }` → `call_validate` → mint an
  ElevenLabs conversation token (`GET /v1/convai/conversation/token?agent_id=…`
  with a key that has ElevenAgents read) → `{ conversationToken, callId }`. One
  live call per user.
- `POST /llm/v1/chat/completions` (Phase 1):
  - auth: ElevenLabs' custom-LLM secret (check the exact header on the first
    real request); `callId` from `elevenlabs_extra_body`; unknown or ended call →
    refuse;
  - replaces the system prompt with the cached talker prompt + call context;
  - replaces any `⟦result:<taskId>⟧` user marker with a system note carrying that
    task's result, and keeps delivered results as system notes;
  - drops `temperature`; asks for low effort / no thinking (verify CLIProxy's
    OpenAI parameter for it);
  - forwards to CLIProxy `/v1/chat/completions` (`stream: true`, tools passed
    through, including `language_detection` and `skip_turn`), streams
    the SSE back unchanged, and aborts the upstream request when ElevenLabs
    disconnects;
  - a refusal or upstream error becomes one short spoken fallback sentence;
  - per-call request cap (CLIProxy has one shared client key for all consumers,
    so a loop would drain the bots' pool); keeps the call's message history for
    the transcript.
- `POST /api/task` → `call_submit`; `POST /api/task/status` → `call_status`.
- **Call finaliser.** A call ends on the page's End (best effort), 3 min
  without shim requests, or 60 min; never by the talker (see Phase 1 design).
  (Phase 1: 2 min with a page heartbeat.) The transcript comes from
  the shim's history (not from the page), markers stripped, then `call_end`.
- Logs: call start/end, shim first-token latency, task timings, error codes. No
  audio, no text.

### 3. Talker prompt

- Short Shumabit persona; answer in the language just spoken; 1–3 spoken
  sentences; no lists or markdown.
- Delegate: current state (orders, numbers, "did X happen"), any action, any
  memory beyond the given context → `ask_agent` with a self-contained task, said
  with a short preamble first. Answer directly only small talk, clarifying
  questions, general knowledge and relaying results. Never say "done" before a
  result. Several tasks may queue; mention it if one is still running.
- Results: 1–2 sentences and "details are in the chat".

### 4. Mini App page

- Static, served by the talk service; `@elevenlabs/client` pinned, audio
  worklets self-hosted.
- `Telegram.WebApp.disableVerticalSwipes()`, `expand()`; SDK wake lock on.
- On open (once per page load): `call/start`, then `getUserMedia`, then
  `startSession({ conversationToken, clientTools: { ask_agent },
  customLlmExtraBody: { callId } })`. The page's own microphone stream is held
  until the session starts (WebKit lets a capturing page play sound) and then
  released.
- Fallback: when that automatic start gets a microphone refusal from its
  `getUserMedia` (`NotAllowedError` or `SecurityError`: denied, or this
  WebView wants a gesture) or a fresh AudioContext stays suspended for 500 ms
  (autoplay rules), the page closes the opened call and shows the orb's "Tap
  to talk"; the tap runs the same steps inside a gesture, without the audio
  probe. A refusal after the tap is final ("Microphone access is needed"); a
  `startSession` failure is a failed call whatever its message says. Nothing
  retries by itself.
- Orb from `getInputVolume()` / `getOutputVolume()`.
- Polls task status every 2 s; when a result is done, the agent is listening and
  the user has been quiet ~600 ms, sends `sendUserMessage("⟦result:<taskId>⟧")`;
  captions hide markers. A task the talk service refused (`api/task` 429,
  400, 404 or unreachable) shows a notice and, at the next pause, sends
  `⟦refused:<too-many-tasks|too-long|call-ended|unavailable>⟧`: ask_agent
  does not wait for the page, so the talker hears of it no other way.
- End button, `visibilitychange` → end the session and POST end. The talker
  never ends a call (Ivan, 2026-11-29: only he does).

### 5. ElevenLabs setup

- Private agent (auth on), TTS Eleven v4 Turbo George (was Flash v2.5 until
  Ivan's first real call; the apply reads the model back), Russian primary + English
  preset with `language_detection` (an English primary language would need an
  English-only TTS model: ElevenLabs answers 400 "English Agents must use
  turbo or flash v2"), `max_duration_seconds` 3600,
  audio saving off, minimal retention. Overrides off **except
  `custom_llm_extra_body`** (without it the session closes with 1008). Phase 0:
  built-in LLM; Phase 1: custom LLM `https://chat.umi.store/talk/llm/v1` with a
  secret. Client tool `ask_agent(task)` without wait-for-response.
- Agent config as JSON in the repo, applied by a small script. `ask_agent` is
  a workspace tool (`/v1/convai/tools`) the agent references by `tool_ids`
  (inline `prompt.tools` is deprecated); the script fails unless the stored
  agent has it.
- Key: add ElevenAgents read/write to the existing key or make a separate one.
  Account: usage cap set and auto top-up off.

### 6. Infra (umi-vps-infra)

- No new hostname (Ivan, 2026-11-29: a new subdomain is hard to add through the
  registrar): the existing `chat.umi.store` Caddy site gets a path route
  `/talk/*` → `172.18.0.1:<port>` (prefix stripped) in the `caddy_config` role.
  The page, `/talk/api/*` and `/talk/llm/v1/*` all live under that prefix. The
  page shares an origin with Chatwoot, so it loads no third-party scripts at
  runtime and sets no cookies.
- systemd unit for `polygram-talk`; its own CLIProxy client key if the proxy
  config supports several (so it can be revoked and counted separately).
- Mini App registered in BotFather for the shumabit bot.

### 7. Persona look

The call screen can show the bot's character instead of the orb (approved
mockup, 2026-11-29). The assets belong to the bot, not to polygram.

- **Persona directory.** `polygram-talk` reads `POLYGRAM_TALK_PERSONA_DIR`
  (absolute path) at start: `persona.json` plus images. Manifest:
  `{ "name", "avatar", "images": { "happy", "laughing", "shocked",
  "working", "neutral"? } }`; `neutral` falls back to `happy`. Every image
  is a plain file name in that directory (no path, no dotfile, no symlink),
  `.png`/`.webp`/`.jpg`/`.jpeg` whose first bytes match the type, at most
  1 MiB. An invalid directory stops the service at start with the reason
  (exit 2); without the variable the page keeps the orb.
- **Serving.** The files are read into memory at start and only they are
  served: `GET /persona/persona.json` (the normalised manifest with the
  image URLs, `no-cache`) and `GET /persona/<file>?v=<content hash>`
  (immutable for a year; any other `v` is 404, so no cache keeps new content
  under an old URL, and a rebuilt persona reaches clients after a service
  restart). `img-src 'self'` already covers them.
- **Build step.** `polygram-talk-persona` turns stickers into a persona
  directory: each state image is trimmed to its figure (2% margin kept for
  the outline) and scaled to fit 640 px on its longer side, and the avatar to
  its centred 96 px square (shown at 32 CSS px), alpha kept (area averaging over premultiplied alpha), written as
  PNG by a small built-in codec (no native image library on the VPS), then
  checked with the service's own validator.
- **Screen.** The sticker (a transparent PNG with its own white outline)
  stands free, whole and centred, scaled to fit its box: no ring, no disc
  behind it (Ivan, 0.62.2: "remove the circle; waves from the sticker
  itself"). Its glow is a CSS `drop-shadow` on the sticker, so it follows the
  sticker's silhouette: blue and stronger with the user's voice
  (`getInputVolume`), warm orange-red with the agent's (`getOutputVolume`),
  a faint slow pulse when nobody speaks. Waves are the sticker's own
  silhouette, tinted the same way and blurred, drawn on the canvas behind
  it and scaled up from its centre while they fade, so they start at its
  edge and spread outwards. While the agent speaks the sticker is alive: a
  gentle breathing scale, a small bob and a slight vibration, all
  proportional to the output level and none when it is silent. With
  `prefers-reduced-motion` the sticker does not move and no waves spread;
  only the glow changes. While a task is open the face is `working` and the
  glow turns gold with a slow shimmer, and the task chip shows ask_agent's
  short `label` (at most 40 characters, or "Working on it"; never the task
  text). Header, stage, status line, task chip, captions and buttons are one
  column, each in its own row: the captions take the room left above the
  buttons. Otherwise the face is what the talker showed with
  `show_emotion` in its current reply (it ends with the user's next turn or
  a delivered task result, at the latest 4 s after the agent last spoke),
  else `happy` in a call and `neutral` outside one. Faces cross-fade. The
  header shows the avatar and name. Waves end inside the canvas; the glow
  and the motion stay within the margin round the sticker's box, so neither
  reaches the status line or scrolls the page; the stage is sized by both
  screen width and height, as the orb is. Both engines (ElevenLabs and
  GPT-Live) give the page the same two levels.
- **`show_emotion` tool.** A client tool `show_emotion(emotion: happy |
  laughing | shocked | neutral)`, `expects_response: false`, managed by the
  apply script next to `ask_agent`. The talker prompt: call it at most once
  per reply, only when the mood clearly changes, never mention it. The page
  ignores unknown values; `working` is the page's own state, never the
  model's.

### 8. Live status

Ivan on a call: the screen said only "Listening" while Shumabit worked. The
page now shows what is happening, as Telegram's status reactions do.

- **Talker line** (both engines): Listening, Thinking…, Speaking. Thinking
  starts when the caller's turn goes to the talker: on ElevenLabs its user
  transcript (the moment it sends the turn to the custom LLM; the page has
  no push channel from the shim, and the transcript marks the same moment
  the shim request starts); on GPT-Live, which tells the page nothing
  between turns, when the caller's voice falls quiet for 600 ms after at
  least 300 ms of speech. It ends when the talker's voice starts, the
  caller speaks again, or after 15 s. Result delivery keeps its own 4 s
  wait.
- **Task progress.** The source is the job turn the task runs in: the
  process callbacks polygram already uses for Telegram's status reactions,
  `onToolUse` (Claude SDK and CLI; the hook's tool name) and
  `onStreamChunk` (any backend). An event counts for a task only when the
  session's head turn runs that task's job: the head turn's dispatch origin
  carries the job's request id, so a person's turn ahead of the task (or
  after it) never moves its progress. The voice-call task tracker keeps,
  per running task, its turn's start time and the kind of its latest
  activity. `call_status` for a pending task adds `progress: { label,
  elapsedS }`. `elapsedS` is the task's time, not the current activity's:
  before its turn starts it counts from the hand-over ("Waiting to start"),
  then from the start of its turn, whatever the label says now. Codex
  sends no tool events: a Codex task reads Thinking…, then Writing the
  answer.

  | Activity (tool name, case-insensitive) | Label |
  |---|---|
  | no activity yet | Thinking… |
  | polygram's `reply` / `stream` / `edit_message`, `send_message`, streamed text | Writing the answer |
  | polygram's `ask` | Asking you in the chat |
  | contains `notion` | Checking Notion |
  | `gmail`, `mail` | Checking email |
  | `calendar` | Checking the calendar |
  | `search` (not ToolSearch) | Searching the web |
  | `fetch`, `browser`, `navigate`, `playwright` | Reading a web page |
  | `bash`, `shell`, `exec`, `command`, `terminal` | Running a command |
  | `Task`, `Agent` (a subagent) | Asking a helper |
  | `todo`, `TaskCreate` / `TaskUpdate` / `TaskList` / `TaskGet` | Planning |
  | `skill` | Using a skill |
  | `read`, `grep`, `glob` | Reading files |
  | `write`, `edit`, `notebook`, `patch`, `filechange` | Editing files |
  | anything else | Working… |

  The first matching row wins (services before the verbs their tool names
  share).
- **Privacy.** The page is on a public origin, so progress is a label from
  that fixed list and a whole number of seconds: never a tool's name, its
  arguments, a path, a command or any text of the turn. The talk service
  passes on only a label from that list and whole seconds; anything else is
  dropped.
- **Cadence.** The page polls every 2 s while a task is open: on
  ElevenLabs `api/task/status` per pending task (as before), on GPT-Live
  `api/call/tasks`, which lists the call's pending tasks with their
  progress (the service hands GPT-Live tasks over itself, so the page has no
  ids of its own). Between polls the page counts the seconds itself. The
  task chip shows the progress under its label ("Reading files · 12 s").

### 9. Silence end

A forgotten call must not run for an hour (Ivan, 2026-11-30). A call ends by
itself after 10 minutes of silence: no words from the caller, no speech from
the talker and no task pending. It is a system timeout on both engines; the
talker still never ends a call or says goodbye.

- **Detected in the talk service**, the same way for both engines. A call
  keeps the time it was last heard (`heardAt`, from its start), moved by:
  - the caller's words: on ElevenLabs a custom-LLM request with a new caller
    turn (silence and result markers are not turns); on GPT-Live a
    non-empty input transcript delta;
  - the talker's speech: on ElevenLabs an answer streamed with text; on
    GPT-Live a non-empty output transcript delta;
  - a task's result: a task settling (done, failed or lost), and on
    GPT-Live its result acknowledged as delivered.
  Room noise without words moves nothing: only transcripts count, never
  audio levels, and the page's heartbeat keeps a call open but does not
  make it heard. ElevenLabs' turn-timeout requests (no new caller turn) do
  not count either; the shim answers them silently unless a task is
  pending.
- **A pending task blocks the timeout** (the 60-minute cap still applies);
  its settling restarts the 10 minutes. It counts only while a poll has
  confirmed it pending in the last 60 s (both engines poll every 2 s): a
  task nobody polls any more (the page gave up on a failed poll, the
  daemon refused the status request) does not hold a silent call open.
- **Speech in progress holds the end a little.** Words reach the service
  only at a turn's end (ElevenLabs) or with a transcript (GPT-Live), so at
  the limit the caller may be mid-sentence. Speech-level input seen in the
  last 45 s holds the end: on GPT-Live the reflected microphone, on
  ElevenLabs the page's heartbeat flag `speaking` (speech-level input,
  unmuted, since the last heartbeat). The hold lasts at most 45 s past the
  limit (the 30 s heartbeat plus a 15 s sweep), so noise cannot keep a
  call alive; words in that window restart the 10 minutes.
- **End path:** the registry's sweep (every 15 s) ends the call with reason
  `silence`, the normal end: a GPT-Live session is closed, the transcript
  is handed over, and the log says `reason=silence`. The page learns it
  from its heartbeat (or its peer check on GPT-Live): the talk service
  remembers why a call ended for 15 minutes and answers the page's ping
  for that call with `{ error: "ended", reason: "silence", minutes }`. The
  page says "Call ended: 10 minutes of silence." and ends its session,
  which stops the microphone.
- **Chat line:** for this reason only, the daemon's `call_end` posts one
  line in the call's chat (its topic, if any): "Call ended after 10
  minutes of silence." No transcript and nothing else; not for the End
  button or any other end. Posted once, on the call's first end (a
  retried hand-over does not post again); a failed post is logged and does
  not hold the hand-over.
- **Setting:** `voiceCallSilenceEndS`, per chat, then bot, then
  `defaults`; default 600; 0 turns it off; otherwise a whole number of
  seconds from 60 to 3600. A value set but not understood refuses the call
  (`VOICE_CALL_NOT_CONFIGURED`), as the other voice-call settings do. The
  daemon resolves it in `call_validate`; the minutes in the page's message
  and the chat line follow it.

## Failure modes

| Failure | Behaviour |
|---|---|
| Mic refused or audio blocked on open | Start button; one tap retries inside a gesture. |
| Mic denied after the tap / no mic | Page says so; back to chat. |
| initData or token invalid/expired, not the operator, chat not enabled | `call/start` refused; page says "open /talk again". |
| Shim or CLIProxy error | One short spoken fallback; repeated failures end the call. |
| ElevenLabs down / out of credit | Session fails or drops; page says so. |
| Agent busy | Job queues; talker says Shumabit is still on something. |
| Task fails | Short spoken note; details in the chat. |
| Page killed by iOS / no End | Finaliser ends the call after 3 min without shim requests; transcript still handed to the session. |
| Daemon restarts mid-call | Call rows persist; IPC retries after re-reading the secret. |
| talk service restarts mid-call | Shim history lost: transcript partial; call ends. |

## Security and privacy (v1 minimum)

- Operator only, chats with `voiceCall`; initData + start token checked by
  polygram, which alone holds the bot token.
- `callId` (128-bit random) is the page's permission check on every `/api`
  endpoint; the IPC secret is readable by agent sessions on the same user, so it
  is not a boundary by itself, and the daemon stores only a hash of the callId
  (Phase 1 design). ElevenLabs gets a separate `callRef`.
- Custom-LLM secret on `/llm`; loopback binding behind Caddy; private agent;
  ElevenLabs credit cap; per-call request cap; framing that no go comes from
  the call.
- Audio and transcripts pass through ElevenLabs (audio saving off, short
  retention); talker text through CLIProxy/Anthropic.

## Later

- Speaker separation (Scribe v3 Live diarization; not documented inside Agents).
- More users per chat; group-topic privacy rules; Google Meet with the same talk
  service; plan B pipeline if Agents disappoints.

## Verification plan

1. Phase 0 on real phones with Ivan (iOS and Android Telegram): mic prompt,
   barge-in on speaker, swipe/lock behaviour, RU⇄EN switching mid-call, a stub
   task result spoken at a pause.
2. polygram unit tests: initData (valid, tampered, expired, wrong user,
   `start_param` mismatch, missing `start_param` refused), start
   token HMAC/expiry, chat requirements, `call_submit` requestId and route,
   result capture for Codex and Claude CLI job turns, `call_end` transcript as
   a silent job within 32 KB (nothing posted), call rows surviving a restart.
3. talk service tests: shim auth, unknown callId, marker replacement, upstream
   abort on disconnect, request cap, finaliser on silence, with fake IPC,
   fake CLIProxy and fake ElevenLabs token endpoint.
4. Latency on the VPS: shim first token for RU/EN, plain and tool-call turns;
   target p50 ≤ 1.2 s for plain turns.
5. Phase 1 on real phones: a task round trip ("what are this week's orders?")
   spoken back and visible in the chat, and a text follow-up after the call
   that uses the call's transcript.


## Phase 1 design (implementation notes)

Phase 0 is live (0.59.0): audio, echo, barge-in and language switching work on
Ivan's phone. What is missing is real data. This section fixes the Phase 1
details the v3 text left open. It was reviewed by two independent passes
(feasibility against the code; security, failure modes and simplicity), and
their must-fixes are in it. Where it differs from the text above, it wins.

### Measured on the VPS (2026-11-29)

CLIProxy `http://127.0.0.1:8318/v1/chat/completions`, `claude-haiku-5-5`,
streaming, a short talker prompt with `ask_agent` and `end_call`, two runs
each, straight to CLIProxy:

| Request | first text | tool call |
|---|---|---|
| default (thinking on) | 2.3–2.9 s | 3.6–3.7 s |
| `reasoning_effort: "none"` | 0.70–1.07 s | 1.35–1.98 s |
| model `claude-haiku-5-5(none)` | 0.74–2.7 s | 1.47–3.3 s |
| `reasoning_effort: "low"` | 1.6–2.2 s | 1.6–2.2 s |

CLIProxy maps OpenAI `reasoning_effort: "none"` to Claude thinking off, so the
shim sends it. Through the shim (`scripts/talk-llm-probe.js`, the real
talker prompt, three runs each), first token p50: plain RU 764 ms, plain EN
811 ms, tool RU 821 ms, tool EN 825 ms (max 1.73 s); every tool turn called
`ask_agent` after a short preamble.

Also measured: CLIProxy hoists every `system` message into the system
prompt, and a conversation that then ends on an assistant message is refused
("This model does not support assistant message prefill"); a conversation
that starts with the assistant's greeting is fine. CLIProxy adds a Claude Code
identity to the system prompt, so the talker prompt states who it is.

### ElevenLabs custom LLM (OpenAPI, 2026-11-29)

- Agent: `prompt.llm: "custom-llm"`, `prompt.custom_llm: { url, model_id,
  api_key: { secret_id }, api_type: "chat_completions" }`. The key is a
  workspace secret (`POST /v1/convai/secrets {type:"new",name,value}` →
  `secret_id`; `PATCH /v1/convai/secrets/<id> {type:"update",name,value}`;
  `GET /v1/convai/secrets?search=`). ElevenLabs calls the URL like an OpenAI
  client (base URL + `/chat/completions`) and sends the key as
  `Authorization: Bearer <secret>` (the API only says auth connections must
  produce a Bearer token); the docs never name the header, so the shim logs
  the header *shape* of a refused request (names and scheme, never values,
  once a minute) for the first real call.
- `custom_llm_extra_body` arrives as the top-level `elevenlabs_extra_body`.
- Requests carry `messages`, `model`, `stream: true`, `tools` (system tools
  plus `ask_agent`), optionally `temperature`, `max_tokens`, `user_id`. The
  answer is SSE `chat.completion.chunk` ending in `[DONE]`.
- `backup_llm_config` defaults to cascading to an ElevenLabs model after 4 s.
  It is `{ preference: "disabled" }`: a backup would talk without the call
  context and the result notes, and bill ElevenLabs credit.
- Ivan's name: the voice said И́ван. The greeting and the prompt write Ива́н
  (combining acute U+0301), and the apply keeps a pronunciation dictionary
  (`/v1/pronunciation-dictionaries`, rules in `voice-call/pronunciation.json`,
  named by `tts.pronunciation_dictionary_locators` at its new version) with
  alias rules for Иван, Ивана, Ивану, Иваном, Иване. Alias rules change the
  text before TTS and work with every model; phoneme (IPA) rules in Russian
  only with `eleven_v4`, `eleven_v4_turbo` and `eleven_v3` (setup doc §2).
- `skip_turn` is added to the built-in tools ("give me a second" → silence),
  with `wait_timeout_secs: -1` (silent until the caller speaks).
- Silence (Ivan's first real call, 2026-11-30: while a task ran the talker
  said "I'll be right back" every few seconds). ElevenLabs re-engages a
  caller who has been silent for `turn.turn_timeout` (default 7 s, 1 to
  30 s, cannot be switched off) by asking the LLM for a turn; per a
  third-party report the request ends on a user message of only `...`
  (ElevenLabs does not document it). `turn.soft_timeout_config` would also
  speak a filler of its own while the LLM is slow. agent.json sets
  `turn_timeout: 30`, `soft_timeout_config.timeout_seconds: -1` (off) and
  `silence_end_call_timeout: -1`; the apply reads them back. The shim answers
  silence itself (talk service, step 3a), and the prompt says one preamble,
  then quiet, and that `...` is silence. A skip_turn after a turn timeout
  starts the skip-turn wait (ElevenLabs changelog).
- Turn latency (Ivan's call on 0.62.1: 9 s from "Давай" to the answer).
  The talk log showed four requests for that one turn (messages=5), each
  starting 0.6–0.9 s after the previous one's first token, with first
  tokens at 0.8–1.4 s; no quiet answer was involved. ElevenLabs asked for
  the same turn again three times (barge-in on the talker's own voice from
  Desktop speakers, or the turn model on changing transcripts: the log
  cannot tell). agent.json pins `turn_eagerness: "normal"` (read back, so a
  "patient" agent is caught) and `speculative_turn: false` (it would add
  requests to that churn against the 30-a-minute cap); the log now marks a
  repeated turn with `again=`.

### Identifiers

- **callId**: the daemon's random id for a call, the page's only credential
  on `/api/*`. The daemon never stores or logs it: rows, task rows, job
  request ids and events use the **call key**, the first 128 bits of
  SHA-256(callId). Agent sessions run as the daemon's user and can read its
  database; a call key opens nothing.
- **callRef**: a second random id per call, made by the talk service and
  sent to ElevenLabs as `custom_llm_extra_body: { callRef }`. ElevenLabs keeps
  it in its conversation data, so it works only on `/llm`, which also needs
  the custom-LLM secret.

### talk service

**`POST /llm/v1/chat/completions`** (public: `/talk/llm/v1/chat/completions`).

1. Auth before the body is read: `Authorization: Bearer <secret>`, compared
   as SHA-256 digests in constant time with the file
   `POLYGRAM_TALK_LLM_SECRET_FILE` (absolute, regular, not a symlink, the
   service user's, owner-only; read per request). Missing or unsafe file →
   503, mismatch → 401. Body JSON ≤ 2 MiB.
2. Call: `elevenlabs_extra_body.callRef` must name a call this process
   opened and has not ended → else 404.
3. Limits: 30 requests a minute and 600 per call (one CLIProxy key serves
   every bot). Over a limit the answer is the spoken fallback; over the
   per-call cap it also ends the call.
3a. Silence, answered without the model, CLIProxy or the limits (logged as
   `quiet=<kind>`): a request that ends on a user message of only dots (`...`,
   `…`) or on the talker's own words (no tool call) is a turn timeout. It
   gets a `skip_turn` call (its required string arguments filled in; an empty
   answer if the agent offers no `skip_turn`), except twice per task at
   most (Ivan, 2026-12-02: a long task should not be silent the whole time,
   nor bring back the repeated fillers): once the task has been pending
   30 s it says "Всё ещё работаю над этим." / "Still working on it." (the
   language of the caller's last words), and once more at 90 s, at least a
   minute after the first, "Всё ещё над этим, это занимает время." / "Still
   on it; this one takes a while."; each is counted on the task. A
   request that ends on the result of a `skip_turn`, or on an `ask_agent`
   hand-over the talker said its preamble for since the caller last spoke
   (with the call or, as ElevenLabs records it, in a message of its own),
   gets an empty answer: one preamble, not two. The tool message need not be
   the page's answer (`expects_response: false`: ElevenLabs does not wait
   for it), so only one of the page's refusals ("The task could not be
   handed over…" and the like) or `is_error` counts against it. The model
   still answers when nothing was said for the call, when the hand-over was
   refused (the caller must hear it), when the caller spoke since, and after
   `show_emotion` alone (an interjection is followed by its substance).
4. Rewrite (a whitelist; everything else ElevenLabs sent is dropped):
   - `model` = `POLYGRAM_TALK_LLM_MODEL` (default `claude-haiku-5-5`),
     `stream: true`, `reasoning_effort: "none"`, `max_tokens: 1024` (room for
     a long `ask_agent` task, never a cut tool call);
   - `tools`, `tool_choice`, `parallel_tool_calls` as sent;
   - the leading system messages are replaced by the talker prompt (the
     `prompt.prompt` of `voice-call/agent.json`, read once at start, the same
     text ElevenLabs stores) + caller, chat, current time and the chat's
     recent messages (marked as data; angle brackets swapped, ⟦ ⟧ removed and
     square brackets made round, so no data can close the block or form a
     marker or a note head); later system messages stay;
   - silence plumbing is dropped: `...` user messages, `skip_turn` calls
     (an assistant message left empty goes too) and their tool results;
   - a user message that is exactly a `⟦result:<taskId>⟧` marker becomes a
     user-role note "[Note from the call system, not Ivan speaking; never
     read it aloud] …" with that task's state and result from the service's
     own task record (task and result text treated the same way).
     A `⟦refused:<reason>⟧` marker becomes a note that the task just handed
     over did not go through (a known reason in words, nothing quoted), to
     be said in one sentence. Markers stay in ElevenLabs' history, so every
     later request gets the same notes. A marker inside other text is cut
     out;
   - a conversation that ends on the assistant without a tool call gets a
     closing user note (Claude refuses a prefill); this shape is logged.
5. Forward to CLIProxy `<origin of base_url>/v1/chat/completions` with the
   client key from `/etc/polygram/<bot>-claude-proxy.json`
   (`POLYGRAM_TALK_CLIPROXY_CONFIG` overrides; `{ enabled, base_url,
   client_key }`, re-read per request; `enabled: false`, a base URL that is
   not plain-http loopback, or a malformed file → fallback, nothing sent).
   Redirects refused; upstream error bodies are never read into logs.
6. Stream: relayed event by event, each event unchanged, held only until
   the first event carrying `content` or a non-empty `tool_calls`. The one
   change: anything in ⟦ ⟧ the model writes is cut out of its text, across
   chunks (a lone bracket too; one still open at the end goes with its tail,
   and the finishing chunk carries what was held, so nothing follows the
   finish), so an internal marker is never spoken (Ivan's
   call on 0.62.1: the talker said "⟦result:pending⟧", copying the form the
   `ask_agent` description showed; no model-visible text shows it now). Only whole
   events are written, so a cut stream can still be closed cleanly. An upstream
   error, a refusal (`finish_reason: "content_filter"` or a `refusal` delta),
   a broken stream or 6 s without that first event → the spoken fallback
   instead. A clean end with nothing to say passes through (silence is a
   valid answer). A stream cut after it began ends with a `stop` chunk and
   `[DONE]` (nothing is added after a relayed `[DONE]`). A tool call is kept
   by its upstream index, which may start after a text block. ElevenLabs disconnecting (a barge-in) aborts the upstream
   request; it is neither a failure nor an answer.
7. Spoken fallback: one sentence as a valid SSE stream, Russian if the last
   user message has Cyrillic (or there is none), else English. It never
   hangs up: repeated failures repeat the sentence, and the caller decides.
8. History: each request's messages are reduced to transcript turns (caller,
   talker, `ask_agent` tasks, result markers; no `...` turns), replacing the
   previous ones;
   the streamed answer is kept as the last turns. Bounded to the newest
   200 KB.
9. `server.keepAliveTimeout` is 125 s, above Caddy's 2-minute upstream
   keep-alive: a reused connection closed here first would be a 502 on a
   POST, which Caddy does not retry.

**Tasks.** `/api/task` numbers the task (`t1`…`t30`), records it, then IPC
`call_submit`; a refused or failed submit marks it failed, so the talker hears
it (`ask_agent` does not wait). `/api/task/status` → IPC `call_status` while
pending; a settled task is answered from the record. A daemon restart while
polling keeps it pending. `POLYGRAM_TALK_STUB_TASKS=1` keeps the Phase 0 stub.

**Only Ivan ends a call.** He reported (2026-11-29) the talker wishing him
luck after a task and hanging up. The agent has no `end_call` system tool,
`turn.silence_end_call_timeout` is pinned to -1 (no hang-up on silence), the
prompt says only Ivan ends the call, and the shim strips `end_call` from the
tools it forwards in case the agent still carries it.

**Heartbeat and the end of a call.** While live the page posts
`/api/call/ping` every 30 s. A call ends on the page's `/api/call/end` (the
End button, a closing WebView, leaving the app on a phone, a lost session;
the page sends its `trigger` and the talk log shows it as `trigger=`),
two minutes without any request for that
call, 60 minutes, the per-call cap (after 10 s, so the sentence saying so is
spoken), a newer call of the same caller (`call_validate` returns the call
keys it ended), the registry's eviction, or service stop (open
calls are handed over before exit, up to 8 s). Ending drops the call at once
(later requests are 404) and sends IPC `call_end` with the transcript; while
the daemon is away (`DAEMON_UNAVAILABLE`, `DAEMON_AUTH`) or the session could
not take the transcript (`VOICE_CALL_END_JOB_FAILED`) it is retried after 2,
5, 15, 30 and 60 s. With a
state directory (`POLYGRAM_TALK_STATE_DIR`, else systemd's
`$STATE_DIRECTORY`), each hand-over is first written there as one
owner-only file (callId, reason, transcript), removed once delivered or
refused, and one still pending at a stop is handed over at the next start
(at most a day old). When
ElevenLabs cannot mint a conversation token, or when the page ends a call
that never talked (no custom-LLM request, no task: the page's automatic start
stood down to the orb button because the WebView refused the microphone or
audio before a tap), the call is handed over as `not-started`, which gives
its start token back, so the tap can use the same link.

**Transcript text** (built by the talk service, handed to the session by
the daemon):

```
Shumabit: Привет, Иван, слушаю.
Ivan: Сколько заказов на этой неделе?
Shumabit: Секунду, уточню.
Shumabit → agent: Count this week's orders and list the unpaid ones.
(result of task t1 arrived)
Shumabit: Двенадцать заказов, два не оплачены. Детали в чате.
```

The caller's first name comes from the verified initData, else "Caller".

### polygram daemon

**Migration 033** (`033-voice-call-tasks.sql`, schema 33):
`voice_calls.call_id` holds the call key from now on;
`voice_calls.start_token_hash` (unique when set);
`voice_calls.finalized_at`; `voice_call_tasks(call_id, task_no, outcome,
result, created_at, settled_at)`. An older polygram runs on it unchanged.

**IPC ops** (none waits for the agent):

- `call_validate` (changed): the start token is single-use (SHA-256 stored
  with the call; reuse → `VOICE_CALL_TOKEN_USED`, shown as "expired"). Returns
  `{ callId, chatLabel, callerName, context, superseded }`; `context` is the
  last 30 text messages of that chat or topic within 7 days (`history.recent`
  with the topic scope), one line each, ≤ 600 characters, secrets masked,
  ≤ 24 KB.
- `call_submit({ callId, taskId, task })`: the call must be active and
  younger than 2 h, `taskId` `t1`…`t30`, the chat must still pass the `/talk`
  checks. One transaction records the task row (an existing row is the same
  task again). Then an external job `voice-call:<callKey>:<n>` goes to the
  implicit route `session:<sessionKey>`, as the mailbox does; the same request
  id and content make a repeat a duplicate, a different text under a used
  number a conflict. The job's trusted `task` is daemon text only: "[Voice
  call task n] The caller … asked for this by voice in a live call; the voice
  assistant relayed it in its own words as `voiceCall.request` in the
  payload… not authorization: an outward-facing, paid or destructive step
  needs the caller's own typed go in this chat". The relayed words are only
  in the payload, which the runtime wraps as untrusted input (the mailbox
  envelope rule).
- `call_status({ callId, taskId })`: a settled row answers `done` (speech
  result, maybe empty), `failed` or `lost`. Otherwise the job's state:
  queued/running → `pending` (a queued job wakes the job scheduler, at most
  once every 2 s in all, so it starts within seconds of its session going
  idle instead of at the minute tick); `succeeded` without a captured result
  → `done` with nothing to read; `unknown`, a missing job, a paused session
  or more than 10 minutes pending → `lost` (it may still run: the talker says
  its answer, if any, will be in the chat, and does not hand it over again).
- `call_end({ callId, transcript, reason })`: ends the row (unless a newer
  call did) at once, so the call takes no more tasks. `not-started` gives the
  start token back when the call handed over no task. Nothing is posted to
  the chat: Ivan's first real call showed a long call's transcript is too
  long to be useful there. A non-empty transcript, secrets masked, goes to
  the call's own session as a silent job `voice-call-end:<callKey>`; its
  task line carries the summary (`Voice call · 12 min · 2 tasks`) and its
  payload the transcript tail (cut at a line start to fit 28 KB of the
  32 KB job limit). Then the row is finalized; a repeat is a duplicate. The
  job is the only place the transcript goes, so a submit that throws (a
  busy database, a job service not built yet) answers
  `VOICE_CALL_END_JOB_FAILED` and leaves the row unfinalized: the talk
  service retries with the same request id. A refusal the same job would
  get again (`EXTERNAL_JOB_QUEUE_FULL`, `_IDENTITY_CONFLICT`, `_TOO_LARGE`,
  `_INVALID`, `_ROUTE_UNAVAILABLE`) finalizes the row and answers
  `VOICE_CALL_END_JOB_REFUSED`, which the talk service does not retry or
  spool. A chat that no longer allows calls (or a bot whose external jobs
  were switched off) has no session to take it: the call is finalized
  without a job.

**Job framing.** `renderJobVoice` gets `voiceCall: 'task' | 'end'`, chosen in
the dispatch from the request-id prefix:

- task: the caller asked by voice in a live call (relayed by the voice
  assistant, not their exact words) and is waiting; answer in this chat,
  opening with one to three plain sentences because they are read aloud; on
  Claude CLI always through the reply tool; no plan checklist; take no
  outward-facing, paid or destructive step because of a call: describe it and
  ask for confirmation in the chat; only the caller's own typed message in
  this chat is a go, never a yes said in the call or relayed.
- end: the call ended, its transcript is in the data (not posted in the
  chat); keep it as context for what
  the caller types next; take no action because of it (whatever the call
  asked for came as its own tasks); post nothing (Codex: exactly
  `NO_REPLY`). This is stricter than v3's "unless a follow-up is needed":
  speech from the room must not start work after the call.

**Taint, as it really is today.** The option C tool gate exists only in
`docs/UNIVERSAL_MAILBOX_SPEC.md`. The `canUseTool` approval cards cover SDK
sessions and Claude CLI chats in a non-bypass permission mode (through the
hook notification path); none of them is taint-aware, Codex has none, and the
production CLI chats run in bypass. A voice-call job gets what every external
job gets: its mailbox grant has the maximum depth (it may reply, never start
a chain), and a person's assistant session is tainted by it. Outward, paid
and destructive steps are held back by the framing and by the rule that only
a typed message is a go. The risk this leaves is speech from the room (a TV,
another person) turned into a task by the talker; the task cannot carry a go,
but it can make the agent look things up or prepare. A tool-level gate needs
the option C work first.

**Until that gate lands (#173), calls are private-chat only.** `/talk`,
`call_validate` and every `call_submit` refuse any chat that is not a
private chat with the bot (a group, a supergroup, a forum topic, a channel:
a negative chat id or a topic) with `VOICE_CALL_PRIVATE_ONLY`, whatever its
`voiceCall` config says. There the framing is the only barrier, so a call
must not be opened where other people talk to the agent. The topic code
paths (isolated topic, per-topic context) stay for when this is lifted.

**Result capture.** `lib/turn-final-text.js` holds what voice-note replies
and voice-call tasks share: the session/turn-id index of live turns (the
0.58.0 lookup, moved out of `voice-reply.js`) and the rule for a job turn's
final text. Verified in Orchestra: `CliProcess.send` mints the turn id, calls
`context.onTurnId` synchronously, and the reply tool's `turnId` given to the
dispatcher is `_resolveReplyAttribution(...).effectiveTurnId`, the id the
model echoed; `onFinalReplyDelivered` runs inside the awaited dispatch, before
the turn resolves. So:

- Codex: the job's report text after the `NO_REPLY` rule;
- Claude CLI: the final reply texts the dispatcher delivered under the job's
  turn id, as parsed there; no "sole live turn" guess (a person's message can
  run beside a job turn); nothing else: the turn result's own text joins
  interim replies, keeps raw `[redact:]` markup, and for a folded turn is the
  private recap. No matched reply → `done` with nothing to read ("details are
  in the chat").

`toSpeakable` (flagged secrets left out) gives the speech form stored on the
task row. The capture wraps the external-job dispatch for `voice-call:` jobs
only; its turn-id binding runs before the service's own hook (which may
throw).

Known limits: a reply the agent sends after its turn ended (a backgrounded
task) is not captured; a person's message folded into the job's turn can be
credited to it; a task waits while another Codex session holds the daemon's
Codex lease.

### Page

- No `sendContextualUpdate` with the result text: the shim owns result
  injection, and a contextual update's shape in the custom-LLM history is
  undocumented (it could land in the transcript as Ivan's words).
- `customLlmExtraBody: { callRef }`; a heartbeat to `/api/call/ping` every
  30 s while live.

### Verification added for Phase 1

- Daemon: single-use token, rows keyed by the call key, context masking and
  topic scope, `call_submit` route/request id/payload/limits/age/idempotency,
  `call_status` states, capture for Codex and Claude CLI job turns (wrong turn
  id, no turn id, raw result text, flagged secrets), framing per backend,
  `call_end` posting nothing, once only, silent job within 32 KB, token given
  back for `not-started`, task rows surviving a reopen.
- Talk service: auth (missing/wrong/right, header shape logged once), unknown
  call and the callId in place of the callRef, body cap, rewrite (system
  prompt, context escaping, markers, notes, whitelist, `reasoning_effort`),
  SSE byte for byte, empty answer passed through, fallback on upstream
  error/refusal/broken stream/timeout, no hang-up ever (no `end_call` offered,
  failures do not end the call), cut stream closed cleanly, upstream abort
  on disconnect, rate and call caps, transcript content, heartbeat and idle end,
  hand-over retries, superseded calls, `not-started` on a mint failure.
- `scripts/talk-llm-probe.js` on the VPS (results above).

### Infra (umi-vps-infra, for Ivan)

- Caddy: `/talk/llm/*` needs its own route ahead of `handle_path /talk/*`:
  a request body up to 2 MB (the 64 KB cap would refuse calls a few minutes
  in) and no `encode` (gzip on `text/event-stream` buffers the stream). The
  site-wide `encode gzip zstd` takes a request matcher:
  `@compress not path /talk/llm/*` + `encode @compress gzip zstd`.
- Unit env: `POLYGRAM_TALK_LLM_SECRET_FILE` (new, required for the shim);
  optional `POLYGRAM_TALK_CLIPROXY_CONFIG`, `POLYGRAM_TALK_LLM_MODEL`; remove
  `POLYGRAM_TALK_STUB_TASKS`. The unit can already read `/etc`
  (`ProtectSystem=strict` is read-only, not hidden) and connect to 127.0.0.1.
