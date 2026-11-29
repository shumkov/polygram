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
  enabled per chat/topic by config. Group topics are public: the transcript and
  the agent's replies are visible to members (privacy decision before enabling
  one).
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
- After the call the chat gets the transcript and the agent session has it, so
  Ivan can continue in text.
- The page disables Telegram's swipe-to-close and keeps the screen awake;
  leaving the app ends the call (iOS cuts the mic in the background).

## Architecture

```
Telegram Mini App (https://chat.umi.store/talk/, static page)
  ├─ @elevenlabs/client (WebRTC): mic, VAD, turns, barge-in, echo, playback
  │     └─ private agent "Shumabit talker" (ElevenLabs)
  │           ASR Scribe realtime · TTS Flash v2.5 George · language_detection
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
  - `call_end({ callId, transcript })`: posts the transcript to the chat (as a
    `.txt` document if longer than one message, plus a one-line summary
    message, both recorded) and submits a silent job `voice-call-end:<callId>`
    carrying the transcript tail (capped to fit the 32 KB job limit) and the
    message ids, so the live session has it; the agent replies `NO_REPLY`
    unless a follow-up is needed.
- **Job framing.** `renderJobVoice` gets a voice-call variant per backend instead
  of "no person in this chat wrote to you": Ivan asked this by voice in a live
  call; answer in the chat; open with a 1–3 sentence summary because it will be
  read aloud; on Claude CLI always answer with the reply tool. Voice-call turns
  are treated as tainted, so the existing approval gate applies to gated tools,
  and the framing says outward, paid or destructive steps need confirmation in
  the chat.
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
    through, including `language_detection`, `end_call`, `skip_turn`), streams
    the SSE back unchanged, and aborts the upstream request when ElevenLabs
    disconnects;
  - a refusal or upstream error becomes one short spoken fallback sentence;
  - per-call request cap (CLIProxy has one shared client key for all consumers,
    so a loop would drain the bots' pool); keeps the call's message history for
    the transcript.
- `POST /api/task` → `call_submit`; `POST /api/task/status` → `call_status`.
- **Call finaliser.** A call ends on the page's End (best effort), the agent's
  `end_call`, 3 min without shim requests, or 60 min. The transcript comes from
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
  captions hide markers.
- End button, `end_call`, `visibilitychange` → end the session and POST end.

### 5. ElevenLabs setup

- Private agent (auth on), TTS Flash v2.5 George, Russian primary + English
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
  directory: each state image is scaled to 768 px tall and the avatar to
  its centred 96 px square (shown at 32 CSS px), alpha kept (area averaging over premultiplied alpha), written as
  PNG by a small built-in codec (no native image library on the VPS), then
  checked with the service's own validator.
- **Screen.** The character sits in a round portal inside a neon ring
  (blue → violet → red). The user's voice (`getInputVolume`) sends blue
  ripples out of the ring; the agent's voice (`getOutputVolume`) gives the
  ring a warm orange-red glow and the portrait a slight breathing scale.
  While a task is open the face is `working`, an arc runs round the ring and
  the task chip shows. Otherwise the face is what the talker showed with
  `show_emotion` in its current reply (it ends with the user's next turn or
  a delivered task result, at the latest 4 s after the agent last spoke),
  else `happy` in a call and `neutral` outside one. Faces cross-fade. The
  header shows the avatar and name. Everything is drawn inside the canvas
  (glow, ripples and arc end before its edge) and the stage is sized by both
  screen width and height, as the orb is.
- **`show_emotion` tool.** A client tool `show_emotion(emotion: happy |
  laughing | shocked | neutral)`, `expects_response: false`, managed by the
  apply script next to `ask_agent`. The talker prompt: call it at most once
  per reply, only when the mood clearly changes, never mention it. The page
  ignores unknown values; `working` is the page's own state, never the
  model's.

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
| Page killed by iOS / no End | Finaliser ends the call after 3 min without shim requests; transcript still delivered. |
| Daemon restarts mid-call | Call rows persist; IPC retries after re-reading the secret. |
| talk service restarts mid-call | Shim history lost: transcript partial; call ends. |

## Security and privacy (v1 minimum)

- Operator only, chats with `voiceCall`; initData + start token checked by
  polygram, which alone holds the bot token.
- `callId` (128-bit random, DB-backed) is the permission check on every
  endpoint; the IPC secret is readable by agent sessions on the same user, so it
  is not a boundary by itself.
- Custom-LLM secret on `/llm`; loopback binding behind Caddy; private agent;
  ElevenLabs credit cap; per-call request cap; voice-call turns tainted.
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
   document + silent job within 32 KB, call rows surviving a restart.
3. talk service tests: shim auth, unknown callId, marker replacement, upstream
   abort on disconnect, request cap, finaliser on silence, with fake IPC,
   fake CLIProxy and fake ElevenLabs token endpoint.
4. Latency on the VPS: shim first token for RU/EN, plain and tool-call turns;
   target p50 ≤ 1.2 s for plain turns.
5. Phase 1 on real phones: a task round trip ("what are this week's orders?")
   spoken back and visible in the chat, transcript at the end, and a text
   follow-up that uses the call context.
