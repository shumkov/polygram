# Voice-note replies — spec

Status: reviewed (feasibility, simplicity/UX, failure-modes/security), must-fixes
folded in. Provider chosen after the listening test: ElevenLabs (§5).

## Problem

Shumabit already understands voice notes (`docs/voice-transcription-spec.md`),
but it only answers in text. Ivan wants to talk to it by voice. A live call is a
separate, larger project (fast voice front end + this agent behind it); this
spec covers only the first step: **when the user sends a voice note, the bot
answers with a voice note too.**

Production latency (VPS `shumabit`, 14 days, read-only query, 2026-11-26):
message → first Telegram reply p50 29 s / p90 70 s. Polygram's own wait before
the turn starts is p50 0.9 s; the rest is the model. Voice notes are
asynchronous, so that latency is acceptable here and is not addressed by this
spec.

## Behaviour

- **Opt-in per chat.** A chat or topic gets voice replies only when the boolean
  `voiceReplies` resolves to `true` through `resolveBoolOverride` (topic → chat
  → bot → defaults; unset means off). Setting it at bot level would enable every
  chat of that bot, including partner and customer groups, so the intended use
  is per chat/topic. The `voice.reply` config block (§7) only supplies
  credentials; without it the flag does nothing.
- **Trigger.** The turn is a voice turn when, in an opted-in chat, its primary
  inbound message has an attachment with `kind === 'voice'` (a voice note, not a
  forwarded audio file), and the message is not a replay (`msg._isReplay`: boot
  replay, edit redelivery, redeliver).
- **Voice follow-ups while the bot works.** A voice note that is autosteered
  into the running turn (`polygram.js` early return after `steered.autosteered`)
  marks that turn as a voice turn too, and the voice reply then answers the
  newest voice note with what the turn says after it was folded in. This is
  the walking/driving case: several voice notes in a row. The running turn is
  the oldest live turn whose result has not arrived yet (an older one may
  still be delivering). **Not on the CLI backend:** Orchestra answers a folded
  message under a turn id it mints for it and does not hand back, so the
  answer cannot be credited; the fold records `skipped: cli-autosteer` and the
  host turn keeps its own voice decision (no audio beats wrong audio).
- **What is sent.** The text reply is delivered exactly as today. After the turn
  has finished and its delivery is settled, polygram sends one `sendVoice`
  replying to the voice message, same chat/topic. While it synthesizes, it sends
  one `sendChatAction('record_voice')`. Text stays: it carries links, code and
  numbers, and it is the fallback when TTS fails.
- **What is spoken.** The turn's final, delivered reply text: non-interim CLI
  replies joined in send order, or the normal-branch `parsed.text`. It is
  converted to speech form (§4) and capped at 1500 characters (about 100 s of
  Russian) at the last sentence boundary. If the cap cut the text, or code,
  links or tables were dropped, one fixed trailer is appended: «Остальное — в
  тексте.» when the text contains Cyrillic, otherwise "The rest is in the text."
- **No voice for:** `NO_REPLY`, empty or tool-only turns, sticker/reaction-only
  replies, canned or media-only fallback text, turns whose delivery did not
  complete, autonomous wakeups, resume/replay deliveries. A CLI answer finalized
  only from the live preview (never sent via `reply`) gets no voice; the event
  records it as `skipped: no-final-text` so its frequency is visible.
- **Agent hint.** A voice turn's prompt gets one polygram line *outside* the
  `<voice>` tag (that tag is declared untrusted user data, `lib/prompt.js:58`):
  "Your final reply will also be read aloud: open with a 1–3 sentence
  plain-prose summary; details, code and links may follow." It does not ask for
  a short reply, so the text reply keeps its detail. Correctness never depends
  on the agent following it.

## Design

### 1. Per-turn voice state

- Computed in `handleMessage` after downloads (`polygram.js` ~1514–1523, before
  `formatPrompt` at ~1556): `voiceTurn`, and `voiceTarget = msg.message_id`.
- In opted-in chats every turn gets a small state object
  `{ voice, target, texts: [], turnId }`, also for non-voice turns, so an
  autosteered voice note can flip `voice` and move `target`.
- **SDK/Codex and normal-branch text** stays in the handler: the state object is
  a local; `parsed.text` is pushed when it is delivered as a normal reply.
