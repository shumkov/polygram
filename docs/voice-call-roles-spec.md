# Voice calls in role topics — spec

Status: reviewed 2026-11-30 by three independent passes (security and
parity, feasibility against the code, simplicity); their must-fixes are
folded in. Ivan decided the open points on 2026-12-01 ("Decisions" below;
they win over any text further down that says otherwise). Issue #173,
milestone 0.63.0 ("roles").

## Decisions (Ivan, 2026-12-01)

1. **Full parity, with a spoken read-back.** What a caller may do by typing,
   they may do by voice. Before the talker hands over a request that is
   outward-facing (a message to a customer or partner, publishing), paid or
   destructive, it repeats the request back in one short sentence and asks
   to confirm ("Отправляю Насте: … — верно?"). Only after a clear yes does it
   call `ask_agent`, with `confirmed_by_voice: true`; the task's header then
   carries `confirmed_by_voice="true"`, and the agent treats it like the same
   request typed by the caller. An unclear answer or none: ask again or drop
   it, never act on a guess. Both engines. This replaces the reviewed
   draft's "a yes said in a call is never a confirmation" and its typed
   confirmation for big steps.
2. **OpenAI is fine.** The topic's last 30 messages and the call audio may
   go to OpenAI (GPT-Live).
3. **Caps:** `voiceCallDailyMinutes` 120 per place (topic or chat),
   `voiceCallApp.monthlyMinutes` 1600 per bot.
4. **Everywhere on shumabit** (rollout by Ivan after merge): UMI Group
   `-1002400136088` (all its topics), UMI markebot `-1004462674958` (its
   topics), Shumabit@UMI `-1003369922517`, and the people's DMs (45270985,
   438846100, 451328391, 8616081456, 8744283195; Ivan's 68861949 is on).
   Chat-level `voiceCall: true` (topics inherit) and `voiceCallEngine:
   "openai"` at bot level; the exact config is in
   `docs/voice-call-setup.md`. In a person's DM the caller is that person,
   and a call task is their own turn (section 3). Note: the management
   roles (ops, production, costs, prices, catalog, finance, accountant)
   live in UMI production planning `-1004292131077`, which the list does
   not name; UMI Group's topics are team topics, not roles. Shumabit@UMI
   lists no topics: chat-level `voiceCall` still covers every topic of a
   chat that isolates topics, listed or not (Ivan, 2026-12-01; section 1). Builds on the live call
(`docs/voice-call-miniapp-spec.md`, phase 1) and the GPT-Live engine
(`docs/voice-call-openai-engine-spec.md`). Speaker separation (labels
only, no per-speaker identity or rights) has its own spec
(`docs/voice-call-speakers-spec.md`).

## Problem

Ivan asked on 2026-11-30 to enable live calls in the agent-org role topics of
the VPS bot `shumabit`: a person sends `/talk` in a role's topic (cmo,
instagram, ads, ops, …) and talks to that role. Today `resolvePlace` refuses
every group and topic (`VOICE_CALL_PRIVATE_ONLY`), `/talk` and
`call_validate` admit only the operator, and the talker texts are written for
Ivan alone ("Shumabit, Ivan's personal assistant", "Привет, Ива́н, слушаю").

The role topics (VPS config, read 2026-11-30): 13 roles, each its own
isolated Claude CLI session. Management forum `-1004292131077`: production
(General), ops 732, costs 2, prices 142, catalog 148, finance 1041,
accountant 1254. Marketing forum `-1004462674958`: cmo (General), direct 2,
research 97, ads 406, instagram 1306, photoroom 576. Agent
`shumabit-builder` (photoroom: `shumabit-photoroom`) in
`bypassPermissions`. A role knows itself from `mailbox.roles.<name>.about`
and its role skill.

## Decision: the rights of a typed message

Ivan, 2026-11-30: a call is the same session as the topic it is started
from, so its tasks have the tools and rights of a typed message from the same
person in that topic, no more and no less.

