/**
 * Per-call speaker label tracker shared by both voice engines.
 *
 * Tracks diarizer speaker ids (`speaker_0`, `speaker_1`, …) over one live
 * call for labels only (talker context, transcript, and `"Name: …"` task
 * prefixes). Labels never change caller identity, rights, or confirmation:
 *   - the first non-empty speaker id defaults to the caller;
 *   - a new unnamed voice triggers `onNewSpeaker` once when it persists
 *     (≥ 2 segments or ≥ 6 words within 20 s);
 *   - `taskSpeakerLabel()` returns null for the caller (and on single-speaker
 *     calls or diarizer errors), the companion's name when named, or
 *     `'Unknown speaker'` when unnamed;
 *   - `nameSpeaker()` binds labels from explicit tool calls or standalone
 *     self-introductions on unknown speakers (`extractIntroducedName`);
 *   - `noteDiarizerError()` clears the active label so a diarizer outage or
 *     timeout falls back cleanly to unprefixed caller tasks.
 */

'use strict';

const PERSISTENCE_WINDOW_MS = 20_000;
const PERSISTENCE_SEGMENTS = 2;
const PERSISTENCE_WORDS = 6;
const UNKNOWN_LABEL = 'Unknown speaker';

const MAX_SPEAKER_NAME_CHARS = 40;
const STRESS_MARK = /\u0301/g;
const PERSON_NAME = /^\p{L}[\p{L}'-]*(?: [\p{L}][\p{L}'-]*){0,2}$/u;
const CONTROL_CHARS = /[\r\n\x00-\x1F\x7F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

const PLACEHOLDERS = new Set([
  'unknown', 'guest', 'user', 'caller', 'speaker', 'stranger', 'anonymous', 'someone', 'nobody',
  'неизвестный', 'неизвестная', 'гость', 'пользователь', 'звонящий', 'собеседник', 'аноним',
]);

// Practical Russian Cyrillic → Latin map so "Иван" and "Ivan" match as the same label.
const RU_TO_LATIN = Object.freeze({
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
});

// Common conversational words that must never be accepted as a speaker name
// in deterministic introduction extraction.
const NON_NAMES = new Set([
  'да', 'нет', 'не', 'ага', 'угу', 'ок', 'окей', 'хорошо', 'ладно', 'спасибо',
  'привет', 'здравствуйте', 'алло', 'слушаю', 'пожалуйста', 'пока', 'готов',
  'готова', 'занят', 'занята', 'тут', 'здесь', 'дома', 'срочно', 'важно',
  'проверь', 'скажи', 'сделай', 'отправь', 'посмотри', 'давай', 'можно',
  'нужно', 'надо', 'сейчас', 'потом', 'всё', 'все', 'это', 'я', 'мы', 'вы',
  'он', 'она', 'они', 'кто', 'что', 'где', 'когда', 'как', 'просто', 'тоже',
  'yes', 'no', 'not', 'yeah', 'yep', 'nope', 'ok', 'okay', 'sure', 'thanks',
  'thank', 'hello', 'hi', 'hey', 'bye', 'ready', 'busy', 'here', 'home',
  'urgent', 'checking', 'looking', 'working', 'calling', 'asking', 'just',
  'also', 'me', 'we', 'you', 'he', 'she', 'they', 'who', 'what', 'fine',
  'good', 'great', 'right', 'please', 'sorry', 'wait', 'hold',
]);

// Standalone self-introduction patterns (RU and EN). Must be followed by
// end-of-clause punctuation or end-of-string (not a verb/possessive subject
// like "это Дина просила..." or "this is Ivan's order"), and never a question.
// Bounded non-ambiguous filler repetition keeps matching strictly linear-time.
const INTRO_PATTERNS = [
  /(?:^|[,!.—–;]\s*)(?:(?:привет|здравствуй(?:те)?|алло|а|ну|да|нет)(?:\s*,\s*|\s+)){0,3}(?:меня\s+зовут|с\s+вами|это|я)\s+(?!не(?![\p{L}]))([\p{L}][\p{L}'-]*(?:\s+[\p{L}][\p{L}'-]*)?)(?=\s*(?:$|[,!.—–;]))/giu,
  /(?:^|[,!.—–;]\s*)(?:(?:hi|hey|hello|actually|no|yes|well)(?:\s*,\s*|\s+)){0,3}(?:my\s+name\s+is|this\s+is|i'?m|i\s+am|it'?s)\s+(?!not(?![\p{L}]))([\p{L}][\p{L}'-]*(?:\s+[\p{L}][\p{L}'-]*)?)(?=\s*(?:$|[,!.—–;]))/giu,
];

