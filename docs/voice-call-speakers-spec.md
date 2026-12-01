# Voice call: speaker separation — spec

Status: updated and reviewed 2026-12-01 by three independent passes (security/permissions, feasibility/protocol, simplicity/failure-modes); all must-fixes are folded in below. Part of #173; builds on `docs/voice-call-miniapp-spec.md`, `docs/voice-call-openai-engine-spec.md`, and `docs/voice-call-roles-spec.md`.

## Problem

Two or three people can sit at one phone or computer in one live voice call (for example Ivan and Dina at one desk, in a DM or a role topic). Today the talker hears one unlabelled stream, mixes speakers up, attributes every task to the caller who opened the call, and records an unattributed transcript.

## Decisions (Ivan, 2026-11-29 and 2026-12-01)

1. **Always on.** Speaker separation runs on every call by default (~5% extra cost is acceptable; no manual toggle or "someone is with me" button). Most calls are one person, so it must stay invisible in single-speaker calls.
2. **Ask once, then know them.** When a new voice persists, the talker asks who is speaking once, naturally, and names that speaker for the rest of the call.
3. **Per-speaker attribution and rights.** Each task names who said it, and a named person gets their own rights (per-user rules read the `<channel>` header). The caller who opened the call stays the default.
4. **Unknown speaker restriction.** An unnamed voice's request is attributed to `unknown speaker in <caller>'s call` and may **not** confirm outward-facing, paid, or destructive steps.
5. **Both engines.** Must work on both OpenAI GPT-Live (production) and ElevenLabs Agents (custom LLM shim).

> Note: Decision 3 supersedes the provisional note in `docs/voice-call-roles-spec.md` §8 ("the header's `user` and `user_id` are always the caller"). When a companion is named and verified in the daemon, the `<channel>` header carries that person's `user` and `user_id` alongside `call_caller` / `call_caller_id`.

## Research findings (verified 2026-12-01)

### Why the 2026-11-29 spec path changed

The earlier draft assumed ElevenLabs Agents was the only engine and cloned the mic track in the browser over a custom WebSocket to ElevenLabs Scribe v3 Live. Three facts changed that:

1. **Production runs OpenAI GPT-Live-1.1 over WebRTC.** Audio flows browser ↔ OpenAI directly, and the server sideband (`/v1/live/sessions/{id}/attach`) **already reflects microphone audio** as `session.input_audio.append` (PCM16LE mono 24 kHz, 9,600 bytes / 200 ms per chunk — verified live on `umi-vps` 2026-12-01). GPT-Live therefore needs **zero browser audio upload**.
2. **GPT-Live sideband context injection (verified live 2026-12-01):**
   - `session.thinking.append` (`{ type, event_id, delegation_id: null, content }`) is accepted (`session.thinking.appended`) and injects silent background context (used for speaker switches and naming confirmations).
   - `session.commentary.append` (`{ type, event_id, delegation_id: null, content }`) is one-shot spoken commentary delivered at a quiet pause (used to ask "who's that?" once without sticking permanently in session instructions).
   - `session.instructions.append` (`{ type, event_id, delegation_id: null, content }`) is also accepted (`session.instructions.appended`), but persists across turns and is not needed when base rules live in initial `instructions`.
3. **Diarization provider comparison (verified live 2026-12-01):**
   - **OpenAI `gpt-transcribe` / `gpt-live-transcribe`**: verified live that `gpt-transcribe` rejects `response_format=diarized_json` with HTTP 400 (`unsupported_value`); `gpt-live-transcribe` has no diarization.
   - **OpenAI `gpt-4o-transcribe-diarize`** (`POST /v1/audio/transcriptions`, `response_format=diarized_json`, `chunking_strategy=auto`):
     - Accepts multipart `known_speaker_names[]` and `known_speaker_references[]` (API supports up to 4 speakers, 2–10 s WAV clips as data URLs; we cap at **2 enrolled clips × 2.5 s** for cost control — see below).
     - Verified live on 2-speaker Russian clips: 100% separation (`speaker_0` matched, unknown voice returned `"A"`, enrolled `speaker_1` matched on subsequent turns).
     - Works **today** on the funded `POLYGRAM_TALK_OPENAI_KEY_FILE` (ElevenLabs free credits are currently exhausted).
     - **Measured billing (live probe 2026-12-01, 3.0 s utterance + 0/1/2/4 × 3.5 s references):** OpenAI bills **10 audio tokens/sec** for **both** the utterance `file` **and** every `known_speaker_references[]` clip, plus **~12 text input tokens** per reference (`0 refs → 30 audio / 0 text`; `1×3.5 s → 65 / 12`; `2×3.5 s → 100 / 24`; `4×3.5 s → 170 / 49`). With 4 × 3.5 s references (14 s overhead per request), a 200-utterance/hour call (avg 3.5 s voiced speech) would bill ~58 min of audio (`~$0.35–0.43/h`, 12–15% of GPT-Live's `$3.00/h`). Cutting to **`MAX_ENROLLED = 2`** (caller + active companion) and **`REF_MAX_SEC = 2.5 s`** cuts worst-case reference audio by 64%:
       - **1-speaker call** (200 × 3.5 s utterances + 1 × 2.5 s ref = 1,200 s = 20.0 min billed audio): **~$0.12–0.18/h** (**4.0–6.0%** of GPT-Live `$3.00/h`, **2.5–3.8%** of ElevenLabs `$4.80/h`).
       - **2-speaker call** (200 × 3.5 s utterances + 2 × 2.5 s refs = 1,700 s = 28.3 min billed audio): **~$0.17–0.21/h** (**5.7–7.0%** of GPT-Live `$3.00/h`, **3.5–4.4%** of ElevenLabs `$4.80/h`).
       - **Hard per-call cap** (`MAX_DIARIZE_REQUESTS_PER_CALL = 300`, 2 speakers): ~42.5 min billed audio (**~$0.26–0.32/h** ceiling).
     - Latency: ~2.0–2.6 s per utterance REST call (never blocks GPT-Live speech or ElevenLabs LLM turns; `ask_agent` / `name_speaker` flush and await `settle(3000)` before submitting so task attribution stays exact).
     - **Lifecycle caveat:** OpenAI has scheduled `gpt-4o-transcribe-diarize` for deprecation/shutdown on **2027-02-26**.
   - **ElevenLabs `scribe_v3_live`** (`wss://api.elevenlabs.io/v1/speech-to-text/realtime`, `diarize=true`, $0.22/h, ~200–400 ms latency):
     - Not deprecated and lower latency, **but** ElevenLabs free credits are currently exhausted so it cannot be live-verified today, and using it on GPT-Live calls would send call audio to a second vendor whose zero-retention is enterprise-only.