- **CLI replies cross call stacks.** A plain `Map` in `polygram.js`, keyed by
  **turn id** (set in `onTurnId`, `polygram.js` ~2353), with a secondary
  `sessionKey → Set<turnId>` index. Keying by `sessionKey` alone is wrong:
  several handlers can be in flight for one session (`lib/handlers/dispatcher.js:11`)
  and a queued turn would evict the running one. Entries are removed in the
  handler's outer `finally` (`polygram.js` ~3202) and the throw path (~2369).
- The channels dispatcher gets one callback,
  `onFinalReplyDelivered({ sessionKey, turnId, text })`. Lookup: by `turnId`;
  if the model omitted `turn_id` (`reply.turn_id` is optional and often
  dropped), accept it only when exactly one state is live for that `sessionKey`
  (same rule as Orchestra's single-pending fallback). Otherwise drop it.
- `lib/telegram/process-agent-reply.js` adds `summary.text` = the parsed and
  sanitized body. The dispatcher calls the callback after its partial-failure
  return (`channels-tool-dispatcher.js` ~405–410), only when `!call.interim`,
  `dr.sent.length > 0`, and the sanitizer did not replace the text and the
  strategy did not empty it.
- Why not reuse existing structures: Orchestra's `result.text` joins interim
  replies and, in the `fold-reply-credited` branch, returns a Stop recap that
  was never delivered; `streamerRegistry`/`deliveredTexts` exist only when live
  preview is on, hold pre-strip text, and registering in it changes delivery
  behaviour.
- The normal branch is backend-agnostic: CLI zero-reply and interim-rescue
  turns also arrive there with `alreadyDelivered:false`.

### 2. Where the voice is started

One place: the local `finalizeResultDelivery` closure (`polygram.js` ~2486),
after `await deliveryFinalizer.finalize()` resolves and only when delivery is
complete. Every success exit (channels-delivered, streamed final edit, streamed
redeliver, preview-answered, plain/rich delivery) already goes through it, and a
Codex settle failure cannot leave a voice for a failed turn.

It is started without awaiting, with the catch attached synchronously:
`Promise.resolve().then(() => sendVoiceReply(...)).catch(log)`. Jobs are
chained per `sessionKey` so one chat's voices arrive in order. The chat queue is
never held by TTS; the deploy in-flight gate does not wait for it (accepted: a
voice lost to a restart is acceptable, the text was delivered).

### 3. TTS module `lib/telegram/tts.js`

Mirrors `lib/telegram/voice.js`:
- `synthesize(text, { provider, config, dir, fetchImpl, spawnImpl }) →
  { oggPath, durationSec }`.
- One provider (chosen in §5), no provider switch. A provider module exports
  `synthesizeRaw(text, cfg, { request, signal }) → { audio, format: 'pcm' |
  'ogg' | 'mp3', sampleRate? }` and is registered by name in `PROVIDERS`
  (`voice.reply.provider` selects it). It never sees the key: `request()`
  adds it to the header the provider names and refuses a URL containing it.
  The registry ships empty; with no provider, voice replies are off and
  boot logs why. Backend functions are injectable parameters for tests.
- API key from `apiKeyFile`, read and shape-checked per call, no environment
  fallback. The key goes **only in a request header**, never in the URL, so
  undici network errors cannot echo it.
- Native `fetch`, `AbortSignal.timeout(60_000)`, closed error codes:
  `not-configured`, `timeout`, `quota-exhausted`, `http-<status>`, `network`,
  `bad-response`, `empty`, `encode-failed`. Response bodies are never logged.
- Output always normalized to OGG/Opus mono 48 kHz ~32 kbps with ffmpeg
  (`ffmpeg` from PATH; libopus present on the VPS). `spawn` with a fixed argv
  and no shell: `-nostdin -hide_banner -loglevel error`, explicit input format
  for raw PCM, `-t 300`, stdio `['ignore','ignore','pipe']` with stderr capped
  and never put in events, timeout then SIGKILL. Duration comes from the PCM
  length or ffmpeg output, so `sendVoice` gets a correct `duration`.
- The provider receives the speech-form text as plain text; `<…>` markup is
  stripped first so SSML-like tags in agent text are not interpreted. For a
  prompt-driven model (Gemini), the text is sent as quoted content after a fixed
  instruction.

### 4. Speech-form text `lib/telegram/speakable.js`

Pure function, unit-tested. Order:
1. **Secrets first:** remove the literals the agent flagged with `[redact:…]`,
   then `sanitizeForDurableWrite(text).text` (`lib/secret-detect.js`), then drop
   the `‹redacted:…›` placeholders. Delivered text is only scrubbed on DB
   write; TTS would otherwise send a pasted key to a third party. The same
   masking runs again after step 4, because stripping markdown can join a key
   that formatting had split.
2. Drop fenced code blocks; keep inline code content without backticks.
3. `![caption](path)` and `[label](url)` → caption/label; bare URLs removed.
4. Strip Markdown emphasis, headings, blockquote markers, table rows, `<…>`
   tags, emoji. List items become separate sentences.
5. Collapse whitespace. Empty result → no voice.
6. Cap at 1500 chars at the last `. ! ? …` or newline; add the trailer from
   Behaviour when something was cut or dropped.

Numbers, dates and currency are left to the TTS model: rule-based Russian
spelling gets case agreement wrong. They are a listening-test criterion instead.

### 5. Provider choice

**Chosen (#161): ElevenLabs**, voice "George" (`JBFqnCBsd6RMkjVDRZzb`), model
`eleven_flash_v2_5` by default (`voice.reply.voiceId` / `.model` override
them). `lib/telegram/tts-elevenlabs.js`: `POST /v1/text-to-speech/{voiceId}
?output_format=mp3_44100_64` with `{ text, model_id }`, key in `xi-api-key`.
No `language_code`: replies mix Russian and English, and the model detects
the language from the text. Errors map from the provider's error code field
only: `quota_exceeded` / `insufficient_credits` / `insufficient_quota` →
`quota-exhausted`; everything else → `http-<status>` (a revoked key is
`http-401`, rate limiting `http-429`, `voice_not_found` `http-404`).

The candidates as weighed before the test:

Hard constraints: Russian and English in the same sentence (Shopify, Notion,
PR names), numbers/dates/currency read correctly, natural voice, REST API,
≤ ~$0.05 per minute.

| Candidate | Status |
|---|---|
| OpenAI `/v1/audio/speech` | Rejected: `tts-1`, `tts-1-hd`, `gpt-4o-mini-tts` shut down 2027-01-06 (official deprecations page, read 2026-11-26); the listed replacement is a Realtime model. |
| Silero v5 (local, free) | Sampled 2026-11-27. Fast on CPU, but its tokenizer silently drops Latin-script words ("Shopify", "Notion" vanish). Rejected unless Ivan prefers it after listening. |
| ElevenLabs Flash / Multilingual | Candidate. Opus or MP3 output. Verify whether text normalization on Flash is limited by plan. Needs an account and key. |
| Gemini TTS (3.8 Flash TTS) | Candidate. PCM output, about $0.8 per hour of speech at the listed 2026 price (third-party figure). Needs a dedicated key in a paid project. |
| Yandex SpeechKit | Not pursued: billing outside Russia is awkward. |

The test text includes Russian with English product names, a price, a date and
a PR number. The implementation ships the one provider Ivan picks.

### 6. Sending and recording

- `tg('sendVoice', { chat_id, message_thread_id, voice: { source: oggPath },
  duration, reply_parameters: { message_id: target,
  allow_sending_without_reply: true } }, { sessionKey, sourceMsgId: target,
  source: 'voice-reply', voiceLabel })`.
- `sendVoiceReply` owns the `mkdtemp` dir (fixed prefix `polygram-tts-`) and
  removes it after `tg('sendVoice')` settles: grammy's `InputFile` reads the
  file lazily at send time.
- The outbound `messages` row text is a label, `[voice reply, 42 s]`, via
  `meta.voiceLabel` in `deriveOutboundText` (like stickers). Storing the spoken
  text would duplicate the answer in history preload.
- A send during shutdown rejects with `DELIVERY_FENCED`; it is reported as a
  failed voice reply.
- One event, `voice-reply`: `{ chat_id, msg_id, ok, error_code?, skipped?,
  chars, duration_sec, synth_ms }`. No text.

### 7. Config

```json
"bots": { "shumabit": {
  "voice": {
    "enabled": true, "provider": "openai", "openai": { "apiKeyFile": "…" },
    "reply": { "provider": "…", "apiKeyFile": "…", "voiceId": "…", "model": "…" }
  }
}},
"chats": { "<ivan-dm>": { "voiceReplies": true } }
```

Limits (1500 chars, 60 s timeout, ffmpeg from PATH) are constants. No boot
check: a missing ffmpeg shows up as `encode-failed`. No `/config` button in this
step.

Every voice turn records one `voice-reply` event. Besides `ok:true` and
`ok:false` with `error_code` (the TTS codes, or `synth-failed`,
`send-failed`, `delivery-fenced`), a voice turn that sends nothing records
`skipped`: `no-reply`, `no-final-text`, `no-speakable-text`,
`delivery-incomplete` or `cli-autosteer`. A turn that ended with `result.error` gets no voice.

## Failure modes

| Failure | Effect |
|---|---|
| Provider down / timeout / quota | Text already delivered; `voice-reply ok:false`; no retry, no user-visible error. |
| ffmpeg missing, hangs or fails | Killed after timeout; `encode-failed`; text unaffected. |
| sendVoice rejected or fenced by shutdown | Logged; text unaffected. |
| Very long reply | Spoken part cut at a sentence boundary plus trailer; full text is in the message. |
| Next user message before the voice is ready | Voice may land after the next turn's first reply; it replies to its own voice note, so the thread stays readable. Accepted. |
| Daemon restart mid-synthesis | Voice lost, text delivered. Temp dir may remain (fixed prefix; sweep is stage 2). |
| Agent or injected text tries to redirect the voice | Not possible: the chat/thread come from the turn, and CLI tool calls for another chat are dropped by Orchestra (`cli-process.js:2213`). At most the spoken content of its own chat changes, capped at 1500 chars. |
| Pasted secret in the reply | Redacted before it reaches the provider (§4 step 1). |

## Privacy and cost

- Reply text of voice turns in opted-in chats goes to the TTS provider.
  Initially only Ivan's own chats with Shumabit; customer-facing chats stay off.
- A dedicated provider key with a spending limit on the provider side, like the
  STT key. That limit is the cost bound until a per-day cap exists.
- ElevenLabs is the provider. It keeps generation history by default; its
  retention and training terms for the account still need to be read and
  recorded here.

## Alternatives rejected

- **Agent-driven `speak` tool / `reply(voice:true)`:** better wording, but a
  second generation pass on a slow turn, depends on compliance, and the CLI
  `reply` tool belongs to Orchestra. The prompt hint gets most of the benefit.
- **Voice only, no text / voice first:** loses links and code, delays
  everything by the synthesis time, and removes the fallback.
- **Hook in the Telegram sender (`api.js`):** cannot tell interim from final or
  which turn a message belongs to.
- **One voice per CLI reply:** several bubbles per turn; one is easier to hear.
- **Spelling out numbers in code:** wrong Russian case agreement.

## Stage 2 (not now)

Global TTS concurrency cap, boot sweep of stale temp dirs, provider response
size cap, per-day cost cap, `/config` toggle, CLI `consumed_turn_ids` folds,
voice for stream-only answers if the event shows they are common. Live dialog
(Mini App / Google Meet) is a separate project.

## Verification plan

Unit (`node --test`, flat files in `tests/`):
1. `speakable`: code fences, inline code, links, images, lists, tables, emoji,
   `<tags>`, mixed RU/EN, empty-after-strip, cap at sentence boundary, trailer
   in both languages, an `sk-…` key inside inline code is gone.
2. `tts` with stubbed `fetch` and `spawn`: success, each error code, key absent
   from `err.message` on a network error and never in the URL, ffmpeg timeout
   kills the child.
3. Dispatcher: non-interim delivered reply calls `onFinalReplyDelivered` with
   the sanitized body; interim, failed, replaced or emptied replies do not;
   null `turnId` is accepted only with one live state for the session.
4. Turn level (fake pm, fake `tg`): voice turn → exactly one `sendVoice` after
   the text, replying to the voice note, with `record_voice` first; text turn →
   none; `kind:'audio'` → none; replayed message → none; chat without
   `voiceReplies` → none; `NO_REPLY` → none; TTS throwing → turn result and
   text unchanged, one `voice-reply ok:false`; two queued turns on one session
   → each gets its own voice, in order; a CLI interim-rescue turn → exactly one
   voice; an autosteered voice note into a text turn → one voice replying to it.
5. Outbound row text is `[voice reply, N s]`; temp dir removed after send.

Real check (after Ivan's go for deploy): set `voiceReplies: true` for one of
Ivan's `shumabit` chats, send a Russian voice note with English product names,
confirm a playable voice note arrives after the text, then read the
`voice-reply` event and the outbound row back from `shumabit.db`. Unit tests do
not prove provider quality, Telegram rendering or production config.
