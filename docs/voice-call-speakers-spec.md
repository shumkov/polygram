# Live Voice Calls — Multi-Speaker Labels

**Status:** Implemented (simplified to label-only attribution; replaces the earlier per-speaker identity/rights model).  
**Issue:** `#173` (diarizer model replacement tracked in `#194`).  
**Date:** 2026-12-01.

---

## Model ("like real life")

More than one person can share a microphone in a live voice call (for example, Ivan calls on speakerphone with Dina sitting next to him).

1. **Every task is the caller's request.** The daemon binds the call to the caller from the start token (`user_id`, rights, mailbox grant, history scope, and `confirmed_by_voice`), unchanged from single-speaker calls. If someone next to the caller asks for something, it is treated as if the caller relayed it.
2. **Voices are labels only.** Speaker separation adds labels — in the talker's context, the end-of-call transcript, and `"Name: …"` / `"Unknown speaker: …"` prefixes on companion task text — so the talker and background agent know who said what. A speaker label never grants, narrows, or alters identity, rights, or confirmation.
3. **Confirmation is unchanged.** Before handing over an outward-facing, paid, or destructive request, the talker repeats it back in one short sentence and acts on a clear yes (`confirmed_by_voice`), with no per-voice confirmation checks or stripping.
4. **Graceful no-label fallback.** If diarization is disabled, times out, hits a rate cap, or errors, the tracker clears the active label and tasks go out unprefixed under the caller. The call itself is unaffected.

---

## Architecture

Speaker separation lives entirely in the talk service (`polygram-talk`); the daemon (`polygram`) has no speaker-resolution logic and accepts the standard `call_submit` payload (`{ callId, taskId, task, confirmedByVoice? }`).

### 1. Utterance diarizer (`lib/talk/diarize-openai.js`)

- Consumes mono PCM16LE chunks with RMS VAD (`SPEECH_RMS = 200`), silence close (`600 ms`), echo gating (`talkerSpeaking` with `600 ms` tail), and explicit `commit()` / `settle(3000 ms)` on task submission or naming.
- Sends utterances to OpenAI `/v1/audio/transcriptions` with `model: "gpt-4o-transcribe-diarize"` and `response_format: "diarized_json"`.
- Maintains up to `MAX_ENROLLED = 2` RAM-only voice reference clips (`2.0–2.5 s` WAV data URLs: caller `speaker_0` + active companion), keeping diarization cost within ~4–6% of a GPT-Live call. All audio and reference buffers are wiped on `close()`.
- Rate caps (`20 req/min`, `300 req/call`) and circuit breaker (`3` consecutive failures or `429` → `60 s` cooldown). Controlled by `POLYGRAM_TALK_DIARIZER` (`auto` | `openai` | `off`).
- OpenAI's deprecation of `gpt-4o-transcribe-diarize` (2027-02-26) is tracked in `#194`.

### 2. Audio ingress (both engines)

- **GPT-Live (`lib/talk/openai-call.js`)**: feeds reflected `session.input_audio.append` (24 kHz PCM16LE) directly into the diarizer; zero browser changes.
- **ElevenLabs (`voice-call/web/mic-relay.js`, `voice-call/web/pcm-worklet.js`, `POST /api/call/audio`)**: browser AudioWorklet captures mic audio at 16 kHz mono PCM16LE in `500 ms` chunks (`≤ 24 KB` PCM, `48 KB` body cap, `25 chunks / 5 s` and `150 / min` rate limits). `/api/call/audio` touches idle liveness only — never `heardAt`, so room noise cannot defeat the silence timer.

### 3. Speaker label tracker (`lib/talk/speakers.js`)

- First non-empty diarizer speaker defaults to the caller (`speaker_0`).
- Any additional voice starts as `unknown`. Once persistent (`≥ 2` segments or `≥ 6` words within `20 s`), it triggers a one-time ask-who prompt (`onNewSpeaker` on GPT-Live; system-prompt note on ElevenLabs).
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
| GPT-Live talker context | unchanged | `session.thinking.append("Now speaking: Дина.")` | one-time `session.commentary.append` ask-who |
| ElevenLabs LLM context | unprefixed turns | `Ivan: …` / `Дина: …` turns | `Unknown speaker: …` + one-time ask-who note |
| Task results (`resultNote` / `commentaryFor`) | addresses caller | addresses `Дина` | addresses `Unknown speaker` |
| End-of-call transcript (`lib/talk/finalize.js`) | `<Caller>: …` | `Дина: …` | `Unknown speaker: …` |

---

## Privacy note

- Voice reference clips stay in RAM only for the duration of the call and are cleared on call end; transcripts and error bodies are never logged.
- For ElevenLabs calls, enabling the OpenAI diarizer sends spoken microphone audio to OpenAI `/v1/audio/transcriptions` (subject to OpenAI's default 30-day API retention; ZDR requires an enterprise agreement). Set `POLYGRAM_TALK_DIARIZER=off` to keep ElevenLabs audio off OpenAI.

---

## Verification

- `tests/talk-speakers.test.js` — label state machine, persistence, ask-once, RU/EN intro extraction, `previousName` correction, `noteDiarizerError` fallback.
- `tests/talk-diarize-openai.test.js` — VAD, echo gating, WAV encoding, dynamic reference enrollment, rate caps, circuit breaker, RAM cleanup.
- `tests/talk-elevenlabs-speakers.test.js` — `/api/call/audio` guards/rate limits, `submitTask` `"Name: "` prefixing with `confirmedByVoice` preserved, no-label fallback on timeout/outage, `llm-shim` dynamic labeling, `name_speaker` interception, delayed backfill.
- `tests/talk-openai-speakers.test.js` — GPT-Live `name_speaker` tool, reflected audio ingress, ask-who commentary, `session.thinking.append`, per-speaker transcript.
- `tests/talk-page-mic-relay.test.js` — browser mic relay capture, chunking, mute, and cleanup.