**Why the "tool gate first" plan is dropped.** The PR #175 review kept calls
in private chats because no tool-level gate covers a call's tasks, and
planned a PreToolUse hook (`onFailure: "block"`, approval cards, a deny-only
Codex hook) before roles. That compared a call with an ideal, not with the
topic it lives in. A typed message in a role topic has no tool gate either:
the session runs in `bypassPermissions`, and what limits any turn is the
agent's deny rules (`disallowedTools`, which cover every turn of the session,
a call's included), the role prompt, and shumabit-claude's per-user rules,
which read the sender's Telegram id from the
`<channel source="telegram" … user_id="…">` header polygram writes into
every prompt. The taint in `lib/mailbox` is about cross-session messages to
people's assistants; the PreToolUse taint gate ("option C",
`docs/UNIVERSAL_MAILBOX_SPEC.md` §8) exists only as a spec. A call gated
harder than the caller's typed message protects nothing the caller could not
type, and costs a tap per step.

What a call changes is how a request reaches the agent: relayed speech, not
typed text. That is handled by naming the caller exactly as a typed message
names its sender (the per-user rules then apply unchanged), marking the
request `via="voice-call"`, and the spoken read-back of decision 1 for
outward-facing, paid or destructive requests, so the caller hears exactly
what will be done before it is handed over.

## Scope

- Calls in groups and forum topics where `voiceCall` is on, on the Claude CLI
  or Codex, with today's requirements (external jobs on, a topic of a chat
  that isolates topics, or a forum's General).
- The caller is whoever sent `/talk`, bound into the start token, re-checked
  as a member, and named in each task the way a typed message names its
  sender; a call task gets a typed message's mailbox grant.
- The talker speaks for the place: role, topic, recent messages.
- Daily minute caps per place and a monthly total per bot.
- GPT-Live for role calls: waits for the first words, then no pause (a
  pause lost a result on 0.70.2).
- Private chats: dropping the operator check lets anyone call in their own
  private chat where `voiceCall` resolves true (decision 4 turns it on in
  the people's DMs; keep it off at bot and `defaults` level, or every
  private chat of the bot gets calls).
- Out of scope: a tool gate, merged calls, speaker separation (one rule
  below), the items under "Later".

## Design

### 1. Where a call may be opened

`resolvePlace` drops the private-only refusal; everything else stays:
`voiceCall` is true for the topic or the chat (read from those two only,
never from the bot or `defaults`, since a bot-wide switch would now open
every group and DM; `lib/voice-call/flags.js`), external jobs are
on, the backend is the Claude CLI or Codex, and the target resolver accepts
the place (a forum's General as `general: true`; a topic in a chat with
`isolateTopics`, listed under `topics` or not, since the call comes from a
`/talk` sent in it and typed messages there already get a per-topic
session). Only a voice call's jobs may name an unlisted topic (their
request ids, on implicit routes no IPC client can submit to); other jobs
keep the explicit-topic rule. A topic in a forum without `isolateTopics` is
refused: its topics share one session. `VOICE_CALL_PRIVATE_ONLY` goes away.

`/talk`:

- matches `/talk` and `/talk@<bot username>`; in a `requireMention` group a
  bare `/talk` passes `shouldHandle` where calls are on in that place (the
  command menu sends it bare when the group has one bot);
- runs on fresh messages only, never on a redelivery or boot replay;
- refuses a message with `sender_chat` (an anonymous admin, or a channel
  posting into the group) before the bot check, with "Calls need your own
  account: send /talk without staying anonymous"; ignores bots;
- in a forum where calls are on in some topics, answers "Voice calls are not
  enabled in this topic" in the others instead of passing `/talk` to the
  role as text (the command menu is per chat, so members see `/talk` in
  every topic).

### 2. Who may call, and the start token

Anyone who may write in the place may call there, the rule for text: polygram
handles every member's message in a configured chat, and only members can
post. There is no caller list; the caps (section 6) bound cost.

- **Start token v2** binds the requester: `version 2 · chatId int64 ·
  threadId uint32 · userId int64 · expiry uint32 · HMAC-SHA256` (57 bytes,
  76 base64url characters). `/talk` mints it for `msg.from.id`. A v1 token
  is refused (links live 10 minutes).
- **`call_validate`**, before it writes the call row (so another member's tap
  cannot use up the link): initData `user.id` must equal the token's
  `userId` (`VOICE_CALL_WRONG_USER`); in a private chat the user must be the
  chat; in a group or topic the user must still be a member. The operator
  checks go.
