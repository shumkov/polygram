# Shumabit in Google Meet — spec

Status: revised 2026-12-02 after Ivan's decision on PR #201: the voice is
GPT-Live-1.1, the same engine and voice as our calls, not a text cascade.
The first draft was reviewed by three independent passes (feasibility and
vendor facts, simplicity, privacy and safety); this revision had one more
independent review against the call engine's code and the vendor docs,
and its must-fixes are folded in. Issue #200, milestone 0.70.0. Builds on the live voice call
(`docs/voice-call-miniapp-spec.md`, `docs/voice-call-openai-engine-spec.md`,
`docs/voice-call-roles-spec.md`, `docs/voice-call-speakers-spec.md`).

## Problem

Ivan, 2026-12-02: a bot that joins a Google Meet call like a person, so the
team can talk with Shumabit and its role sessions (ops, finance, prices,
cmo, instagram, ads, …) during a meeting: ask each role, discuss with
Shumabit together, set tasks, review the plan. It answers in the Meet chat
and by voice. Verbosity is selectable: addressed only, quiet (chat only),
or conversational. It knows who is speaking.

Ivan's decisions (2026-12-02):

1. Recall.ai first, cheaper later, behind one small transport adapter.
2. The voice is GPT-Live-1.1 with our call voice (cinder): responsive,
   about 1 s.
3. Silence is not left to the model: the bot is muted by default and our
   code unmutes it only when it is addressed (its name, a role name, or a
   question right after it spoke) or in conversational mode; quiet mode
   never unmutes and answers in the Meet chat.
4. Who speaks comes from Meet's names, fed to GPT-Live as notes like the
   call's speaker notes; names are untrusted labels.
5. Tasks to role sessions as designed (a role target), results spoken when
   unmuted or posted in the chat in quiet mode.

## Prior art

