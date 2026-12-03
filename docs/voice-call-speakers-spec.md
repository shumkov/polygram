# Live Voice Calls — Multi-Speaker Labels

**Status:** Implemented (simplified to label-only attribution; replaces the earlier per-speaker identity/rights model).  
**Issue:** `#173` (diarizer model replacement tracked in `#194`).  
**Date:** 2026-12-01; the GPT-Live talker context changed on 2026-12-03 (see "Incident 2026-12-03").

---

## Model ("like real life")

More than one person can share a microphone in a live voice call (for example, Ivan calls on speakerphone with Dina sitting next to him).

1. **Every task is the caller's request.** The daemon binds the call to the caller from the start token (`user_id`, rights, mailbox grant, history scope, and `confirmed_by_voice`), unchanged from single-speaker calls. If someone next to the caller asks for something, it is treated as if the caller relayed it.
2. **Voices are labels only.** Speaker separation adds labels — the end-of-call transcript, `"Name: …"` / `"Unknown speaker: …"` prefixes on companion task text, task results, and the talker's context — so the talker and background agent know who said what. A speaker label never grants, narrows, or alters identity, rights, or confirmation.
3. **Labels never enter the GPT-Live talker as dialogue.** GPT-Live gets names only, in silent notes that say each person is real and not the talker; never a `"Name: text"` line or anyone's words. The talker is Shumabit only, with one voice.
4. **Confirmation is unchanged.** Before handing over an outward-facing, paid, or destructive request, the talker repeats it back in one short sentence and acts on a clear yes (`confirmed_by_voice`), with no per-voice confirmation checks or stripping.
5. **Graceful no-label fallback.** If diarization is disabled, times out, hits a rate cap, or errors, the tracker clears the active label and tasks go out unprefixed under the caller. The call itself is unaffected.

---

## Architecture

Speaker separation lives entirely in the talk service (`polygram-talk`); the daemon (`polygram`) has no speaker-resolution logic and accepts the standard `call_submit` payload (`{ callId, taskId, task, confirmedByVoice? }`).

### 1. Utterance diarizer (`lib/talk/diarize-openai.js`)

- Consumes mono PCM16LE chunks with RMS VAD (`SPEECH_RMS = 200`), silence close (`600 ms`), echo gating (`talkerSpeaking` with `600 ms` tail), and explicit `commit()` / `settle(3000 ms)` on task submission or naming.
- Reports each utterance with when it was heard (`startAt`, `endAt`) and `echo`: it started within `ECHO_TAIL_MS = 1.5 s` of the last `talkerSpeaking` frame. The bot's voice returns through the microphone a little after the talk service sees it (network and playout delay, room echo), so such an utterance may be the bot itself.
- Sends utterances to OpenAI `/v1/audio/transcriptions` with `model: "gpt-4o-transcribe-diarize"` and `response_format: "diarized_json"`.
- Maintains up to `MAX_ENROLLED = 2` RAM-only voice reference clips (`2.0–2.5 s` WAV data URLs: caller `speaker_0` + active companion), keeping diarization cost within ~4–6% of a GPT-Live call. All audio and reference buffers are wiped on `close()`.
- Rate caps (`20 req/min`, `300 req/call`) and circuit breaker (`3` consecutive failures or `429` → `60 s` cooldown). Controlled by `POLYGRAM_TALK_DIARIZER` (`auto` | `openai` | `off`).
- OpenAI's deprecation of `gpt-4o-transcribe-diarize` (2027-02-26) is tracked in `#194`.

### 2. Audio ingress (both engines)

- **GPT-Live (`lib/talk/openai-call.js`)**: feeds reflected `session.input_audio.append` (24 kHz PCM16LE) directly into the diarizer; zero browser changes.
- **ElevenLabs (`voice-call/web/mic-relay.js`, `voice-call/web/pcm-worklet.js`, `POST /api/call/audio`)**: browser AudioWorklet captures mic audio at 16 kHz mono PCM16LE in `500 ms` chunks (`≤ 24 KB` PCM, `48 KB` body cap, `25 chunks / 5 s` and `150 / min` rate limits). `/api/call/audio` touches idle liveness only — never `heardAt`, so room noise cannot defeat the silence timer.

### 3. Speaker label tracker (`lib/talk/speakers.js`)