- **Membership.** A typed message stops when a member is removed; a call must
  too. The voice-call service asks `getChatMember` at `call_validate` and
  again at each `call_submit`, with an answer at most one minute old;
  `left`, `kicked` and a muted member (`restricted` without
  `can_send_messages`) refuse (`VOICE_CALL_NOT_MEMBER`), as Telegram stops
  their typing; a failed lookup is not retried for a minute. When Telegram does
  not answer, an answer up to 10 minutes old counts; with none the call or
  task is refused.
- **Page texts.** The page shows fixed texts per refusal (it never shows the
  daemon's message): add `wrong-user` ("This link is for whoever sent
  /talk. Send /talk to get your own."), `not-member`, `limit` (section 6)
  and `busy` (below).
- **The link message** says where answers go: "Voice call with <place> for
  <name>. The link works for 10 minutes, only for <name>. Answers are posted
  in this topic, and the role keeps a transcript of the call. Call time left
  here today: <n> min."
- **One live call per person** stays: a person's new call ends their
  previous one wherever it is (`superseded`). Different people may call one
  place at once; each call is separate and their tasks queue in the one
  session. No merged calls.
- **Capacity.** The talk service holds at most 8 live calls and today evicts
  the oldest for a ninth: someone else's call would drop. It refuses the new
  call instead (503 `full`, "Too many calls are going on right now"),
  before `call_validate`, so the link stays usable; starts still on their
  way count toward the 8, so two at once cannot both take the last place.

### 3. The caller in the task

A typed message reaches the agent with this header (`lib/prompt.js`
`buildChannelAttrs`), its text wrapped as untrusted input:

```
<channel source="telegram" chat_id="…" message_id="…" user="Dina"
         user_id="451328391" ts="…" thread_id="1306" topic="instagram">
<untrusted-input>…</untrusted-input>
</channel>
```

A call task keeps travelling as an external job (it waits until the session
is idle, has a request id, and its result is captured for the talker), but
its prompt carries the caller in the same header:

```
[Voice call task 2] …trusted daemon text, naming no one…
<channel source="telegram" chat_id="…" user="Dina" user_id="451328391"
         ts="<task time>" thread_id="1306" topic="instagram"
         via="voice-call" call_task="2" confirmed_by_voice="true">
<untrusted-input>…the talker's words for the task…</untrusted-input>
</channel>
…the job's tool blocks (notifications, mailbox, history), as today…
…the voice-call paragraph, last…
```

`confirmed_by_voice="true"` is present only when the talker read the request
back and the caller said yes (decision 1).

- **One builder.** `buildChannelAttrs` takes an optional `msgId` and the two
  call attributes; the call task's block replaces the escaped payload JSON
  of `buildExternalJobPrompt` (`lib/external-jobs/runtime.js`) for call tasks
  only. The parity test renders a typed message through `buildPrompt` and
  compares its header's attribute names with the call task's.
- **Values.** `user` and `user_id` come from the call row, never from the
  talk service's submit: `user_id` is the verified initData user, and
  migration 034 adds a nullable `voice_calls.caller_name` holding
  `first_name`, else `username`, raw as `buildPrompt` takes them
  (`verifyInitData` also returns `username` and the raw first name). There
  is no `message_id`; `via` and `call_task` mark the call.
- **Trust boundary.** The call header and the grant below apply only when the
  job is on an implicit `session:` route (no IPC client can submit to one),
  its request id parses as a call task, and the call row's chat and thread
  equal the job's target. A job on a role's configured route with a
  call-shaped id stays an ordinary job.
- **Mailbox grant.** A typed message gets a depth-0 grant (it may start an
  ask or a tell; agent-org's `assignWhenHumanAsked` keys on it); a job gets
  max depth (reply-only). The call task keeps the job's mechanics (the grant
  prepared with its prompt, so a deferred job rebuilding its prompt demotes
  nothing) and differs at the send point only: a `noteCallSend` in the
  mailbox activates the prepared grant at depth 0 instead of max depth. In a
  role or group session a call never clears taint.
- **A person's DM** (their assistant; Ivan's DM is one). The caller is the
  DM's user (`call_validate` checks it), so a call task is the person's own
  turn, as their typed message is: it is not tainted by being a job, its
  grant is depth 0, and it clears the DM's taint under the rule a typed
  message follows (`noteHumanDispatch`: the person's own new turn on an idle
  session with no other turn open; a job is only dispatched idle). The turn
  is keyed by the job (`jobTurn`), so its grants end with it. Membership
  rules for reaching roles are checked at send, as always.
