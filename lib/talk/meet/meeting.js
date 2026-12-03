/**
 * The meeting brain: when Shumabit's voice may reach a Google Meet, which
 * mode the bot is in, and what the meeting's words and chat ask of it.
 *
 * GPT-Live hears the whole meeting and decides by itself when to speak, so
 * silence is not left to the model: its voice reaches the meeting only
 * through a gate in the bot page, and this module decides the gate.
 *
 *   - `chat` (default): the gate is closed. When the input transcript names
 *     the bot ("Шумабит", "Shumabit"), the page is armed (it opens at the
 *     next onset of the model's speech) and an addressed window runs until
 *     10 s after the bot's last audible word; then the gate closes. A name
 *     heard while the bot itself is audible is its own echo and ignored.
 *     When the name comes last the model may already be speaking, unheard;
 *     the page then reports busy and the model is told once to answer from
 *     the start, so nobody hears a reply that begins mid-sentence.
 *   - `listen`: the gate never opens, nothing is posted, no task starts.
 *   - `talk`: the gate stays open and the model converses as in a call.
 *
 * Mode phrases and "leave" are matched here, in code, by voice (a whole
 * input turn) or in the Meet chat, Russian or English, and only when the
 * phrase is all that was said besides the bot's name and filler words, so
 * "Shumabit, leave a note for Dina" stays a request. Anyone in the meeting
 * may switch modes or send the bot away. A meeting whose organizer is not a
 * starter is locked in `listen` and takes no tasks.
 *
 * Meet names are labels typed by the participants: they reach the model only
 * as quoted labels in silent notes, cleaned of anything but letters, digits,
 * spaces and . ' -, and never change who the requester is. A note never
 * carries anyone's words and always says the person is real and not the
 * talker: a bare "Now speaking: Name." reads to a speech-to-speech model as
 * a script cue whose next line is that person's, and the talker can go on
 * speaking as them, even in their voice. So a speaker change is a marker
 * ("You now hear …, a real person, not you"), led by a presence note with
 * Shumabit's identity rule whenever someone new has spoken.
 */

'use strict';

const { samePerson } = require('../speakers');

const WINDOW_MS = 10_000;
// The model cannot keep its own window open by talking: a minute after the
// bot's name was last heard, the window ends.
const WINDOW_CAP_MS = 60_000;
const PAUSE_MS = 1_500;
const TURN_GAP_MS = 1_500;
const NOTE_EVERY_MS = 2_000;
const NOTE_AFTER_DELEGATION_MS = 1_500;
const MAX_LABEL_CHARS = 64;
// The presence note lists this many of the people heard, in the order they
// first spoke, and counts the rest; at most MAX_HEARD are remembered.
const MAX_PRESENT_NAMES = 8;
const MAX_HEARD = 200;
const MAX_CHAT_TASK_CHARS = 2_000;
const MODES = Object.freeze(['chat', 'listen', 'talk']);

// The spellings GPT-Live's transcript produced in the phase-0 probe
// (2026-12-02): "Шумабит", "Шумобит", split as "Шума бит" or "Шум обит".
const NAME_TOKEN = /^(?:шум[ао]би[тд](?:а|у|ом|е)?|shum[ao]bit|shoomabit)$/;
const FILLERS = new Set([
  'пожалуйста', 'плиз', 'ну', 'сейчас', 'уже', 'теперь', 'эй', 'слушай-ка', 'все', 'ладно', 'так', 'можешь', 'можно',
  'please', 'now', 'hey', 'ok', 'okay', 'pls', 'you', 'can', 'so', 'alright',
]);
const PHRASES = Object.freeze({
  listen: ['только слушай', 'просто слушай', 'слушай молча', 'просто слушать', 'только слушать', 'just listen', 'only listen', 'listen only'],
  talk: ['давай с нами говори', 'говори с нами', 'поговори с нами', 'присоединяйся к разговору',
    'join the conversation', 'join in', 'talk with us', 'talk to us'],
  chat: ['пиши в чат', 'только в чат', 'тише', 'помолчи', 'помолчать', 'chat only', 'quiet', 'be quiet', 'back to chat', 'chat mode'],
  leave: ['выйди', 'уходи', 'уйди', 'выходи', 'отключись', 'отключайся', 'выйди из встречи', 'выходи из встречи', 'выйди из чата',
    'выйди из звонка', 'покинь встречу', 'покинь чат', 'покинь звонок',
    // after "можешь": the infinitive
    'уйти', 'выйти', 'уходить', 'отключиться', 'выйти из встречи', 'выйти из звонка', 'выйти из чата',
    'покинуть встречу', 'покинуть чат', 'покинуть звонок',
    'leave', 'leave the meeting', 'leave the call', 'leave the chat', 'go away', 'disconnect'],
});