- First non-empty diarizer speaker defaults to the caller (`speaker_0`).
- Any additional voice starts as `unknown`. Once persistent, it triggers a one-time ask-who prompt (`onNewSpeaker` on GPT-Live; system-prompt note on ElevenLabs). Persistent means **at least 2 utterances with real words** (2 or more words of two or more letters that are not fillers such as «ага», «угу», "mm" or «да») and **at least 5 s of speech in total, within 60 s**. One utterance, however long, never triggers it. Utterances marked `echo` never count toward a new voice; known voices are never gated.
- The ask-who is said only within `ASK_WHO_MAX_AGE_MS = 5 s` of the end of the utterance that made the voice persistent. If no pause comes within that time (a result or a "still on it" line is playing, the caller keeps talking, the session is paused or on Pause), the prompt is dropped and never kept for later. The voice then has to persist again, with new utterances, before it is asked about. GPT-Live drops it from the commentary queue (`openai speaker prompt dropped … stale`), and on ElevenLabs `pendingAskWho()` stops returning it.
- When a call with the diarizer on ends, one line records counts only: `[talk] speakers ref=… voices= prompts_sent= prompts_stale= echo_suppressed= persistence_suppressed=`. `echo_suppressed` counts utterances by a new voice that were ignored as likely echo. `persistence_suppressed` counts new voices heard outside playback that never persisted enough to be asked about.
- No voice-similarity check: `gpt-4o-transcribe-diarize` returns no similarity score. The caller's reference clip is already sent as a known speaker, so OpenAI's own match maps the caller to `speaker_0`. A caller split into a second label in a later request is held back by persistence instead.
- Naming works via two paths:
  - Explicit `name_speaker({ name, previous_name? })` tool call (GPT-Live Responses backend tool; ElevenLabs client tool intercepted server-side in `lib/talk/server.js`).
  - Deterministic RU/EN standalone self-introduction fallback (`extractIntroducedName`) for `unknown` speakers only (never rebinds an already-bound speaker).
- `taskSpeakerLabel()` returns:
  - `null` when the caller is speaking, only one voice was heard, or after `noteDiarizerError()` (error / timeout / rate-cap skip);
  - `rec.name` (e.g. `"Дина"`) for a named companion;
  - `"Unknown speaker"` for an unnamed companion.

### 4. Where labels appear

| Surface | Single speaker / caller / diarizer error | Named companion (`Дина`) | Unnamed companion |
|---|---|---|---|
| Task text (`daemon.submitTask`) | `<task>` (unprefixed) | `Дина: <task>` | `Unknown speaker: <task>` |
| GPT-Live talker context | unchanged | `session.thinking.append`: a presence note when who is present changes, and a marker on each switch, `"You now hear Дина (a real person, not you)."` — names only | one-time `session.commentary.append` ask-who ("a real person in the room …, not you"), and the presence note counts them as not yet named |
| ElevenLabs LLM context | unprefixed turns | `Ivan: …` / `Дина: …` turns | `Unknown speaker: …` + one-time ask-who note |
| Task results (`resultNote` / `commentaryFor`) | addresses caller | addresses `Дина` | addresses `Unknown speaker` |
| End-of-call transcript (`lib/talk/finalize.js`) | `<Caller>: …` | `Дина: …` | `Unknown speaker: …` |

---

## Incident 2026-12-03: the talker spoke as another person

**What happened.** In a GPT-Live `/talk` call (`ref=o6cyUj`, UMI markebot General, voice `cinder`, 10:43–10:51 Bangkok) Ivan was on speakerphone with Dina. The diarizer labelled her as a second speaker, the talker asked who it was, and then the talker began speaking *as Dina*: its own output (transcript lines marked "Shumabit:") was in her first person, in the feminine Russian forms she would use («мне кажется, что в целом идея продолжения она мне лично важна… Я не уверена… Я бы остановилась на этом варианте»). Ivan heard a woman's voice from the computer; asked about it, the talker said «С тобой говорят Дина и Шумабит голосом» and that the woman's voice was the live person. Ivan found it frightening. Mitigation on the VPS: `POLYGRAM_TALK_DIARIZER=off` through a systemd drop-in (`/etc/systemd/system/polygram-talk.service.d/zz-diarizer-off.conf`).

**Likely cause.** GPT-Live is a speech-to-speech model that continues whatever its context reads like. The talk service wrote `"Now speaking: Дина."` into the talker's own thinking channel at every speaker switch (and `"The new speaker is Дина."` on a self-introduction). A bare "Now speaking: Name." reads like a script cue whose next line is that person's, so the model voiced Dina's part, and drifted toward the voice it had just heard. The talk service never quoted Dina's words into GPT-Live; the cue alone was enough. Unproven: no real GPT-Live run has reproduced it.

**Rule.** Labels never enter the GPT-Live talker as dialogue. Speaker identity reaches it only as silent notes of names, each saying the person is real and not the talker:

- *Presence note* (`session.thinking.append`), sent when who is present changes (a new persistent voice, a name from `name_speaker` or a self-introduction, a correction), never repeated unchanged, held while the session is paused or the call is on Pause and sent on resume: `Present in this call (a silent note, never read it out): Ivan (the caller) and Дина. They are real people in the room, not you. You are Shumabit and speak only as yourself, in your own voice: never as, for, or in the voice of any of them.` Unnamed voices are counted ("1 more person not yet named"). It also goes out for a name from the backend tool, which got no note before; an append can cancel a pending automatic acknowledgement, which a name-only delegation should not get anyway.
- *Switch marker* (`session.thinking.append`) when the voice changes between the caller and a named person: `You now hear Дина (a real person, not you).` It replaces `"Now speaking: Дина."` so that the talker can still address the right person without a cue to speak as them.
- *Ask-who* (`session.commentary.append`, once per voice): `Another voice is speaking, not Ivan's: a real person in the room with Ivan, not you. If they have not already said their name, ask once, as yourself, …`.