- **History.** A call task's history command is a human prompt's: the
  operator's DM reads every chat, as his typed message does; the job's
  `noteJobSend` narrowing is skipped for call tasks. A role session reads its
  own topic either way.
- **As today:** `/automation pause` holds call tasks like any job (a typed
  message still gets through); see "Later".
- **Answer shape** (the voice-call paragraph, trusted text that names no
  one): open with one to three plain sentences, which are read aloud; no
  checklist; on the Claude CLI answer with the reply tool. In a group or
  topic, address the caller (the `user` in the header above) by name at the
  start, since there is no message to reply to. The old "typed go only"
  rule becomes: `confirmed_by_voice="true"` means the caller confirmed this
  very request after hearing it read back, so it counts as the same request
  typed by them; without it, an outward-facing, paid or destructive step is
  described and the caller asked to confirm (the talker reads it back in the
  call, or they type it in the chat).
- **The end job** (the transcript, silent) carries the caller's `user` and
  `user_id` in its payload, so a shared session knows whose call it was. It
  keeps a job's grant: it acts on nothing.

A person's message typed into the topic while a call task runs folds into
that turn, as today: its result is "mixed" and not read aloud.

### 4. The talker speaks for the place

`call_validate` also returns
`place: { kind: 'private' | 'group' | 'topic', label, role: { name, about } | null }`.
`role` is the mailbox role whose session the place is: a new mailbox accessor
returns the name with its `about` (today `roleForSession` gives the name
only), reached through a late getter (the voice-call service is built before
the mailbox). The daemon client, call registry and `call/start` pass `place`
through.

The talk service builds the call block both engines have ("## This call",
`lib/talk/llm-shim.js`, `lib/talk/openai-live.js`):

- private chat: this is the caller's direct chat; you are their personal
  assistant;
- role: you speak for the <role> role of this organization (<about>) in
  <label>; your background work is that role's own agent, with its memory,
  tools and chats;
- group or topic: what the background work answers is posted in this topic,
  where its members see it;
- the caller's name, quoted as data; address them by name, answer in the
  language they speak.

The fixed texts stop naming Ivan: `voice-call/agent.json` (prompt, the
Russian and English greetings), `voice-call/openai-live.json`
(instructions, backend instructions, `ask_agent`),
`voice-call/ask-agent-tool.json`, `voice-call/show-emotion-tool.json`. They
say "the caller" and "the background work", and carry the read-back rule
(decision 1): the ElevenLabs talker prompt and GPT-Live's instructions say
when to read a request back and wait for a clear yes; `ask_agent` gains a
boolean `confirmed_by_voice` (true only after that yes), and GPT-Live's
backend instructions set it only when the transcript shows the read-back and
the yes. The page (ElevenLabs) and the sideband (GPT-Live) pass it to
`/api/task` and `call_submit` as `confirmedByVoice`. The stress rule for Ива́н stays,
worded for when the caller is Ivan; "Russian or English" becomes "the
language the caller just spoke". The ElevenLabs greeting becomes "Привет,
слушаю." (one agent serves every caller); GPT-Live greets from a startup
message since phase 2 (below). `scripts/talk-agent-apply.js` re-applies and reads them back.

Context stays as today: the topic's last 30 text messages within 7 days,
fenced as data. Lines of the caller (matched by user id) are marked
"(caller)", so another member with the same first name is not taken for
them. The role skill itself is not given to the talker: it hands work over,
and the `about` line (at most 300 characters) and the topic's messages are
enough to front it. Tasks go to the topic's own session through
`session:<chat>[:<topic>]`, as today.

### 5. Privacy

- Answers to a call's tasks are posted in the topic, and members see them;
  nothing else is posted (no hand-over message, transcript or summary). The
  transcript goes to the role's session as the silent end job, so the role
  can refer to the call later, in that topic. The link message says both.
- The talker gets the topic's last 30 messages (other members' too). With
  GPT-Live, those messages and the call's audio go to OpenAI at every call
  (API data not used for training; abuse logs 30 days); with ElevenLabs, to
  ElevenLabs and, through the Haiku talker, Anthropic. Ivan accepted this
  (decision 2).
