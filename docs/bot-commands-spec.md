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

Only commands polygram itself handles, for everyone in the chat, with English
descriptions:

| Command | Listed when | Handled by |
|---|---|---|
| `/new` | `allowConfigCommands` | slash commands (fresh session) |
| `/stop` | always | abort detector |
| `/config`, `/model`, `/effort` | `allowConfigCommands` | config card |
| `/context`, `/compact`, `/reload` | `allowConfigCommands` | slash commands |
| `/talk` | `voiceCall` is on for the chat or any of its topics | voice call |

Not listed:

- synonyms (`/reset`, `/clear`, `/abort`, `/cancel`): one name per action;
- commands that need an argument to do anything (`/pair <code>`,
  `/unpair <user>`, `/automation pause|resume|status`);
- operator-only commands (`/pair-code`, `/pairings`, `/unpair`, `/rewind`,
  `/automation`): the operator knows them, and an admin-chat scope would
  hold almost nothing usable (`pair-code` is not a valid Telegram command
  name: hyphens are not allowed).

### Scopes

Telegram uses the most specific scope that has commands set and does not
merge scopes, so each chat scope repeats the general list.

- `BotCommandScopeDefault`: the general list (`/stop` alone when
  `allowConfigCommands` is off).
- `BotCommandScopeChat` for each configured chat where `/talk` works: `/talk`
  first, then the general list. Topics cannot have a scope of their own, so a
  forum chat with `voiceCall` on in any topic gets `/talk` chat-wide; `/talk`
  in a topic where it is off goes to the agent as text, as it does today.
- Every other configured chat: no chat scope. A chat scope left from an
  earlier config (`voiceCall` since turned off) is deleted.

### Idempotent and rate-limit friendly

For each scope: `getMyCommands`; when the list differs from the computed one,
`setMyCommands` (or `deleteMyCommands` for a chat that needs no scope of its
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

Unit tests with a fake Bot API: the computed lists per config (general list
with and without `allowConfigCommands`, `/talk` for a chat, for a forum chat
with `voiceCall` on one topic, from a bot-level default, and absent where a
chat turns it off); command names valid for Telegram; each listed command is
recognised by its polygram handler; no writes when Telegram already has the
lists; a stale chat scope deleted; a failing scope logged without stopping
the others; 429 stops the sync; the boot wiring does not await it.
