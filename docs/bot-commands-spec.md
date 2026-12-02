# Bot command menu (setMyCommands)

Status: design note, 2026-11-29. Follow-up to the live voice call (#170).

## Problem

Polygram never registers its commands with Telegram, so typing `/` in a chat
with the bot shows an empty menu. Ivan noticed it with `/talk`: the command
works but nothing suggests it. Every other command (`/new`, `/stop`,
`/model`, ...) is equally invisible.

## Approach

At boot, polygram computes the command lists from its config and reconciles
them with Telegram's through `setMyCommands`, `getMyCommands` and
`deleteMyCommands`. Polygram owns the bot's command lists: a list set by hand
in BotFather is replaced at the next boot.

### What is listed

Only commands polygram itself handles, with English descriptions:

| Command | Listed when | Handled by |
|---|---|---|
| `/new` | `allowConfigCommands` | slash commands (fresh session) |
| `/stop` | always | abort detector |
| `/config`, `/model`, `/effort` | `allowConfigCommands` | config card |
| `/context`, `/compact`, `/reload` | `allowConfigCommands` | slash commands |
| `/talk` | `voiceCall` is on for the chat or any of its topics | voice call |
| `/fallback` | provider fallback enabled, operator (`operatorUserId` / `adminChatId`) only | provider fallback |

Two lists come out of it:

- **minimal**: `/stop`, what anyone in any chat may be offered;
- **full**: `/new`, `/stop` and the config commands when the bot has
  `allowConfigCommands`, else the same as minimal. These commands do not
  check who sends them, so a group member could reset or reconfigure a shared
  session; the full list is offered only where that is the sender's own
  business (a private chat) or a group admin's.

Not listed:

- synonyms (`/reset`, `/clear`, `/abort`, `/cancel`): one name per action;
- commands that need an argument to do anything (`/pair <code>`,
  `/unpair <user>`, `/automation pause|resume|status`);
- `/meet [link]|stop|chat|listen|talk` (Shumabit in Google Meet,
  docs/meet-bot-spec.md): only meeting starters in places with `meet` on
  use it; alone, it creates a meeting;
- operator-only commands (`/pair-code`, `/pairings`, `/unpair`, `/rewind`,
  `/automation`): the operator knows them, and an admin-chat scope would
  hold almost nothing usable (`pair-code` is not a valid Telegram command
  name: hyphens are not allowed).

### Scopes

Telegram uses the most specific scope that has commands set and does not
merge scopes. In a group the order is chat administrators of that chat (for
admins), the chat, all chat administrators (for admins), all group chats,
default; in a private chat it is the chat, all private chats, default.

| Scope | List |
|---|---|
| `default` | minimal |
| `all_private_chats` | full (none when it equals minimal) |
| `all_group_chats` | none (group members get the default) |
| `all_chat_administrators` | full (none when it equals minimal) |
| `chat`, a private chat with `/talk` | `/talk` + full |
| `chat`, a group with `/talk` | `/talk` + minimal |
| `chat_administrators` of a group with `/talk` | `/talk` + full (none when full equals minimal) |
| `chat`, the operator's DM (when fallback enabled) | optional `/talk` + full + `/fallback` |
| `chat_member`, the operator in a configured group (when fallback enabled) | optional `/talk` + full + `/fallback` |
| `chat` / `chat_administrators` of any other configured chat | none |

A group's own chat list outranks `all_chat_administrators`, so a `/talk`
group needs the admins list of its own; otherwise its admins would lose the
full list there. Telegram gives private chats positive ids and groups
negative ones; a private chat has no admins scope.

Topics cannot have a scope of their own, so a forum chat with `voiceCall` on
in any topic gets `/talk` chat-wide; `/talk` in a topic where it is off goes
to the agent as text, as it does today. So in a forum where only one topic
has `voiceCall`, `/talk` shows in every topic and to every member; a
non-operator who sends it there gets a refusal. A chat or admins list left from an
earlier config (`voiceCall` since turned off) is deleted, and so is a list in
a broad scope that polygram does not want there (a hand-made
`all_group_chats` list, or a full list after `allowConfigCommands` was
turned off).

Polygram manages the scopes above without a `language_code` only. Lists for
a language cannot be enumerated through the API (`getMyCommands` answers for
one scope and language at a time), so they are not managed: a list set by
hand for a language takes precedence over polygram's list in the same scope
for users with that language.

### Idempotent and rate-limit friendly

For each scope: `getMyCommands`; when the list differs from the computed one,
`setMyCommands` (or `deleteMyCommands` for a scope that needs no list of its
own). A boot with no config change makes one read per scope and no writes.
Calls run one at a time. The sync runs at boot and again after a chat
migration (the only runtime change of `config.chats` that can move a
`voiceCall` chat); `voiceCall` and `allowConfigCommands` themselves change
only through the config file and a restart. Overlapping syncs run one after
the other.

## Failure modes

| Failure | Behaviour |
|---|---|
| Telegram unreachable or a call fails | Logged with the scope and error; the remaining scopes still run. Boot never waits for the sync. |
| 429 Too Many Requests | The rest of this sync is skipped and logged; the next boot or migration reconciles. |
| Chat in config the bot is no longer in ("chat not found") | Logged for that chat; others continue. |
| Config key that is not a chat id | Skipped. |
| Hand-made BotFather list | Replaced at boot (polygram owns the lists). |

## Verification

Unit tests with a fake Bot API: the computed lists per scope (minimal for
everyone, full for private chats and admins, nothing beyond minimal without
`allowConfigCommands`, `/talk` for a private chat and for a group with its
admins list, for a forum chat with `voiceCall` on one topic, from a bot-level
default, and absent where a chat turns it off); command names valid for
Telegram; each listed command is recognised by its polygram handler; no
writes when Telegram already has the lists; stale chat, admins and broad
lists deleted (including a hand-made `all_group_chats` list); a failing scope
logged without stopping the others; 429 stops the sync; the boot wiring does
not await it.