- Since phase 2 (below), what the voice says about a role's result ("Ops
  says: …") is part of the call's transcript, which goes to the home's
  session at the end. A restricted role's answer (finance, say) asked from
  a wider home (a team topic) therefore reaches that home's session, as if
  the caller had pasted it there. The link message says answers from roles
  are posted in their topics.

### 6. Cost caps

GPT-Live bills Ivan's OpenAI key per minute ($0.05 active for the whole call,
$0.02 only in an opt-in pause);
ElevenLabs is about $0.08 a minute. Two caps count call minutes (wall clock,
either engine):

- `voiceCallDailyMinutes` per place (a numeric override walk: topic, chat,
  bot, `defaults`; default 120): the place's calls over the last 24
  hours;
- `voiceCallApp.monthlyMinutes` per bot (default 1600, about $32–80 on
  GPT-Live): all the bot's calls in the current UTC month.

A call counts `min(ended_at or now, started_at + 60 min) − started_at`,
rounded up; a call that ended `not-started` counts zero; live calls count.

- `/talk` and `call_validate` refuse when less than 2 minutes are left
  (`VOICE_CALL_LIMIT_REACHED`): "Today's call time here is used up (60 of 60
  min); it frees up over the next 24 hours." or "This month's call time for
  the bot is used up." The page shows the `limit` start text.
- `call_validate` returns `maxDurationS`, the smaller of 60 minutes and what
  is left of both caps; the call registry takes it per call (it has one
  global maximum today). The call ends then, silently like today's 60-minute
  end, with reason `time-limit` (apart from `limit`, the per-call request
  cap); the ended-call answer to the page's ping carries the reason, so the
  page says "Call ended: the call time here is used up". A cap must be 2
  minutes or more (less would refuse every call). The link message says how
  much call time is left (the smaller of the two caps).
- Calls running at once each get what was left at their start, so together
  they can overrun a cap by up to one call each. The OpenAI project's
  spending limit stays the hard stop.

### 7. Engine

Role calls use GPT-Live: `voiceCallEngine: "openai"` at bot level for
`shumabit` (Ivan's DM already sets it; the code default stays `elevenlabs`,
which needs no OpenAI key). A call waits for the caller's first words (the
0.63.1 call without a wake policy heard nothing) and then never pauses (a
result that finished during a pause was lost on 0.70.2).
Voice `marin` until an audition picks another. Russian works in practice;
other languages the team speaks (Thai) are unverified, and a chat can switch
to `elevenlabs` if one disappoints.

### 8. Speaker separation

One rule holds throughout: the header's `user` and `user_id` are always the
caller the start token bound. Speaker labels are attribution inside the task
text (`"Dina: …"`) and transcript, never an identity, and never change rights
or voice confirmation. See `docs/voice-call-speakers-spec.md`.

## Where the change lands

| Area | Files |
|---|---|
| Place, caller, token, caps | `lib/voice-call/{service,start-token,init-data}.js`, `lib/handlers/slash-commands.js`, migration 034, cap queries in `lib/db.js`, event fields in `lib/db/event-detail-schema.js` |
| Call task prompt | `lib/prompt.js` (`buildChannelAttrs`), `lib/external-jobs/{runtime,dispatch,voice}.js`, `lib/voice-call/tasks.js` (`renderTask`), `lib/voice-call/transcript.js` (end job payload) |
| Mailbox grant, role accessor | `lib/mailbox/service.js` (`noteCallSend`), `lib/mailbox/rules.js` |
| Talker | `lib/talk/{daemon-client,calls,server,llm-shim,openai-live}.js`, `lib/voice-call/context.js`, `voice-call/*.json`, `voice-call/web/call-logic.js`, `scripts/talk-agent-apply.js` |
| Outside polygram | shumabit-claude rules (rollout step 2) |

## Failure modes