Everything outside GPT-Live keeps its labels as before: the call transcript, `"Дина: …"` task text, results addressed to Дина, and the end-of-call notes.

**Identity rule in both talkers' instructions** (`voice-call/openai-live.json`, `voice-call/agent.json`): You are Shumabit only, with one voice: your own. Never speak as, for or in the voice of anyone else; never use another person's first person (their words, opinions or feelings as your own) or another name; other voices are real people you are listening to, never parts to play or lines to continue; pass on what someone said in the third person. The ElevenLabs talker also never starts a reply with a name or a `"Name:"` label. Its prompt is read by `polygram-talk` at start (the custom-LLM shim replaces the agent's own), so a restart applies it; `polygram-talk-agent` only syncs the ElevenLabs copy.

**Not changed, on purpose.**

- *ElevenLabs user turns keep their `"Дина: …"` prefixes.* That talker is a text LLM with role-separated user and assistant turns and a fixed TTS voice; a prefix marks who spoke a user turn, not a transcript it continues. The identity rule covers its own replies.
- *No output guard.* Ivan decided against muting the talker when its output transcript turns to another person's first person.
- *Diarizer default.* It stays as configured; the VPS drop-in is removed after this ships, if Ivan agrees.

**Google Meet** (`lib/talk/meet/meeting.js`, `voice-call/meet-live.json`) feeds the same model Recall's active speakers and follows the same rule: on a speaker change, `You now hear "Dina" (a Meet name, a label only; a real person, not you).`, led by a presence note (the people heard so far, real and not the talker, Shumabit speaks only as itself) whenever someone new has spoken; the meeting talker's instructions carry the identity rule. Its Meet-chat task note still quotes what was asked in the chat (`In the Meet chat "Dina" asked: «…»`): reported speech in the third person, quoted as data, not a turn cue.

### False «О, а кто это?» (0.73.1)

Ivan heard the voice ask who was speaking when nobody new had spoken, typically while a task was running. Two days of logs had 5 `speaker prompt sent` events. One of them had `waited_ms=144976`: the prompt had waited about 2.5 minutes for a pause and was said out of context. The logs also had one `OPENAI_DIARIZE_TIMEOUT`. The likely causes, and the fixes above:

- A prompt held and delivered much later. Fixed by the 5 s freshness window.
- The bot's own voice (a result or a "still on it" line) coming back through the microphone and being labelled as a new speaker. Fixed by the echo window.
- The diarizer splitting the caller into two speakers across separate requests. Held back by the stricter persistence rule.

---

## Privacy note

- Voice reference clips stay in RAM only for the duration of the call and are cleared on call end; transcripts and error bodies are never logged.
- For ElevenLabs calls, enabling the OpenAI diarizer sends spoken microphone audio to OpenAI `/v1/audio/transcriptions` (subject to OpenAI's default 30-day API retention; ZDR requires an enterprise agreement). Set `POLYGRAM_TALK_DIARIZER=off` to keep ElevenLabs audio off OpenAI.

---

## Verification

- `tests/talk-speakers.test.js` — label state machine, persistence, ask-once, RU/EN intro extraction, `previousName` correction, `noteDiarizerError` fallback.
- `tests/talk-diarize-openai.test.js` — VAD, echo gating, WAV encoding, dynamic reference enrollment, rate caps, circuit breaker, RAM cleanup.
- `tests/talk-ask-who-stale.test.js` — persistence (one long utterance never asks, fillers do not count, 5 s in 60 s), echo-marked utterances never count, the prod trace `waited_ms=144976` (a prompt held while paused is dropped), no pause within 5 s drops it, the window counts from when the voice was heard, ElevenLabs `pendingAskWho()` goes stale, and the diarizer's echo mark and timing.
- `tests/talk-elevenlabs-speakers.test.js` — `/api/call/audio` guards/rate limits, `submitTask` `"Name: "` prefixing with `confirmedByVoice` preserved, no-label fallback on timeout/outage, `llm-shim` dynamic labeling, `name_speaker` interception, delayed backfill.
- `tests/talk-openai-speakers.test.js` — GPT-Live `name_speaker` tool, reflected audio ingress, ask-who commentary, `session.thinking.append`, per-speaker transcript; the incident sequence (no note carries anyone's words or a `"Name:"` line, every note naming another person says "not you"), switch markers, the presence note (sent once, again on a correction, counts unnamed voices, none for a meeting), and the GPT-Live identity rule.
- `tests/talk-elevenlabs-speakers.test.js` — also the ElevenLabs identity rule, and the end-of-call ask-who counts line.
- `tests/talk-page-mic-relay.test.js` — browser mic relay capture, chunking, mute, and cleanup.
