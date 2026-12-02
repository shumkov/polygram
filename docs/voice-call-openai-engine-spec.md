# Voice call: OpenAI speech-to-speech engine (switchable) — spec

Status: draft for review. Part of #170. Builds on phase 1 (0.62.0).

## Problem

Ivan compared our call with ChatGPT's voice mode: ChatGPT sounds far more
natural. Ours is a cascade (speech → text → Claude Haiku → ElevenLabs TTS),
so it reads text aloud. ChatGPT voice runs a native speech-to-speech model
(GPT-Live-1.1 since 2026-10-15), which hears and speaks audio directly:
intonation, laughter, hesitation, timing. Ivan (2026-11-29): add the GPT engine
next to ours, switchable by a setting.

## Scope

- A second call engine, `openai`, beside `elevenlabs`, chosen per chat/topic by
  `voiceCallEngine` (default `elevenlabs`). Same `/talk`, same page shell,
  same tasks, transcript and private-chat limit.
- Model: GPT-Live-1.1 with client delegation (OpenAI's "fast voice in front,
  slow agent behind" mode). Fallback if Russian disappoints: gpt-realtime-2.1
  with the same server-side setup.
- Out of scope: speaker separation on this engine (later), persona emotions
  (the orb/persona animates from audio levels only).

## Facts (OpenAI docs, read 2026-11-29)

- `POST /v1/live/sessions` (not the Realtime API). No ephemeral client token:
  the page sends its SDP offer to our server; the server creates the session
  with the API key and returns the SDP answer. Voice, model and delegation mode
  are fixed for the session.
- Client delegation: the model emits `session.delegation.created {id}` (no task
  text); results go back with `session.commentary.append {delegation_id,
  content}` (spoken, paraphrased, ≤500 tokens each) and silent context with
  `session.thinking.append`. Backend work continues if the user interrupts.
- Server sideband: `wss://api.openai.com/v1/live/sessions/{id}/attach` (replays
  the last 3 s; dedupe by `event_id`).
- Transcripts: `session.input_transcript.delta` / `session.output_transcript.delta`
  with `start_ms`/`end_ms`; no turn ids.
- Price: $0.05/min active, $0.02/min standby, plus 15 s on session create
  (credited). ~$3/h vs ElevenLabs ~$4.8/h. Billed to the OpenAI API (not the
  subscription).
- Voices: presets (default `marin`); no Russian preset; Russian quality is
  undocumented — must be auditioned.
- No documented way to stop the page from sending events on the `oai-events`
  data channel.

## Design

1. **Engine switch.** `voiceCallEngine: "elevenlabs" | "openai"` per chat/topic
   (string override walk like `voiceCall`), surfaced in `call_validate`'s
   answer; the page loads the matching client module. Default unchanged.
2. **Session create (server).** `POST /talk/api/call/start` for an `openai`
   chat also carries the page's SDP offer. polygram-talk validates the call as
   today, then calls `POST /v1/live/sessions` with: model `gpt-live-1.1`, fixed
   instructions (the talker prompt adapted for speech: persona, languages,
   delegate rule, result rule, never end the call), voice (config
   `voiceCallOpenAI.voice`, default to be chosen by audition), `delegation:
   {type:"client", acknowledgement_delay_ms: 800}`. Returns the SDP answer. The
   API key (file, per-call read, header only, `redirect:'error'`) and the config
   never reach the page.
3. **Sideband (server).** Right after creation the service attaches to
   `/attach` and owns everything except audio:
   - transcript: groups input/output deltas into turns (by gaps in `end_ms`),
     keeps the call history for the chat transcript and `call_end`;
   - delegation: on `session.delegation.created`, builds a self-contained task
     from the last user turn(s) and the model's last words, submits it through
     the existing `call_submit`; sends `thinking.append` ("working on it") and,
     when `call_status` is done, `commentary.append` with the speech-form result
     (the gist rule: top items, how many more, details in the chat);
   - limits: 60-min cap, idle end, per-call delegation cap; ends the session
     with the call.
4. **Page.** A small `openai-engine.js`: getUserMedia once (auto-start as
   today), RTCPeerConnection, offer → `call/start`, play remote audio, orb/
   persona from WebAudio analyser levels of the local and remote tracks. It
   ignores data-channel events except for UI state (speaking/listening); it
   never sends events. Mitigation for the unlockable channel: the server
   watches the sideband and ends the session on any client-originated
   `session.update`-like change it did not make. (Try first: omit the data
   channel from the page's offer; if Live accepts that, the page cannot send
   events at all.)
5. **Pause timing.** GPT-Live has no "speak at next pause" control. Send the
   result as commentary with the instruction "deliver new results when the
   user finishes speaking; never talk over them"; measure in real calls.
6. **Russian audition first.** Before building the page, a probe script
   (`scripts/talk-openai-probe.js`) creates a Live session over WebSocket,
   feeds two recorded RU/EN utterances, and saves the spoken answers for Ivan
   to hear with 2–3 voices. Ivan picks or rejects; rejection → fallback model.

## Alternatives rejected

- gpt-realtime-2.1 as the first choice: a full agent model billed per token,
  no native delegation; pause timing would be ours. Kept as fallback.
- Ephemeral token in the page: Live has none; Realtime's token does not lock
  instructions or tools.
- Running tools in the page: the key, prompts and results would cross the
  page; sideband keeps them server-side.

## Failure modes

| Failure | Behaviour |
|---|---|
| OpenAI key missing/invalid, quota | `call/start` fails with a clear code; page says so. |
| Sideband attach fails | End the session (no tasks/transcript without it). |
| Result never delivered (user keeps talking) | Retry commentary at the next silence; still in the chat. |
| Page sends events | Server ends the session (or impossible if no data channel). |
| Russian quality poor | Ivan keeps `elevenlabs`; engine stays available for English. |

## Security, privacy, cost

- OpenAI key in a 0600 file, own project key with a spending limit; never in
  env, URL, logs or the page.
- Audio and transcripts go to OpenAI (API data not used for training by
  default; abuse logs 30 days).
- Same private-chat limit and prompt-only task protection Ivan accepted.
- ~$3/h of talk billed to OpenAI.

## Verification plan

1. Probe: RU/EN audition files for Ivan (paid, small: a few minutes).
2. Unit: engine switch resolution; session-create request shape (no key in
   URL, fixed config); transcript grouping from deltas; delegation → task →
   commentary flow with a fake sideband; limits; page module with fakes.
3. Real call on Ivan's phone: naturalness, Russian, interruption, a task
   round trip with the result spoken at a pause, transcript in the chat.

## Review corrections (2026-11-29, binding over the sections above)

1. **Russian is not a supported GPT-Live language.** The Live guide lists
   English, Portuguese, Spanish, German, French, Hindi, Japanese, Korean. The
   audition is therefore a hard gate before any engine code, and it covers both
   GPT-Live-1.1 and gpt-realtime-2.1 (a separate engine: `/v1/realtime/calls`,
   `function_call`, token billing $32/$64 per 1M audio tokens, mini $10/$20).
2. **Pricing:** $0.05/min active, $0.02/min standby, billed per second; no
   session-create surcharge. Standby only with `wake_policy:{type:"speech",
   idle_timeout_s}`. A result appended in standby is NOT spoken: Ivan's
   `/talk` call on 0.70.2 (a 101 s task, the session paused after 60 s of
   silence) appended its result into the paused session, which never
   acknowledged it. Since then calls send `wake_policy` alone (see
   Settings), and an opt-in pause holds results until the wake.
3. **No "working on it" thinking append:** any append cancels pending
   automatic acknowledgements. Rely on `acknowledgement_delay_ms`.
4. **Task source:** `delegation.created` carries no task text. Use Responses
   delegation with a function tool `ask_agent({task})`: the model writes the
   task as arguments (seen on the sideband in `response.output_item.done`); the
   server runs `call_submit` and answers with `function_call_output`
   `{taskId}` + `response.create`; later results go out as
   `commentary.append` with `delegation_id: null`. Fallback if that mode does
   not fit: client delegation plus one Haiku extraction call per delegation
   (`{action: new|status|none, task}`).
5. **Data channel:** no watchdog (client events are not mirrored to the
   sideband). Try omitting the data channel from the page's offer; if Live
   rejects that, accept the risk (operator-only page; the mic already gives
   equal control). The page drives its UI from analyser levels only.
6. **Lifecycle:** every call end sends `session.close` over the sideband; a
   talk-service restart closes open sessions on start (session ids persisted in
   the state directory); the page closes its peer on a "gone" ping; sideband
   re-attach with `event_id` dedupe.
7. **Pause timing on the server:** result delivered when ≥600 ms passed since
   the last input transcript delta and output audio has stopped (port of the
   page's canDeliver).
8. **Reuse:** daemon client, call registry, start limits, key-file pattern,
   finaliser turn shape, page shell (launch, api, ping, orb/persona). Context
   from `buildCallContext` goes in as startup history, not instructions.
   Results use the existing gist rule within 500 tokens.
9. **Cut for v1:** per-call delegation cap (daemon caps tasks) and per-topic
   engine resolution (calls are private-chat only); voice `marin` until the
   audition picks one.

## Implementation (2026-11-30, after the audition)

Ivan auditioned GPT-Live-1.1 on 2026-11-30: Russian works in practice, so the
engine is GPT-Live-1.1 with voice `marin`. This section records the API
facts the code relies on (OpenAI's Live reference and guides, read
2026-11-30) and where the build differs from the sections above.

### API facts

- `POST /v1/live/sessions` takes JSON `{ session, transport: { type:
  "webrtc", sdp } }` and answers 201 `{ session: { id }, transport: { sdp } }`.
  Creating a WebRTC session bills 15 s up front, credited once it runs.
- `session.client.data_channel.allowed_client_events: []` and
  `allowed_server_events: []` lock the page's data channel: an empty list
  allows nothing; the sideband is not affected. This is the documented
  control the "Facts" section said was missing.
- Responses delegation: `delegation: { type: "responses", responses: {
  model, instructions, tools, tool_choice, parallel_tool_calls, reasoning,
  max_output_tokens } }`. Backend events reach the sideband as
  `response.event` envelopes `{ delegation_id, event }`; a finished function
  call is the nested `response.output_item.done` whose `item` is a
  `function_call` with `call_id`, `name` and `arguments`. The answer is
  `response.item.create` with a `function_call_output`, then `response.create`.
- `session.commentary.append` takes `delegation_id: null` (a non-null id is
  refused with Responses delegation) and at most 500 tokens; it is
  acknowledged by `session.commentary.appended` with `client_event_id`.
- Standby: `wake_policy: { type: "speech" }`, optionally with
  `idle_timeout_s` (5–60), on WebRTC and SIP sessions only (a WebSocket
  `session.start` refuses them); the sideband gets `session.paused` /
  `session.resumed`. With a wake policy the model waits for speech, so it
  does not greet first. Without `idle_timeout_s`, inference stays active
  after the first wake until the session ends (Live guide).
- The sideband reflects output audio (`session.output_audio.delta`, PCM16
  24 kHz, with `start_ms`/`end_ms`) and input audio; it replays the last
  3 s on attach, and replayed events keep their `event_id`.
- Startup `input`: at most 128 messages and 8,192 tokens together.
- `session.closed` carries `reason` (`close_requested`, `expired`,
  `content`, `remote_hangup`, `connection_lost`) and final usage.

### Build

- **Backend model:** `gpt-6-luna`, reasoning `none`, `tool_choice: "auto"`,
  no parallel tool calls. It is the cheapest model the Live guides name
  ($0.10 / $0.50 per 1M tokens) and its only job is to call `ask_agent`.
  `POLYGRAM_TALK_OPENAI_BACKEND_MODEL` overrides it.
- **Two-step start.** The page learns the engine from `call/start`, so it
  cannot send its offer there. `call/start` answers `{ engine: "openai",
  callId }`; the page then posts its offer to `call/connect`, which creates
  the Live session, attaches the sideband and returns the answer. A call
  with no Live session yet is still "not started" (its link works again).
  A call gets two session creates at most (each bills 15 s up front).
- **Data channel.** The page's first offer has no data channel. If Live
  refuses the offer (HTTP 400), `call/connect` answers `offer-rejected`
  and the page retries once with one. Either way the session locks the
  channel with the empty allowlists above, and the page never reads it.
- **Settings.** Per chat, then bot, then `defaults`: `voiceCallEngine`
  (`elevenlabs` | `openai`) and `voiceCallOpenAI: { voice, idleTimeoutS }`
  (`marin`, unset). Unset (null), a call sends `wake_policy` alone: it waits
  for the caller's first words (Ivan's call on 0.63.1 with no wake policy
  connected over WebRTC but Live heard nothing for 53 s) and then never
  pauses, so every result is spoken (on 0.70.2 a result that finished
  during a pause was lost). Cost: active $0.05/min for the whole call; the
  10-minute silence end bounds it. `idleTimeoutS` 5–60 opts into pauses:
  a result ready while paused is not appended (Live drops it) but held
  until `session.resumed`, which the caller's next words bring, and the
  page's status line says "Result ready — say something". 0 sends no wake
  policy and is not recommended (that call was left unheard). An unknown
  value refuses the call and `/talk` with `VOICE_CALL_NOT_CONFIGURED`.
- **Pause timing** on the server: a result goes out when 600 ms have passed
  since Ivan's last voiced reflected input audio or input transcript delta
  and since the last voiced reflected output audio or output transcript
  delta, and not before the previous
  result was acknowledged and had 1.5 s to start. A refused append is
  retried at the next pause, at most three times.
- **Transcript** for `call_end`: input and output deltas grouped into turns
  by speaker and a gap of 1.5 s on the session timeline, plus task and
  result lines; the finaliser is unchanged.
- **Lifecycle.** The sideband re-attaches with backoff and drops replayed
  events by `event_id`. A call end sends `session.close` and waits up to
  5 s for `session.closed`; a session the sideband cannot reach is closed
  with `POST /v1/live/sessions/{id}/hangup`, and one that will not close is
  tried again twice within about a minute. At service stop the wait is 2 s
  and one hangup, so it fits the 8 s stop. Session ids are saved in
  `<state dir>/openai-sessions/` until closed, and closed on the next start
  (so the engine needs the state directory). A call that ends while its
  session is being created gets the session closed once it exists. A
  `session.closed` from OpenAI ends the call.
- **Silence end** (voice-call-miniapp-spec.md §9): the call's input and
  output transcript deltas and an acknowledged result move its `heardAt`;
  reflected audio levels do not (room noise must not keep a call alive).
  After `voiceCallSilenceEndS` (600) with none and no task pending, the
  call ends with reason `silence`: `session.close`, the hand-over, and a
  line in the chat. A pause (opt-in) does not change this: a paused
  session hears no words.
- **Page:** a reply the WebView will not play without a tap asks for one;
  End while connecting releases the microphone at once and cancels
  `call/connect`; a lost peer asks the service before saying the
  connection was lost; no Captions button.
- **Probe:** `scripts/talk-openai-probe.js` opens a WebSocket session with
  the engine's own configuration and sideband code, speaks a short prompt
  (a recording, or text read by ElevenLabs: an appended instruction does
  not make GPT-Live delegate), and checks that `ask_agent` runs, its stub result is spoken,
  and the session closes with usage. `--webrtc-check [--standby]` sends the
  engine's WebRTC create (`wake_policy` alone; with `--standby` also
  `idle_timeout_s` 60) with a synthetic audio-only offer and closes the
  session at once (standby cannot be tried over WebSocket).