| Failure | Behaviour |
|---|---|
| Another member taps someone's link, or it is forwarded | `wrong-user`; the link still works for its owner. |
| The caller leaves or is removed from the group mid-call | The next task is refused (`not-member`); the talker says it did not go through. |
| `/talk` from an anonymous admin or a channel | Refused with the reason. |
| Topic not isolated or not configured; SDK backend | `VOICE_CALL_UNAVAILABLE`, as today. |
| `voiceCall` switched off mid-call | The next task is refused (place re-checked, as today). |
| A ninth live call | `busy`; no live call is dropped. |
| Talk service lost while a row is active | That call counts at most 60 minutes. |
| Role session busy for long, or paused | The task waits; after 10 minutes the talker says its answer will be in the topic (as today). |
| The talker relays a sentence it read in the topic as the caller's request | The main residual risk; see Security. |
| GPT-Live handles a caller's language poorly | That chat sets `voiceCallEngine: "elevenlabs"`. |
| The caller says something private in a group call | It reaches the role's session through the transcript; the link message says so. |

## Security

- **Identity.** initData is signed with the bot token and checked by the
  daemon; the start token binds the user who sent `/talk`; membership is
  re-checked per task. That matches a message's `from`.
- **Trust boundary.** Only a call task on an implicit route, whose call row
  matches its target, gets the caller's header and the depth-0 grant
  (section 3).