### Chosen diarization architecture

Keep one small 4-method diarizer interface (`{ feed(pcm, meta), commit(), settle(maxMs), close() }`) shared by both call engines, and ship **only the verified OpenAI adapter (`lib/talk/diarize-openai.js`)** now (`POLYGRAM_TALK_DIARIZER`: `auto` default | `openai` | `off`). Under `auto`, diarization runs whenever `POLYGRAM_TALK_OPENAI_KEY_FILE` is configured (serving both GPT-Live and ElevenLabs calls). Defer implementing a Scribe v3 Live adapter until early February 2027 (checking first whether OpenAI ships a diarizing replacement for `gpt-4o-transcribe-diarize`, or funding and live-verifying Scribe with Ivan's privacy sign-off).

## Architecture

```
GPT-Live (production):
  mic ──WebRTC──► OpenAI GPT-Live ──sideband──► polygram-talk
                                      │
                       session.input_audio.append (PCM16 24 kHz)
                                      ▼
                       diarize-openai.js (VAD + known_speaker_references[])
                                      ▼
                       speaker state machine (lib/talk/speakers.js)
                          ├─ known switch  ──► session.thinking.append
                          ├─ new persistent ─► queued speaker-prompt commentary
                          ├─ name_speaker / intro parse ─► bind speaker name
                          └─ ask_agent ──► flush/settle(3s) ─► daemon call_submit(speaker)

ElevenLabs Agents:
  mic ─► @elevenlabs/client (WebRTC) ──► ElevenLabs ──► /llm/v1 (llm-shim.js)
    └─ tap LiveKit mic track ─► AudioWorklet 16 kHz PCM16 ─► POST /api/call/audio
                                                                    ▼
                                                            diarize-openai.js
                                                                    ▼
                                                        speaker state machine
                                                           ├─ llm-shim labels turns & ask-who note
                                                           ├─ name_speaker intercepted in shim
                                                           └─ /api/task ─► flush/settle(3s) ─► call_submit(speaker)
```

### 1. Audio capture and transport

- **GPT-Live:** `openai-call.js` decodes `session.input_audio.append` (base64 PCM16LE 24 kHz mono) and feeds `call.diarizer.feed(pcm, { rate: 24000, talkerSpeaking, at })`, where `talkerSpeaking` is true while `t - lastOutputAt < OUTPUT_QUIET_MS` (600 ms). No browser changes.
- **ElevenLabs:** `voice-call/web/mic-relay.js` (loaded via `<script>` in `index.html`) taps the SDK's existing microphone track via `conversation.connection.room.localParticipant.getTrackPublication('microphone')?.track?.mediaStreamTrack` (verified against pinned `@elevenlabs/client` 1.36.1; no second `getUserMedia`, preserving iOS WebKit audio). Started *after* `s.conversation = conversation` is assigned (not inside `goLive`), stopped in `finish()`. If the track is missing, the call runs without labels.
  - Resamples to 16 kHz mono PCM16LE via `voice-call/web/pcm-worklet.js` (`AudioWorklet`, fallback `ScriptProcessorNode`), calling `audioCtx.resume().catch(() => {})` on start and on user taps.
  - Buffers 500 ms chunks (16,000 bytes raw = 21,336 base64 chars ≈ 21.5 KB JSON) and POSTs `POST /api/call/audio` `{ callId, rate: 16000, pcm, talkerSpeaking }`.
  - Latches `talkerSpeaking = true` if the talker was speaking at *any* point during the 500 ms chunk (never sampled only at send time).
  - Skips silent chunks after sending a 700 ms trailing-silence tail so server VAD closes utterances cleanly. Stops on Mute; re-attaches on unmute (after awaiting `setMicMuted` and listening to LiveKit `localParticipant` `'localTrackPublished'`/`'localTrackUnmuted'`), track `'ended'`, and `devicechange`.
  - Fits inside Caddy's existing 64 KB `/talk/*` body cap (zero Caddy config changes, zero `ws` dependency, `callId` never in URLs/logs).
- **Server `/api/call/audio` guards (`lib/talk/server.js`):**
  - Body cap `MAX_AUDIO_BODY_BYTES = 48 KB` (same tier as `/api/call/connect`).
  - Validates `call.engine === 'elevenlabs'` BEFORE base64 decoding; rejects unknown/ended calls (404) and non-ElevenLabs calls (400).
  - Strictly validates `rate === 16000`, `pcm` is a base64 string ≤ 32,768 chars whose decoded length is > 0, even, and ≤ 24,576 bytes, and `talkerSpeaking` is boolean (optional, default false).
  - Per-call sliding-window rate limit: max 25 chunks per 5 s and 150 chunks per minute (HTTP 429 on excess).
  - **Never** calls `registry.heard(call)` (silence-end must still fire on room noise) and closes `call.diarizer?.close?.()` in `onDrop`.

### 2. Echo suppression

- Frames with `talkerSpeaking === true` (covering active talker output plus `OUTPUT_QUIET_MS = 600 ms` tail) are gated out of VAD enrollment and utterance accumulation.
- When `talkerSpeaking` transitions `false → true` while a user utterance buffer is open, the open utterance flushes immediately so pre-reply and post-reply speech are never merged into one clip.

### 3. OpenAI diarizer (`lib/talk/diarize-openai.js`)

- **VAD utterance buffer (PCM16LE mono at 16 kHz or 24 kHz):**
  - Voice active when chunk RMS ≥ `SPEECH_RMS` (200) and `!talkerSpeaking`.
  - Utterance closes after `SILENCE_CLOSE_MS` (600 ms) of silence, at `MAX_UTTERANCE_MS` (10 s) continuous speech, on `talkerSpeaking` start, or on explicit `commit()`.
  - Minimum voiced length: `MIN_UTTERANCE_MS = 450 ms` for automatic VAD close, lowered to `250 ms` on explicit `commit()` so short confirmations (`"Да"` / `"Yes"`) are not dropped.
  - Hard byte caps on all PCM/reference accumulators; every buffer is wiped on `close()`.
- **Dynamic voice-reference enrollment (`MAX_ENROLLED = 2`, `REF_MAX_SEC = 2.5 s`):**
  - Uses multipart FormData with `model=gpt-4o-transcribe-diarize`, `response_format=diarized_json`, `chunking_strategy=auto`, and bracketed `known_speaker_names[]` / `known_speaker_references[]` (data URLs of 2.0–2.5 s clean WAV clips). Capping at 2 enrolled clips (caller + active companion) bounds per-request reference billing while still detecting a 3rd speaker as an unmatched unknown voice.
  - **Reference slicing:** Every reference clip is sliced strictly by the response segment's `[max(start, prefixSec), end]` timestamps for a single-speaker segment — never freezing a multi-speaker utterance whole or duplicating a prepended prefix.
  - **Short first-speaker accumulation (`speaker_0`):** Until `speaker_0` accumulates ≥ 2.0 s (capped at 2.5 s) of clean audio, its accumulated clip (+ 300 ms silence separator, recorded as `prefixDurationSec`) is prepended to the next utterance even if `speaker_1` enrolled first, so the model compares them in one call. Segments ending within `prefixDurationSec + 0.15` (or merged across the 300 ms gap starting before `prefixDurationSec - 0.15`) map the response's ephemeral label back to `speaker_0`, and prefix-only segments are **not** re-emitted to `speakers.js`.
  - **Provisional unknown enrollment:** Keep at most ONE un-enrolled provisional speaker ID (`pendingSpeakerId`, e.g. `speaker_1`) while accumulating its clean single-speaker segments up to 2.0 s (capped at 2.5 s), preventing short utterances by one companion from minting a new ID every turn.
- **Serialization, cost bounds, and resilience:**
  - Serializes REST calls (max 1 in-flight + 1 queued latest utterance); exposes `isBusy()` for in-flight turn tracking; `settle(maxMs)` returns `{ settled, timedOut }` immediately (`0 ms`) when nothing is buffered or in-flight.
  - Reuses `readOpenAIKey` (`ownerOnly: true`), `redirect: 'error'`, 8 s timeout covering both headers and a streaming byte-bounded JSON body read (64 KB), never logs audio, transcripts, or error bodies.
  - Per-call caps: `MAX_DIARIZE_REQUESTS_PER_CALL = 300`, `MAX_DIARIZE_REQUESTS_PER_MINUTE = 20`. When `allowRequest` skips an utterance (cooldown or cap), invokes `onError('OPENAI_DIARIZE_SKIPPED')` so `speakers.noteDiarizerError()` immediately resets `activeSpeakerId` to caller (preventing a stale companion from sticking).
  - Circuit breaker: on HTTP 429 or 3 consecutive failures, enters a 60 s cooldown (logging one code per burst) and calls `speakers.noteDiarizerError()` so `activeSpeakerId` reverts to `caller` until the next clean diarized segment.
  - Reference audio lives **only in RAM** for the single call and is cleared on `close()`.

### 4. Speaker state machine (`lib/talk/speakers.js`)

Shared by both engines:

- **Name sanitization (`cleanSpeakerName`):** 1–3 words, ≤ 40 chars, Unicode letters plus space/hyphen/apostrophe only (`/^\p{L}[\p{L}\p{M}' -]{0,39}$/u` after collapsing whitespace and stripping stress marks), rejecting generic placeholders (`unknown`, `guest`, `user`, `caller`, `speaker`, `неизвестный`, `гость`, `пользователь`, including multi-word combinations like `"Unknown speaker"`).
- **Records:** `id → { id, kind: 'caller' | 'claimedCaller' | 'named' | 'unknown', name, segments, words, firstSeenAt, lastSeenAt, prompted }`.
- **Single-caller invariant & anti-impersonation:** Being the caller is **never** established by speech. The caller slot belongs exclusively to the voice the call starts with (`speaker_0`, `kind: 'caller'`, `name: call.callerName`). `nameSpeaker` can **never** rebind a `kind: 'caller'` record to another person, and before the first segment arrives only confirming `call.callerName` is accepted. If a *second* voice claims the caller's name (via intro fallback or `nameSpeaker`), it is marked `kind: 'claimedCaller'` (NOT `'caller'`), `taskSpeaker()` returns `{ kind: 'caller', claimed: true }`, and the real caller (`speaker_0`) is **never** demoted.
- **Persistence rule (gates ONLY the "who's that?" prompt):** A non-caller `unknown` speaker becomes persistent at **≥ 2 segments OR ≥ 6 words within 20 s**. When it crosses persistence and `!record.prompted`, mark `record.prompted = true`, set `awaitingNameFor = id`, and fire `onNewSpeaker({ speakerId: id })` **once** for that ID.
- **Active speaker & `taskSpeaker()`:**
  - Each diarized utterance updates `activeSpeakerId` to the segment with the **most voiced duration** (tie-break: most words, then latest segment) so a 1-word backchannel (`"ага"`) after a companion's full question does not steal attribution, while a standalone `"да"` confirmation still attributes to whoever said it.
  - `taskSpeaker()` returns:
    - `{ kind: 'caller' }` when no diarized segment has arrived yet (healthy/no diarizer) or `activeSpeakerId`'s record is `kind: 'caller'`;
    - `{ kind: 'caller', degraded: true }` after `noteDiarizerError()` (diarizer error, rate/call cap skip, cooldown, or `settle()` timeout) until the next clean diarized utterance lands;
    - `{ kind: 'caller', claimed: true }` when `activeSpeakerId`'s record is `kind: 'claimedCaller'`;
    - `{ kind: 'named', name: record.name }` when `activeSpeakerId`'s record is `kind: 'named'`;
    - `{ kind: 'unknown' }` immediately for **any** `unknown` non-caller `activeSpeakerId` (persistence never relaxes the unknown-speaker restriction).
- **Naming (`nameSpeaker(rawName, { previousName, targetId } = {})`):**
  - Validates `rawName` via `cleanSpeakerName`.
  - Target selection:
    1. Explicit `targetId` (used by deterministic intro extraction on a diarized segment);
    2. If `previousName` is supplied and matches an existing `named` record, rebind that record (handles cross-speaker corrections like *"Нет, это не Саша, это Дина"*);
    3. `awaitingNameFor` (if still `unknown`);
    4. Newest `unknown` speaker;
    5. `activeSpeakerId` **only if its record is non-caller** (`kind !== 'caller'`, e.g. correcting a companion's misheard name);
    6. Never falls back to a `caller` record and never pre-rebinds `speaker_0` to another person before any segment arrives.
  - If target is `kind: 'caller'`: only confirming `call.callerName` is accepted (any other name is refused). If target is non-caller and `rawName` matches `call.callerName`: binds `kind: 'claimedCaller'` without demoting the real caller; otherwise binds `kind: 'named', name: rawName`. Clears `awaitingNameFor` if matched and calls `onSpeakerNamed({ speakerId, kind, name })`.
- **Deterministic introduction fallback (`extractIntroducedName`):**
  - Runs **only** inside the diarizer segment callback on the complete diarized segment text, and **only** when that segment's `speakerId` is `kind: 'unknown'` (or equals `awaitingNameFor`). It **never** rebinds an already-bound `caller` or `named` record (preventing *"Это Иван просил..."* from hijacking caller identity).
  - Matches standalone self-introductions (RU & EN): `(?:^|[,!.—–]\s*)(?:привет\s*,?\s*)?(?:это|я|меня зовут|с вами)\s+<Name>` and `(?:i'?m|i am|my name is|this is|it'?s)\s+<Name>` only when NOT negated (`не <Name>`, `not <Name>`) and NOT followed by a verb/possessive subject clause (e.g. rejects *"это Иван просил"* / *"this is Ivan's order"*), taking the **last** positive match.
  - When `awaitingNameFor === speakerId`, also accepts a bare 1–2 word name reply (rejecting common non-name replies like `да`, `нет`, `привет`, `хорошо`, `yes`, `no`, `ok`, `hello`, `hey`).

### 5. Talker integration on BOTH engines

#### OpenAI GPT-Live (`lib/talk/openai-live.js`, `lib/talk/openai-call.js`, `lib/talk/openai-engine.js`, `voice-call/openai-live.json`)
- **Initial instructions** (`voice-call/openai-live.json` + `callLines`):
  - `callLines(call)` appends `People who may share this call: <names>.` only when `call.knownSpeakers?.length > 0` (fenced with `plain()`).
  - Instructions explain: multiple people may share the microphone; when a note says a new unnamed voice joined, ask briefly once who is speaking; when someone gives their name or corrects who is speaking, delegate to the backend to record it (without saying "Let me check" for a name-only delegation); never read back or confirm outward-facing, paid, or destructive steps for an unnamed speaker — ask who they are first.
- **Backend tools** (`delegation.responses.tools`):
  - `ask_agent({ task, confirmed_by_voice })` and optional `name_speaker({ name, previous_name })` (strict JSON schema, `additionalProperties: false`; optional in `openai-live.js`/`openai-engine.js` for test compatibility).
  - In `openai-call.js`:
    - `name_speaker` calls `diarizer.commit()` + `await diarizer.settle(3000)` BEFORE calling `speakers.nameSpeaker(name, { previousName })`, so it never races `diarize-openai.js` and overwrites `speaker_0`.
    - `name_speaker` does NOT count against `delegationTasks` or task caps, is capped at **2 calls per `delegationId` and 30 per call**, replies `{ status: 'named', name }` (or `{ status: 'ignored' }`) + `response.create` so `ask_agent` can still follow in the same delegation.
    - `ask_agent` marks `delegationId` in-flight synchronously before `await tasks.submit(...)` so concurrent calls in one delegation cannot race.
- **Sideband updates & unified commentary queue:**
  - Known speaker switch (`Ivan` ↔ `Dina`) and fallback naming send silent `session.thinking.append` (`delegation_id: null`, content fenced with `plain()`/`quoted()`).
  - `onNewSpeaker` enqueues an item `{ kind: 'speaker-prompt', speakerId, attempts: 0 }` into `openai-call.js`'s existing `queue` (sharing `quiet(t)`, `holding(t)`, `inflight`, and calling `schedule()`). On delivery it sends `session.commentary.append` (`delegation_id: null`), max 1 attempt; `onAck` skips `addTurn({ kind: 'result' })` for `speaker-prompt`. If the speaker is named before delivery (`onSpeakerNamed`), any queued `speaker-prompt` for that `speakerId` is purged immediately.
  - Task entries on `pending` store `speakerName` so `commentaryFor` names the requesting speaker (`"Result of the work Dina asked for"`).
  - `addDelta` splits `caller` turns when `activeSpeakerId` changes and stores `turn.speaker` / `turn.speakerId` for the final transcript.

#### ElevenLabs Agents (`lib/talk/llm-shim.js`, `lib/talk/server.js`, `voice-call/agent.json`, `voice-call/name-speaker-tool.json`, `scripts/talk-agent-apply.js`, `voice-call/web/app.js`, `package.json`)
- `voice-call/name-speaker-tool.json`: client tool `name_speaker({ name, previous_name? })` (`expects_response: false`), added to `TOOL_FILES` in `scripts/talk-agent-apply.js` and `files` in `package.json`.
- `app.js` registers `name_speaker: () => 'Noted.'` so the ElevenLabs SDK never warns; authoritative naming happens server-side in `server.js` / `llm-shim.js` when `outcome.ok === true && seq === call.llmSeq` (calling `diarizer.commit()` + awaiting `diarizer.settle(3000)` before applying to `speakers.js` so it cannot overwrite `speaker_0`).
- On `/llm/v1/chat/completions`:
  - Triggers non-blocking `call.diarizer?.commit?.()` only on a **new** caller turn (not `again=` repeats), adding **0 ms** to LLM turn latency.
  - When `call.diarizer?.isBusy?.()` is true on a new caller turn (~2.5 s REST lag), defers binding via `call.pendingTurnSpeakers` (rendering the in-flight turn as `Unknown speaker:` once multi-speaker rather than stamping the stale previous speaker) and backfills `call.turnSpeakers` when `onUtterance` lands (or clears on `onError`).
  - Records `call.turnSpeakers` by caller-turn ordinal (`isCallerTurn` index) → `speakerId` so `buildUpstreamRequest` and `extractTurns` dynamically resolve up-to-date labels across history rewrites. Prefixes user messages with `<Name>:` (or `Unknown speaker:`) only once more than one speaker has appeared (single-speaker calls stay identical to today).
  - Injects the one-time ask-who note inside `systemPrompt()` (`## This call`) when an unknown speaker is persistent and awaiting a name; marks it delivered only after `outcome.committed && outcome.reply.text.trim()`.
  - `quietTurn` treats `name_speaker` alongside `ask_agent` (`asks.length > 0 || names.length > 0` with `calls.every(...)`) so a reply that spoke and called `name_speaker` does not double-speak.
  - `resultNote` / `refusalNote` use the task's stored `speakerName` when present.

### 6. Task attribution, daemon user resolution, and rights (`lib/voice-call/*`, `lib/external-jobs/*`, `lib/history-scope.js`)

#### Flush and submit (`lib/talk/server.js`)
- `/api/task` strictly ignores any client-supplied `speaker` field from the page.
- `submitTask(call, rawTask, opts)` (shared by GPT-Live and ElevenLabs):
  1. Calls `call.diarizer?.commit?.()` and `const settled = await call.diarizer?.settle?.(3000)` (bounded 3 s wait; 0 ms when already settled; never fails the task). If `settled?.timedOut === true` or `settle` throws, calls `call.speakers?.noteDiarizerError?.()` so a stale non-caller speaker never sticks onto a caller request.
  2. Re-checks `registry.peek(call.callId) === call` and `call.taskCount < MAX_TASKS_PER_CALL` after the await (never submits for an ended call).
  3. Snapshots `const speaker = call.speakers ? call.speakers.taskSpeaker() : { kind: 'caller' }` once before IPC.
  4. Forces `confirmedByVoice = false` unless `speaker.kind === 'caller' && !speaker.claimed && !speaker.degraded` (also enforced authoritatively in the daemon).
  5. Stores `speakerName` on the task entry and passes `speaker` to `daemon.submitTask` (omitted only when `speaker.kind === 'caller' && !speaker.claimed && !speaker.degraded`).

#### IPC contract (`lib/ipc/handlers.js`, `lib/talk/daemon-client.js`)
- `call_validate` returns optional `knownSpeakers: string[]` (strictly scoped first names, validated `^[\p{L}][\p{L}'-]{0,31}$`, max 16, NEVER returned to the page in `POST /api/call/start`).
- `call_submit` accepts optional `speaker`:
  - `undefined` or `{ kind: 'caller' }` → un-claimed caller with healthy diarization (backwards compatible)
  - `{ kind: 'caller', degraded: true }` → caller fallback after diarizer timeout/skip/error (keeps caller identity and rights, strips `confirmed_by_voice`, marks `confirmation_unavailable="true"`)
  - `{ kind: 'caller', claimed: true }` → second voice that claimed the caller's name by speech (unverified, never gets `confirmed_by_voice` or caller grants)
  - `{ kind: 'unknown' }` → unnamed speaker
  - `{ kind: 'named', name: string }` → named companion (validated via `cleanSpeakerName`, no extra keys; if resolved to `call.user_id`, downgraded to claimed/unverified rather than promoted to caller)
  - Any other shape is refused with `VOICE_CALL_BAD_SPEAKER` (never fails open to caller).

#### Daemon name resolution (`lib/voice-call/speakers.js`)
The daemon NEVER accepts a `userId` from the talk service. Given `{ config, db, botName, chatId, speakerName }`:
1. Collect candidate `{ userId, names[] }` records from daemon-owned sources:
   - `config.bot?.mailbox?.assistants`: `[key, chatId]` pairs → `userId = String(chatId)`, names from `key`, capitalized `key`, and `config.chats[chatId]?.name`.
   - `config.chats`: private chats (positive numeric `chatId`) belonging to this bot (`!chat.bot || chat.bot === botName`) with `chat.name`.
   - `db`: recent inbound messages strictly in **this `chatId`** (`chat_id = ? AND direction = 'in'`, using `idx_recent`, bounded to recent 500 rows / 30 days, taking each positive numeric `user_id`'s **latest** `user` display name only — zero full-table scan, zero cross-chat poisoning).
   - Optional `config.bot?.voiceCallApp?.speakerAliases`: `{ "<alias>": "<userId>" }` with targets validated against `/^[1-9]\d*$/`.
2. Normalization: lowercase, trim, strip combining accents/stress marks (`Ива́н` → `иван`), plus Cyrillic → Latin transliteration (`Дина` → `dina`, `Иван` → `ivan`, `Саша` → `sasha`, `Настя` → `nastya`, etc.).
3. Matching and ambiguity:
   - Exact alias match in `speakerAliases` wins unless two aliases map to different `userId`s (→ `null`).
   - For single-word queries, check full-name AND first-word matches in **one combined union** across all sources; if >1 distinct `userId` matches, return `null` (never guess between `"Alex"` and `"Alex Petrov"`).
   - For multi-word queries, match normalized full names across all sources; if >1 distinct `userId` matches, return `null`.
4. `knownSpeakers` scoping for `call_validate`:
   - Group/topic: ONLY first names of users who recently posted in **this `chatId`** + `mailbox.assistants` whose membership in this chat is `'member'`.
   - Private DM: ONLY `mailbox.assistants` if this DM is itself a configured assistant in a `roles` mailbox; otherwise `[]`.

#### Group membership & submit-time freezing (`lib/voice-call/service.js`, `lib/voice-call/tasks.js`)
- `prepare({ callId, speaker })` (only for active calls): in a group/topic, refreshes `membership.refresh` for BOTH `call.user_id` and (when `speaker?.kind === 'named'` resolves to `userId !== call.user_id`) the resolved companion `userId` in parallel.
- At `submit`: resolves `speaker`, checks group membership (`membership.state === 'member'`), and freezes the daemon-verified attribution in `payload.voiceCall.speaker` (omitted when resolved to `caller`, preserving backwards-compatible job hashes). On a `reserved.duplicate === true` retry, avoids failing due to live cache drift.
- At `callerInputOf` (dispatch time): reads the frozen attribution; if `membership.state(call.chat_id, userId) === 'non-member'` (explicitly confirmed left/kicked/muted while queued), downgrades to unverified guest; always re-enforces stripping `confirmed_by_voice` for unknown/unverified/DM-companion speakers and strips control characters/newlines (`[\r\n\x00-\x1F\x7F]`) from `<channel>` attributes.

#### Channel header, confirmation, and grant matrix

| Resolved speaker | `<channel>` `user` and `user_id` | Extra `<channel>` attrs | `confirmed_by_voice` | Mailbox grant | History scope |
|---|---|---|---|---|---|
| **Caller** (un-claimed first-voice default, healthy diarization) | `user="<callerName>" user_id="<call.user_id>"` | `via="voice-call" call_task="<n>"` | Allowed (`"true"` when confirmed) | `noteCallSend(job, { callerId: call.user_id })` | `noteCallSend(job)` |
| **Caller fallback (diarizer degraded)** (`{ kind: 'caller', degraded: true }` after timeout/skip/error) | `user="<callerName>" user_id="<call.user_id>"` | `via="voice-call" call_task="<n>" confirmation_unavailable="true"` | **Forced false (stripped)** — agent asks in chat | `noteCallSend(job, { callerId: call.user_id })` | `noteCallSend(job)` |
| **Claimed caller** (`{ kind: 'caller', claimed: true }` or named speaker resolving to `call.user_id`) | `user="<callerName> (unverified voice in <callerName>'s call)" user_id=""` | `via="voice-call" call_task="<n>" call_caller="<callerName>" call_caller_id="<call.user_id>" speaker_via="voice" speaker_unverified="true"` | **Forced false (stripped)** | `noteJobSend(job)` | `noteJobSend(job)` |
| **Named & verified in group/topic** (`userId !== call.user_id`, group member) | `user="<resolvedName>" user_id="<resolvedUserId>"` | `via="voice-call" call_task="<n>" call_caller="<callerName>" call_caller_id="<call.user_id>" speaker_via="voice"` | **Forced false (stripped)** — spoken name is no proof for risky steps | `noteCallSend(job, { callerId: resolvedUserId })` | `noteJobSend(job)` (narrowed) |
| **Named & verified in private DM** (`isPrivateChat`, `userId !== call.user_id`) | `user="<resolvedName>" user_id="<resolvedUserId>"` | `via="voice-call" call_task="<n>" call_caller="<callerName>" call_caller_id="<call.user_id>" speaker_via="voice"` | **Forced false (stripped)** | `noteJobSend(job)` (maxDepth + taints DM, safe even when `assistant === null`) | `noteJobSend(job)` (narrowed) |
| **Named, unresolved or non-member** | `user="<name> (guest in <callerName>'s call)" user_id=""` | `via="voice-call" call_task="<n>" call_caller="<callerName>" call_caller_id="<call.user_id>" speaker_via="voice" speaker_unverified="true"` | **Forced false (stripped)** | `noteJobSend(job)` | `noteJobSend(job)` |
| **Unknown speaker** | `user="unknown speaker in <callerName>'s call" user_id=""` | `via="voice-call" call_task="<n>" call_caller="<callerName>" call_caller_id="<call.user_id>" speaker_via="voice" speaker_unverified="true"` | **Forced false (stripped)** | `noteJobSend(job)` | `noteJobSend(job)` |

- `job.voiceCallCaller` carries `{ userId, isCaller, isPrivate, speakerKind }` (set only by `observeDispatch`):
  - `lib/history-scope.js`: `isCallTask = (job) => job?.voiceCallCaller?.isCaller === true` (ONLY the caller keeps operator/assistant wide history).
  - `lib/external-jobs/dispatch.js`:
    - Mailbox: `noteCallSend(job, { callerId })` ONLY when `isCaller === true` OR (`speakerKind === 'named'` and `!isPrivate`); else `noteJobSend(job)`.
    - History: `noteCallSend(job)` ONLY when `isCaller === true`; else `noteJobSend(job)`.
    - `renderJobVoice` receives `voiceCallSpeaker: 'caller' | 'named' | 'named-dm' | 'unknown'`.
- `renderTask(taskNo, speakerKind)` (`lib/voice-call/tasks.js`) uses accurate fixed daemon prose per speaker kind (no raw names): never claims Telegram verified a voice-attributed companion or unknown speaker.
- `lib/external-jobs/voice.js` adapts the voice-call job paragraph for `'caller'` (unchanged), `'named'` (group/role companion), `'named-dm'` (companion in DM owner's personal chat — cannot confirm outward/paid/destructive/owner-only steps), and `'unknown'` (omits `CALL_GO`'s `confirmed_by_voice` acceptance wording; forbids outward/paid/destructive steps without confirmation from a known authorized person).
- **Telemetry (`lib/db/event-detail-schema.js`):** Add typed fields `speaker_kind: 'token'` and `speaker_verified: 'bool'` logged on `voice-call-task`; never log raw speaker names.

### 7. Transcript (`lib/talk/finalize.js`)

- `renderTranscript` passes `turn.speaker` through `plain()` and prints `${plain(turn.speaker) || caller}: ${turn.text}` (e.g. `Ivan: …`, `Dina: …`, `Unknown speaker: …`, `Shumabit: …`). Single-speaker calls render identically to today.

## Alternatives rejected

- **Diarization inside ElevenLabs Agents / GPT-Live natively:** neither exposes speaker-separated input transcripts today.
- **Shipping `diarize-scribe.js` now alongside `diarize-openai.js`:** ElevenLabs credits are currently exhausted so Scribe v3 Live cannot be live-verified today; keeping the clean 4-method diarizer interface avoids untested code while leaving a clean migration path before 2027-02-26.
- **Third-party diarizer (Deepgram / Speechmatics / local pyannote):** requires a new vendor/key or GPU/Python runtime on the VPS.
- **Browser WebSocket for ElevenLabs mic audio:** requires custom RFC 6455 framing or a new `ws` dependency; 500 ms JSON POST chunks (~21.5 KB) reuse `/api/*` auth, fit Caddy's 64 KB cap, and need zero infra changes.
- **Manual "someone is with me" toggle:** rejected by Ivan (always on).

## Failure modes

| Failure | Behaviour |
|---|---|
| Diarizer API error, 429, timeout, or missing key | 60 s cooldown after 429 or 3 failures; `noteDiarizerError()` reverts `activeSpeakerId` to caller; call continues uninterrupted; one code logged per burst. |
| ElevenLabs SDK mic track missing on page | Call continues without labels; no crash or second `getUserMedia`. |
| Talker audio bleeds into mic (speakerphone) | Echo-gated while talker speaks (+600 ms tail); open utterance flushes on talker start; chunk `talkerSpeaking` latched across 500 ms. |
| Short 1-word blip or background cough | Persistence rule (≥ 2 segments or ≥ 6 words in 20 s) prevents false "who's that?" prompts. |
| Companion introduces themselves + asks task in one turn | `name_speaker` and `ask_agent` both flush and await `diarizer.settle(3000)` before acting, preventing `speaker_0` overwrite. |
| GPT-Live answers "Привет, Дина!" without delegating `name_speaker` | Deterministic intro fallback runs on the diarized segment text for `unknown`/`awaitingNameFor` speakers only, binds the name, and sends silent `session.thinking.append`. |
| Companion's spoken name is ambiguous or not a group member | Daemon refuses to assign a `user_id`, sets `speaker_unverified="true"`, strips `confirmed_by_voice`, and narrows mailbox/history grants. |
| `gpt-4o-transcribe-diarize` retired on 2027-02-26 | Revisit in early Feb 2027: adopt OpenAI's replacement model if available, or fund & live-verify a Scribe v3 Live adapter behind the same 4-method interface. |

## Security and privacy

- **Known design limits (explicit):**
  1. **First voice holds the caller slot for the whole call:** Because diarization is session-only (no enrolled voiceprints) and being the caller is never established by speech, the first voice heard in a call holds the caller slot (`speaker_0`) for the entire call (Ivan accepted first-voice-defaults-to-caller). A later *"I'm `<caller>`"* from a second voice is marked `claimedCaller` (`{ kind: 'caller', claimed: true }`) and treated as unverified (`user_id=""`, `speaker_unverified="true"`, no `confirmed_by_voice`, narrowed grants) without demoting the first voice.
  2. **Fail-closed confirmation when diarization degrades:** When attribution falls back to the caller because diarization timed out (`settle(3000)`), was skipped (rate/call caps or cooldown), or errored, the task keeps the caller's identity, mailbox scope, and history rights, **but without `confirmed_by_voice`** (marked `confirmation_unavailable="true"`). This ensures a second voice cannot exhaust diarizer limits to gain voice confirmation; the agent instead asks for confirmation in chat, and normal caller voice confirmation resumes on the next clean diarized utterance.
- **Attribution vs. cryptographic identity:** Acoustic diarization plus a self-reported name ("Это Иван") is attribution, not cryptographic voice authentication. Mitigations:
  - The naming tool can **never** rebind the caller's own voice record to another person (blocking single-voice caller impersonation).
  - **`confirmed_by_voice` is allowed strictly for the Telegram-verified caller when diarization is healthy.** A named group companion gets their own per-user rules and mailbox scope, but can never confirm outward-facing, paid, or destructive steps by voice (those require written confirmation in chat from an authorized person, or voice confirmation from the caller).
  - Daemon-only name resolution + group membership checks; `call_caller` / `call_caller_id` audit attributes on every non-caller task; `user_id=""` + `speaker_unverified="true"` + `noteJobSend` for unknown/unverified/claimed-caller speakers; DM companion isolation (`noteJobSend` + stripped `confirmed_by_voice` + narrowed history).
- **No audio stored locally:** Reference WAV clips (2.0–2.5 s per speaker, max 2) live only in process RAM for the duration of the call and are wiped on `close()`.
- **Third-party audio & OpenAI retention (requires Ivan's sign-off for ElevenLabs calls):**
  - Under `POLYGRAM_TALK_DIARIZER=auto` when `POLYGRAM_TALK_OPENAI_KEY_FILE` is set, voiced microphone clips from **both** GPT-Live **and ElevenLabs** calls are sent to OpenAI `POST /v1/audio/transcriptions` (`gpt-4o-transcribe-diarize`). Previously ElevenLabs calls sent audio only to ElevenLabs (with `record_voice: false`, 1-day retention); with diarization enabled, ElevenLabs call audio also goes to OpenAI.
  - **OpenAI API default retention applies:** OpenAI does not train models on API data by default, but retains API inputs and outputs (including submitted audio clips and transcripts) for **up to 30 days** in abuse-monitoring logs.
  - **Zero Data Retention (ZDR):** OpenAI's `/v1/audio/transcriptions` endpoint is ZDR-eligible, **but** ZDR is a sales-gated enterprise org/project agreement — there is no self-serve per-request header or parameter to enable it on standard developer accounts. Until ZDR is provisioned (or `POLYGRAM_TALK_DIARIZER=off`), standard 30-day API abuse-monitoring retention applies.

## Rollout notes (outside this PR)

1. `shumabit-claude` `AGENTS.md` / `PERMISSIONS.md` (separate PR): document `speaker_via="voice"`, `speaker_unverified="true"`, and `call_caller_id` (explicitly: never inherit `call_caller_id` rights when `user_id=""` or `speaker_unverified="true"`).
2. ElevenLabs agent apply (when ElevenLabs credits are funded): re-run `polygram-talk-agent` to attach `voice-call/name-speaker-tool.json` and updated `voice-call/agent.json`.
3. Early Feb 2027 tracking issue: migrate off `gpt-4o-transcribe-diarize` before its 2027-02-26 shutdown.

## Open decisions for Ivan

1. **ElevenLabs audio sent to OpenAI (30-day API retention):** Confirm sign-off that ElevenLabs calls also send voiced mic clips to OpenAI `/v1/audio/transcriptions` under OpenAI's default 30-day abuse-monitoring retention (ZDR is enterprise/sales-gated, not a self-serve request option).
2. **2027-02-26 deprecation of `gpt-4o-transcribe-diarize`:** OK to ship `diarize-openai.js` now (with `MAX_ENROLLED = 2 × 2.5 s`, ~4–7% of GPT-Live cost) and revisit in early Feb 2027 (checking for an OpenAI replacement first, or funding ElevenLabs Scribe v3 Live)?
3. **2–3 s REST diarization lag:** OK that speaker-switch notes and "who's that?" prompts lag ~2.5 s behind speech (while `ask_agent` task attribution waits up to 3 s in the background and falls back to caller on timeout)?
4. **Companion speaks first before caller:** Confirm acceptance that with session-only diarization (no enrolled voiceprints) and anti-impersonation ("being the caller is never established by speech"), the caller who opens the call should speak first; a second voice claiming the caller's name is treated as unverified (`claimedCaller`) and never demotes the first voice.

## Verification plan

1. **Unit & integration tests (TDD — fail before, pass after):**
   - `lib/talk/speakers.js`: caller binding, anti-impersonation (caller record never rebound to another person, pre-segment naming confirms caller only), single-caller demotion invariant, persistence threshold, ask-once, `nameSpeaker` (new speaker, `previousName` correction, non-caller active correction, placeholder/injection rejection), `extractIntroducedName` (RU/EN standalone intros, negated/question/lowercase rejection, linear-time ReDoS safety, bare reply when awaiting), `taskSpeaker()` tie-breaking & `noteDiarizerError()` reset.
   - `lib/talk/diarize-openai.js`: VAD utterance splitting, echo gating (600 ms tail + flush on talker start + short-confirmation stash), short-clip prefix handling without double-counting (even if `speaker_1` enrolls first or prefix merges across silence gap), segment `[max(start, prefixSec), end]` slicing, provisional single unknown ID, `known_speaker_names[]`/`known_speaker_references[]` multipart encoding (up to 2 × 2.5 s), `commit`/`settle` `{ settled, timedOut }` & `isBusy()`, per-call/per-minute caps & cooldown emitting `OPENAI_DIARIZE_SKIPPED`, streaming byte-bounded body read + `close()` abort & buffer wipe.
   - `lib/talk/openai-call.js` & `lib/talk/openai-live.js`: reflected `session.input_audio.append` feeds diarizer; `name_speaker` awaits `settle(3000)`, respects per-delegation/call caps, does not consume task quota; unified commentary queue for `speaker-prompt` (quiet pause, ack without `result` turn, purged when named); `session.thinking.append` on switch; `ask_agent` in-flight delegation guard & `commentaryFor` speaker attribution; transcript turn splitting & `speaker` labels.
   - `lib/talk/llm-shim.js` & `lib/talk/server.js`: `/api/call/audio` engine guard, size cap (48 KB), `rate === 16000`, sliding-window rate limit, no `registry.heard`; `llm-shim` non-blocking commit on new turns only, `pendingTurnSpeakers` backfill when delayed labels land, `call.turnSpeakers` history rewriting, ask-who system note, `name_speaker` interception after settle, `quietTurn` on `name_speaker`-only; `submitTask` ignores page `speaker`, flushes/settles, falls back to caller on `timedOut` or skipped request, re-checks live call, forces `confirmedByVoice: false` for all non-callers; `onDrop` closes diarizer.
   - `lib/voice-call/speakers.js`, `tasks.js`, `service.js`, `voice.js`, `dispatch.js`, `history-scope.js`, `event-detail-schema.js`: scoped name resolution (assistants, this-bot private chats, this-chat recent messages, `speakerAliases`, Cyrillic↔Latin transliteration, full+first-word union ambiguity refusal); `knownSpeakers` scoping & sanitization; IPC `VOICE_CALL_BAD_SPEAKER`; group membership refresh & check; `<channel>` header parity & control-char stripping for all 5 rows of the rights matrix (caller-only `confirmed_by_voice`, end-to-end impostor prevention); `isCaller`-only history scope; DM `noteJobSend` for companions even when `assistant === null`; `renderTask` & `voice.js` prose per speaker kind.
   - `voice-call/web/mic-relay.js`, `pcm-worklet.js`, `app.js`, `talk-agent-apply.js`, `package.json`: LiveKit track tap, chunk `talkerSpeaking` latching + 600 ms echo tail, cached `workletPromise`, mute/unmute/ended re-attach, missing-track no-op, `name_speaker` client tool, `talk-agent-apply` & package manifest.
2. **Live OpenAI API probes (verified 2026-12-01, <$0.05 total):** `gpt-4o-transcribe-diarize` 2-speaker Russian separation and exact token billing (`0/1/2/4` references); `gpt-live-1.1` sideband `input_audio`, `thinking.append`, `instructions.append`.
3. **Unproven until real call:** Real two-person room acoustics on speakerphone (overlap, distance, echo, RU/EN switching) on GPT-Live and ElevenLabs.
