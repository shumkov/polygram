# Live voice call: setup

How to switch on the live voice call (spec: `docs/voice-call-miniapp-spec.md`,
issue #170) for one bot. Phase 1: the talker is Claude Haiku on the
subscription, through the talk service's custom-LLM pass-through to CLIProxy;
`ask_agent` tasks go to the chat's real agent as voice-call jobs, and at the
end the call's transcript goes to the chat's session (it is not posted to the
chat).

Pieces:

| Piece | Where |
|---|---|
| `/talk`, start tokens, IPC `call_validate` / `call_submit` / `call_status` / `call_end`, `voice_calls` and `voice_call_tasks` rows, transcript hand-over to the session | the polygram daemon (`lib/voice-call/`) |
| page + API (`/api/call/*`, `/api/task*`), custom LLM `/llm/v1/chat/completions` | `polygram-talk` (`scripts/polygram-talk.js`, `lib/talk/`, `voice-call/web/`) |
| the talker's voice and turn-taking | ElevenLabs agent from `voice-call/agent.json` |
| the talker's words | CLIProxy (`/etc/polygram/<bot>-claude-proxy.json`), Claude Haiku 5.5, thinking off |

## 0. Phase 1, in this order

Each step works with the one before it still in place, so a call keeps
working (on the Phase 0 talker) until step 4.

1. **Deploy polygram** with this release to the bot and restart it
   (migration 033 runs on that start).
2. **The talk service's environment** (section 4): add
   `POLYGRAM_TALK_LLM_SECRET_FILE`, remove `POLYGRAM_TALK_STUB_TASKS`, restart
   `polygram-talk` (it serves the new page). Tasks now reach the agent.
3. **Caddy** (section 5): the `/talk/llm/*` route with a 2 MB body cap and no
   `encode`.
4. **The agent** (section 2): run the apply with `--llm-secret-file`. It
   creates the secret file if missing, stores it as the ElevenLabs workspace
   secret `polygram_talk_llm`, and switches the agent to the custom LLM.
5. `node /usr/lib/node_modules/polygram/scripts/talk-llm-probe.js` on the VPS
   as `shumabit` (section 8), then a call from the phone (section 6).

## 1. BotFather: the Mini App

Done for `@shumobot`: short name `talk`, URL `https://chat.umi.store/talk/`.
For another bot: `/newapp` → pick the bot → title, description, a 640×360
photo → Web App URL `https://chat.umi.store/talk/` (with the trailing slash:
the page uses relative URLs) → short name (3–30 letters, digits, `_`). The
direct link is then `https://t.me/<bot>/<short name>`.

## 2. ElevenLabs agent

The key needs ElevenAgents write (to apply) and read (for conversation
tokens), and, for the pronunciation dictionary below, the pronunciation
dictionary permission (read and write; added in the ElevenLabs UI). Set a
usage cap on the account and keep auto top-up off.

```sh
# preview, sends nothing
polygram-talk-agent --dry-run
# create the client tools, the LLM secret and the agent; prints the ids
polygram-talk-agent --key-file /home/shumabit/.config/polygram/elevenlabs.key \
  --llm-secret-file /home/shumabit/.config/polygram/talk-llm.secret
# later changes to voice-call/agent.json or the tool files (the VPS agent)
polygram-talk-agent --key-file /home/shumabit/.config/polygram/elevenlabs.key \
  --llm-secret-file /home/shumabit/.config/polygram/talk-llm.secret \
  --agent-id agent_2501m8j0xgpbfnybz201zy9f9kys
```

Run it as `shumabit`: the secret file must be that user's, mode 0600, the
same file `POLYGRAM_TALK_LLM_SECRET_FILE` names. A missing file is created
with a fresh random secret. The service reads the file on every request, so
a new value is refused until ElevenLabs has it: rotate between calls. Copy
the old file aside, write the new value (still 0600), run the apply (it
updates the secret first), and if the apply fails put the old file back.

(From a checkout: `node scripts/talk-agent-apply.js …`.) ElevenLabs keeps
tools as workspace resources that an agent references by id, so the script
first creates the client tools `ask_agent` (`voice-call/ask-agent-tool.json`)
and `show_emotion` (`voice-call/show-emotion-tool.json`, the face on the
call screen) with `POST /v1/convai/tools`; on a re-run with `--agent-id` it
updates the agent's own tools of those names in place and creates a missing
one. Then it creates or updates the agent with `prompt.tool_ids` pointing at
them.

When `agent.json` talks to a custom LLM, the custom LLM's key is the
workspace secret `polygram_talk_llm` (`/v1/convai/secrets`): updated in place
when it exists, else created, with the value from `--llm-secret-file`; the
agent's `prompt.custom_llm.api_key` references it by id. ElevenLabs sends it
to the talk service as `Authorization: Bearer <secret>`.

The voice reads with the workspace pronunciation dictionary
`polygram_talk_pronunciation` (`/v1/pronunciation-dictionaries`), whose
rules are `voice-call/pronunciation.json` (`--pronunciation` names another
file): kept at its latest version when that holds those rules, else given
them as a new version, or created when there is none (an archived one is
not reused); the agent's `tts.pronunciation_dictionary_locators`
is set to that version alone, so a dictionary attached in the dashboard is
dropped: add its rules to the file instead. The
rules are alias rules that write Ivan's name and its case forms with a
stress mark (Иван → Ива́н, the combining acute U+0301 after the stressed
vowel): the voice said И́ван. An alias changes the text before the voice
reads it, so it works with every TTS model; the talker prompt and the
greeting write Ива́н too. Phoneme (IPA) rules are the other kind: in Russian
only the v4 models (`eleven_v4`, `eleven_v4_turbo`) and `eleven_v3` read
them, and the others skip them. If the phone test still says И́ван, replace
a rule with `{ "string_to_replace": "Иван", "type": "phoneme", "phoneme":
"ɪˈvan", "alphabet": "ipa" }` (v4 turbo only) and run the apply again.

The dictionary is optional. A key without the pronunciation dictionary
permission (ElevenLabs answers HTTP 401 or 403 there, as on the first live
apply) or `--no-pronunciation-dictionary` skips it with one warning:
everything else is applied and read back, and the voice reads the name
from the stress mark in the prompt and greeting alone. The agent's
dictionary list is left as it was. Give the key the permission and run
again to add the dictionary.

It then reads everything back and fails unless the agent references each
tool, each is the client tool of its name with `expects_response: false`,
the agent's custom LLM is `https://chat.umi.store/talk/llm/v1` with that
secret, and the turn settings are agent.json's (`turn_timeout` 30, soft
timeout off, no silence hang-up: otherwise the talker fills every silence),
and the agent reads with the dictionary's version, which holds the rules
as sent (by its rule count when ElevenLabs does not return the rules). It prints what ElevenLabs stored: check `auth: true`, `turn_timeout: 30`,
`record_voice: false`, `custom_llm_extra_body: true`, `llm: custom-llm`,
`custom_llm: https://chat.umi.store/talk/llm/v1`, `custom_llm_secret`,
`tts: eleven_v4_turbo / JBFqnCBsd6RMkjVDRZzb`,
`backup_llm: disabled`, `language: ru`, `language_presets: ["en"]`,
`built_in_tools` with `skip_turn`, `tools` (`ask_agent` and
`show_emotion`), `client_events` with `audio`, `interruption`,
`user_transcript`, `agent_response` and `client_tool_call` (the apply adds
missing ones and fails if ElevenLabs drops one: without `interruption`
barge-in is off and Ivan's speech during the talker's turn is dropped),
`pronunciation_dictionaries` with one `<id> <version>`. A warning that
ElevenLabs does not list the agent among the secret's users yet is not a
failure; check the agent's LLM in the dashboard. If ElevenLabs rejects a
field, it prints ElevenLabs' explanation; adjust the JSON and run again. If
the agent step fails after the tools were created, the message names their
ids: pass them on the next run as `--tool-id ask_agent=<id> --tool-id
show_emotion=<id>`.