- **Residual risk: relayed text.** The talker reads the topic's last messages
  (other members', mirrored mailbox and agent-org cards) and could hand over
  a sentence it read there as the caller's request, which then carries the
  caller's id, for example Ivan's admin id. The guards: the context is fenced
  as data and the caller's own lines are marked; the request is untrusted
  text marked `via="voice-call"`; and an outward-facing, paid or destructive
  request is read back to the caller, who hears exactly what will be done and
  must say yes before it is handed over (decision 1). For the agent to read
  the header right, shumabit-claude's rules learn `via` and
  `confirmed_by_voice` (rollout step 2). Past that, the guard is the agent's
  judgement, as for a typed message. Room speech (a TV, another person) is
  the risk Ivan accepted for his calls, now each caller's for their own.
- **Taint.** In a role or group session a call never clears taint. In a
  person's DM a call by that person is their own turn and clears the DM's
  taint under the rule their typed message follows (section 3); a call by
  anyone else there (call_validate admits no one else) acts for nobody.
- **Same-UID.** Agent sessions run as the daemon's user and can read the bot
  token, the start-token key and the IPC secret, so a compromised agent could
  forge a call; it can already type into any session's pane. Unchanged; see
  the same-UID gaps in `docs/UNIVERSAL_MAILBOX_SPEC.md`.

## Alternatives rejected

- **A tool gate for call turns:** see the Decision section.
- **A call task as a synthetic Telegram message** through the normal message
  path: no message id for reactions, replay, edits and the `messages` row; a
  busy session would fold it into someone else's turn; the talker's status
  and result plumbing is built on jobs.
- **A caller list per topic:** not the rule for text; caps bound cost.
- **The role skill in the talker prompt:** long and slow; the role's agent
  has it.
- **A separate call session per role:** loses the topic's context.
- **A summary or transcript in the topic:** Ivan, no transcript in the chat.

## Test plan

Unit (polygram):

- Token v2: round trip, tamper, expiry, v1 refused.
- `/talk`: a member gets a link bound to them; `/talk@bot`; `sender_chat`
  refused before the bot check; a redelivered `/talk` makes no link; "not
  enabled in this topic"; the link message text with minutes left.
- `call_validate`: wrong user refused without using up the token; a private
  chat user who is not the chat refused; group, General and isolated topic
  accepted; no operator check left; `place` and `role` returned; membership
  refused for `left`/`kicked`, cached a minute, stale answer within 10
  minutes; caps refuse under 2 minutes; `maxDurationS`.
- Parity: a typed message rendered by `buildPrompt` and a call task from the
  same person and place have the same header attributes apart from
  `message_id`, `via` and `call_task`; the call task's `user`/`user_id` come
  from the row, not the submit; the call header is absent for a call-shaped
  id on a configured route, and for a row whose place differs from the
  target.
- Grant: a call task's grant is depth 0 at send; a deferred call task
  demotes no running grant; in a person's assistant DM it stays a job's;
  taint is never cleared by a call.
- Voice paragraph and `renderTask` contain no caller name; the header has
  `confirmed_by_voice="true"` only when the submit said so, and the voice
  paragraph explains it.
- Caps: minute counting (live, ended, 60-minute cap, `not-started` zero),
  rolling 24 hours per place, UTC month per bot, numeric override walk.

Talk service:

- The call block per place kind and role; for caller Dina no "Ivan" or
  "Иван" in any system text, tool or greeting sent upstream (both engines).
- `confirmed_by_voice` travels from `ask_agent` (page tool call on
  ElevenLabs, backend function call on GPT-Live) to `call_submit`; absent or
  not `true` means false. Both talker texts carry the read-back rule.
- The ninth call refused `busy` before `call_validate`; per-call
  `maxDurationS` ends the call with `limit`, and the page ping gets the
  reason.

On the VPS: rollout steps 3 and 4.

## Rollout

1. **Code:** one polygram release (daemon, talk service, texts), then
   `scripts/talk-agent-apply.js` for the neutral ElevenLabs texts. Calls in
   Ivan's DM keep working; only the wording changes there.
2. **shumabit-claude** (separate PR): `AGENTS.md`/`PERMISSIONS.md` say a
   message whose header has `via="voice-call"` is that person's request
   relayed from speech, and `confirmed_by_voice="true"` means they confirmed
   it after hearing it read back: the same as that request typed by them.
3. **Config (Ivan, after merge):** the snippet in `docs/voice-call-setup.md`
   (decision 4), caps at their defaults (120 a day, 1600 a month)
   (`voiceCall` at bot or `defaults` level is ignored). Then Ivan's own call
   in a role topic: the talker names the role and Ivan; the task reaches the
   role session with `user_id="68861949"` and `via="voice-call"`; the answer
   in the topic addresses him; nothing else is posted; `voice-call-started`
   carries the thread; the minutes count. Then a read-back on GPT-Live: ask
   it to send a message to someone, say yes to the read-back, and check the
   talk log shows `confirmed=1` for that task (nothing in the repo proves
   that GPT-Live's backend sees the voice's read-back sentence; `confirmed=0`
   after a clear yes means it does not, and the agent would ask again).
4. **A second person** (Dina) after Ivan's OK: her id in the task, her rules
   apply, Ivan cannot use her link.
5. More topics by config.

Rollback: `voiceCall` off in the topic. The previous release refuses groups
and topics itself, refuses v2 tokens as invalid, and ignores the new config
keys (nothing validates config keys strictly).

## Phase 2: any role from one call or meeting, and the greeting

Ivan, 2026-12-02, for `/talk` calls on GPT-Live and for Google Meet. One
talker; a caller asks a role by name: "Ops, what's the plan this week?",
"Prices, margin on the new collection?". The home place still gets every
request that names no role.

**Which roles.** These are the mailbox roles (`mailbox.roles.<name>`: an
about line and a topic target, the agent-org roles). At call start
(`call_validate`) and at a meeting's claim (`meet_claim`), the daemon lists
the roles the caller (a meeting's starter) could reach. A role is reachable
when a call started in its topic would pass:

- the topic takes calls (`resolvePlace`: `voiceCall` on, external jobs,
  isolated topic);
- a role in a private chat only for that chat's person;
- in a group, the caller is a confirmed member.

`prepare`, awaited before `call_validate`, `call_submit` and now
`meet_claim` (which becomes async), refreshes membership whatever the
home's kind (at most once a minute per chat). Before validate and claim it
refreshes every distinct role chat, in parallel; before a submit, the asked
role's chat.

The home's own role is left out of the list, and a task naming it goes to
the home (null), in the talk service and in the daemon. A meeting that
takes no tasks gets no roles. The list holds 24 roles at most, each a name,
its about line (160 characters at most) and its topic's label. It goes back
as `roles: [{ name, about, label }]`, and the talk service adds a "## Roles
you can ask" block to both the talker's and the backend's instructions. The
backend block says to map a spoken name in any language to a listed role
("финансы" → finance), case-insensitively, and to leave `role` null unless
the caller named a role. The minute caps stay the home's only.

**In a meeting** the bot takes a task only when addressed (chat mode: right
after its name), so a role is asked through it: "Шумабит, спроси Опс, какой
план?" / "Shumabit, ask ops for this week's plan". In talk mode "Ops, what's
the plan?" works as said. A question typed in the Meet chat still goes to the
home in this phase. Security: anyone in a meeting, outsiders included, can
now reach every role the starter can, under the starter's name. The guards
are the meeting rules in the role's prompt (`via="meet"`, job powers) and
the read-back confirmed by the starter. This widens a risk the meeting
already had; it adds no new kind of risk.

**The tool.** `ask_agent` gains `role` (a string or null; strict schemas
require it). A name that is not in the call's list gets no task: the tool
answers `refused: unknown-role`, and the talker says in one short line that
there is no such role here and names the roles it can ask. The talk service
passes the role to `call_submit`.

**The task.** `call_submit` with a role first passes today's checks:

- the home still takes calls (`resolveCallPlace`);
- a meeting still takes tasks.

Then the role is checked again before any row is written: still configured,
still reachable, the caller still a member. A failure is refused with
`VOICE_CALL_UNKNOWN_ROLE` or `VOICE_CALL_NOT_MEMBER`. The talk service
returns those as errors to `ask_agent`, which replies `refused`, so the
talker says the role could not be asked; it does not report a started task
that later fails. The job then goes to the role's implicit route
`session:<role session>`:

- Request id: `voice-call:<call key>:<n>`, as before.
- Route: `reserveVoiceCallTask` records it on the task row when it inserts
  it (migration 039, `voice_call_tasks.route_id`). A repeat of a number
  with a different route is refused as `VOICE_CALL_TASK_CONFLICT`.
  `call_status` reads the route from the row, falling back to the home's
  route for rows from before the migration.
- Capture: `observeDispatch` captures and settles a result only for the job
  whose `routeId` equals the row's route.
- Header: `callerInputOf` accepts a job whose `routeId` equals the row's
  recorded route. The header names the role's chat, topic and topic name. `user` and
  `user_id` are the caller from the call row, with `via="voice-call"` (or
  `"meet"`), `call_task` and `confirmed_by_voice` exactly as for a home
  task. Parity is "a typed message from the caller in that topic".
- The grant: a call task's depth-0 grant; a meet task keeps a job's. A role
  topic is never the caller's DM, so a role task never clears taint.
- The job's trusted text says the request came from a live call (or
  meeting) for this topic's role. Its answer is posted in the role's topic
  by that session as usual, and captured for the talker.

**Several at once.** Each role's session has its own job queue, so tasks
for different roles (and the home) run in parallel. The per-call cap of 30
tasks is shared.

**Results.** Results are labelled by role:

- The talker's commentary says whose result it is, and the talker says
  "Ops says: …". The details are in that role's topic (its label), not in
  the home chat.
- A meeting's chat line starts with "Ops: " and ends with "(full answer in
  Telegram: <role topic>)".