function cleanSpeakerName(raw) {
  if (typeof raw !== 'string') return null;
  if (/[\r\n\x00-\x1F\x7F]/.test(raw)) return null;
  const cleaned = raw.replace(STRESS_MARK, '').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > MAX_SPEAKER_NAME_CHARS) return null;
  if (!PERSON_NAME.test(cleaned)) return null;
  const words = cleaned.toLowerCase().split(' ');
  if (PLACEHOLDERS.has(cleaned.toLowerCase()) || words.every((w) => PLACEHOLDERS.has(w))) return null;
  return cleaned;
}

function nameKeys(text) {
  const base = String(text || '').replace(CONTROL_CHARS, ' ').replace(STRESS_MARK, '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!base) return [];
  let latin = '';
  for (const ch of base) latin += Object.hasOwn(RU_TO_LATIN, ch) ? RU_TO_LATIN[ch] : ch;
  latin = latin.replace(/\s+/g, ' ').trim();
  return latin && latin !== base ? [base, latin] : [base];
}

function samePerson(a, b) {
  const keysA = nameKeys(a);
  if (!keysA.length) return false;
  const setB = new Set(nameKeys(b));
  return keysA.some((k) => setB.has(k));
}

function isValidExtractedName(candidate) {
  const clean = cleanSpeakerName(candidate);
  if (!clean) return null;
  const words = clean.split(' ');
  if (words.length > 2) return null;
  if (words.some((w) => NON_NAMES.has(w.toLowerCase()))) return null;
  const capitalized = words.every((w) => w[0] && w[0] === w[0].toUpperCase() && w[0] !== w[0].toLowerCase());
  if (!capitalized) return null;
  return clean;
}

/**
 * Deterministically extracts a self-introduced speaker name from a complete
 * diarized utterance. Only called for unknown speakers (never to rebind an
 * already-bound caller or named speaker). Takes the last positive match so
 * "Нет, я не Дина, я Саша" yields "Саша".
 */
function extractIntroducedName(text, { awaitingName = false } = {}) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const trimmed = text.trim();

  let best = null;
  let bestIndex = -1;
  for (const re of INTRO_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(trimmed)) !== null) {
      const candidate = isValidExtractedName(m[1]);
      if (candidate && m.index >= bestIndex) {
        best = candidate;
        bestIndex = m.index;
      }
    }
  }
  if (best) return best;

  if (awaitingName) {
    const bare = trimmed.replace(/^[—–\s]+|[.!?,;:\s]+$/g, '');
    const candidate = isValidExtractedName(bare);
    if (candidate) return candidate;
  }
  return null;
}