## A rare "still on it" line (2026-12-02)

Ivan: during a long task the voice should not stay silent the whole time,
but not with the repeated fillers he rejected ("I'll be right back" every
few seconds). The service queues one commentary for a task pending 30 s,
and one more at 90 s, never more, and at least 30 s after any earlier
line. The commentary names the task and its current progress label, if it
has one, and asks the talker for ONE short natural line that it is still
on it ("Ещё смотрю заказы" / "Still going through the orders"). A line is
queued only when:

- the caller (or, in a meeting, anyone) has been silent 10 s;
- the talker is quiet;
- no result or other commentary is queued or in flight;
- the session is not paused.

In a meeting it is said only in talk mode; chat and listen mode say and
post nothing. A line whose task finished before it went out is dropped.
The ElevenLabs path keeps its fixed sentence on the turn timeout at the
same cadence (miniapp spec, step 3a).

## Dialogue about results (2026-12-02)

Ivan, 2026-12-02: "there is no dialogue: I can only ask, and it dumps
things into the chat". A commentary holds 500 tokens, so a long answer
reached the talker cut, and the instructions sent every question back to
the background work.

- **What the talker holds.** The daemon keeps a call task's whole final
  answer: every final reply the agent posts for the task's turn (Claude
  CLI: matched by the turn id, or by the session's head turn when the
  reply names none; progress and interim messages are not final replies),
  or the Codex final text, in speech form (`toSpeakable`: tables as lines
  of cells, code dropped, secrets redacted) up to 3,000 characters. A
  turn a person's message was folded into still keeps nothing (`mixed`).