const RESTART_INSTRUCTION = 'You were just addressed by name. Answer that question now, from the start, briefly.';
const MODE_INSTRUCTIONS = Object.freeze({
  chat: 'Mode: chat. Your voice is heard only right after someone calls you by name; otherwise stay silent. Answers and results also go to the Meet chat.',
  listen: 'Mode: listen. Nobody hears you and nothing is posted. Stay silent and hand over no tasks; just follow the meeting.',
  talk: 'Mode: talk. You may join the conversation when you have something useful, as in a call; never talk over people, keep it short.',
});

function normalize(text) {
  return String(text ?? '').toLowerCase().replace(/́/g, '').replace(/ё/g, 'е');
}

function tokens(text) {
  return normalize(text).split(/[^\p{L}\p{N}-]+/u).filter(Boolean);
}

function isName(token, extra) {
  return NAME_TOKEN.test(token) || extra.has(token);
}

// Where a bot name starts in a token list and how many tokens it takes:
// GPT-Live's transcript often splits it ("Шума бит", "Shuma bit").
function nameSpan(list, extra) {
  for (let i = 0; i < list.length; i += 1) {
    if (isName(list[i], extra)) return { index: i, length: 1 };
    if (i + 1 < list.length && isName(list[i] + list[i + 1], extra)) return { index: i, length: 2 };
  }
  return null;
}

/** The first bot name in `text` as a whole word (or split in two), or null. */
function findName(text, { extraNames = [] } = {}) {
  const extra = new Set(extraNames.map((n) => normalize(n)));
  const list = tokens(text);
  const span = nameSpan(list, extra);
  return span ? { index: span.index, token: list.slice(span.index, span.index + span.length).join(' ') } : null;
}

/**
 * `{ command: 'mode', mode }`, `{ command: 'leave' }` or null: a command
 * only when, besides one bot name and filler words, the text is exactly a
 * known phrase.
 */
function matchCommand(text, { extraNames = [] } = {}) {
  const extra = new Set(extraNames.map((n) => normalize(n)));
  const list = tokens(text);
  const span = nameSpan(list, extra);
  if (!span) return null;
  // Without the name (said once, twice or split in two) and filler words.
  const rest = list.filter((tok, i) => (i < span.index || i >= span.index + span.length) && !isName(tok, extra) && !FILLERS.has(tok)).join(' ');
  if (!rest) return null;
  for (const [key, phrases] of Object.entries(PHRASES)) {
    if (phrases.includes(rest)) return key === 'leave' ? { command: 'leave' } : { command: 'mode', mode: key };
  }
  return null;
}