- The link message and the `/meet` reply say a role's answers are posted
  in its topic.
- The transcript reads "Shumabit → ops: <task>" and "(result of task t2
  from ops arrived)".
- The end job goes to the home place as today. A meeting's notes name
  which roles were asked (the notes text asks for it); a `/talk` call's end
  job is silent context, as today, with the roles in its transcript.

**Not in this phase:** the ElevenLabs engine (its agent's tool has no
`role`; its calls keep the home only), and a role addressing another role.

**The greeting** (`/talk` on GPT-Live only; a meeting stays quiet until
addressed). The session's startup `input` ends with a developer message
that names no one:

> Greet the caller now: one short line in their language (the chat's
> recent messages show it; Russian if unsure) that says hello to them by
> the name on the "Caller:" line and that you are listening, for example
> «Привет, <имя>! Слушаю.». Then pause and listen.

This is the Live guide's documented greeting. It works with
`wake_policy: speech`. A probe on 2026-12-02
(headless Chrome over WebRTC, silent fake microphone, about $0.04) found:

- the session said " Привет, Ива́н! Слушаю." with no speech from the caller;
- a `session.commentary.append` sent later was acknowledged but added no
  speech;
- a session without a wake policy greeted the same way.

The probe's microphone was silent, so it does not show that the caller's
first words are heard after the unprompted greeting (the 0.63.1 call
without a wake policy heard nothing). The rollout check is a real call: the
greeting, then the caller speaks, then a task runs. Roles are reachable
only where `voiceCall` is on: the management forum `-1004292131077` (ops,
finance, prices, …) needs it, as decision 4 notes.

## Later

- `/automation pause` not holding call tasks.
- Deleting the link message once the call has talked.
- An engine per topic; a spoken "one minute left" before a cap.
- A caller list per topic, if a topic ever has outsiders.
- Speaker separation (`docs/voice-call-speakers-spec.md`).