Voice: George (`JBFqnCBsd6RMkjVDRZzb`) on `eleven_v4_turbo`, ElevenLabs'
model for live agents (about 150 ms to first speech; Russian is among its
languages); it replaced `eleven_flash_v2_5`. The read-back fails unless
ElevenLabs stored that model and voice. If ElevenLabs refuses v4 Turbo for
this agent, set `tts.model_id` back to `eleven_flash_v2_5` (and the test in
`tests/talk-agent.test.js` with it) and run the apply again.

Language rule: an agent whose primary language is English must use an
English-only TTS model (`eleven_turbo_v2` or `eleven_flash_v2`); with the
multilingual `eleven_flash_v2_5` ElevenLabs refuses it with HTTP 400
"English Agents must use turbo or flash v2". Russian needs a multilingual
model, so the agent's primary language is Russian (greeting "Привет, Ива́н,
слушаю.") and English is a language preset with its own greeting;
`language_detection` switches between them mid-call. Keep it that way when
editing `agent.json`.

## 3. polygram config

In `config.json`, under the bot (`bots.shumabit`, not the top-level `bot`):

```json
"voiceCallApp": {
  "appName": "talk",
  "tokenKeyFile": "/home/shumabit/.config/polygram/voice-call.key"
},
"externalJobs": { "enabled": true }
```

- `tokenKeyFile`: the start-token HMAC key. The daemon creates it (mode 0600)
  on the first `/talk`; its directory must exist. A symlinked or
  group/other-readable file is refused.
- `externalJobs.enabled` is already on for `shumabit`.

Then switch calls on where they should work (default off), per chat or per
topic; topics inherit the chat's value, and a topic can set its own. Only a
chat or topic switches calls on: `voiceCall` at bot level or in `defaults`
is ignored, since it would open every group and DM of the bot:

```json
"chats": { "<chat id>": { "voiceCall": true } }
```

**Who may call.** Whoever may write there, as for text: the person who
sends `/talk` gets a link for themself alone (another member's tap is
refused, "This link is for whoever sent /talk"). In a private chat that is
its own person. In a group or topic the caller must be a member: `/talk`
proves it, and the daemon asks Telegram again at most once a minute while
the call hands over tasks, so someone who left the group, or was muted
there, is refused their next task. An anonymous admin or a channel posting in the group is told to
use their own account. A group with `requireMention` takes a bare `/talk`
where calls are on (the command menu sends it so); `/talk@<bot>` always
works.

