# Live voice call, Phase 0: setup

How to switch on the Phase 0 voice call (spec: `docs/voice-call-miniapp-spec.md`,
issue #170) for one bot. Phase 0 proves the phone experience: the talker runs
on ElevenLabs' built-in LLM, and `ask_agent` tasks get a canned result from a
stub after ~4 s. Nothing reaches the real agent or the chat yet.

Pieces:

| Piece | Where |
|---|---|
| `/talk`, start tokens, IPC `call_validate`, `voice_calls` rows | the polygram daemon (`lib/voice-call/`) |
| page + API (`/api/call/start`, `/api/call/end`, stub `/api/task*`) | `polygram-talk` (`scripts/polygram-talk.js`, `lib/talk/`, `voice-call/web/`) |
| the talker | ElevenLabs agent from `voice-call/agent.json` |

## 1. BotFather: the Mini App

Done for `@shumobot`: short name `talk`, URL `https://chat.umi.store/talk/`.
For another bot: `/newapp` → pick the bot → title, description, a 640×360
photo → Web App URL `https://chat.umi.store/talk/` (with the trailing slash:
the page uses relative URLs) → short name (3–30 letters, digits, `_`). The
direct link is then `https://t.me/<bot>/<short name>`.

## 2. ElevenLabs agent

The key needs ElevenAgents write (to apply) and read (for conversation
tokens). Set a usage cap on the account and keep auto top-up off.

```sh
# preview, sends nothing
polygram-talk-agent --dry-run
# create the client tools and the agent; prints the ids
polygram-talk-agent --key-file /home/shumabit/.config/polygram/elevenlabs.key
# later changes to voice-call/agent.json or the tool files
polygram-talk-agent --key-file /home/shumabit/.config/polygram/elevenlabs.key --agent-id <id>
```

(From a checkout: `node scripts/talk-agent-apply.js …`.) ElevenLabs keeps
tools as workspace resources that an agent references by id, so the script
first creates the client tools `ask_agent` (`voice-call/ask-agent-tool.json`)
and `show_emotion` (`voice-call/show-emotion-tool.json`, the face on the
call screen) with `POST /v1/convai/tools`; on a re-run with `--agent-id` it
updates the agent's own tools of those names in place and creates a missing
one. Then it creates or updates the agent with `prompt.tool_ids` pointing at
them.

It then reads everything back and fails unless the agent references each
tool and each is the client tool of its name with `expects_response:
false`. It prints what ElevenLabs stored: check `auth: true`,
`record_voice: false`, `custom_llm_extra_body: true`, `llm:
claude-haiku-4-5`, `language: ru`, `language_presets: ["en"]`, `tools`
(`ask_agent` and `show_emotion`), `client_events` with `client_tool_call`.
If ElevenLabs rejects a field, it prints ElevenLabs' explanation; adjust the
JSON and run again. If the agent step fails after the tools were created,
the message names their ids: pass them on the next run as `--tool-id
ask_agent=<id> --tool-id show_emotion=<id>`.

Language rule: an agent whose primary language is English must use an
English-only TTS model (`eleven_turbo_v2` or `eleven_flash_v2`); with the
multilingual `eleven_flash_v2_5` ElevenLabs refuses it with HTTP 400
"English Agents must use turbo or flash v2". Russian needs the multilingual
model, so the agent's primary language is Russian (greeting "Привет, Иван,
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
"operatorUserId": 123456789,
"externalJobs": { "enabled": true }
```

- `tokenKeyFile`: the start-token HMAC key. The daemon creates it (mode 0600)
  on the first `/talk`; its directory must exist. A symlinked or
  group/other-readable file is refused.
- The operator is `operatorUserId`, else a private `adminChatId`.
- `externalJobs.enabled` is already on for `shumabit`.

Then switch the call on where it should work, per chat or per topic (topic
wins; default off):

```json
"chats": { "<chat id>": { "voiceCall": true } }
"chats": { "<forum id>": { "isolateTopics": true, "topics": { "<topic id>": { "name": "…", "voiceCall": true } } } }
```

The chat must run on the Claude CLI or Codex backend; a forum topic must be
configured and isolated. Restart the daemon to pick up the config.
Migration 032 (`voice_calls`) runs on that start.

`/talk` in that chat or topic (in a `requireMention` group: `/talk@shumobot`)
answers the operator with a "📞 Start call" button valid 10 minutes; anyone
else gets "Voice calls are only for the bot operator". Where `voiceCall` is
off, `/talk` is ordinary text for the agent.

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
| `POLYGRAM_TALK_STUB_TASKS` | `1` in Phase 0 (canned task results); unset, the task endpoints answer 501 |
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
Environment=POLYGRAM_TALK_STUB_TASKS=1
ExecStart=/usr/bin/env polygram-talk
Restart=on-failure
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

It is not `PartOf` the bot's unit: a bot deploy leaves a call running, and
the service follows the daemon's new IPC secret by itself. Restart it after
`npm i -g polygram` so it serves the new page. Health: `GET /healthz` → `ok`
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
  `/api/call/start`. Phase 1 adds `/talk/llm/v1/*` through the same route.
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
- WebRTC audio goes from the phone straight to ElevenLabs, not through Caddy.

## 6. Phone test (spec verification 1)

On iOS and Android Telegram, in the enabled chat:

1. `/talk` → Start call → the Mini App opens; tap the orb; allow the
   microphone; the talker greets.
2. Talk in English, then Russian, then back; interrupt it mid-sentence, on
   the speaker.
3. Ask for something that needs the agent ("what are this week's orders?"):
   it says a preamble, the chip shows the task, and about 4 s later, at your
   next pause, it speaks the stub result.
4. Swipe down: the app must not close. Lock the screen or leave the app: the
   call ends. Mute, Captions, End.
5. An old link (over 10 minutes): "This link has expired. Send /talk in the
   chat again."
6. With a persona (section 7): the portrait sits in the ring with the avatar
   and name in the header; blue ripples leave the ring while you speak, the
   ring glows warm and the portrait breathes while the talker speaks; the
   face turns to "working" with an arc round the ring while a task runs, and
   laughs or looks shocked when the talker shows it.

The page says what went wrong: `expired`/`invalid` → send `/talk` again;
`unavailable` → the chat's config (section 3); "voice service is unavailable"
→ the ElevenLabs key, agent id or credit (`journalctl` shows
`ELEVENLABS_HTTP_<status>`); "Shumabit is restarting" → the daemon is down
or the IPC directory does not match (`cause=` in the log).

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
  scales them to 768 px tall (`--height`; about 0.4–0.55 MB each), makes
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

## Phase 0 limits

- Task results are canned; nothing reaches the agent or the chat, and no
  transcript is posted.
- No `call_end` in the daemon: a `voice_calls` row ends only when the same
  user starts a newer call.
- The talk service keeps its calls in memory; restarting it ends their task
  tracking (the page reports the task as lost).
- Not tested on real phones yet; that is this phase's purpose.

## Rollback

Stop `polygram-talk` and remove the Caddy route; set `voiceCall` off (or
remove it). Migration 032 only adds a table; an older polygram runs on the
newer schema.