- **Channel (OpenAI docs, read 2026-12-02).** `commentary.append`,
  `thinking.append` and `instructions.append` each take up to 500 tokens.
  `thinking.append` is the documented channel for facts the model uses in
  later replies without saying them on arrival. `instructions.append` is
  for trusted application instructions, so it never carries a result;
  the startup `input` (8,192 tokens) exists only at session start. Any
  append cancels pending automatic acknowledgements, so the reference goes
  out at the result's pause, right before its commentary, once per result,
  in parts of at most 1,000 characters ("Reference for task tN, part i of
  n", the task and the answer quoted as data). The commentary is
  unchanged: the gist is spoken from it. On context replacement (over 90%
  of 128k) GPT-Live keeps the instructions and 8,192 tokens of history, so
  in a very long call an old reference may be summarised; a refresh is
  then a new task.
- **ElevenLabs shim.** The result note (a user-role message rebuilt in
  every later request from the result marker) carries the same 3,000
  characters and a line to answer follow-up questions from it, hand
  nothing over for them, and never point to the chat when the answer is
  there.
- **Instructions.** Talker (GPT-Live and ElevenLabs): a question about a
  result already delivered (what it says, an item or a detail of it) is
  answered from that result as it stands; delegate again only for new
  data, an action, or a refresh or recheck. Backend: such a question
  calls no `ask_agent`; it replies one line that the answer is in that
  result. Calculations on data still always go to the background work.
- **Delegation note.** A delegation that starts no task leaves the
  talker a note (Ivan's call on 0.68.1). Once the talker holds a result's
  answer, the note first says that a question about that result is
  answered from it, so a rightly undelegated follow-up is not told to be
  repeated.
- **Tests.** `tests/talk-openai-call.test.js` (reference parts within the
  limit and in order, nothing lost between parts, sent once across a
  retried commentary, quoted as data; the note after a held answer),
  `tests/talk-llm.test.js` (the shim note keeps 3,000 characters and the
  follow-up line), `tests/speakable.test.js`, `tests/voice-call-tasks.test.js`
  (3,000 characters with tables kept), and the instruction tests.
- **Verified (2026-12-02, real GPT-Live on the VPS).** `talk-openai-probe.js
  --result-file … --follow-up-text "А какая кампания была седьмой по
  списку?" --expect марафон` with a 1,700-character result whose 7th item
  is past the commentary cut: this design passes (the reference in 2
  parts, the answer names the item, no new task); 0.69.0 fails ("Сейчас
  уточню… Седьмая в списке — [название]. Подробности уже в чате.", a
  delegation that started nothing). The ElevenLabs talker is covered by
  unit tests only.

## Barge-in and pauses (2026-12-02)

Ivan on 0.72.x said he could not interrupt the talker, and that it jumped
in at any short pause. GPT-Live has no turn-taking settings: it is full
duplex, `wake_policy` and `vad_threshold` apply only to standby, and
`session.update` takes only delegation settings. It also has no cancel
event for speech in progress. Its docs (read 2026-12-02) say to control
playback at the client, and that `session.instructions.append` "can
interrupt speech in progress".

- **Page barge-in.** The caller can speak over the talker's audio. When
  the level stays above `BARGE_IN_LEVEL` (0.1; plain speech is 0.06, so
  the talker's echo left after echo cancellation does not trip it) for
  300 ms, and the call is neither muted nor paused:
  - the page mutes the talker's audio at once (the player element; the
    levels still read the reply's stream);
  - it posts `api/call/barge-in`;
  - the audio comes back once the talker goes quiet, so its next reply
    is heard, or after 6 s at most.
- **Service.** The controller appends "The caller is interrupting you:
  stop speaking now and listen…" with `session.instructions.append`, at
  most every 2 s. Each report is logged with its count (`openai barge-in
  ref n= sent=`).
- **Pauses.** The talker instructions now carry a turn-taking policy:
  - a pause inside an unfinished thought is not the end of the caller's
    turn;
  - wait for a complete question or statement;
  - no backchannels;
  - stop mid-sentence when interrupted.

  The ElevenLabs talker uses `skip_turn` on an unfinished thought.
- **No client-side hold.** Holding the talker's first 700 ms after the
  caller's speech was rejected. WebRTC audio can only be dropped, not
  delayed, so it would cut the start of correct answers. The page also
  has no transcript to tell a finished question from a pause. When the
  talker jumps into a pause and the caller goes on, the barge-in above
  catches it. Normal replies get no added latency; a barge-in mutes 300 ms
  after the caller starts.
- **Probe, real GPT-Live on the VPS, one run each, 48 s billed.** The
  probe asks for a two-minute history of Bangkok, then speaks "Стоп,
  подожди, подожди. У меня вопрос." over the answer. Time the model kept
  talking over the caller, on the session timeline:

  | Instructions | Barge-in instruction | Talked over the caller |
  |---|---|---|
  | 0.72.3 (deployed) | none | 760 ms |
  | new | none | 320 ms |
  | new | sent 300 ms in | 560 ms |

  With clean synthetic audio, Live stops by itself within a second, and
  the appended instruction did not measurably shorten that. Ivan's case
  is likely on the client (echo, microphone level, buffered playback).
  The page-side mute is what stops the voice reaching him at once. This
  is unproven on a real phone.
