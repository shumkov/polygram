# Shumabit in Google Meet — spec

Status: revised 2026-12-02 after Ivan's decision on PR #201: the voice is
GPT-Live-1.1, the same engine and voice as our calls, not a text cascade.
The first draft was reviewed by three independent passes (feasibility and
vendor facts, simplicity, privacy and safety); this revision had one more
independent review against the call engine's code and the vendor docs,
and its must-fixes are folded in. Revised again the same day with Ivan's
second set of decisions (modes, identity, starters and calendar). Issue
#200, milestone 0.70.0. Builds on the live voice call
(`docs/voice-call-miniapp-spec.md`, `docs/voice-call-openai-engine-spec.md`,
`docs/voice-call-roles-spec.md`, `docs/voice-call-speakers-spec.md`).

## Problem

Ivan, 2026-12-02: a bot that joins a Google Meet call like a person, so the
team can talk with Shumabit and its role sessions (ops, finance, prices,
cmo, instagram, ads, …) during a meeting: ask each role, discuss with
Shumabit together, set tasks, review the plan. It answers in the Meet chat
and by voice. Verbosity is selectable (modes `chat`, `listen`, `talk`).
It knows who is speaking.

Ivan's decisions (2026-12-02):

1. Recall.ai first, cheaper later, behind one small transport adapter.
2. The voice is GPT-Live-1.1 with our call voice (cinder): responsive,
   about 1 s.
3. Silence is not left to the model: the bot is muted by default and our
   code unmutes it only when it is addressed (its name, a role name, or a
   question right after it spoke) or in `talk` mode.
4. Who speaks comes from Meet's names, fed to GPT-Live as notes like the
   call's speaker notes; names are untrusted labels.
5. Tasks to role sessions as designed (a role target), results spoken when
   unmuted, always posted in the Meet chat.

Ivan's second set (2026-12-02):

6. Modes by voice or Meet chat, no name needed in every sentence: `chat`
   (default: silent, answers and results in the Meet chat, speaks only
   when called by name), `listen` (no voice, no chat posts; notes and the
   hand-over only), `talk` (the gate stays open and it converses as in a
   `/talk` call, never over people). Switching phrases in Russian and
   English; the mode is announced once in the chat.
7. No separate Workspace: the bot signs in as Shumabit's existing account
   in UMI's Workspace, `shumabit@umi.store` (not to be changed).
8. The bot is internal to UMI's Workspace, so external-participant
   settings are not needed; Meet chat must be allowed.
9. Starters: Ivan and Dina by a Telegram command with the Meet link, and
   auto-join when the bot's account is invited to a calendar event. Tasks
   from an auto-joined meeting belong to the organizer if that is Ivan or
   Dina; otherwise the bot only listens and leaves notes (no tasks).

## Prior art