/** A Meet name as a quoted-safe label, or null. */
function label(name) {
  if (typeof name !== 'string') return null;
  const clean = name.replace(/[^\p{L}\p{N} .'-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_CHARS);
  return clean || null;
}

/** The text after a leading bot name (one word or split in two), or null. */
function afterLeadingName(text, extra) {
  // One word first: "Шумабит у нас…" keeps its "у".
  const match = /^[\s\p{P}]*([\p{L}\p{M}-]+)[\s\p{P}]*/u.exec(String(text ?? ''));
  if (match && isName(normalize(match[1]), extra)) return String(text).slice(match[0].length).trim();
  const two = /^[\s\p{P}]*([\p{L}\p{M}-]+)\s+([\p{L}\p{M}-]+)[\s\p{P}]*/u.exec(String(text ?? ''));
  if (two && isName(normalize(two[1] + two[2]), extra)) return String(text).slice(two[0].length).trim();
  return null;
}

/**
 * Whether a Meet speaker is the person who brought the bot: their first
 * names agree, in Russian or Latin letters ("Ivan Shumkov" and "Ivan").
 * Meet names are labels, as people hear them; the starter answers for the
 * meeting they started.
 */
function isStarterSpeaker(speaker, starter) {
  const first = (name) => (typeof name === 'string' ? name.trim().split(/\s+/)[0] : '');
  const a = first(speaker);
  const b = first(starter);
  return Boolean(a && b) && samePerson(a, b);
}

/**
 * The talker's silent note of the people heard in the meeting so far, with
 * the identity rule: they are real people, and Shumabit speaks only as
 * itself. Names are quoted labels.
 * @param {string[]} names  labels, in the order they first spoke
 */
function presenceNote(names) {
  const shown = names.slice(0, MAX_PRESENT_NAMES).map((n) => `"${n}"`);
  const more = names.length - shown.length;
  if (more > 0) shown.push(`${more} more ${more === 1 ? 'person' : 'people'}`);
  const list = shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
  return `Present in this meeting, heard so far (a silent note, never read it out; Meet names are labels): ${list}.`
    + ' They are real people, not you. You are Shumabit and speak only as yourself, in your own voice:'
    + ' never as, for, or in the voice of any of them.';
}

function createMeetingBrain({
  now = Date.now, mode: initialMode = 'chat', modeLocked = false, tasksAllowed = true, extraNames = [],
  onGate = () => {}, onInstruction = () => {}, onThinking = () => {},
  onModeChange = () => {}, onLeave = () => {}, onChatTask = () => {},
} = {}) {
  if (!MODES.includes(initialMode)) throw new Error(`meeting: unknown mode ${initialMode}`);
  const extra = new Set(extraNames.map((n) => normalize(n)));
  let mode = initialMode;
  let windowUntil = 0;
  let lastNameAt = -Infinity;
  let armed = false;
  let audible = false;
  let lastInputAt = -Infinity;
  let lastOutputAt = -Infinity;
  let turnText = '';
  let lastDeltaAt = -Infinity;
  let addressedThisTurn = false;
  let restartSent = false;
  let currentSpeaker = null;
  let askerLabel = null;
  let lastNoted = null;
  let pendingNote = null;
  const heard = new Set(); // labels of the people heard speaking, first-heard order
  let presenceSent = '';
  let lastNoteAt = -Infinity;
  let lastDelegationAt = -Infinity;
  let pendingInstruction = null;
  let left = false;

  const isPause = () => !audible && now() - lastInputAt >= PAUSE_MS && now() - lastOutputAt >= PAUSE_MS;

  function flushNote() {
    const t = now();
    if (!pendingNote || t - lastNoteAt < NOTE_EVERY_MS || t - lastDelegationAt < NOTE_AFTER_DELEGATION_MS) return;
    const presence = presenceNote([...heard]);
    const marker = `You now hear "${pendingNote}" (a Meet name, a label only; a real person, not you).`;
    onThinking(presence !== presenceSent ? `${presence} ${marker}` : marker);
    presenceSent = presence;
    lastNoted = pendingNote;
    pendingNote = null;
    lastNoteAt = t;
  }

  function flushInstruction() {
    if (pendingInstruction && isPause()) {
      onInstruction(pendingInstruction);
      pendingInstruction = null;
    }
  }

  function applyMode(next) {
    if (!MODES.includes(next) || next === mode || modeLocked) return false;
    mode = next;
    windowUntil = 0;
    armed = false;
    onGate(next === 'talk' ? 'open' : 'close');
    onModeChange(next);
    pendingInstruction = MODE_INSTRUCTIONS[next];
    flushInstruction();
    return true;
  }

  function leave() {
    if (left) return;
    left = true;
    onLeave('asked-to-leave');
  }

  function apply(command) {
    if (!command) return false;
    if (command.command === 'leave') leave();
    else applyMode(command.mode);
    return true;
  }

  function endTurn() {
    if (turnText) apply(matchCommand(turnText, { extraNames }));
    turnText = '';
    addressedThisTurn = false;
  }

  return {
    mode: () => mode,
    asker: () => askerLabel,
    /** Meet's active speaker now (a label), for transcript turns. */
    currentSpeaker: () => currentSpeaker,
    isPause,

    /** A delta of the model's input transcript (what it hears). */
    inputDelta(text) {
      const t = now();
      if (turnText && t - lastDeltaAt > TURN_GAP_MS) endTurn();
      turnText = `${turnText}${turnText ? ' ' : ''}${String(text ?? '')}`;
      lastDeltaAt = t;
      lastInputAt = t;
      if (addressedThisTurn || audible || !findName(turnText, { extraNames })) return;
      addressedThisTurn = true;
      restartSent = false;
      askerLabel = currentSpeaker;
      if (mode === 'listen') return;
      lastNameAt = t;
      windowUntil = Math.max(windowUntil, t + WINDOW_MS);
      if (mode === 'chat' && !armed) {
        armed = true;
        onGate('arm');
      }
    },

    /** The current input turn is over (a gap, or the transcript says so). */
    inputEnd: endTurn,

    /** The bot's voice became audible in the meeting, or stopped. */
    outputAudible(on) {
      const t = now();
      if (on) {
        audible = true;
      } else if (audible) {
        audible = false;
        if (mode === 'chat' && windowUntil > 0) windowUntil = Math.min(Math.max(windowUntil, t + WINDOW_MS), lastNameAt + WINDOW_CAP_MS);
      }
      lastOutputAt = t;
    },

    /** The model produced output (heard or not): no pause yet. */
    outputActivity() { lastOutputAt = now(); },

    /** The page was armed while the model was already speaking unheard. */
    pageBusy() {
      if (!addressedThisTurn && now() > windowUntil) return;
      if (restartSent) return;
      restartSent = true;
      onInstruction(RESTART_INSTRUCTION);
    },

    /** Meet's active speaker changed (Recall speech_on). */
    speaker({ name } = {}) {
      currentSpeaker = label(name);
      if (currentSpeaker && heard.size < MAX_HEARD) heard.add(currentSpeaker);
      if (currentSpeaker && currentSpeaker !== lastNoted) pendingNote = currentSpeaker;
      else pendingNote = null;
      flushNote();
    },

    /** A delegation started on the sideband. */
    delegationStarted() { lastDelegationAt = now(); },

    /** A Meet chat message from a participant (never the bot itself). */
    chat({ name, text } = {}) {
      if (apply(matchCommand(text, { extraNames }))) return;
      const rest = afterLeadingName(text, extra);
      if (!rest || !tasksAllowed || mode === 'listen') return;
      const asker = label(name) || 'Unknown participant';
      const task = rest.slice(0, MAX_CHAT_TASK_CHARS);
      onChatTask({ text: task, asker });
      onThinking(`In the Meet chat "${asker}" asked: «${task.replace(/[«»]/g, '"')}». It went to the background work; its answer will be posted in the chat.`);
    },

    /** Switch from outside (Telegram /meet <mode>). */
    setMode: applyMode,

    allowDelegation() {
      if (!tasksAllowed || mode === 'listen') return false;
      return mode === 'talk' || now() <= windowUntil;
    },
    speakResults() { return mode === 'talk' || (mode === 'chat' && now() <= windowUntil); },
    postResults() { return mode !== 'listen'; },

    /** Called every ~250 ms: the turn gap, the window's end, notes and instructions due. */
    tick() {
      const t = now();
      if (turnText && t - lastDeltaAt > TURN_GAP_MS) endTurn();
      if (mode === 'chat' && armed && !audible && t > windowUntil) {
        armed = false;
        windowUntil = 0;
        onGate('close');
      }
      flushNote();
      flushInstruction();
    },

    snapshot() {
      return { mode, armed, audible, windowUntil, asker: askerLabel, modeLocked, tasksAllowed };
    },
  };
}

module.exports = {
  createMeetingBrain, findName, matchCommand, isStarterSpeaker, label, MODES, MODE_INSTRUCTIONS, RESTART_INSTRUCTION,
  WINDOW_MS, PAUSE_MS,
};
