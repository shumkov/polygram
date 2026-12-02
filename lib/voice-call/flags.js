/**
 * Where live voice calls are on.
 *
 * `voiceCall` is read from the topic, then the chat, never from the bot or
 * `defaults` (unlike other per-chat flags, lib/config-override.js). A call
 * has the rights of a typed message from whoever may write in its place, so
 * a bot-wide or default switch would open every group, topic and private
 * chat of the bot at once. A topic without its own value takes its chat's.
 */

'use strict';

const { getTopicConfig } = require('../session-key');

const pick = (v) => (typeof v === 'boolean' ? v : undefined);

/** Whether calls are on in this chat, or in this topic of it. */
function voiceCallOn(config, chatId, threadId = null) {
  const chat = config?.chats?.[String(chatId)] || null;
  if (!chat) return false;
  const topic = threadId != null ? getTopicConfig(chat, String(threadId)) : null;
  return (pick(topic?.voiceCall) ?? pick(chat.voiceCall)) === true;
}

/** Whether the chat itself or any of its configured topics takes calls. */
function voiceCallOffered(config, chatId) {
  if (voiceCallOn(config, chatId, null)) return true;
  const topics = config?.chats?.[String(chatId)]?.topics || {};
  return Object.keys(topics).some((threadId) => voiceCallOn(config, chatId, threadId));
}

/**
 * Whether the Google Meet bot may be started from this chat or topic
 * (`meet`), read the same way and for the same reason: a meeting's tasks go
 * to this place's session.
 */
function meetOn(config, chatId, threadId = null) {
  const chat = config?.chats?.[String(chatId)] || null;
  if (!chat) return false;
  const topic = threadId != null ? getTopicConfig(chat, String(threadId)) : null;
  return (pick(topic?.meet) ?? pick(chat.meet)) === true;
}

/** Whether the chat itself or any of its configured topics has `meet`. */
function meetOffered(config, chatId) {
  if (meetOn(config, chatId, null)) return true;
  const topics = config?.chats?.[String(chatId)]?.topics || {};
  return Object.keys(topics).some((threadId) => meetOn(config, chatId, threadId));
}

module.exports = { voiceCallOn, voiceCallOffered, meetOn, meetOffered };
