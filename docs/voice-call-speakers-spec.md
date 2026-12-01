# Voice call: who is speaking — spec

Status: reviewed once (2026-11-29); must-fixes folded in below under "Review corrections". Part of #173; builds on the live voice call
(`docs/voice-call-miniapp-spec.md`, phase 1: the custom-LLM pass-through in the
talk service).

## Problem

Two or three people can sit at one phone or computer in one call (Ivan and
Dina at one desk). Today the talker hears one stream of text and cannot tell
who said what, so it mixes people up, and the transcript in the chat is
unattributed. Ivan (2026-11-29): the assistant should notice a second voice,
ask who it is, and from then on know who is speaking. Always on; most calls
are one person, so it must not get in the way then.

## Constraints found

- ElevenLabs Agents' ASR (`scribe_realtime`, `scribe_v3_live` as agent ASR)
  has no diarization setting; the custom LLM receives plain
  `messages[{role, content}]`; `user_transcript` events carry text only.
- Scribe v3 Live as a standalone realtime STT does diarize: `diarize=true`
  gives draft speaker ids in partials and a `diarized_transcript` per
  committed segment (`speaker_id` per word, `segment_index`), plus
  `speakers_merged` when it relabels. `infer_speaker_names` names speakers from
  what is said. `diarize` cannot be combined with `filter_background_audio`.
- Cost: $0.22/h for realtime Scribe v3 Live, billed per second, no listed
  diarization surcharge (official pricing page, 2026-11-29); ~5% of the
  agent's $0.08/min.

## Approach

A second, listen-only Scribe v3 Live stream next to the agent; the talk service
joins its speaker labels into what the talker sees.

```
mic track ──► ElevenLabs agent (turns, barge-in, TTS) ──► /llm/v1 (talk service)
     └─ clone ─► talk service ──► Scribe v3 Live (diarize) ──► speaker segments
                                                    labels joined here ─┘
```

1. **Audio.** The page clones the microphone track the SDK opened and streams
   16 kHz PCM to the talk service over the same origin
   (`/talk/api/call/<callId>/audio`, WebSocket, callId-bound). The service
   relays it to Scribe v3 Live with its server-side key (no key in the page).
   One stream per call; ends with the call.
2. **Segments.** The service keeps the call's diarized segments with times
   relative to the call start, and applies `speakers_merged`.
3. **Joining.** When ElevenLabs posts a talker request, the shim takes the
   newest user message and the segments committed since the previous
   assistant turn. If they come from one speaker, it prefixes the message with
   that speaker's name (`Ivan: …`). If several, it replaces the message with the
   labelled lines in order (`Ivan: … / Dina: …`). It waits for a pending
   diarized segment at most 400 ms, then sends the message unlabelled.
   Matching is by time window, not text: the two transcripts differ.
4. **Names.** Speaker 1 is the caller (the Telegram user who opened the call).
   A speaker id that is new **and persistent** (≥ 2 segments or ≥ 6 words
   within 20 s) is "unknown". The shim adds a system note: "A new voice joined:
   ask who it is before acting on their words." When someone names themself
   ("I'm Dina", "это Дина"), the talker calls a client tool
   `name_speaker(name)` (expects_response false); the service binds the newest
   unknown id to that name. `infer_speaker_names` is used as a hint only.
5. **Authority.** Only the caller's words can create tasks with actions; a named
   companion's requests go into tasks as "Dina asked …" and the agent treats
   them like any message from that person in the chat (same approval rules).
   An unnamed voice never starts a task.
6. **Transcript.** The call transcript in the chat uses the labels
   (`Ivan:`, `Dina:`, `Shumabit:`).
7. **Switch.** On by default; a per-chat/topic `voiceCallSpeakers: false`
   turns the second stream off (the talker then sees plain text as today).

## Alternatives rejected

- Diarization inside ElevenLabs Agents: not available.
- Own pipeline (Pipecat) just for labels: loses ElevenLabs' turn-taking and
  barge-in; large rewrite.
- Speechmatics with enrolled voices: real speaker identification, but needs a
  voice enrolment flow and a second vendor; kept as the fallback if Scribe
  labels are wrong more than ~10% of the time on real Russian calls.
- A "someone is with me" button: Ivan prefers always on.

## Failure modes

| Failure | Behaviour |
|---|---|
| Scribe stream fails or lags | Messages go unlabelled after 400 ms; call continues; one event. |
| One speaker split into two ids | Persistence rule avoids asking for short blips; `speakers_merged` relabels. |
| Two people talk over each other | Segment labelled by majority of words; transcript may mix; accepted. |
| Short interjection ("ага") from the companion | The agent may treat it as barge-in (ElevenLabs turn-taking); accepted for now. |
| Name never given | Unknown voice stays "Guest"; its words never start tasks. |

## Privacy and cost

Audio goes to ElevenLabs twice (agent + Scribe). No audio stored by us; speaker
names live only in the call row and transcript. Cost +~5% per call minute.

## Verification plan

1. Unit: segment store with merges; joining by time window (single speaker,
   two speakers, late segment → timeout → unlabelled); persistence rule;
   `name_speaker` binding; authority rule (unnamed voice cannot create a task).
2. Fake Scribe stream replaying recorded segment sequences.
3. Real check with Ivan and one more person at one phone: RU and EN, overlap,
   interjections; measure label accuracy on the transcript and added latency.

## Review corrections (binding over the sections above)

1. **Commit point, not time windows.** The relay opens Scribe with
   `commit_strategy=manual`. When a talker request arrives, the service sends
   `commit:true` and labels that turn from the matching `diarized_transcript`
   (segments numbered by the service in commit order; the API's committed
   event carries no index). A safety commit every ~15 s; handle
   `commit_throttled`. The added wait counts against the 1.2 s p50 target;
   measure it. Because the shim rewrites history on every request, a turn that
   missed its label is relabelled on the next request, so the wait can be short.
2. **Mic track.** No second `getUserMedia` (iOS WebKit can mute the first
   capture). Take the SDK's track via
   `conversation.connection.room.localParticipant.getTrackPublication("microphone").track.mediaStreamTrack`
   against the pinned `@elevenlabs/client`, with a runtime check; if missing,
   the call runs without labels and logs one event. Send `pcm_48000` (no
   resampler).
3. **Mute and device changes.** Stop the relay on Mute and re-take the track on
   unmute, device change and `ended`.
4. **Agent echo.** Ignore segments recorded while the agent was speaking.
5. **Caller binding.** Scribe numbers speakers by first appearance; the caller
   is the first persistent id, correctable when someone says otherwise. A
   Scribe reconnect resets ids: names reset and the talker asks again.
6. **Labels are attribution, not authentication.** The task endpoint stamps
   "<name> asked …" from the triggering turn's label; the security boundary
   stays the tainted voice-call turn plus confirmation in the chat. The rule
   "an unnamed voice never starts a task" is dropped.
7. **`name_speaker`.** Not a page tool: the service sees the talker's tool call
   in the stream it relays and binds the name to the speaker of the turn that
   contained the introduction.
8. **Privacy.** Scribe audio is logged by ElevenLabs (zero retention is
   enterprise-only); state it alongside the agent's retention setting.
