/**
 * Speech form of a delivered reply.
 *
 * A voice reply reads the turn's text reply aloud, and Telegram markdown read
 * aloud is noise: backticks, pipes, URLs, emoji names. `toSpeakable` turns the
 * reply into plain sentences a TTS model can read, drops what cannot be heard
 * usefully (code blocks, tables, links) and caps the length. When it had to
 * cut or drop something, it appends one short trailer pointing at the text
 * reply, which still carries everything.
 *
 * Secrets are masked first: the delivered text is only scrubbed when it is
 * written to the database, and the speech text goes to a third-party TTS
 * provider. Literals the agent flagged with `[redact:…]` are removed as well,
 * and the detector runs again on the result, because stripping markdown can
 * join the halves of a key that formatting had split.
 *
 * Numbers, dates and currency are left as written. Rule-based Russian number
 * spelling gets case agreement wrong; the TTS model does better.
 */

'use strict';

const { sanitizeForDurableWrite } = require('../secret-detect');

// About 100 seconds of Russian speech.
const MAX_SPEECH_CHARS = 1500;
const TRAILER_RU = 'Остальное — в тексте.';
const TRAILER_EN = 'The rest is in the text.';

const CYRILLIC_RE = /[Ѐ-ӿ]/;
const REDACTED_RE = /‹redacted:[a-z-]+›/g;
const FENCE_RE = /^\s*(```|~~~)/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const RULE_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const HEADING_RE = /^\s*#{1,6}\s+/;
const QUOTE_RE = /^\s*(>\s?)+/;
const LIST_RE = /^\s*(?:[-*+•]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?/;
const IMAGE_RE = /!\[([^\]]*)\]\([^)]*\)/g;
const LINK_RE = /\[([^\]]*)\]\([^)]*\)/g;
const AUTOLINK_RE = /<(?:https?:\/\/|mailto:)[^<>\s]*>/gi;
const BARE_URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()]+/gi;
const TAG_RE = /<\/?[A-Za-z][^<>]*>/g;
const INLINE_CODE_RE = /`+([^`]*?)`+/g;
const EMOJI_RE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}️‍⃣]/gu;
const END_PUNCT_RE = /[.!?…:;,]$/;
const SENTENCE_END_RE = /[.!?…](?=\s|$)|\n/g;

function stripInline(line, flags) {
  let out = line;
  out = out.replace(IMAGE_RE, (_, caption) => ` ${caption} `);
  out = out.replace(LINK_RE, (_, label) => { flags.dropped = true; return label; });
  out = out.replace(AUTOLINK_RE, () => { flags.dropped = true; return ' '; });
  out = out.replace(BARE_URL_RE, () => { flags.dropped = true; return ' '; });
  out = out.replace(INLINE_CODE_RE, (_, code) => code);
  out = out.replace(TAG_RE, ' ');
  out = out.replace(/\*\*|__|~~/g, '');
  // Single-character emphasis only where it wraps a word, so snake_case
  // identifiers keep their underscores.
  out = out.replace(/(^|[\s(])[*_]([^\s*_](?:[^*_]*[^\s*_])?)[*_](?=[\s).,!?:;…]|$)/g, '$1$2');
  out = out.replace(/\*/g, '');
  out = out.replace(EMOJI_RE, '');
  return out.replace(/[ \t]+/g, ' ').replace(/ ([.,!?…:;])/g, '$1').trim();
}

function asSentence(text) {
  return END_PUNCT_RE.test(text) ? text : `${text}.`;
}

function capAtSentence(text, budget) {
  if (text.length <= budget) return { text, cut: false };
  const head = text.slice(0, budget);
  let end = -1;
  for (const m of head.matchAll(SENTENCE_END_RE)) end = m.index + m[0].length;
  if (end <= 0) {
    const space = head.lastIndexOf(' ');
    end = space > 0 ? space : budget;
  }
  // A cut between the halves of a surrogate pair would leave a lone half.
  const last = head.charCodeAt(end - 1);
  if (last >= 0xD800 && last <= 0xDBFF) end -= 1;
  return { text: head.slice(0, end).trim(), cut: true };
}

function maskSecrets(text, redactions) {
  let out = text;
  for (const secret of redactions) {
    if (typeof secret === 'string' && secret.trim()) out = out.split(secret).join(' ');
  }
  return sanitizeForDurableWrite(out).text.replace(REDACTED_RE, ' ');
}

/**
 * @param {string} text  the delivered reply text (already parsed: inline tags gone)
 * @param {{ redactions?: string[], maxChars?: number, keepTables?: boolean }} [opts]
 *   `redactions`: literals the agent flagged as secret. `maxChars`: the cap
 *   (the voice note's by default). `keepTables`: a table's rows become plain
 *   lines, cells joined by " — ", instead of being dropped (a live call's
 *   reference text, which the talker answers follow-ups from).
 * @returns {{ text: string, cut: boolean, dropped: boolean }} empty `text`
 *   means there is nothing to say aloud
 */
function toSpeakable(text, { redactions = [], maxChars = MAX_SPEECH_CHARS, keepTables = false } = {}) {
  if (typeof text !== 'string' || !text.trim()) return { text: '', cut: false, dropped: false };
  const flags = { dropped: false };
  const secrets = Array.isArray(redactions) ? redactions : [];

  const masked = maskSecrets(text, secrets);

  const lines = [];
  let inFence = false;
  for (const raw of masked.split(/\r?\n/)) {
    if (FENCE_RE.test(raw)) {
      inFence = !inFence;
      flags.dropped = true;
      continue;
    }
    if (inFence) continue;
    if (RULE_RE.test(raw)) continue;
    if (raw.includes('|') && TABLE_SEPARATOR_RE.test(raw)) { if (!keepTables) flags.dropped = true; continue; }
    let line = raw;
    if (TABLE_ROW_RE.test(raw)) {
      if (!keepTables) { flags.dropped = true; continue; }
      line = raw.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()).filter(Boolean).join(' — ');
    }
    let sentence = false;
    if (HEADING_RE.test(line)) { line = line.replace(HEADING_RE, ''); sentence = true; }
    line = line.replace(QUOTE_RE, '');
    if (LIST_RE.test(line)) { line = line.replace(LIST_RE, ''); sentence = true; }
    line = stripInline(line, flags);
    if (!line) continue;
    lines.push(sentence ? asSentence(line) : line);
  }

  const body = maskSecrets(lines.join('\n'), secrets).replace(/[ \t]+/g, ' ').trim();
  if (!body) return { text: '', cut: false, dropped: flags.dropped };

  const trailer = CYRILLIC_RE.test(body) ? TRAILER_RU : TRAILER_EN;
  // Room for the trailer, its newline, and the period asSentence may add.
  const capped = capAtSentence(body, maxChars - trailer.length - 2);
  if (!capped.text) return { text: '', cut: true, dropped: flags.dropped };
  const needsTrailer = capped.cut || flags.dropped;
  return {
    text: needsTrailer ? `${asSentence(capped.text)}\n${trailer}` : capped.text,
    cut: capped.cut,
    dropped: flags.dropped,
  };
}

module.exports = {
  toSpeakable,
  MAX_SPEECH_CHARS,
  TRAILER_RU,
  TRAILER_EN,
};