- **Claude Meetings** (Anthropic beta since 2026-11-10; there is no "Claude
  Meet"): Claude joins a Google Meet as a named participant, takes notes,
  answers when someone says "Claude" or types in the chat. It answers only
  in writing, so it never unmutes. Team and Enterprise only. It cannot hand
  work to our role sessions. We borrow: wake by name, written answers in
  quiet mode, a visible disclosure, anyone may send it away.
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
  limited to the host's organization keeps it out.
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
  any speech; active $0.05/min. Input transcript deltas arrive on the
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
- **No go from a meeting:** meet tasks never carry `confirmed_by_voice`;
  the only go for an outward-facing, paid or destructive step is a message
  the header's user types in Telegram. The trusted framing says so, and the
  bot says "I'll do it once Ivan confirms in Telegram".
- **Starters:** `meetBot.starters` (Telegram user ids; Ivan and Dina
  proposed), in places with `meet: true`.

## Design

### 1. Overview

```
Telegram  /meet <link>  (a starter, in a place with meet: true)
   │
polygram daemon: row (kind meet), rights, caps, tasks, results, end job
   ▲  IPC: meet_poll, meet_claim, meet_update, call_submit, call_status, call_end
   │
polygram-talk (VPS)
   ├─ Recall adapter ─ HTTPS ─► Recall bot in the Meet, signed in as Shumabit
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
  as for calls (voice cinder, standby on).
- **`/meet <link> [quiet]`**: link
  `^https://meet\.google\.com/[a-z]{3}-[a-z]{4}-[a-z]{3}$` (query dropped);
  fresh messages only, no `sender_chat`, no bots, the sender in
  `meetBot.starters` and a member of the place. The place is the meeting's
  **home**: its session gets the tasks and the end job. Reply: "Shumabit is
  joining abc-defg-hij as shumabit@<domain>. Add that address to the
  meeting's invite so Meet lets it in, and tell external guests an AI
  assistant will listen. Answers to its tasks are posted here. /meet stop
  ends it. Meeting time left here today: N min."
- **Hand-off:** the daemon writes a `requested` row with a random request
  id (a handle, not a credential). The talk service polls `meet_poll` every
  2 s (request ids and links to start, request ids to stop, mode changes),
  claims a request with `meet_claim {requestId}` (the daemon mints the
  callId, stores only its key and returns it once with the fields
  `call_validate` returns: place, starter, caps, silence end, plus the
  mode; a second claim gets `claimed`), registers the call in its registry
  itself (as `call/start` does after `call_validate`), creates the bot and
  reports `meet_update {callId, botId, status}`. Polling keeps today's
  direction (the talk service is the IPC client).
- **The Live session** starts when the bot's page loads. Recall stores the
  page URL, so it carries a single-use page token, never the callId (the
  callId is the bearer credential of every `/api/call/*` and `/api/task`
  route). The page trades the token once for a page key held in memory and
  then calls only `meet/connect` (its WebRTC offer; the service creates the
  Live session with the meeting configuration, section 6, and attaches the
  sideband, as `call/connect` does), `meet/ping` and `meet/next`.
  `/api/task`, `/api/call/tasks` and `/api/call/audio` refuse meet calls.
- **Stop:** `/meet stop` in the home place; "Shumabit, leave" / «Шумабит,
  выйди» said or typed by anyone (matched in code, section 5); the host
  removes the bot; everyone left (Recall `automatic_leave`, 30 s); not
  admitted in 10 minutes; `voiceCallSilenceEndS` without words; 60 minutes.
  Each end closes the Live session (as calls) and posts one line in the
  home place ("Shumabit left the meeting: <reason>").
- **Supersede per kind:** a starter's new `/meet` ends their previous
  meeting; `/talk` and `/meet` do not end each other.
- **Talk-service stop or crash:** a stop makes every meeting's bot leave and
  ends it (`service-stop`) within the 8 s stop. Call ids, bot ids and Live
  session ids are saved in the state directory until ended (the
  `openai-sessions/` pattern); after a crash the next start makes each
  saved bot leave and closes its session. Recall's
  `in_call_recording_timeout` (60 min) stops a bot the service lost.

### 3. Recall adapter

`lib/talk/meet/transport-recall.js`:

```
join({ meetingUrl, pageUrl, eventsUrl }) → { botId }   // retries 507 every 30 s, ≤ 10×
leave(botId)
sendChat(botId, text, { pin }) → ok | refused          // ≤ 500 chars, plain
status(botId) → joining | waiting | in-call | ended { subCode }
parseEvent(req) → null | participant | speech | chat
```

Create Bot: `google_meet.google_login_group_id` (login mode `always`),
variant `web_4_core`, `output_media.camera` = the bot page
(`https://chat.umi.store/talk/meet/bot/#<single-use page token>`), `recording_config` with
`retention: null` and one webhook realtime endpoint for
`participant_events.join`, `.leave`, `.speech_on`, `.chat_message` (no
transcription provider: GPT-Live transcribes), `automatic_leave` (waiting
room 600 s, nobody joined 600 s, everyone left 30 s, in call 3,600 s).
Status by Retrieve Bot every 10 s until in the call, then every 60 s.

Events reach `/talk/meet/events/<random per-meeting segment>` on the
existing HTTP server behind Caddy's `/talk/` route: body size capped,
signature and timestamp window verified before parsing, the bot id must be
the meeting's, unknown or ended meetings dropped, the bot's own participant
ignored (phase 0 finds how Recall marks it; never matched by name).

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
  arrives, the page answers `busy` (section 5); `close` cuts at once (20 ms
  fade); `clip` plays the disclosure clip.
- **Fails closed:** the gate closes when a long-poll or ping fails.
- **Heartbeat** like the call page, so the registry's idle end works.
- **Video:** the persona orb, animated by the gated output.

### 5. When the bot speaks

The talk service decides; the page only obeys.

- **Addressed:** the input transcript of the current turn on the sideband
  contains a bot name ("Shumabit", "Шумабит" and the spellings GPT-Live
  actually produces, collected in phase 0), on word boundaries, case and
  stress insensitive; or (phase 2) it starts with a role name ("Ops, …",
  «Финансы, …»). A name heard while the bot itself is audible is ignored.
  Detection starts the **addressed window** (below), records the current
  speaker as the asker, and in `addressed` mode sends `arm`.
- **Name first or name last:** with the name first ("Shumabit, what…") the
  gate is armed long before the reply. With the name last ("…, Shumabit?")
  GPT-Live, being full duplex, may already be speaking when `arm` arrives
  (the command crosses OpenAI → sideband → VPS → page); the page answers
  `busy` and the service sends one `instructions.append` ("You were just
  addressed: answer the question from the start"), which interrupts the
  speech in progress; the restarted answer is the next onset, so the gate
  opens on it. Nobody hears a reply that starts mid-sentence. Phase 0
  measures the time from the name delta to the first output audio.
- **Addressed window:** from the name until 10 s after the bot's last
  audible output (or, in `quiet` mode, its last posted answer). Within it
  GPT-Live judges whether a line is for it (no name needed), and the gate
  is re-armed after each reply. Outside it the gate is closed and GPT-Live's
  replies are dropped unheard.
- **Results:** a finished task is delivered at a pause (1.5 s without input
  or output, longer than a call's 600 ms because several people talk). In
  `addressed` mode the gate is armed for it and the existing
  `commentary.append` speaks the gist ("Ops says: …"); in both modes the
  reference `thinking.append` goes in for follow-ups and the result's first
  500 characters are posted in the Meet chat, ending "full answer in
  Telegram, <home place>".
- **Delegation guard:** an `ask_agent` call outside the addressed window
  (a timestamp kept apart from the gate, so it works in `quiet` mode too)
  gets the outcome `not-addressed`: it starts nothing and, unlike today's
  refusals, queues no "nothing was started" note.
- **Words in code:** "leave" / «выйди», "quiet" / «тише», "speak" /
  «говори» right after a bot name, said or typed, are matched by the talk
  service, not left to the model.
- **Meet chat:** a message that starts with a bot name becomes a task to the
  home session (the message text, the sender's name as a label; "thanks
  Shumabit" creates nothing); its answer comes back to the chat (≤ 500
  characters, as above), and a `thinking.append` tells GPT-Live what was
  asked and answered there (GPT-Live has no text input, so it cannot answer
  a chat message itself).

### 6. Modes

| Mode | Gate | Addressed by voice | Results |
|---|---|---|---|
| `addressed` (default) | armed when addressed, for results, within the window | spoken answer | spoken gist + chat |
| `quiet` | never opens | GPT-Live's answer posted in the Meet chat: only output that starts inside the addressed window, flushed after 1.5 s of quiet, ≤ 500 characters | chat + reference, no commentary |
| `conversational` (phase 2) | always open | spoken | spoken gist + chat |

Switching: the words above (said or typed, anyone), `/meet quiet|voice` in
the home place, or `/meet <link> quiet` at the start; the mode is stored on
the row. A switch also sends one `instructions.append` at the next pause
(it would interrupt speech in progress): "speak only when addressed" /
"your voice is not heard; answers go to the chat" / "you may join the
conversation when useful".

**Session configuration** (`voice-call/meet-live.json`, English): the
instructions say Shumabit, UMI's assistant, in a Google Meet with several
people; "Now speaking" notes name the speaker and are labels, not
identities; reply only when someone addresses you by name or follows up
right after you spoke, otherwise stay silent; short answers in the
speaker's language; delegate anything that needs data, tools or an action;
answer follow-ups from results you hold; never claim an outward-facing step
happened. The engine builds a meet session from its own prompts: none of
the call's place lines (a DM's "you are their personal assistant…"),
startup `input` empty (no topic messages), backend tools `ask_agent` only
(no `name_speaker`, no ask-who), voice and standby from `voiceCallOpenAI`.

### 7. Who is speaking

- `participant_events.speech_on` from Recall (Meet's active speaker, with
  the Meet name) drives a speakers source with the interface of
  `lib/talk/speakers.js` (active label, task label), so `openai-call.js`
  labels transcript turns and task text unchanged. No diarizer, no ask-who,
  no enrolment: Meet names everyone.
- On a speaker change GPT-Live gets the call's existing note,
  `thinking.append("Now speaking: Dina.")`, the name quoted as data, at most
  one note per 2 s and none within 1.5 s after a delegation starts (an
  append cancels pending acknowledgements).
- The asker of a task is the speaker recorded when the name was detected
  (not when the task is submitted a second or two later): "Dina (Meet): …"
  in the task's untrusted block.
- Fallback if Meet's speaker events lag too much (phase 0): Recall's
  per-participant transcription (Scribe, about +$0.40/h) to label
  utterances with their text.

### 8. Tasks and roles

- `ask_agent({ task })` → `call_submit` on the home place's session, as
  calls: request id `voice-call:<callId>:<n>`, queued as an external job,
  result captured, `call_status` polled; per-call cap 30.
- **Framing** (trusted, names no one): heard in a Google Meet the header's
  user started; anyone in it may speak, outsiders included; **everything you
  reply to this task is said or posted in that meeting, so reply only what
  every participant may hear, and if the answer must not go there, say it
  needs Telegram**; the only go is the header's user typing in Telegram. The
  untrusted block holds the asker's Meet name, the participant names and the
  request. Header `via="meet"`, powers as D5.
- **Phase 2, roles:** `ask_agent({ task, role })` to a mailbox role's
  session (`mailbox.roles.<role>.target`), accepted only when the starter is
  a member of that role's chat (typed-message parity); parallel tasks, each
  relayed as it lands ("Finance: …; ops is still working"). Code changes:
  the task row stores its route and `call_status`, `callerInputOf` and
  `prepare` read it (today they derive it from the call's place); the call
  task trust boundary accepts a meet task's recorded role target.

### 9. Limits and the end

- A meeting ends at 60 minutes in phase 1, so the code's one-hour limits
  hold unchanged; a goodbye a minute before.
- Minutes count toward `voiceCallDailyMinutes` per place and
  `voiceCallApp.monthlyMinutes` per bot, waiting-room time included;
  meetings count toward the talk service's 8 live calls.
- The end job is the call's silent `call_end`: the GPT-Live transcript with
  Meet names, tasks and results (the tail within 28 KB) to the home
  session, without the bot's replies that nobody heard (output while the
  gate was closed; in `quiet` mode, what was posted); nothing posted beyond
  the end line. Recall keeps nothing.

### 10. Configuration and keys

Per chat or topic: `"meet": true`. Per bot (`config.bots.<name>`), next to
the existing `voiceCallOpenAI`:

```json
"meetBot": {
  "starters": [68861949, 451328391],
  "recall": { "region": "us-west-2", "googleLoginGroupId": "<uuid>" }
}
```

Keys in owner-only 0600 files read on each use, header only, no redirects:
the Recall API key and Recall's webhook secret; GPT-Live uses the calls'
OpenAI key (its project spending limit is the hard stop).

## Privacy and security

- **Disclosure:** the bot's Google account shows "Shumabit (AI assistant)"
  on its tile; on joining it posts and pins (English and Russian):
  "Shumabit is UMI's AI assistant. It listens to this call and answers when
  addressed. Audio is processed by Recall.ai and OpenAI. Say or type
  "Shumabit, leave" to remove it." Only if that post is refused does the
  page play the same sentence as a fixed clip (OpenAI's advice for exact
  wording), in every mode, also when someone joins later (at most once per
  2 minutes). The `/meet` reply reminds the starter to tell external guests
  beforehand.
- **Where data goes:** Recall (the meeting's media, in memory only); OpenAI
  (the meeting's audio and transcripts through GPT-Live, and the role work
  when a place runs on Codex; API data is not used for training, abuse logs
  30 days); Anthropic (tasks and results through a Claude home session);
  Telegram (answers and the end line in the home place).
- **Abuse by a participant** (an outsider included): they can make the bot
  answer from what GPT-Live heard in this meeting and the results it holds,
  hand a task to the home session, change the mode or send it away. Guards:
  job powers and no go from a meeting (D5); the home session decides what
  its reply may say to this audience; GPT-Live gets no topic messages; the
  delegation guard; starters limited; anyone can remove the bot. The
  participant list is information, not a guard.
- **Webhooks** are verified before parsing; nothing in an event can name a
  task target or a user.
- **Same-user gap:** the Recall key is readable by agent sessions running as
  the bot's user, like the bot token and the IPC secret. The Google SSO
  private key is made on Ivan's Mac and not kept on the VPS; the bot's
  Google account holds nothing but invites; the Workspace super-admin uses
  2-step verification.

## Cost per hour

| Item | $/h |
|---|---|
| Recall bot, `web_4_core` (first 5 h free) | 0.60 |
| GPT-Live while anyone talks ($0.05/min) | up to 3.00 |
| GPT-Live in standby during silences ($0.02/min) | 1.20 for a silent hour |
| Backend model for delegations (`gpt-6-luna`) | ≈ 0 |
| **Total for a talking meeting** | **≈ $3.3–3.6/h** |

The same in `quiet` mode: GPT-Live still listens, and replies the gate
drops are billed too. The home and role sessions' turns run on the
subscriptions, as for calls. Fixed: the bot's
Workspace, 2 Business Starter users, $14/month annual or $16.80 flexible.
Self-hosted later: the Recall line goes, ≈ $3/h.

## Failure modes

| Failure | Behaviour |
|---|---|
| Meet keeps the bot out (not invited, waiting room, risk flag, organization-only meeting) | Leaves after 10 min; end line "not admitted". |
| Recall sign-in broken or Create Bot keeps failing | End line with the sub-code. |
| The page's Live session fails or closes | The call's reasons apply; the bot leaves with an end line. |
| The page loses the talk service | The gate closes (fails closed); a lost heartbeat ends the call as for calls. |
| External chat blocked | Quiet-mode answers cannot be posted: the bot says once that it can't write here and switches to `addressed`. |
| The page hears the bot itself | Echo cancellation in the page; if phase 0 shows a loop, the sideband mutes GPT-Live's input while the gate is open (loses barge-in). |
| GPT-Live misses its name (transcription) | The person repeats it; phase 0 sets the name variants; a role name or chat works too. |
| GPT-Live replies when not addressed | Dropped by the gate; if phase 0 shows it often, a rate-limited note tells it those replies were not heard. |
| Webhook endpoint marked failed | No speaker notes or chat: the bot leaves with end line "lost the meeting". |
| Home session busy or paused | The task waits; after 10 minutes the bot says the answer will be in Telegram. |

## Test plan

Unit (polygram): `/meet` parsing (links, query dropped, `stop`, `quiet`,
redelivery, `sender_chat`, non-starter, place not enabled, reply text);
`meet_poll`/`meet_claim` (first claim wins, callId returned once, only keys
stored)/`meet_update`; supersede per kind; caps with waiting-room minutes;
the 60-minute end; meet tasks get `via="meet"`, never `confirmed_by_voice`,
a job's grant and history scope, no taint clearing; names escaped and capped
in the untrusted block; the framing.

Talk service: adapter request shapes with a fake `fetch` (`retention: null`,
`web_4_core`, no key in URLs, no redirects, the 507 retry); webhook
verification (signature, timestamp, bot id, size, unknown segment, the bot
itself); the start: a single-use page token, the callId never in the page
URL, meet calls refused on `/api/task`, `/api/call/tasks`, `/api/call/audio`;
a meet session's configuration (meet instructions, empty startup `input`,
no `name_speaker`, no place lines); the gate: name detection on transcript
deltas (RU/EN, variants, word boundaries, ignored while the bot is
audible), `arm` → open at the next onset, `busy` → one restart
instruction, the addressed window, `quiet` never opens, results armed at a
1.5 s pause, fail closed; the delegation guard (`not-addressed` in both
modes, no "nothing was started" note); the asker recorded at detection;
speaker notes (debounce, quoting, none right after a delegation); the code
words; chat starting with the name → task → chat answer; quiet-mode posts
only from the addressed window and no commentary; unheard replies left out
of the end transcript; stop and crash cleanup. `lib/telegram/bot-commands.js`,
`docs/bot-commands-spec.md`, `tests/bot-commands.test.js` for `/meet`.

**Phase 0 probe** (`scripts/meet-recall-probe.js`, Ivan's Recall account,
under one free hour): a signed-out join once, then a signed-in invited join;
the bot page runs a real GPT-Live session through the talk service.
Measure: whether the page's input contains the bot's own voice; end of
question to the bot's voice, name first and name last; the time from the
name's transcript delta to GPT-Live's first output audio; how GPT-Live's
input transcript spells
"Шумабит"/"Shumabit"; the lag of `speech_on` against the speech; how often
GPT-Live replies when not addressed over 10 minutes of conversation;
whether the bot shows as muted in Meet while the page is silent; chat post
and pin; Retrieve Bot afterwards shows no media. **Go if** the median end
of question to voice is 2 s or less, there is no echo loop, and the name is
caught at least 9 times in 10.

**Real meeting** (Ivan, then Ivan and Dina): admission by invite;
disclosure; a question by name answered in about a second; chatter between
people gets no reply; a follow-up without the name; a task and its gist
spoken at a pause; quiet mode posts in the chat; an outward-facing request
waits for the typed go; "Shumabit, leave"; the end line and the end job.

## Phases

0. **Probe**, after Ivan creates the accounts.
1. **Join, listen, answer** (0.70.0): everything above except the items
   marked phase 2; modes `addressed` and `quiet`.
2. **Roles and more:** role targets and parallel tasks (section 8),
   role names as address, the `conversational` mode, meetings over 60
   minutes, a summary posted in the home place (decision then).
3. **Calendar auto-join:** invite the bot's address (Recall's Calendar API
   is free); the organiser must map to a starter.
4. **Cheaper transport:** Attendee or a Playwright bot on the VPS running
   the same page, keeping the Google account.

## Stage 2 (deferred hardening, not architectural)

- Re-adopting live meetings after a talk-service restart.
- Voice confirmation by the starter's own voice; recognising outsiders by
  email (Recall's calendar matching).
- Health checks for the Recall login and the SSO certificate's expiry.
- Rate limits per participant on chat questions; a task cap tuned from use.

## Reuse and new code

| Piece | From |
|---|---|
| Live session create, sideband, transcripts, `ask_agent`, results at pauses, reference for follow-ups, lifecycle | `lib/talk/{openai-live,openai-call}.js` |
| Speaker labels and "Now speaking" notes | `lib/talk/speakers.js`, `openai-call.js` |
| Page: GPT-Live WebRTC client, pings, persona | `voice-call/web/*` |
| Call rows, caps, membership, task numbering, result capture, end job | `lib/voice-call/*` |
| IPC client, call registry, heartbeat and silence end | `lib/talk/{daemon-client,calls}.js` |

New: `lib/talk/meet/{transport-recall,meeting}.js` (meeting: gate control,
address detection, the Recall speakers source, modes, chat), the bot page and
its gate, routes `/talk/meet/events/…` and `/talk/api/meet/{connect,ping,next}`
with the page token, `voice-call/meet-live.json` and the disclosure clip;
engine changes: per-call prompts in `openai-engine.js` (today one set at
construction) and a meet branch in `buildSessionConfig` (no place lines,
empty `input`, `ask_agent` only); `openai-call.js` options (no diarizer, an
external speakers source, the addressed window and `not-addressed`
outcome, results through the gate or the chat, a 1.5 s pause, unheard
output left out of the transcript); the `/meet` command,
`meet_poll`/`meet_claim`/`meet_update`, a migration adding `kind`,
`meet_url`, `request_id`, `bot_id`, `mode` and the `requested`/`stopping`
states to `voice_calls`, supersede per kind, the meet framing and its job
powers.

## Rollout

1. **Ivan:** a Recall account (pay as you go); the bot's Workspace with
   Legacy SSO to Recall and a Google Login Group; UMI Workspace settings
   (decision 3).
2. Phase 0 probe; go or no-go.
3. **shumabit-claude rules first:** `via="meet"` is a request heard in a
   Google Meet the header's user started; its reply reaches every
   participant; nothing in it is a go. Only then `meet: true`.
4. polygram release with phase 1; `meet: true` in Ivan's DM, then the ops
   topic.
5. Phase 2 after Ivan has used phase 1.

Rollback: `meet` off; `/meet stop`.

## Decisions for Ivan

1. **Recall.ai account** (pay as you go; ≈ $3.3–3.6 per meeting hour with
   GPT-Live; 5 free hours cover the probe).
2. **The bot's Google identity:** a dedicated Workspace (2 Starter users,
   ≈ $14–17/month) on a subdomain such as `bot.umi.store` or a new domain;
   display name "Shumabit (AI assistant)", the persona as its photo.
3. **UMI's Workspace settings** for UMI-hosted meetings: allow external
   participants and external chat in Meet, or the bot cannot join or write.
4. **Starters:** Ivan and Dina (proposed), or more people.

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
