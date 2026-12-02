'use strict';

/**
 * The speech form of a reply is what a TTS provider reads aloud and what it
 * receives over the network. Markdown read aloud is noise, code and tables
 * cannot be followed by ear, and anything secret must never reach the
 * provider. Each case below is one of those promises.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  toSpeakable, MAX_SPEECH_CHARS, TRAILER_RU, TRAILER_EN,
} = require('../lib/telegram/speakable');

describe('toSpeakable', () => {
  test('plain prose passes through without a trailer', () => {
    const r = toSpeakable('Готово. Заказ отправлен.');
    assert.equal(r.text, 'Готово. Заказ отправлен.');
    assert.equal(r.cut, false);
    assert.equal(r.dropped, false);
  });

  test('a fenced code block is dropped and the trailer says the rest is in the text', () => {
    const r = toSpeakable('Run this:\n```bash\nnpm test\nrm -rf /tmp/x\n```\nThen restart.');
    assert.ok(!r.text.includes('npm test'));
    assert.ok(!r.text.includes('```'));
    assert.ok(r.text.includes('Run this:'));
    assert.ok(r.text.includes('Then restart.'));
    assert.ok(r.text.endsWith(TRAILER_EN));
    assert.equal(r.dropped, true);
  });

  test('an unclosed fence drops everything after it', () => {
    const r = toSpeakable('Intro.\n```\ncode line\nmore code');
    assert.ok(r.text.startsWith('Intro.'));
    assert.ok(!r.text.includes('code line'));
  });

  test('inline code keeps its content without backticks', () => {
    const r = toSpeakable('Set `voiceReplies` to true.');
    assert.equal(r.text, 'Set voiceReplies to true.');
    assert.equal(r.dropped, false);
  });

  test('links keep their label, bare URLs vanish, and both count as dropped', () => {
    const r = toSpeakable('See [the PR](https://github.com/x/y/pull/5) or https://example.com/a?b=c for details.');
    assert.ok(r.text.includes('See the PR or'));
    assert.ok(!r.text.includes('http'));
    assert.ok(!r.text.includes('example.com'));
    assert.equal(r.dropped, true);
  });

  test('an image becomes its caption, never its path', () => {
    const r = toSpeakable('![Новый баннер](/tmp/polygram-attachments/x/banner.png)');
    assert.ok(r.text.startsWith('Новый баннер'));
    assert.ok(!r.text.includes('/tmp'));
  });

  test('list items become separate sentences', () => {
    const r = toSpeakable('Plan:\n- buy milk\n- call Sasha\n1. ship the PR\n- [x] done item');
    assert.equal(r.text, 'Plan:\nbuy milk.\ncall Sasha.\nship the PR.\ndone item.');
  });

  test('headings, emphasis and quotes lose their markers', () => {
    const r = toSpeakable('## Итог\n**Главное:** _всё_ ~~не~~ работает.\n> цитата');
    assert.equal(r.text, 'Итог.\nГлавное: всё не работает.\nцитата');
  });

  test('snake_case identifiers keep their underscores', () => {
    const r = toSpeakable('The field is turn_id here.');
    assert.equal(r.text, 'The field is turn_id here.');
  });

  test('a table is dropped', () => {
    const r = toSpeakable('Prices:\n| item | price |\n|---|---|\n| tea | 5 |\nThat is all.');
    assert.ok(!r.text.includes('|'));
    assert.ok(!r.text.includes('tea'));
    assert.ok(r.text.startsWith('Prices:\nThat is all.'));
    assert.equal(r.dropped, true);
  });

  test('a horizontal rule is dropped silently', () => {
    const r = toSpeakable('One.\n---\nTwo.');
    assert.equal(r.text, 'One.\nTwo.');
    assert.equal(r.dropped, false);
  });

  test('emoji are removed', () => {
    const r = toSpeakable('Готово 🎉👍🏽 отлично ❤️');
    assert.equal(r.text, 'Готово отлично');
  });

  test('SSML-like and HTML tags are stripped so the provider cannot interpret them', () => {
    const r = toSpeakable('Hello <break time="10s"/> world <speak>loud</speak> <b>bold</b>.');
    assert.ok(!r.text.includes('<'));
    assert.ok(!r.text.includes('break'));
    assert.ok(r.text.includes('Hello world loud bold.'));
  });

  test('mixed Russian and English keeps both scripts', () => {
    const r = toSpeakable('Заказ в Shopify обновлён, задача в Notion закрыта.');
    assert.equal(r.text, 'Заказ в Shopify обновлён, задача в Notion закрыта.');
  });

  test('text that is only code says nothing', () => {
    const r = toSpeakable('```js\nconsole.log(1)\n```');
    assert.equal(r.text, '');
  });

  test('empty, whitespace and non-string input say nothing', () => {
    assert.equal(toSpeakable('').text, '');
    assert.equal(toSpeakable('   \n ').text, '');
    assert.equal(toSpeakable(null).text, '');
    assert.equal(toSpeakable('🎉 👍').text, '');
  });

  test('long text is cut at the last sentence boundary within the cap, with the Russian trailer', () => {
    const sentence = 'Это одно предложение про заказ номер сорок два. ';
    const r = toSpeakable(sentence.repeat(60));
    assert.ok(r.text.length <= MAX_SPEECH_CHARS, `length ${r.text.length}`);
    assert.equal(r.cut, true);
    assert.ok(r.text.endsWith(`сорок два.\n${TRAILER_RU}`));
  });

  test('English text gets the English trailer', () => {
    const r = toSpeakable('This is one sentence about order forty-two. '.repeat(60));
    assert.ok(r.text.length <= MAX_SPEECH_CHARS);
    assert.ok(r.text.endsWith(`forty-two.\n${TRAILER_EN}`));
  });

  test('a single sentence longer than the cap is cut at a word boundary', () => {
    const r = toSpeakable('word '.repeat(600).trim());
    assert.ok(r.text.length <= MAX_SPEECH_CHARS);
    assert.equal(r.cut, true);
    assert.ok(!/wor$/.test(r.text.split('\n')[0]));
  });

  test('a cut with no sentence or word boundary, plus the trailer, stays within the cap', () => {
    const r = toSpeakable('a'.repeat(2000));
    assert.equal(r.cut, true);
    assert.ok(r.text.length <= MAX_SPEECH_CHARS, `length ${r.text.length}`);
  });

  test('a cut never splits a surrogate pair', () => {
    for (const text of ['𝔸'.repeat(1000), `x${'𝔸'.repeat(1000)}`]) {
      const r = toSpeakable(text);
      assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(r.text), 'lone high surrogate');
      assert.ok(!/(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(r.text), 'lone low surrogate');
      assert.ok(r.text.length <= MAX_SPEECH_CHARS);
    }
  });

  test('an sk- key inside inline code never reaches the speech text', () => {
    const key = 'sk-proj-AbCdEf1234567890abcdefGHIJKL1234567890';
    const r = toSpeakable(`Use \`${key}\` for the call.`);
    assert.ok(!r.text.includes(key));
    assert.ok(!r.text.includes('sk-proj'));
    assert.ok(!r.text.includes('redacted'));
    assert.ok(r.text.includes('Use'));
  });

  test('a secret the agent flagged with [redact:] is not spoken where the reply repeats it', () => {
    // Worded so the detector alone does not catch it: only the agent's flag does.
    const text = 'Saved it. The door code is tulip-garden-42, keep it safe.';
    assert.ok(toSpeakable(text).text.includes('tulip-garden-42'));
    const r = toSpeakable(text, { redactions: ['tulip-garden-42'] });
    assert.ok(!r.text.includes('tulip'));
    assert.ok(r.text.includes('keep it safe'));
  });

  test('a key that only becomes whole once markdown is stripped is masked too', () => {
    for (const text of [
      'Key: sk-proj-**AbCdEf1234567890abcdefGHIJKL1234567890** ok',
      'Key: sk-ant-api03-abcdefghij`klmnopqrstuvwxyz0123456789ABCDEFGH` ok',
      'Key: s*k-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH* ok',
    ]) {
      const r = toSpeakable(text);
      assert.ok(!/sk-(proj|ant)/.test(r.text), `leaked: ${r.text}`);
      assert.ok(!r.text.includes('redacted'), r.text);
      assert.ok(r.text.startsWith('Key:'));
    }
  });

  test('an Anthropic key in prose is removed too', () => {
    const r = toSpeakable('Key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH is set.');
    assert.ok(!r.text.includes('sk-ant'));
    assert.ok(!r.text.includes('redacted'));
  });
});

// A live call's task result is the talker's reference for a dialogue about
// it (Ivan, 2026-12-02: "there is no dialogue"): more of it, and a table's
// rows as plain lines, since "and the second one?" may be about a row.
describe('toSpeakable for a call\'s reference text', () => {
  test('maxChars raises the cap; the default stays the voice note\'s', () => {
    const long = Array.from({ length: 60 }, (_, i) => `Предложение номер ${i + 1} про заказы и деньги.`).join(' ');
    assert.ok(toSpeakable(long).text.length <= MAX_SPEECH_CHARS);
    const wide = toSpeakable(long, { maxChars: 3000 });
    assert.ok(wide.text.length > MAX_SPEECH_CHARS && wide.text.length <= 3000, String(wide.text.length));
  });

  test('keepTables reads a table\'s rows as plain lines instead of dropping them', () => {
    const md = 'Расходы на рекламу:\n\n| Канал | Сумма |\n|---|---|\n| Meta | 1 200 |\n| Google | 800 |';
    assert.doesNotMatch(toSpeakable(md).text, /Meta/);
    const kept = toSpeakable(md, { keepTables: true }).text;
    assert.match(kept, /Канал — Сумма/);
    assert.match(kept, /Meta — 1 200/);
    assert.match(kept, /Google — 800/);
    assert.doesNotMatch(kept, /\||---/);
  });
});