**What a call's tasks may do.** Exactly what a typed message from the
caller may do there: a task reaches the agent with the caller in the same
`<channel … user=… user_id=…>` header a typed message has (plus
`via="voice-call"`), so the per-user rules apply, and it gets a typed
message's mailbox grant. Before handing over an outward-facing, paid or
destructive request the talker reads it back and waits for a clear yes; the
task then carries `confirmed_by_voice="true"`. Design:
`docs/voice-call-roles-spec.md`.

The chat must run on the Claude CLI or Codex backend. A topic takes calls
only in a chat with `isolateTopics` (each topic its own session); there any
topic does, listed under `topics` or not, since the call comes from a
`/talk` sent in it (an unlisted topic's label is its thread id). In a forum
without `isolateTopics` the topics share one session, so `/talk` in a topic
is refused and says so. Restart the daemon to pick up the config. Migration 035
(`voice_calls.caller_name`) runs on that start.

`/talk` answers with a "📞 Start call" button valid 10 minutes, and says how
much call time is left there today. Where calls are off, `/talk` is ordinary
text for the agent, except in a forum where some topics take calls: there
it says calls are not enabled in this topic.

**Call time.** `voiceCallDailyMinutes` (topic, then chat, then bot, then
`defaults`; default 120) caps the minutes of calls in one chat or topic over
the last 24 hours, and `voiceCallApp.monthlyMinutes` (default 1600) all the
bot's calls in the UTC month; each is a whole number of minutes, 2 or more. With less than 2 minutes left `/talk` and the
call are refused and say which cap; a call gets at most what is left (an
hour at most) and ends then ("Call ended: the call time here is used up").
A call that never started counts nothing. The OpenAI project's spending
limit remains the hard stop.

**Silence end.** A forgotten call ends by itself after 10 minutes with no
words from you, no speech from the talker and no task pending, on both
engines: the page says "Call ended: 10 minutes of silence." and the chat
gets one line, "Call ended after 10 minutes of silence." Room noise
without words does not keep a call alive (only transcripts count); a task
the agent is still working on does (the 60-minute cap still applies).
`voiceCallSilenceEndS` (per chat, then bot, then `defaults`) sets the
seconds, 60–3600; 0 turns it off. A value that is set but not understood
refuses `/talk` and the call (`VOICE_CALL_NOT_CONFIGURED`).

## 4. The talk service (umi-vps-infra)

It must run as the daemon's user with the daemon's working directory (or the
same `POLYGRAM_IPC_DIR`), because it talks to the daemon over the daemon's
IPC socket and reads its secret file. It holds no Telegram token.

It listens on one address, `POLYGRAM_TALK_HOST`, and must be reachable only
from Caddy: its per-client rate limit trusts the last `X-Forwarded-For` hop,
which Caddy sets. On the VPS, Caddy runs in a Docker container, so the
service binds the Docker bridge gateway `172.18.0.1`, and a UFW rule admits
only the Caddy container's IP to that port: the pattern the Chatwoot bridge
(`172.18.0.1:3218`) and the agent-org webhook (`172.18.0.1:3219`) use. The
examples below take the next free port, 3220. A wildcard (`0.0.0.0`, `::`)
is refused at start.

| Environment | Value |
|---|---|
| `POLYGRAM_TALK_BOT` | `shumabit` (required) |
| `POLYGRAM_TALK_HOST` | `127.0.0.1` (default); on the VPS `172.18.0.1` |
| `POLYGRAM_TALK_PORT` | `8790` (default); on the VPS `3220` |
| `POLYGRAM_TALK_AGENT_ID` | the id from step 2 (required) |
| `POLYGRAM_TALK_ELEVENLABS_KEY_FILE` | `/home/shumabit/.config/polygram/elevenlabs.key` (required, absolute) |
| `POLYGRAM_TALK_LLM_SECRET_FILE` | `/home/shumabit/.config/polygram/talk-llm.secret` (absolute, the service user's, mode 0600); unset, the custom-LLM endpoint answers 503 |
| `POLYGRAM_TALK_CLIPROXY_CONFIG` | default `/etc/polygram/<bot>-claude-proxy.json` (`enabled`, loopback `base_url`, `client_key`; root:shumabit 0640 is fine) |
| `POLYGRAM_TALK_LLM_MODEL` | default `claude-haiku-5-5` |
| `POLYGRAM_TALK_STATE_DIR` | where transcript hand-overs the daemon could not take yet survive a restart; default systemd's `$STATE_DIRECTORY` (set by `StateDirectory=polygram-talk`), else none |
| `POLYGRAM_TALK_STUB_TASKS` | `1` only for tests (canned task results); unset, tasks go to the daemon |
| `POLYGRAM_TALK_PERSONA_DIR` | optional, absolute: the bot's persona for the call screen (section 7); unset, the page shows the orb |
| `POLYGRAM_IPC_DIR` | only if the daemon sets it |

A bad value stops the service at start with the reason (exit 2).

Unit sketch, next to `polygram-shumabit.service`:

```ini
[Unit]
Description=polygram-talk (live voice call page and API)
# The gateway address exists once Docker has set up its bridge network.
After=network-online.target docker.service polygram-shumabit.service

[Service]
User=shumabit
# The same WorkingDirectory as polygram-shumabit.service.
WorkingDirectory=/home/shumabit/.polygram
Environment=NODE_ENV=production
Environment=POLYGRAM_TALK_BOT=shumabit
Environment=POLYGRAM_TALK_HOST=172.18.0.1
Environment=POLYGRAM_TALK_PORT=3220
Environment=POLYGRAM_TALK_AGENT_ID=<agent id>
Environment=POLYGRAM_TALK_ELEVENLABS_KEY_FILE=/home/shumabit/.config/polygram/elevenlabs.key
Environment=POLYGRAM_TALK_LLM_SECRET_FILE=/home/shumabit/.config/polygram/talk-llm.secret
ExecStart=/usr/bin/env polygram-talk
Restart=on-failure
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true
# /var/lib/polygram-talk, writable under ProtectSystem=strict: transcript
# hand-overs pending while the daemon is down survive a restart.
StateDirectory=polygram-talk
StateDirectoryMode=0700

[Install]
WantedBy=multi-user.target
```

It is not `PartOf` the bot's unit: a bot deploy leaves a call running, and
the service follows the daemon's new IPC secret by itself. Restart it after
`npm i -g polygram` so it serves the new page, once the daemon is back up:
a call that ends while the daemon is away is handed over when it returns,
and with a state directory also after the talk service restarts in between
(`resuming hand-over` in the log). Without one, restart the daemon first and
the talk service after it, or such a call's transcript is lost. Health: `GET /healthz` → `ok`
(from the host: `curl http://172.18.0.1:3220/healthz`).
Logs (`journalctl -u polygram-talk`) carry codes, timings and a 6-character
call reference; never initData, tokens, keys or task text.

## 5. Caddy route

No new hostname: the existing `chat.umi.store` site (Chatwoot) gets a path
route in the `caddy_config` role, ahead of the Chatwoot proxy, to the
service on the Docker gateway:

```caddy
chat.umi.store {
	redir /talk /talk/ 308
	handle_path /talk/* {
		reverse_proxy 172.18.0.1:3220
	}
	handle {
		# the existing Chatwoot reverse_proxy
	}
}
```

- `handle_path` strips `/talk`; the service sees `/`, `/app.js`,
  `/api/call/start`.
- **Phase 1, the custom LLM.** ElevenLabs posts the whole conversation to
  `/talk/llm/v1/chat/completions` on every turn and reads the answer as a
  server-sent event stream. The 64 KB body cap would refuse a call a few
  minutes in, and gzip on `text/event-stream` buffers the stream. It gets its
  own route ahead of `handle_path /talk/*` (Caddy orders `handle` blocks by
  path specificity) and is left out of the site's `encode`:

  ```caddy
  chat.umi.store {
  	@compress not path /talk/llm/*
  	encode @compress gzip zstd
  	handle /talk/llm/* {
  		uri strip_prefix /talk
  		request_body {
  			max_size 2MB
  		}
  		reverse_proxy 172.18.0.1:3220
  	}
  	redir /talk /talk/ 308
  	handle_path /talk/* {
  		request_body {
  			max_size 64KB
  		}
  		reverse_proxy 172.18.0.1:3220
  	}
  	# … the existing Chatwoot handle
  }
  ```

  Caddy flushes `text/event-stream` responses as they arrive by itself. The
  service keeps idle connections for 125 s, longer than Caddy's upstream
  keep-alive, so a reused connection never meets a closed one.
- UFW: allow only the Caddy container's IP to `172.18.0.1:3220/tcp`, re-read
  on each `--tags caddy` run as for the agent-org webhook rule. Nothing else
  may reach the port: a client that can talk to the service directly can
  set its own `X-Forwarded-For`.
- Caddy replaces an untrusted client's `X-Forwarded-For` with the client's
  address. If another proxy ever sits in front of Caddy, configure it as a
  trusted proxy there, or every client shares that proxy's limit.
- The service sets its own CSP (`script-src 'self'`, `frame-ancestors
  https://web.telegram.org`), `nosniff` and `Referrer-Policy`; site-wide
  `header` directives must not add a second CSP or `X-Frame-Options` to
  `/talk/*` (Telegram Web shows Mini Apps in an iframe).
- WebRTC audio goes from the phone straight to ElevenLabs (or OpenAI, for a
  chat on GPT-Live, section 9), not through Caddy.

## 6. Phone test (spec verification 1)

On iOS and Android Telegram, in the enabled chat:

1. `/talk` → Start call → the Mini App opens; tap the orb; allow the
   microphone; the talker greets.
2. Talk in English, then Russian, then back; interrupt it mid-sentence, on
   the speaker.
3. Ask for something that needs the agent ("what are this week's orders?"):
   it says one preamble, the chip shows the task, then it stays quiet (stay
   silent yourself for over 30 s: at most one "still working on it", then
   silence; `journalctl` shows `quiet=still-working` / `quiet=skip`); when the
   agent has answered in the chat, at your next pause, it speaks a one- or
   two-sentence result and
   says the details are in the chat.
4. Say goodbye: it says goodbye and keeps listening (only you end a call);
   press End. Nothing is posted to the chat; type a follow-up that needs
   the call ("the second one, in detail"): the agent has the transcript.
5. Swipe down: the app must not close. On a phone (an experiment since
   2026-12-02), minimize the Mini App to the bar and read the chat, then
   lock the screen or leave the app: the call is not ended by the page;
   if the system suspends it, the talk service ends the call when the
   heartbeat stops (about two minutes) and the transcript reaches the
   session. The talk service log tells what kept working while hidden:
   `call visibility`, `call was hidden … pings= audio=` and, on GPT-Live,
   `openai input while hidden … chunks= voiced=`. On Telegram Desktop,
   switch windows or take a screenshot: the call goes on (it ends after
   five minutes hidden), and Open chat opens the call's chat beside it.
   Mute, Pause, Captions, End.
6. An old or already used link: "This link has expired. Send /talk in the
   chat again." A call that stood down to the orb before it talked (a
   WebView that wants a tap for the microphone) does not use the link up:
   the tap starts it.
7. With a persona (section 7): the sticker stands free in the middle, the
   avatar and name in the header; its glow turns blue and blue waves spread
   from its edge while you speak; it glows warm, sends warm waves and moves
   a little (breathes, bobs) while the talker speaks; it turns to "working"
   with a slow gold shimmer while a task runs, and laughs or looks shocked
   when the talker shows it.
8. The status line says Listening, Thinking… (after you finish, until the
   talker starts speaking) or Speaking, on both engines. While a task runs,
   the line under its chip says what Shumabit is doing ("Reading files ·
   12 s", "Searching the web", "Writing the answer"…).

The page says what went wrong: `expired`/`invalid` → send `/talk` again;
`unavailable` → the chat's config (section 3); "voice service is unavailable"
→ the ElevenLabs key, agent id or credit (`journalctl` shows
`ELEVENLABS_HTTP_<status>`); "Shumabit is restarting" → the daemon is down
or the IPC directory does not match (`cause=` in the log).

Talk-service log codes (`journalctl -u polygram-talk`): `llm refused
code=AUTH headers=… scheme=…` (ElevenLabs' header did not carry the secret:
the shape tells which header it used), `code=UPSTREAM_HTTP_<status>` /
`UPSTREAM_TIMEOUT` / `UPSTREAM_REFUSAL` (CLIProxy; the caller heard the
fallback sentence), `code=CLIPROXY_DISABLED` / `CLIPROXY_NOT_LOOPBACK`
(its config file), `first_ms=` (first token), `turn=` / `again=` (the
caller's turn number, and how many requests in a row ElevenLabs sent for
the same turn: each `again` is a whole new generation the caller waits
through), `call end … trigger=` (what
ended it on the page: `end-button`, `pagehide`, `hidden` on a phone,
`hidden-timeout` on Desktop, `disconnected`, `gone`, a failed start),
`call handed over` /
`hand-over retry` / `hand-over failed` (the transcript).

## 7. Persona (optional)

The call screen can show the bot's character in a round portal instead of
the orb. The artwork stays with the bot: build a persona directory from its
stickers and point the service at it.

```sh
# as the bot's user; needs only Node (the PNG codec is built in)
polygram-talk-persona --name Shumabit \
  --avatar /home/shumabit/shumabit-claude/avatar-512.png \
  --stickers /home/shumabit/shumabit-claude/stickers \
  --out /home/shumabit/.config/polygram/talk-persona
```

- It reads `happy.png`, `laughing.png`, `shocked.png` and `working.png` from
  `--stickers` (any of them can be given on its own, e.g. `--working
  …/working-coffee.png`; `neutral.png` is optional and falls back to happy),
  trims each to its figure (the transparent margin round it cut, 2% kept
  for the outline) and scales it to fit 640 px on its longer side
  (`--height`; about 0.5–0.75 MB each), makes
  the avatar its centred 96 px square (`--avatar-size`; shown at 32 CSS
  px, 96 device px on 3x screens), keeps transparency, writes PNGs and
  `persona.json`, and checks the result as the service will. Inputs must be
  8-bit, non-interlaced PNGs.
- Then set `POLYGRAM_TALK_PERSONA_DIR=/home/shumabit/.config/polygram/talk-persona`
  on the `polygram-talk` unit and restart it; the start line ends with
  `persona=Shumabit`. A bad directory stops the service with the reason.
- After rebuilding, restart the service: image URLs carry a content hash, so
  phones fetch the new images and keep cached ones only while they match.
- Without the variable the page shows the orb.

## 8. Latency probe (spec verification 4)

On the VPS, as `shumabit` (it reads the CLIProxy client config):

```sh
node /usr/lib/node_modules/polygram/scripts/talk-llm-probe.js --runs 3
```

It runs the talk server inside the probe with a stand-in daemon and
ElevenLabs (nothing reaches the daemon, Telegram or ElevenLabs) and sends
Russian and English plain and tool turns through the real custom-LLM
pass-through to CLIProxy, printing the first-token time per run, the p50 per
case, and what came back. Target: p50 ≤ 1.2 s for plain turns. Each run is
one request on the shared subscription.

## 9. OpenAI GPT-Live engine (optional, per chat)

Spec: `docs/voice-call-openai-engine-spec.md`. A chat can talk to OpenAI's
GPT-Live-1.1 instead of the ElevenLabs agent: one speech-to-speech model
that hears and speaks audio directly. Same `/talk`, page, tasks, transcript
and private-chat limit; ElevenLabs stays the default.

How it runs: the page sends its WebRTC offer to the talk service
(`/api/call/connect`), which creates the Live session with the key and
returns only the answer; audio then flows between the phone and OpenAI. The
service attaches its own WebSocket to the session (the sideband) for
everything else: the model delegates a request to its backend
(`gpt-6-luna`), whose one tool `ask_agent` hands the task to the chat's
agent as today; the result is spoken at a pause; the transcript goes to the
session at the end. The page's data channel is locked by the session (no
events either way). A call end closes the session; a talk-service restart
closes the sessions it left open (`<state dir>/openai-sessions/`).

1. **Key.** An OpenAI project key with GPT-Live and Responses access, with a
   spending limit on the project. For now the speech-to-text key:
   `/home/shumabit/.config/polygram/openai-stt.key`. It must be owned by
   `shumabit`, mode 0600 (`chmod 600`), not a symlink.
2. **Probe** (paid, about a minute of session): as `shumabit`,

   ```sh
   node /usr/lib/node_modules/polygram/scripts/talk-openai-probe.js \
     --key-file /home/shumabit/.config/polygram/openai-stt.key \
     --elevenlabs-key-file /home/shumabit/.config/polygram/elevenlabs.key \
     --out /tmp/gpt-live-probe
   ```

   It opens a real session over the Live WebSocket with the engine's own
   configuration and sideband code and stub tasks (nothing reaches the
   daemon or a chat), speaks a request to check today's orders into it, and
   prints PASS/FAIL for: started, sideband attached, delegated, `ask_agent`
   called, task id returned, result appended and acknowledged, result
   spoken, closed with usage. The prompt is always audio: GPT-Live answers
   a typed instruction but does not delegate from one. ElevenLabs reads
   `--text "…"` (or a default Russian sentence) with a key that may use
   text-to-speech; `--audio <file>` streams a recording instead and needs no
   ElevenLabs key. Both need ffmpeg. `/tmp/gpt-live-probe/reply.wav` is the
   spoken reply.

   `--webrtc-check` (about 15 s billed) instead sends the talk service's
   own WebRTC create with a synthetic audio-only offer and closes the
   session at once: it shows whether Live takes the engine's exact session
   and an offer without a data channel. It sends what calls send,
   `wake_policy` alone; add `--standby` to check `idle_timeout_s` 60 too
   (standby exists only on WebRTC and SIP sessions, so the WebSocket probe
   cannot test it). A result appended in standby is not spoken: a paused
   session drops it (Ivan's call on 0.70.2), so calls do not pause by
   default.
3. **The talk service.** Add to the unit and restart `polygram-talk`; the
   start line then says `openai=on`:

   ```ini
   Environment=POLYGRAM_TALK_OPENAI_KEY_FILE=/home/shumabit/.config/polygram/openai-stt.key
   ```

   The service needs its state directory (`StateDirectory=polygram-talk`,
   set on the VPS, or `POLYGRAM_TALK_STATE_DIR`): a stop gives each open
   session 2 s to close and one hangup, and what is left is closed at the
   next start from `openai-sessions/` there; without it the start log warns.
   `POLYGRAM_TALK_OPENAI_BACKEND_MODEL` overrides `gpt-6-luna`. Without the
   key file a GPT-Live chat's call is refused ("The voice service is
   unavailable") and its link stays usable. The service needs outbound
   HTTPS and WebSocket to `api.openai.com`; Caddy is unchanged (the offer is
   a few KB, under the 64 KB cap).
4. **polygram config**, in the chat (or the bot, or `defaults`), then
   restart the daemon:

   ```json
   "chats": { "<Ivan's chat id>": {
     "voiceCall": true,
     "voiceCallEngine": "openai",
     "voiceCallOpenAI": { "voice": "marin" }
   } }
   ```

   `voice`: a GPT-Live voice (default `marin`). Leave `idleTimeoutS` unset:
   the session then waits for the caller's first words and stays active
   until the call ends, so every result is spoken. `5`–`60` opts into
   pauses after that many seconds without speech (the standby rate); a
   result that finishes during a pause then waits for the caller's next
   words, and the page says "Result ready — say something". `0` sends no
   wake policy and is not recommended: a call on 0.63.1 without one
   connected over WebRTC but GPT-Live never heard the caller. A value that
   is set but not understood refuses `/talk` and the call
   (`VOICE_CALL_NOT_CONFIGURED`).
5. **Phone test.** `/talk`, Start call. Check Russian, an
   interruption, and a task: the result should be spoken once you are
   quiet. In `journalctl -u polygram-talk`: `call start … engine=openai`,
   `openai connect … data_channel=0` (an offer without a data channel was
   accepted; `connect failed … code=OPENAI_REJECTED … data_channel=0`
   followed by `data_channel=1` means Live wanted one), `openai task …
   queued`, `openai result sent … waited_ms=<how long it waited for a pause>`/`delivered`
   (a result that waits long while you are quiet means room noise reads as
   speech), and at the end
   `openai session end … reason=close_requested s=<billed seconds>`.

Cost: $0.05 a minute active for the whole call (the 10-minute silence end
bounds a forgotten one; $0.02 a minute only in an opt-in pause), billed per
second to the OpenAI project (creating a session bills 15 s up front, credited), plus a
few backend tokens per task. Rollback: remove `voiceCallEngine` (or set it
to `elevenlabs`) and restart the daemon. Keep the key file and
`POLYGRAM_TALK_OPENAI_KEY_FILE` until `/var/lib/polygram-talk/openai-sessions/`
is empty: a session that would not close is retried for about a minute, and
one still listed there is closed at the next start, which needs the key.

## Limits

- The talk service keeps its calls in memory; restarting it ends them (open
  calls are handed over with what they had), and the page reports the call as
  gone.
- A task's spoken result is what the agent's turn said in the chat; a reply
  it sends later from background work is not read out.
- A call's tasks have the rights of the caller's typed message, no more:
  no tool-level gate covers them, as none covers typed messages (the
  sessions run in bypass); an outward-facing, paid or destructive request is
  read back in the call and handed over only after a clear yes.
- The service holds at most 8 live calls; a ninth is refused ("Too many
  calls are going on right now") rather than ending someone else's.
- `/automation pause` holds a role's call tasks like any job (a typed
  message still gets through).

## Rollback

Stop `polygram-talk` and remove the Caddy route; set `voiceCall` off (or
remove it). Back to the Phase 0 talker: run the apply with the Phase 0
`agent.json` (built-in `claude-haiku-4-5`). Migrations 032, 033 and 035 only
add a table and columns; an older polygram runs on the newer schema. A
release from before group calls refuses groups and topics itself, refuses
the new start tokens as invalid (send `/talk` again) and ignores
`voiceCallDailyMinutes` and `monthlyMinutes`.

## 10. Calls in groups, topics and the people's DMs (shumabit)

Ivan's rollout (2026-12-01): every chat below, on the `shumabit` bot, whose
Mini App is already registered. After the release with group calls:

1. **Re-apply the ElevenLabs agent** (its texts no longer name Ivan, and
   `ask_agent` gained `confirmed_by_voice`), as `shumabit` from the deployed
   package, with the section 2 command for the VPS agent:

   ```sh
   polygram-talk-agent --key-file /home/shumabit/.config/polygram/elevenlabs.key \
     --llm-secret-file /home/shumabit/.config/polygram/talk-llm.secret \
     --agent-id agent_2501m8j0xgpbfnybz201zy9f9kys
   ```

   It reads everything back and fails if `ask_agent` lost
   `confirmed_by_voice` or changed its type.
2. **Config** under `bots.shumabit` and `chats` in
   `/home/shumabit/polygram/config.json` (back it up first), merging into
   what each chat already has:

   ```json
   "bots": { "shumabit": {
     "voiceCallEngine": "openai",
     "voiceCallApp": { "appName": "talk", "tokenKeyFile": "<unchanged>", "monthlyMinutes": 1600 }
   } },
   "chats": {
     "-1002400136088": { "voiceCall": true },
     "-1004462674958": { "voiceCall": true },
     "-1003369922517": { "voiceCall": true },
     "45270985":   { "voiceCall": true },
     "438846100":  { "voiceCall": true },
     "451328391":  { "voiceCall": true },
     "8616081456": { "voiceCall": true },
     "8744283195": { "voiceCall": true }
   }
   ```

   - UMI Group (`-1002400136088`), UMI markebot (`-1004462674958`, cmo in
     its General and its role topics) and Shumabit@UMI (`-1003369922517`)
     at chat level: every topic of theirs inherits it, listed or not (all
     three isolate topics; Shumabit@UMI lists none, and each of its topics
     still gets its own session).
   - The people's DMs (sasha, nastya, dina, linh, mai): the caller is the
     DM's own person, and a call task is their own turn (it may ask a role
     they reach, as their typed message may).
   - Ivan's DM (`68861949`) already has `voiceCall` and `voiceCallEngine:
     "openai"`.
   - The management roles (ops, production, costs, prices, catalog,
     finance, accountant) live in UMI production planning
     `-1004292131077`, which this list does not include; add
     `"-1004292131077": { "voiceCall": true }` for them.
   - `voiceCallEngine: "openai"` at bot level makes GPT-Live (no pause)
     every chat's engine; a chat can set `"elevenlabs"` for itself.
   - `voiceCallDailyMinutes` stays at its default, 120 per chat or topic;
     set it on a chat or topic to change it. `monthlyMinutes` 1600 is the
     default too and is written out only to be visible.
   - `voiceCall` is read from a chat or topic only; set at bot level or in
     `defaults` it turns calls on nowhere.
3. Restart the daemon (`polygram-shumabit`) and `polygram-talk` together
   (the talk service reads the new places and the capacity rule).
4. **Check** with one call in a role topic: the talker names the role and
   the caller, a task reaches the role session with the caller's
   `user_id` and `via="voice-call"`, the answer in the topic addresses the
   caller by name, nothing else is posted, and a request to message a
   customer is read back before it goes. On GPT-Live, say yes to such a
   read-back and check `journalctl -u polygram-talk` shows the task with
   `confirmed=1`; `confirmed=0` after a clear yes means GPT-Live's backend
   does not see the read-back, and the agent will ask again in the chat.


## 11. Shumabit in Google Meet (Recall.ai)

Design: `docs/meet-bot-spec.md`. The talk service sends a Recall.ai bot
("Shumabit (AI)", signed out, admitted by the host) into a Meet; the bot's
camera and microphone are the page `/talk/meet/bot/`, which runs the call
engine's GPT-Live session with the meeting as its microphone and a voice
gate the service controls. The existing `handle_path /talk/*` route already
covers `/talk/meet/…` and `/talk/api/meet/…`: no Caddy change.

1. **Recall** (dashboard, region `ap-northeast-1`):
   - the API key at `/home/shumabit/.config/polygram/recall.key` (0600; in
     place since 2026-12-02);
   - Developers → API keys → **create the workspace verification secret**
     (`whsec_…`) and save it as
     `/home/shumabit/.config/polygram/recall-webhook.secret` (0600). Without
     it the service refuses Recall's events (no speaker names, no Meet chat).
2. **Google** (option c, the signed-out bot): no SSO and no new Workspace.
   In admin.google.com → Apps → Google Workspace → Google Meet → Meet
   safety settings: **Chat** on; **Access**: users without a Google account
   may ask to join meetings organized by UMI users.
3. **Calendar auto-join** (optional): in a Google Cloud project of the
   umi.store organization, enable the Google Calendar API, set the OAuth
   consent screen to **Internal** and create a **Desktop** OAuth client;
   download its JSON. On a computer with a browser:
   `node scripts/meet-calendar-auth.js --client-file client.json --out google-calendar.json`,
   sign in as `shumabit@umi.store`, allow read-only calendar access, then
   copy the file to `/home/shumabit/.config/polygram/google-calendar.json`
   (0600).
   The first deploy skips this step: the next one reads the calendar with
   the Google access Shumabit already has (`docs/meet-bot-spec.md`, "Next:
   `/meet` without a link, and calendar auto-join").
4. **polygram-talk** environment (the systemd unit):

   ```ini
   Environment=POLYGRAM_TALK_MEET_RECALL_KEY_FILE=/home/shumabit/.config/polygram/recall.key
   Environment=POLYGRAM_TALK_MEET_RECALL_REGION=ap-northeast-1
   Environment=POLYGRAM_TALK_MEET_WEBHOOK_SECRET_FILE=/home/shumabit/.config/polygram/recall-webhook.secret
   Environment=POLYGRAM_TALK_MEET_PUBLIC_BASE=https://chat.umi.store/talk
   # optional
   Environment=POLYGRAM_TALK_MEET_CALENDAR_FILE=/home/shumabit/.config/polygram/google-calendar.json
   ```

   It also needs `POLYGRAM_TALK_OPENAI_KEY_FILE` and a state directory, as
   for GPT-Live calls. The service logs `meet=on calendar=on` at start.
5. **polygram config** (`config.bots.shumabit`):

   ```json
   "meetBot": {
     "starters": [
       { "telegramId": 68861949, "email": "<Ivan's umi.store address>" },
       { "telegramId": 451328391, "email": "<Dina's umi.store address>" }
     ],
     "calendarHome": { "chatId": 68861949 },
     "createAs": { "keyFile": "/run/shumabit-secrets/shumabit-gog-key.json", "user": "shumabit@umi.store" }
   }
   ```

   `createAs` lets `/meet` alone create a meeting as `shumabit@umi.store`:
   the key of the service account with domain-wide delegation (its client
   needs `https://www.googleapis.com/auth/meetings.space.created`, and its
   project the Google Meet REST API), as the daemon user's own 0600 regular
   file, not a link. Without it, `/meet` alone asks for a link.

   and `"meet": true` on the places a meeting may be started from (Ivan's
   and Dina's DMs first). `meet` is read from a chat or topic only, like
   `voiceCall`. The voice is the place's `voiceCallOpenAI` (cinder on
   shumabit). Minutes count toward the call caps.
6. **shumabit-claude rules first**: a header with `via="meet"` is a request
   heard in a Google Meet that the header's user started; its reply reaches
   everyone in the meeting; `confirmed_by_voice="true"` means the starter
   said yes to the bot's read-back in the meeting and counts as their typed
   confirmation, and without it an outward-facing, paid or destructive step
   waits for the starter.
7. **Check**: `/meet https://meet.google.com/xxx-yyyy-zzz` in Ivan's DM; admit
   "Shumabit (AI)"; the pinned disclosure and "Mode: chat" appear; "Шумабит,
   сколько …?" gets a spoken answer within about two seconds; talking among
   yourselves gets none; "Шумабит, давай с нами говори" switches to talk;
   "Шумабит, выйди" makes it leave, and a line plus the meeting's notes
   arrive in the DM.

Rollback: `meet` off, or unset `POLYGRAM_TALK_MEET_RECALL_KEY_FILE` and
restart `polygram-talk`.