function wordCount(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

/**
 * @param {object} opts
 * @param {string} [opts.callerName]
 * @param {() => number} [opts.now]
 * @param {(info: { speakerId: string }) => void} [opts.onNewSpeaker]
 * @param {(info: { speakerId: string, kind: 'caller'|'named', name: string }) => void} [opts.onSpeakerSwitch]
 * @param {(info: { speakerId: string, kind: 'caller'|'named', name: string, source: string }) => void} [opts.onSpeakerNamed]
 */
function createSpeakerTracker({
  callerName = '',
  now = Date.now,
  onNewSpeaker = () => {},
  onSpeakerSwitch = () => {},
  onSpeakerNamed = () => {},
} = {}) {
  const cleanCaller = cleanSpeakerName(callerName) || String(callerName || '').trim() || 'Caller';
  const records = new Map(); // speakerId → { id, kind, name, events: [{ at, words }], prompted, askDelivered }
  let activeSpeakerId = null;
  let awaitingNameFor = null;

  function ensureRecord(speakerId) {
    let rec = records.get(speakerId);
    if (rec) return rec;
    if (records.size === 0) {
      rec = {
        id: speakerId,
        kind: 'caller',
        name: cleanCaller,
        events: [],
        prompted: false,
        askDelivered: false,
      };
    } else {
      rec = {
        id: speakerId,
        kind: 'unknown',
        name: null,
        events: [],
        prompted: false,
        askDelivered: false,
      };
    }
    records.set(speakerId, rec);
    return rec;
  }

  function isPersistent(rec, t) {
    rec.events = rec.events.filter((e) => t - e.at <= PERSISTENCE_WINDOW_MS);
    if (rec.events.length >= PERSISTENCE_SEGMENTS) return true;
    const totalWords = rec.events.reduce((sum, e) => sum + e.words, 0);
    return totalWords >= PERSISTENCE_WORDS;
  }

  function bindRecord(rec, clean, source) {
    const isCaller = samePerson(clean, cleanCaller);
    if (rec.kind === 'caller') {
      if (!isCaller) return { named: false };
      if (awaitingNameFor === rec.id) awaitingNameFor = null;
      onSpeakerNamed({ speakerId: rec.id, kind: 'caller', name: cleanCaller, source });
      return { named: true, speakerId: rec.id, kind: 'caller', name: cleanCaller };
    }
    rec.kind = isCaller ? 'caller' : 'named';
    rec.name = isCaller ? cleanCaller : clean;
    if (awaitingNameFor === rec.id) awaitingNameFor = null;
    onSpeakerNamed({ speakerId: rec.id, kind: rec.kind, name: rec.name, source });
    return { named: true, speakerId: rec.id, kind: rec.kind, name: rec.name };
  }

  function findTarget({ targetId = null, previousName = null } = {}) {
    if (targetId && records.has(targetId)) return records.get(targetId);
    if (previousName) {
      const cleanPrev = cleanSpeakerName(previousName);
      if (cleanPrev) {
        for (const rec of records.values()) {
          if (rec.kind === 'named' && rec.name && samePerson(rec.name, cleanPrev)) return rec;
        }
      }
    }
    if (awaitingNameFor && records.has(awaitingNameFor) && records.get(awaitingNameFor).kind === 'unknown') {
      return records.get(awaitingNameFor);
    }
    const unknowns = [...records.values()].filter((r) => r.kind === 'unknown');
    if (unknowns.length) return unknowns[unknowns.length - 1];
    if (activeSpeakerId && records.has(activeSpeakerId)) {
      const active = records.get(activeSpeakerId);
      if (active.kind !== 'caller') return active;
    }
    return null;
  }

  /**
   * Binds a speaker label from an explicit tool call or deterministic intro.
   */
  function nameSpeaker(rawName, { previousName = null, targetId = null, source = 'tool' } = {}) {
    const clean = cleanSpeakerName(rawName);
    if (!clean) return { named: false };
    if (records.size === 0) {
      if (samePerson(clean, cleanCaller)) {
        return { named: true, pending: true, name: cleanCaller };
      }
      return { named: false };
    }
    const target = findTarget({ targetId, previousName });
    if (!target) return { named: false };
    return bindRecord(target, clean, source);
  }

  /**
   * Consumes one diarized utterance's segments: `[{ speakerId, text, startSec?, endSec?, durationSec? }]`.
   * Returns the dominant speaker record for this utterance (or null if empty).
   */
  function observeUtterance(segments) {
    if (!Array.isArray(segments) || !segments.length) return null;
    const t = now();
    const scores = new Map(); // speakerId → { duration, words, order }
    const justNamed = new Set();
    let order = 0;

    for (const seg of segments) {
      if (!seg || typeof seg.speakerId !== 'string' || !seg.speakerId) continue;
      const text = typeof seg.text === 'string' ? seg.text.trim() : '';
      const words = wordCount(text);
      const duration = Number.isFinite(seg.durationSec) ? Math.max(0, seg.durationSec)
        : (Number.isFinite(seg.startSec) && Number.isFinite(seg.endSec) ? Math.max(0, seg.endSec - seg.startSec) : 0);
      if (!words && duration <= 0) continue;

      const rec = ensureRecord(seg.speakerId);
      rec.events.push({ at: t, words });

      if (rec.kind === 'unknown' && text) {
        const intro = extractIntroducedName(text, { awaitingName: awaitingNameFor === rec.id });
        if (intro) {
          bindRecord(rec, intro, 'fallback');
          justNamed.add(rec.id);
        }
      }

      if (rec.kind === 'unknown' && !rec.prompted && isPersistent(rec, t)) {
        rec.prompted = true;
        awaitingNameFor = rec.id;
        onNewSpeaker({ speakerId: rec.id });
      }

      order += 1;
      const prev = scores.get(seg.speakerId) || { duration: 0, words: 0, order: 0 };
      scores.set(seg.speakerId, { duration: prev.duration + duration, words: prev.words + words, order });
    }

    if (!scores.size) return null;
    let winnerId = null;
    let bestScore = null;
    for (const [id, score] of scores) {
      if (!bestScore
        || score.duration > bestScore.duration + 0.05
        || (Math.abs(score.duration - bestScore.duration) <= 0.05 && score.words > bestScore.words)
        || (Math.abs(score.duration - bestScore.duration) <= 0.05 && score.words === bestScore.words && score.order > bestScore.order)) {
        winnerId = id;
        bestScore = score;
      }
    }

    const prevActive = activeSpeakerId;
    activeSpeakerId = winnerId;
    const winner = records.get(winnerId);
    if (winner && winnerId !== prevActive && !justNamed.has(winnerId)
      && (winner.kind === 'caller' || winner.kind === 'named') && records.size > 1) {
      onSpeakerSwitch({ speakerId: winnerId, kind: winner.kind, name: winner.name });
    }
    return winner || null;
  }

  /**
   * Clears the active label after a diarizer error, skip, or settle timeout so
   * tasks fall back cleanly to unprefixed caller text.
   */
  function noteDiarizerError() {
    activeSpeakerId = null;
  }

  /**
   * Optional label prefix for a submitted task (`"Дина"` or `"Unknown speaker"`),
   * or null when the caller is speaking, only one voice was heard, or diarization
   * is unavailable.
   */
  function taskSpeakerLabel() {
    if (!activeSpeakerId || !records.has(activeSpeakerId)) return null;
    const rec = records.get(activeSpeakerId);
    if (rec.kind === 'caller') return null;
    if (rec.kind === 'named' && rec.name) return rec.name;
    return UNKNOWN_LABEL;
  }

  function labelFor(speakerId) {
    const rec = speakerId ? records.get(speakerId) : null;
    if (!rec) return cleanCaller;
    if (rec.kind === 'unknown') return UNKNOWN_LABEL;
    return rec.name || cleanCaller;
  }

  function activeLabel() {
    return activeSpeakerId && records.has(activeSpeakerId) ? labelFor(activeSpeakerId) : cleanCaller;
  }

  /** Returns the speakerId waiting for a one-time ask-who prompt (ElevenLabs shim). */
  function pendingAskWho() {
    if (!awaitingNameFor) return null;
    const rec = records.get(awaitingNameFor);
    return rec && rec.kind === 'unknown' && rec.prompted && !rec.askDelivered ? rec.id : null;
  }

  function markAskWhoDelivered(speakerId) {
    const rec = speakerId ? records.get(speakerId) : null;
    if (rec) rec.askDelivered = true;
  }

  return {
    observeUtterance,
    nameSpeaker,
    noteDiarizerError,
    taskSpeakerLabel,
    labelFor,
    activeLabel,
    activeSpeakerId: () => activeSpeakerId,
    hasMultipleSpeakers: () => records.size > 1,
    pendingAskWho,
    markAskWhoDelivered,
    snapshot: () => ({
      activeSpeakerId,
      awaitingNameFor,
      speakers: [...records.values()].map((r) => ({ id: r.id, kind: r.kind, name: r.name, prompted: r.prompted })),
    }),
  };
}

module.exports = {
  createSpeakerTracker,
  extractIntroducedName,
  cleanSpeakerName,
  samePerson,
  PERSISTENCE_WINDOW_MS,
  PERSISTENCE_SEGMENTS,
  PERSISTENCE_WORDS,
  UNKNOWN_LABEL,
};