- **Claude Meetings** (Anthropic beta since 2026-11-10; there is no "Claude
  Meet"): Claude joins a Google Meet as a named participant, takes notes,
  answers when someone says "Claude" or types in the chat. It answers only
  in writing, so it never unmutes. Team and Enterprise only. It cannot hand
  work to our role sessions. We borrow: wake by name, written answers in
  the chat by default, a visible disclosure, anyone may send it away.
- **polygram's live voice call on GPT-Live**: the talk service
  `polygram-talk`, the Live session created by the service from the page's
  WebRTC offer, the sideband (transcripts, `ask_agent` delegation, results
  at pauses, the reference for follow-ups), speaker labels with "Now
  speaking: …" notes, call rows, caps, call tasks with the caller's header,
  the end job.

## Facts (read 2026-12-02)

**Google Meet**

- Several meeting-bot projects report that Meet refuses **signed-out** bots
  since late October 2026 (switchboard #772: 8 of 8 joins; StudioOS #3678;
  Vexa #2078); Google has said nothing, and Recall's docs still describe
  signed-out bots. Joiners from data-centre IPs land in a "potential
  threat" queue whose default is Deny. The dependable path is a
  **signed-in account invited to the meeting**.
- The Meet Media API goes off on 2027-01-15; the REST API gives artifacts
  only after a meeting; the Add-ons SDK has no audio.

**Recall.ai**

- **Price:** $0.50 per bot hour (in the call or the waiting room), per
  second, first 5 hours free; `web_4_core` +$0.10/h.
- **Signed-in Meet bots** need a **dedicated paid Google Workspace**
  (Business Starter) on its own primary domain (a subdomain is fine), Google
  **Legacy SSO** pointed at Recall, a non-admin bot account and a separate
  super-admin; name and photo come from the account. An invited bot skips
  the waiting room only when the meeting's waiting room is off; a meeting
  limited to the host's organization keeps it out. On an existing company
  Workspace Recall's answer is no: "enabling Legacy SSO, even scoped to an
  OU, enables it for all users in the Google Workspace", with "security
  concerns". Google itself does let an admin assign SSO profiles, the
  legacy one included, to an OU or group ("Manage SSO profile
  assignments"), but a security guide warns that while the legacy profile
  is enabled its certificate can sign assertions for users on other
  profiles, super admins included. Recall's newer SAML/OIDC profiles,
  which would be scoped properly, are not supported for Meet bots.
- **Calendar:** Recall's Calendar V2 reads a Google calendar through an
  OAuth client of ours (scopes `calendar.events.readonly`,
  `userinfo.email`); an External app in testing loses its tokens after 7
  days, and a public one needs Google's verification. An Internal app of
  the umi.store organization needs neither.
- **Output Media:** Recall renders a web page of ours in the bot's Chrome as
  its camera and microphone (`web_4_core`). The page's `getUserMedia`
  returns the **mixed meeting audio** (microphone permission pre-granted);
  whatever the page plays is the bot's voice. Output Media excludes
  `automatic_audio_output` and the Output Audio endpoint. **There is no
  mute or unmute API**: the bot is silent when the page plays nothing.
  Whether the page's input contains the bot's own voice is not documented
  (one integrator reports Recall's per-participant streams include the
  bot's own audio); phase 0 checks.
- **Events** to a webhook of ours, signed with the workspace verification
  secret, delivered serially (answer 2xx at once), retried 60 times at 1 s
  and then the endpoint is marked failed: `participant_events.join`,
  `.leave`, `.speech_on`, `.speech_off` (Meet's active speaker: fired when
  the speaker changes), `.chat_message`. Bot status (waiting room, in call,
  done, fatal with a sub-code) from Retrieve Bot.
- **Meet chat:** to everyone only, 500 characters, plain text, pinning only
  when continuous chat is off; when the host's organization disables
  external chat, a signed-in bot from another organization cannot post.
- **Retention:** `recording_config.retention: null` is Zero Data Retention
  on all plans: nothing is kept; data reaches us only through real-time
  endpoints. Omitting it keeps media forever.

**GPT-Live**

- No turn settings and no listen-only mode: it decides itself when to
  speak, and instructions do not guarantee silence. OpenAI's guidance: to
  block model audio, **control playback in the client** (drop or mute the
  output); withheld speech stays in the model's context.
- No text user input: only `instructions.append`, `thinking.append`
  (quiet context), `commentary.append` (speakable updates) and tool
  outputs. `session.input_audio.mute` from the sideband feeds the model
  silence (reflected audio still reaches the sideband).
- Standby (`wake_policy: speech`, `idle_timeout_s` 5–60, WebRTC only):
  $0.02/min after the timeout without input or output transcript, woken by
  any speech; active $0.05/min. A paused session drops a result appended
  to it, so meetings, like calls, send `wake_policy` alone (no pause) by
  default; with an opt-in pause a result is posted to the Meet chat at once
  and spoken only after the next speech wakes the session. Input transcript deltas arrive on the
  sideband as the model hears them.

**Self-hosted, for later:** Attendee (open source; Docker, Postgres, Redis,
one Chrome per bot; signed-in Meet bots, a voice-agent page mode, audio in
and out, chat). The UMI VPS has 23 GB RAM (about 15 GB free), 8 cores,
Google Chrome and Playwright's headless shell, so a browser bot fits.

## Decisions

**D1. Hosting: Recall.ai behind an adapter** (Ivan's decision). Rejected:
the Meet Media API (shuts down), Claude Meetings (cannot reach our agents),
Joinly (guest-only), Vexa and Skribby (silent), MeetingBaaS (the same
Workspace SSO work for no gain), self-hosting first.

**D2. One bot, not one per role.** One participant "Shumabit" routes to the
role sessions and says whose answer it is ("Ops says: …"). A bot per role
would pay Recall and GPT-Live N times for the same meeting, need a Google
licence and SSO login per role, and N voices would talk over each other.

**D3. Audio: our GPT-Live call stack on the bot's page.** The Output Media
page is the call page's GPT-Live client: it posts its WebRTC offer to the
talk service, which creates the Live session (instructions, voice cinder,
delegation, standby) and attaches the sideband, exactly as for a call. Its
microphone is the meeting; its speaker is the bot's voice in the meeting.
Expected latency: about 1–1.5 s from the end of a question to the bot's
voice when the question starts with the name (GPT-Live's own ~1 s, Recall's
page adds tens of milliseconds, plus Meet's media path); about 1 s more
when the name comes last and the answer has to restart (section 5); the
first reply after standby can be slower. Measured in phase 0.

Rejected: server-side audio (Recall's raw audio over a WebSocket into a
GPT-Live WebSocket session): the voice still has to leave through an Output
Media page or the clip-only Output Audio endpoint, a WebSocket Live session
has no standby, and we would need a WebSocket server. Recall's built-in
OpenAI agent runs the Realtime API, not GPT-Live, with no gate. The text
cascade of the first draft: slower (4–8 s) and not the call's voice.

**D4. Silence is ours: an output gate.** GPT-Live always hears the meeting
(so it has the conversation and answers a question in about a second), but
its voice reaches the meeting only through a gate in the page that our code
opens. The gate is closed by default; the model's unaddressed replies are
dropped unheard. Standby therefore happens only when the meeting is silent:
muting the model's input until someone says "Shumabit" would make it miss
the very question (it has no text input), so "standby when nobody addresses
it" is not available without losing the 1 s answer.

**D5. Identity, responsibility and powers ("like real life").**

- **The starter is responsible:** the task header's `user`/`user_id` are
  whoever sent `/meet`, as the caller of a call.
- **Names are labels:** Meet names are typed by the participants. They
  reach GPT-Live as notes quoted as data and the task only inside its
  untrusted block, escaped, at most 64 characters each.
- **Job powers:** a meet task keeps a job's mailbox grant (reply-only), a
  job's history scope and never clears taint; the call-task exceptions of
  `docs/voice-call-roles-spec.md` §3 do not apply, since anyone in a meeting
  can speak, outsiders included.
- **The starter's yes is a go** (Ivan, 2026-12-02: meetings are where we
  decide together). As in a `/talk` call, before handing over an
  outward-facing, paid or destructive request the bot reads it back in one
  sentence ("Отправляю Насте прайс — подтверждаете?") and hands it over only
  after a clear yes from the meeting's starter, recognised by Meet speaker
  name. Names are labels, as in a real meeting: the starter answers for the
  meeting they started. The task then carries `confirmed_by_voice="true"`
  and the agent treats it like the starter's typed confirmation of what the
  request says. Anyone else's yes, or an unclear answer, confirms nothing:
  the bot asks the starter. Two checks: GPT-Live's backend sets
  `confirmed_by_voice` only when the transcript shows the read-back and the
  yes, and the talk service passes it on only while Meet shows the starter
  speaking (first names agree, in Russian or Latin letters: "Ivan Shumkov"
  is Ivan). A request typed in the Meet chat is never confirmed.
- **Starters:** `meetBot.starters` (Ivan and Dina: Telegram id and Google
  email each), by `/meet` in places with `meet: true`, or as the organizer
  of a calendar event the bot is invited to (section 2).

**D6. Identity: `shumabit@umi.store`** (Ivan: no separate Workspace). A
signed-in bot on UMI's own Workspace needs Google's Legacy SSO pointed at
Recall (the facts above): the legacy profile can be assigned to one OU
holding only `shumabit@umi.store`, so other people keep signing in as
today, but Recall then holds a key whose certificate Google trusts for the
whole umi.store domain, and `shumabit@umi.store` itself can no longer sign
in to Google by password (tokens already issued, such as gog's, keep
working). Options put to Ivan on 2026-12-02: (a) that on UMI's Workspace;
(b) a separate Workspace on a subdomain; (c) a signed-out bot that the host
admits, if Meet still allows it, with no Google setup at all. **Ivan chose
(c), with (b) as the fallback if Meet refuses it; UMI's Workspace SSO is
not touched.** The signed-out bot shows the name we give it ("Shumabit
(AI)") and waits in the "ask to join" queue until someone admits it.
`shumabit@umi.store` stays the bot's calendar identity (invites go there).
The code takes the Recall login group as optional configuration, so (b)
later is a configuration change.

## Design

### 1. Overview

```
Telegram  /meet <link>  (a starter, in a place with meet: true)
   │
polygram daemon: row (kind meet), rights, caps, tasks, results, end job
   ▲  IPC: meet_poll, meet_claim, meet_update, call_submit, call_status, call_end
   │
polygram-talk (VPS)
   ├─ Recall adapter ─ HTTPS ─► Recall bot "Shumabit (AI)" in the Meet, admitted by the host
   │     ◄─ signed webhooks: speech_on (who speaks), joins, leaves, chat
   ├─ GPT-Live: session create + sideband, as for calls (openai-live.js,
   │     openai-call.js): transcripts, ask_agent, results, speaker notes
   ├─ meeting module: address detection → gate commands, modes, chat
   │
   bot page (Recall's Output Media, in the bot's Chrome)
   ├─ getUserMedia = meeting audio ─► GPT-Live (WebRTC)
   └─ GPT-Live voice ─► gate (closed by default) ─► the meeting
```

### 2. Start and stop

- **Enable:** `meet: true` on a chat or topic (never read from bot or
  `defaults`), with the call requirements (external jobs on, Claude CLI or
  Codex, an isolated topic or a forum's General); `voiceCallOpenAI` settings
  as for calls (voice cinder, no pause).
- **`/meet <link> [listen|chat|talk]`**: link
  `^https://meet\.google\.com/[a-z]{3}-[a-z]{4}-[a-z]{3}$` (query dropped);
  fresh messages only, no `sender_chat`, no bots, the sender in
  `meetBot.starters` and a member of the place. The place is the meeting's
  **home**: its session gets the tasks and the end job. Fresh messages only:
  a replay, or a backlog older than 2 minutes, joins nothing. Reply:
  "Shumabit is joining abc-defg-hij (mode chat). It joins as "Shumabit
  (AI)" and asks to join: admit it in the meeting. Tell external guests an
  AI assistant will listen. Answers to its tasks are posted here. /meet stop
  ends it. Meeting time left here today: N min." Where no chat or topic has
  `meet`, `/meet` is plain text for the agent.
- **Hand-off:** the daemon writes a `requested` row with a random request
  id (a handle, not a credential). The talk service polls `meet_poll` every
  2 s (request ids and links to start, request ids to stop, mode changes),
  claims a request with `meet_claim {requestId}` (the daemon mints the
  callId, stores only its key and returns it once with the fields
  `call_validate` returns: place, starter, caps, silence end, plus the
  mode; a second claim gets `claimed`), registers the call in its registry
  itself (as `call/start` does after `call_validate`), creates the bot and
  reports `meet_update {callId, botId}`; a mode switched in the meeting goes
  back as `meet_mode {callId, mode}`. Polling keeps today's direction (the
  talk service is the IPC client). A request not claimed within 10 minutes
  never starts (a Meet link may be reused later) and says so in the home
  place; a meeting still open after 2 hours is ended (`expired`); a refused
  claim posts why. Minutes count from the claim.
- **The Live session** starts when the bot's page loads. Recall stores the
  page URL, so it carries a single-use page token, never the callId (the
  callId is the bearer credential of every `/api/call/*` and `/api/task`
  route). The page trades the token once for a page key held in memory and
  then calls only `meet/connect` (its WebRTC offer; the service creates the
  Live session with the meeting configuration, section 6, and attaches the
  sideband, as `call/connect` does), `meet/next` (gate commands, held up to
  20 s, which is also its heartbeat) and `meet/report` (what the gate did).
  The call page's API (`/api/call/*`, `/api/task`) never reaches a meeting.
- **Stop:** `/meet stop` in the home place; "Shumabit, leave" / «Шумабит,
  выйди» said or typed by anyone (matched in code, section 5); the host
  removes the bot; everyone left (Recall `automatic_leave`, 30 s); not
  admitted in 10 minutes; `voiceCallSilenceEndS` without words; 60 minutes.
  Each end closes the Live session (as calls) and posts one line in the
  home place ("Shumabit left the meeting: <reason>").
- **Supersede per kind:** a starter's new `/meet` ends their previous
  `/meet` (not their calendar meetings); `/talk` and `/meet` do not end
  each other.
- **Calendar auto-join:** the talk service reads the bot account's own
  calendar (Google Calendar API, `calendar.events.readonly`, a refresh token
  in an owner-only file) every 60 s for events with a Meet link starting
  within a minute or started up to 10 minutes ago, not cancelled, not
  all-day, not declined. For a new one it asks the daemon (`meet_request
  {eventKey, link, organizerEmail, verified}`). The organizer counts only
  when `verified`: the event was made in Google Calendar by that account
  (creator = organizer, a Google iCalUID); an invitation imported from an
  email can name any organizer. A verified starter's event gets that person
  as the starter and their DM as the home (`meet` must be on there), mode
  `chat`; any other event gets the home `meetBot.calendarHome` (Ivan's DM),
  mode `listen` locked and tasks off. Every calendar join is announced in
  its home place ("/meet stop cancels it"). An event (id and start) is
  joined once. Our own reader keeps the calendar token on the VPS instead
  of handing it to Recall's Calendar V2.
- **Talk-service stop or crash:** a stop makes every meeting's bot leave and
  ends it (`service-stop`) within the 8 s stop. Call ids, bot ids and Live
  session ids are saved in the state directory until ended (the
  `openai-sessions/` pattern); after a crash the next start makes each
  saved bot leave and closes its session. Recall's
  `in_call_recording_timeout` (60 min) stops a bot the service lost.

### 3. Recall adapter

`lib/talk/meet/recall.js`:

```
createBot({ meetingUrl, botName, pageUrl, eventsUrl, loginGroupId?, maxSeconds }) → { botId }   // 507 retried every 30 s, ≤ 10×
leave(botId)
sendChat(botId, text, { pin }) // ≤ 500 chars, one plain line
status(botId) → { state: joining | waiting | in-call | ended, code, subCode }
verifyRecallRequest({ secret, headers, body }), parseRecallEvent(payload) → speech | chat | participant | null
```

Create Bot: `bot_name` "Shumabit (AI)"; `google_meet.google_login_group_id`
only when `POLYGRAM_TALK_MEET_RECALL_LOGIN_GROUP` is set (option b later);
variant `web_4_core`, `output_media.camera` = the bot page
(`https://chat.umi.store/talk/meet/bot/#<single-use page token>`), `recording_config` with
`retention: null` and one webhook realtime endpoint for
`participant_events.speech_on` and `.chat_message` (no transcription
provider: GPT-Live transcribes), `automatic_leave` (waiting room 600 s,
nobody joined 600 s, everyone left 30 s, in call = the meeting's maximum).
Status by Retrieve Bot every 10 s until in the call, then every 60 s.

Events reach `/talk/meet/events/<random per-meeting segment>` on the
existing HTTP server behind Caddy's `/talk/` route: body size capped,
signature and timestamp window verified before parsing, the bot id must be
the meeting's, unknown or ended meetings dropped. The bot's own lines are
recognised by their text (what it posted), whatever name Recall shows; its
own speaker events by its name, which holds for the signed-out bot (a
signed-in bot needs its participant id: Stage 2).

### 4. The bot page

`voice-call/web/meet-bot.html`, built from the call page's GPT-Live module:

- **Input:** `getUserMedia({ audio: { echoCancellation: true } })`, the
  meeting mix, sent to GPT-Live over WebRTC. The data channel stays locked
  (empty allowlists), as for calls.
- **Output gate:** GPT-Live's remote track → a WebAudio gain node →
  the page's output. Gain 0 by default. Commands come from the talk
  service by long-poll (`POST /talk/api/meet/next`): `arm` opens the gate
  at the next onset of model speech (output above speech level after at
  least 300 ms below it); if the model is already speaking when `arm`
  arrives, the page answers `busy` (section 5); `open` opens it now (talk
  mode); `close` cuts at once (20 ms fade).
- **Fails closed:** the gate closes when a poll or report fails or a poll
  hangs 30 s; the page reports its gate with each poll, so the service
  reopens it in talk mode or re-arms a running window.
- **Heartbeat:** each poll keeps the registry's call alive.
- **Video (the bot's tile):** like the /talk call screen: the persona
  sticker (the talk service's `persona/persona.json`, faces and looks from
  `call-logic.js`) with waves (warm while the bot is heard, blue while the
  meeting talks, gold while a task is open) and a status line: Listening,
  Thinking (armed, waiting for its reply), Speaking, Working on a task (the
  service sends `status:working` / `status:idle`). Without a persona, an
  orb.
- **Content-security policy:** Recall supplies the page's microphone with
  code of its own, and the call page's policy breaks it: on the first live
  meeting (0.73.2) `getUserMedia` threw a SecurityError (code 18) and the
  voice never connected, while the phase-0 probe served the same page
  without a policy. Code 18 is what a worker refused by `worker-src` throws
  in Chrome before 134 (reproduced in headless Chrome with that behaviour).
  The bot page therefore enforces only `object-src`, `base-uri`,
  `form-action` and `frame-ancestors 'none'` (it shows nothing it did not
  ship) and sends the strict policy as report-only.
- **Failure reports:** through `api/meet/report` the page sends what stopped
  it (error name, code, message, stack, user agent) and each action a policy
  refused or would refuse (directive, origin only); the service logs them as
  `[meet] page error` / `[meet] page csp`, at most 20 lines per meeting,
  never the page's token or key.

### 5. Modes and when the bot speaks

The talk service decides; the page only obeys. Three modes (Ivan,
2026-12-02):

| Mode | Voice (gate) | Meet chat | Tasks |
|---|---|---|---|
| `chat` (default) | silent; armed only when addressed by name, for the addressed window | answers to chat questions and task results | yes |
| `listen` | never | nothing but the mode line | no |
| `talk` | open: it converses as in a `/talk` call, no name needed | task results | yes |

- **Switching** by voice or Meet chat, Russian or English, after a bot
  name, matched by the talk service (never left to the model): `listen` —
  «Шумабит, только слушай», "Shumabit, just listen"; `talk` — «Шумабит,
  давай с нами говори», "Shumabit, join the conversation"; `chat` —
  «Шумабит, пиши в чат», «Шумабит, тише», "Shumabit, chat only",
  "Shumabit, quiet"; leave — «Шумабит, выйди», "Shumabit, leave". Also
  `/meet listen|chat|talk|stop` in the home place. The mode is stored on
  the row and announced once in the Meet chat on joining and on each change
  ("Mode: chat. I answer in the chat and speak only when you call me by
  name. Say "Shumabit, join the conversation" to let me talk."). A switch
  also sends one `instructions.append` at the next pause (it would
  interrupt speech in progress) describing the new mode.
- **Addressed** (`chat` mode): the input transcript of the current turn on
  the sideband contains a bot name ("Shumabit", "Шумабит" and the spellings
  GPT-Live produced in phase 0: "Шумобит", split as "Шума бит" or "Шум
  обит"), on word boundaries,
  case and stress insensitive; or (phase 2) it starts with a role name
  ("Ops, …", «Финансы, …»). A name heard while the bot itself is audible is
  ignored. Detection starts the **addressed window**, records the current
  speaker as the asker, and sends `arm`.
- **Name first or name last:** with the name first ("Shumabit, what…") the
  gate is armed long before the reply. With the name last ("…, Shumabit?")
  GPT-Live, being full duplex, may already be speaking when `arm` arrives
  (the command crosses OpenAI → sideband → VPS → page); the page answers
  `busy` and the service sends one `instructions.append` ("You were just
  addressed: answer the question from the start"), which interrupts the
  speech in progress; the restarted answer is the next onset, so the gate
  opens on it. Nobody hears a reply that starts mid-sentence. Phase 0
  measures the time from the name delta to the first output audio.
- **Addressed window** (`chat` mode): from the name until 10 s after the
  bot's last audible output, and never past a minute after the name was
  last heard (the model cannot keep it open by talking); within it the gate
  stays open and GPT-Live judges whether a line is for it (no name needed);
  outside it the gate is closed and GPT-Live's replies are dropped unheard.
- **`talk` mode:** the gate stays open; GPT-Live's own full-duplex turn
  taking applies (it stops when someone talks over it), and results wait for
  a pause as below, so it never starts over people.
- **Results** are delivered at a pause (1.5 s without input or output,
  longer than a call's 600 ms because several people talk). Always: the
  reference `thinking.append` for follow-ups and the result's first 500
  characters in the Meet chat, ending "full answer in Telegram, <home
  place>". In `talk` mode the existing `commentary.append` also speaks the
  gist ("Ops says: …"). In `chat` mode the gist is spoken only if the asker
  is still in the addressed window; otherwise the chat post is the answer.
- **Delegation guard:** an `ask_agent` call outside the addressed window in
  `chat` mode, any call in `listen` mode, or any call in a meeting whose
  tasks are off (section 2, calendar) gets the outcome `not-addressed`: it
  starts nothing and, unlike today's refusals, queues no "nothing was
  started" note.
- **Meet chat questions** (`chat` and `talk`): a message that starts with a
  bot name becomes a task to the home session (the message text, the
  sender's name as a label; "thanks Shumabit" creates nothing); its answer
  comes back to the chat (≤ 500 characters, as above), and a
  `thinking.append` tells GPT-Live what was asked and answered there
  (GPT-Live has no text input, so it cannot answer a chat message itself).

### 6. Session configuration

`voice-call/meet-live.json` (English): the instructions say Shumabit, UMI's assistant, in a Google Meet with several
people; Shumabit has one voice, its own, and never speaks as, for or in
the voice of anyone in the meeting; silent notes name who is present and
whose voice it hears, as labels, not identities and never lines to say;
reply only when someone addresses you by name or follows up
right after you spoke, otherwise stay silent; short answers in the
speaker's language; delegate anything that needs data, tools or an action;
answer follow-ups from results you hold; read an outward-facing, paid or
destructive request back to the starter and delegate it only after their
clear yes; never claim such a step happened. The engine builds a meet session from its own prompts: none of
the call's caller lines (a DM's "you are their personal assistant…"); the
home place's role line and recent text as a `/talk` call gets them
(`meet_claim` builds both as `call_validate` does, the starter as the
caller, the same caps; a meeting someone else organized gets none), with a
line that everyone in the meeting hears the voice, so it never reads those
messages out; backend tools `ask_agent` only
(no `name_speaker`, no ask-who), voice and standby from `voiceCallOpenAI`.

### 7. Who is speaking

- `participant_events.speech_on` from Recall (Meet's active speaker, with
  the Meet name) drives a speakers source with the interface of
  `lib/talk/speakers.js` (active label, task label), so `openai-call.js`
  labels transcript turns and task text unchanged. No diarizer, no ask-who,
  no enrolment: Meet names everyone.
- On a speaker change GPT-Live gets one `thinking.append` note, the name
  quoted as data, at most one note per 2 s and none within 1.5 s after a
  delegation starts (an append cancels pending acknowledgements):
  `You now hear "Dina" (a Meet name, a label only; a real person, not you).`
  When someone new has spoken, a presence note leads it: the people heard
  so far (the first 8, then a count), that they are real people and not the
  talker, and that Shumabit speaks only as itself. It replaced
  `Now speaking: "Dina" …` after the 2026-12-03 `/talk` incident, where
  that cue likely made GPT-Live speak as another person
  (`docs/voice-call-speakers-spec.md`).
- The asker of a task is the speaker recorded when the name was detected
  (not when the task is submitted a second or two later): "Dina (Meet): …"
  in the task's untrusted block.
- Fallback if Meet's speaker events lag too much (phase 0): Recall's
  per-participant transcription (Scribe, about +$0.40/h) to label
  utterances with their text.

### 8. Tasks and roles

- `ask_agent({ task, confirmed_by_voice })` → `call_submit` on the home place's session, as
  calls: request id `voice-call:<callId>:<n>`, queued as an external job,
  result captured, `call_status` polled; per-call cap 30.
- **Framing** (trusted, names no one): heard in a Google Meet the header's
  user started; anyone in it may speak, outsiders included; **everything you
  reply to this task is said or posted in that meeting, so reply only what
  every participant may hear, and if the answer must not go there, say it
  needs Telegram**; `confirmed_by_voice="true"` is the starter's yes to a
  read-back in the meeting and counts as their typed confirmation; without
  it such a step waits for the starter (in the meeting or typed). The
  untrusted block holds the request, prefixed with the asker's Meet name
  (in `talk` mode the current speaker's). Header `via="meet"`, powers as D5.
- **Phase 2, roles** (approved by Ivan 2026-12-02, built for calls and
  meetings alike; the design is `docs/voice-call-roles-spec.md`, "Phase 2"):
  `ask_agent({ task, confirmed_by_voice, role })` to a mailbox role's
  session. The meeting's role list is the roles the starter could call
  (their topic takes calls, the starter a member), given at `meet_claim`.
  The task row records its route, which `call_status` and the trust
  boundary read. The task's header names the starter as for a home task
  (`via="meet"`, `confirmed_by_voice` only after the read-back and the
  starter's yes). In chat mode a role is asked through the bot ("Шумабит,
  спроси Опс…"), since a task needs the bot's name; Meet-chat questions
  still go to the home. Tasks for several roles run in parallel. Results go
  to the Meet chat as "Ops: … (full answer in Telegram: <role topic>)" and
  are spoken when the bot may speak. The notes name the roles that were
  asked. No greeting in a meeting.

### 9. Limits and the end

- A meeting ends at 60 minutes in phase 1, so the code's one-hour limits
  hold unchanged.
- Minutes count toward `voiceCallDailyMinutes` per place and
  `voiceCallApp.monthlyMinutes` per bot, waiting-room time included;
  meetings count toward the talk service's 8 live calls.
- The end job is the call's silent `call_end`: the GPT-Live transcript with
  Meet names, tasks and results (the tail within 28 KB) to the home
  session, without the bot's replies that nobody heard (output while the
  gate was closed). Unlike a call's end job it asks the home session to post
  short notes of the meeting in the home place (decisions, tasks, open
  questions): Ivan's "notes/handover". Recall keeps nothing.

### 10. Configuration and keys

Per chat or topic: `"meet": true`. Per bot (`config.bots.<name>`), next to
the existing `voiceCallOpenAI`:

```json
"meetBot": {
  "starters": [
    { "telegramId": 68861949, "email": "<Ivan's umi.store address>" },
    { "telegramId": 451328391, "email": "<Dina's umi.store address>" }
  ],
  "calendarHome": { "chatId": 68861949 }
}
```

Recall's settings are polygram-talk environment variables
(`POLYGRAM_TALK_MEET_*`, docs/voice-call-setup.md §11); its API host is
always `https://<region>.recall.ai` (the account is in `ap-northeast-1`). Keys in owner-only 0600 files read on each use,
header only, no redirects: the Recall API key
(`~/.config/polygram/recall.key`), Recall's webhook secret, and the
calendar token (`google-calendar.json`: an OAuth client of the umi.store
organization and a refresh token of `shumabit@umi.store` for
`calendar.events.readonly`, made once by `scripts/meet-calendar-auth.js`);
GPT-Live uses the calls' OpenAI key (its project spending limit is the
hard stop).

## Privacy and security

- **Disclosure:** the bot's tile shows "Shumabit (AI)"; on joining it posts
  and pins (English and Russian): "UMI's AI assistant Shumabit is in this
  call. It listens to this call and answers when called by name. Audio is
  processed by Recall.ai and OpenAI. Say or type "Shumabit, leave" to remove
  it." Where Meet refuses the pin it is posted unpinned; where the chat
  refuses it altogether the bot leaves (`no-disclosure`): it never stays
  without saying what it is. The `/meet` reply reminds the starter to tell
  external guests beforehand.
- **Calendar invitations** from anyone make the bot join (listen-only) and
  hand the transcript to the calendar home's session; recommended in the
  bot account's Google Calendar settings: add invitations only from known
  senders.
- **Where data goes:** Recall (the meeting's media, in memory only); OpenAI
  (the meeting's audio and transcripts through GPT-Live, and the role work
  when a place runs on Codex; API data is not used for training, abuse logs
  30 days); Anthropic (tasks and results through a Claude home session);
  Telegram (answers and the end line in the home place).
- **Abuse by a participant** (an outsider included): they can make the bot
  answer from what GPT-Live heard in this meeting and the results it holds,
  hand a task to the home session, change the mode or send it away. Guards:
  job powers; only the starter's yes to a read-back confirms (D5). Meet
  names are typed by participants, so someone who renames themselves to the
  starter's first name could confirm; Ivan accepted this (the starter runs
  the meeting and sees who is in it). The home session decides what
  its reply may say to this audience; GPT-Live gets the home place's recent
  text as background and is told never to read it out; the
  delegation guard; starters limited; anyone can remove the bot. The
  participant list is information, not a guard.
- **Webhooks** are verified before parsing; nothing in an event can name a
  task target or a user.
- **Same-user gap:** the Recall key, the webhook secret and the calendar
  token are readable by agent sessions running as the bot's user, like the
  bot token and the IPC secret; a request id read from the database can be
  claimed while it is requested. The bot's
  Google account holds nothing but invites; the Workspace super-admin uses
  2-step verification.

## Cost per hour

| Item | $/h |
|---|---|
| Recall bot, `web_4_core` (first 5 h free) | 0.60 |
| GPT-Live while anyone talks ($0.05/min) | up to 3.00 |
| GPT-Live during silences, active by default ($0.05/min) | 3.00 for a silent hour (1.20 with an opt-in pause) |
| Backend model for delegations (`gpt-6-luna`) | ≈ 0 |
| **Total for a meeting hour** | **≈ $3.6/h** |

The same in every mode: GPT-Live still listens, and replies the gate drops
are billed too. The home and role sessions' turns run on the
subscriptions, as for calls. No fixed cost with the signed-out bot (Ivan's
option c); the fallback (b) adds a small Workspace, 2 Business Starter
users, $14/month annual or $16.80 flexible. Self-hosted later: the Recall
line goes, ≈ $3/h.

## Failure modes

| Failure | Behaviour |
|---|---|
| Meet keeps the bot out (not invited, waiting room, risk flag, organization-only meeting) | Leaves after 10 min; end line "not admitted". |
| Recall sign-in broken or Create Bot keeps failing | End line with the sub-code. |
| The page's Live session fails or closes | The call's reasons apply; the bot leaves with an end line. |
| The page loses the talk service | The gate closes (fails closed); a lost heartbeat ends the call as for calls. |
| Meet chat refused | The disclosure goes unpinned; refused altogether, the bot leaves (`no-disclosure`). |
| The page hears the bot itself | Echo cancellation in the page; if phase 0 shows a loop, the sideband mutes GPT-Live's input while the gate is open (loses barge-in). |
| GPT-Live misses its name (transcription) | The person repeats it; phase 0 sets the name variants; a role name or chat works too. |
| GPT-Live replies when not addressed | Dropped by the gate; if phase 0 shows it often, a rate-limited note tells it those replies were not heard. |
| Webhook endpoint marked failed (service unreachable a minute) | No more speaker notes or chat commands for that meeting; the voice and the gate keep working. |
| The service stops | Bots leave before it exits; after a crash the next start sends leftover bots away. |
| Home session busy or paused | The task waits; after 10 minutes the bot says the answer will be in Telegram. |

## Test plan

Unit (polygram): `/meet` parsing (links, query dropped, `stop`, the mode
words, redelivery, `sender_chat`, non-starter, place not enabled, reply
text); `meet_request` (organizer → starter and DM home, anyone else →
calendar home with `listen` locked and tasks off, an event handled once);
`meet_poll`/`meet_claim` (first claim wins, callId returned once, only keys
stored)/`meet_update`; supersede per kind; caps with waiting-room minutes;
the 60-minute end; meet tasks get `via="meet"`, `confirmed_by_voice` only
from the starter's yes (the talk service drops anyone else's),
a job's grant and history scope, no taint clearing, refused when tasks are
off; names escaped and capped in the untrusted block; the framing; the end
job asks for notes.

Talk service: adapter request shapes with a fake `fetch` (the region host,
`retention: null`, `web_4_core`, `bot_name`, no login group unless
configured, no key in URLs, no redirects, the 507 retry);
webhook verification (signature, timestamp, bot id, size, unknown segment,
the bot itself); the start: a single-use page token, the callId never in
the page URL, meet calls refused on `/api/task`, `/api/call/tasks`,
`/api/call/audio`; a meet session's configuration (meet instructions,
the home place's text as startup `input` and its role line, no
`name_speaker`, no caller lines); the gate: name
detection on transcript deltas (RU/EN, variants, word boundaries, ignored
while the bot is audible), `arm` → open at the next onset, `busy` → one
restart instruction, the addressed window, `listen` never opens, `talk`
keeps it open, results at a 1.5 s pause, fail closed; mode phrases by voice
and chat (RU/EN), the mode line posted once per change; the delegation
guard (`not-addressed` outside the window, in `listen`, with tasks off; no
"nothing was started" note); the asker recorded at detection; speaker
notes (debounce, quoting, none right after a delegation); chat starting
with the name → task → chat answer; unheard replies left out of the end
transcript; the calendar reader (window, Meet link, declined and cancelled
events, once per event); stop and crash cleanup.
`lib/telegram/bot-commands.js`, `docs/bot-commands-spec.md`,
`tests/bot-commands.test.js` for `/meet`.

**Phase 0 probe** (`scripts/meet-recall-probe.js`, on the VPS, within
Recall's free credit and at most $2 of GPT-Live): a standalone server
behind a temporary Tailscale Funnel (one port, removed right after) serves
the bot page, creates the GPT-Live session with the meeting configuration
and the gate logic of phase 1, receives Recall's webhooks, and sends a
signed-out bot ("Shumabit (AI)") to a Meet link that Ivan hosts and admits.
Measure: whether Meet lets the signed-out bot in; whether the page's input
contains the bot's own voice; end of question to the bot's voice, name
first and name last; the time from the name's transcript delta to
GPT-Live's first output audio; how GPT-Live's input transcript spells
"Шумабит"/"Shumabit"; the lag of `speech_on` against the speech; how often
GPT-Live replies when not addressed over 10 minutes of conversation; mode
switching; whether the bot shows as muted in Meet while the page is
silent; chat post and pin; Retrieve Bot afterwards shows no media. **Go
if** Meet admits the bot, the median end of question to voice is 2 s or
less, there is no echo loop, and the name is caught at least 9 times in
10. Refused → option (b).

**Real meeting** (Ivan, then Ivan and Dina): admission; disclosure and the
mode line; a question by name answered in about a second; chatter between
people gets no reply; a follow-up without the name; `talk` and `listen`
by voice and by chat; a task and its result in the chat; an
outward-facing request is read back and goes only after the starter's yes
(Dina's yes in Ivan's meeting confirms nothing); a calendar invite joins by
itself; "Shumabit, leave"; the end line and the notes.

## Phase 0 results (2026-12-02, three runs in Ivan's Meet)

- **Admission:** the signed-out bot "Shumabit (AI)" waited in the lobby
  and Ivan admitted it, 3 of 3; option (c) works for UMI-hosted meetings.
- **Audio:** the Output Media page's microphone is the meeting mix and
  reaches GPT-Live (voiced frames, peak RMS about 5,000–10,000); Meet's
  speaker names arrive (Ivan Shumkov, Dina Shumkova).
- **Latency**, end of question to the bot's voice: 2.2 s with the name
  first, 4.1 s with the name last and an ask_agent round trip (median 3.2 s
  over the addressed questions of run 3; 0.6 s for a reply already under
  way in run 2). Above the 2 s go threshold set before the probe, but Ivan
  continued to phase 1.
- **Gate:** people talking to each other were never heard; 19 replies
  GPT-Live made to unaddressed talk were dropped; ask_agent came only from
  addressed turns. GPT-Live mostly stays silent when not addressed.
- **Found and fixed:** the probe did not attach the sideband (run 1);
  GPT-Live spells the name "Шума бит", "Шумобит", "Шум обит"; the leave
  phrase "покинь чат" was missing; the window cap cut a goodbye at 60 s.
- **Cost:** GPT-Live about 14 minutes (at most $0.72), Recall 18.4 bot
  minutes (about $0.18 of the free credit).

## Phases

0. **Probe** (above).
1. **Join, listen, answer** (0.70.0): everything above except the items
   marked phase 2, with all three modes. The code for calendar auto-join
   ships but stays off in the first deploy (no calendar token); it moves to
   1b.
1b. **`/meet` without a link** (built after the phase-1 deploy test;
   below). Calendar auto-join stays for later.
2. **Roles and more:** role targets and parallel tasks (section 8), role
   names as address, meetings over 60 minutes.
3. **Cheaper transport:** Attendee or a Playwright bot on the VPS running
   the same page.

## `/meet` without a link (and calendar auto-join, later)

Ivan (2026-12-02): `/meet` with no link creates a Google Meet, posts its
link in the chat and sends the bot into it. Built with the delegated
service account below; calendar auto-join, which needs the same Google
access, stays for later.

**Google access we already have** (checked 2026-12-02, read-only, no
secret printed):

- gog's OAuth token for `shumabit@umi.store` on the VPS (`~/.config/gogcli`,
  client in Google Cloud project 329901912577, token from 2026-02-23)
  refreshes and holds `calendar` (full), `drive` and `gmail.*`. No Meet scope.
- The service account with domain-wide delegation that acts as
  `shumabit@umi.store` (project `axial-yen-467206-u7`, used by Shumabit's
  Google Docs scripts) is delegated `documents`, `drive` and `calendar`;
  `meetings.space.created` was refused (`unauthorized_client`) until Ivan
  added it on 2026-12-02 (a token mint with it now succeeds), together with
  the Google Meet REST API in that project.

Calendar auto-join therefore needs no new consent: either credential reads
the bot's calendar, and `scripts/meet-calendar-auth.js` with its own OAuth
client is dropped. Only creating a meeting needs one more scope,
`https://www.googleapis.com/auth/meetings.space.created`, and the Google
Meet REST API enabled in the credential's project.

- **Recommended: the delegated service account.** It is server-side, has no
  refresh token to expire or re-consent, and the Workspace admin holds its
  scopes. Ivan's clicks: Google Admin → Security → Access and data control →
  API controls → Domain-wide delegation → the service account's client →
  Edit → add the scope above, keeping the three it has; then Google Cloud
  console, project `axial-yen-467206-u7` → APIs → enable "Google Meet REST
  API".
- **Alternative: gog's OAuth client.** One re-consent signed in as
  `shumabit@umi.store` that adds `meetings.space.created` (and
  `calendar.events` if a narrower calendar scope is wanted), plus the Meet
  REST API enabled in project 329901912577. The new refresh token replaces
  the stored one; a password change or revocation ends it.

**The flow** (`lib/voice-call/meet-space.js`, `meet.js`). `/meet` alone
(chat mode) → the daemon checks the starter, the place, the caps and the
voice settings as for a link, so every refusal comes before a meeting is
made → it creates a space as `shumabit@umi.store`: a JWT for that user with
only `meetings.space.created`, signed with the service account's key
(`meetBot.createAs: { keyFile, user }`; the key file must be the daemon
user's private regular file), exchanged for a token cached until a minute
before expiry, then `spaces.create` with `accessType: TRUSTED` and
`entryPointAccess: ALL` → it records the request with that link exactly as
for a given link, and the reply posts "Meeting: <link>" → the talk service
claims it and sends the bot. The daemon creates the space, not the talk
service: the daemon already answers the command and writes the request, so
the link needs no second hand-over. A `/meet` is never replayed (the
command handler drops replays), so one command makes at most one space;
a failed create replies with Google's reason (codes only) and records
nothing.

**Access type** (Meet REST `SpaceConfig.accessType`):

- `OPEN`: anyone with the link joins without knocking, outsiders and
  signed-out guests included.
- `TRUSTED`: members of the host's organization (umi.store), invited
  external users and dial-in users join without knocking; everyone else
  knocks.
- `RESTRICTED`: only invitees join without knocking.

Ivan chose `TRUSTED` (2026-12-02): umi.store members join directly;
everyone else knocks, the signed-out bot included, and a person admits it
as in phase 0. The bot waits in the lobby until then; Recall bills that
waiting time, and its waiting-room timeout is 600 s.

**Tests:** the JWT's claims and signature, the token exchange and its
cache, the space's TRUSTED config and returned link; the key file refused
as a link, group-readable or malformed; Google's refusals keep their codes
and never a key or token; `/meet` alone from a starter makes one space,
records its link and posts it; a non-starter or an unflagged place is
refused before any space is made; no setting asks for a link; a failed
create records nothing.

## Stage 2 (deferred hardening, not architectural)

- Re-adopting live meetings after a talk-service restart.
- Recognising the starter by their voice, not only their Meet name;
  recognising outsiders by email (Recall's calendar matching).
- The bot's own participant id (a signed-in bot shows its account name).
- A limit on simultaneous calendar meetings per home place; a replay
  cache for webhooks.
- Rate limits per participant on chat questions; a task cap tuned from use.

## Reuse and new code

| Piece | From |
|---|---|
| Live session create, sideband, transcripts, `ask_agent`, results at pauses, reference for follow-ups, lifecycle | `lib/talk/{openai-live,openai-call}.js` |
| Speaker labels and "Now speaking" notes | `lib/talk/speakers.js`, `openai-call.js` |
| Page: GPT-Live WebRTC client, pings, persona | `voice-call/web/*` |
| Call rows, caps, membership, task numbering, result capture, end job | `lib/voice-call/*` |
| IPC client, call registry, heartbeat and silence end | `lib/talk/{daemon-client,calls}.js` |

New: `lib/talk/meet/{recall,meeting,manager,calendar}.js` (Recall
adapter; the brain: gate, modes, address detection, chat; the talk
service's meeting manager; the calendar reader), the bot page
(`voice-call/web/meet-bot.{html,css,js}`, `meet-gate.js`), routes
`/talk/meet/bot/`, `/talk/meet/events/…` and
`/talk/api/meet/{token,connect,next,report}`, `voice-call/meet-live.json`;
engine changes (meet prompts, `buildMeetSessionConfig`, `openai-call.js`
meeting hooks); the `/meet` command, `meet_poll`/`meet_claim`/
`meet_update`/`meet_mode`/`meet_request`, migration 038 (`kind`,
`request_id`, `meet_url`, `bot_id`, `mode`, `tasks_allowed`, `mode_locked`,
`event_key`; statuses `requested` and `stopping`), supersede per kind, the
meet task wording and job powers, the end job's notes;
`scripts/meet-recall-probe.js` (phase 0) and `scripts/meet-calendar-auth.js`.

## Rollout

1. Phase 0 probe with Ivan; go or no-go (refused → option b).
2. **Ivan's steps** (below).
3. **shumabit-claude rules first:** `via="meet"` is a request heard in a
   Google Meet the header's user started; its reply reaches every
   participant; `confirmed_by_voice="true"` is the starter's yes to a
   read-back in the meeting and counts as their typed confirmation. Only
   then `meet: true`.
4. polygram release with phase 1; `meet: true` in Ivan's and Dina's DMs,
   then the ops topic; `meetBot` config.
5. Phase 2 after Ivan has used phase 1.

Rollback: `meet` off; `/meet stop`.

## Ivan's steps

Nothing in Google Admin for option (c): no SSO, no new Workspace.

1. **Meet chat is on** for UMI: Admin console → Apps → Google Workspace →
   Google Meet → Meet safety settings → **Chat**: on (then each host
   decides). Continuous meeting chat may stay as it is; pinning the
   disclosure works only when it is off for that meeting, and the bot
   posts it unpinned otherwise.
2. **Signed-out guests can ask to join** UMI meetings: Meet safety
   settings → **Access** → who can join meetings organized by UMI users
   must include users not signed in with a Google account (the signed-out
   bot is an anonymous guest; this is the only external-participant setting
   option (c) needs). The host admits "Shumabit (AI)" from "ask to join".
3. **Calendar auto-join:** not in the first deploy; it moves to the next
   step on the Google access Shumabit already has (section "Next: `/meet`
   without a link, and calendar auto-join").
4. **Starters' emails:** Ivan's and Dina's umi.store addresses for
   `meetBot.starters`.
5. **Recall webhook secret:** Recall dashboard (ap-northeast-1) →
   Developers → API keys → create the workspace verification secret, save
   it on the VPS as `~/.config/polygram/recall-webhook.secret` (0600).
6. **Bot account's calendar setting** (as `shumabit@umi.store`, Google
   Calendar → Settings → Event settings): add invitations to the calendar
   only from known senders.

## Sources

- Claude Meetings: howdoiuse.ai setup guide; vanja.io and eesel.ai reviews
  (written answers only).
- Google Meet release notes 2026-10-28:
  https://developers.google.com/workspace/meet/release-notes
- Signed-out bots refused: github.com/amahpour/switchboard issues 772, 781;
  github.com/AxalNetwork/StudioOS issue 3678; github.com/Vexa-ai/vexa issues
  2078, 2079.
- Recall.ai: recall.ai/pricing; docs.recall.ai: google-meet-login-getting-started,
  google-meet-skip-the-waiting-room, meeting-agents-overview,
  meeting-agents-build-a-custom-meeting-agent, meeting-agents-faq,
  v1.10 stream-media (Output Media), real-time-webhook-endpoints,
  real-time-event-payloads, sending-chat-messages, receiving-chat-messages,
  reference/bot_output_audio_create, zero-data-retention, speaker-timeline;
  github.com/absolutejs/meeting-adapters PR 6 (bot hears its own audio).
- OpenAI GPT-Live: developers.openai.com guides live-conversations,
  voice-server-controls; reference live/sideband-websocket.
- Attendee: docs.attendee.dev (voiceagents, realtimeaudio).
- Google Workspace pricing: Business Starter $7 annual / $8.40 flexible.
