'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { freshDb, cleanupDb } = require('./helpers/db-fixture');
const { createExternalJobService } = require('../lib/external-jobs/service');
const { createExternalJobDispatch } = require('../lib/external-jobs/dispatch');
const { createMailboxService } = require('../lib/mailbox/service');
const envelope = require('../lib/mailbox/envelope');
const { createRichSender } = require('../lib/telegram/rich-send');

const routes = { orchestrator: { chatId: '-1001', threadId: '11' }, marketing: { chatId: '-1001', threadId: '12' } };
const session = (role) => `${routes[role].chatId}:${routes[role].threadId}`;
const resolveTarget = (route) => ({ chatId: route.chatId, threadId: route.threadId, sessionKey: `${route.chatId}:${route.threadId}` });
// Session names open their topics; t.me/c drops the chat's -100 prefix.
const ORCH = '<a href="https://t.me/c/1/11">orchestrator</a>';
const MKT = '<a href="https://t.me/c/1/12">marketing</a>';
// The links to a proven card: the twin of a sender copy, the question of an answer.
const OPEN = (thread, id) => ` · <a href="https://t.me/c/1/${thread}/${id}">↗ open</a>`;
const QUESTION = (thread, id) => ` · <a href="https://t.me/c/1/${thread}/${id}">↗ question</a>`;
const settle = async () => { for (let n = 0; n < 10; n++) await new Promise(setImmediate); };

function fixture(t, { mirror, send, turn, jobs: jobSettings = {}, systemSenders, rich = false } = {}) {
  const { db, dbPath } = freshDb('mailbox-mirror');
  const posts = []; const errors = []; const turns = [];
  const config = { bot: { externalJobs: { enabled: true, routes: structuredClone(routes), ...jobSettings }, mailbox: {
    enabled: true, roles: { orchestrator: { about: 'Strategy' }, marketing: { about: 'Campaigns' } },
    allow: { orchestrator: ['*'] }, ...(mirror === undefined ? {} : { mirror }), ...(systemSenders ? { systemSenders } : {}),
  } } };
  const f = { db, posts, errors, turns };
  const jobs = createExternalJobService({ config, db, botName: 'test', resolveTarget,
    dispatch: createExternalJobDispatch({ dispatchExternalEvent: (o, run) => run(), getMailbox: () => f.mailbox,
      runtime: { dispatch: async (job, hooks) => { hooks.onSend?.(); turns.push(job.requestId); return (turn || (async () => ({ outcome: 'succeeded', inactive: true })))(job); } } }),
    deliverPart: async () => ({ messageId: 1 }), logger: { error() {} } });
  const bot = { name: 'bot' };
  const tg = async (b, method, params, meta) => {
    assert.equal(b, bot);
    posts.push({ method, params, meta, committed: db.raw.prepare('SELECT count(*) n FROM external_jobs').get().n });
    // The receipt echoes the destination, as the Bot API does.
    return (send || (async () => ({ message_id: posts.length, chat: { id: Number(params.chat_id) },
      ...(params.message_thread_id == null ? {} : { message_thread_id: Number(params.message_thread_id) }) })))(params);
  };
  const sendRich = rich ? createRichSender({ tg, botName: 'test', insertSentRow: (row) => db.insertMessage(row) }) : undefined;
  const make = () => createMailboxService({ config, db, botName: 'test', jobs, resolveTarget, bot, tg, sendRich, logger: { error: (m) => errors.push(m), warn() {} } });
  f.mailbox = make();
  // A daemon restart: the old mailbox stops and a new one over the same
  // database starts.
  f.restart = () => { f.mailbox.stop(); f.mailbox = make(); f.mailbox.start(); };
  f.row = (id) => db.raw.prepare('SELECT * FROM mailbox_messages WHERE id=?').get(id);
  f.jobs = jobs; jobs.start();
  t.after(() => { f.mailbox.stop(); jobs.stop(); cleanupDb(dbPath, db); });
  f.token = (role) => { f.mailbox.noteHumanPrompt(session(role)); return f.mailbox.scope(session(role)); };
  return f;
}

test('mailbox mirrors expose raw prompt lines instead of one collapsed details card', async (t) => {
  const f = fixture(t, { mirror: 'both', rich: true });
  const body = 'Literal <b>task</b> & **raw**\nRun `tasks umi show id`';
  const request = { to: 'marketing', kind: 'ask', body, summary: 'Step B › Sub prices' };
  f.mailbox.send(f.token('orchestrator'), request);
  f.mailbox.send(f.token('orchestrator'), request);
  await settle();
  assert.equal(f.posts.length, 2);
  for (const [i, post] of f.posts.entries()) {
    assert.equal(post.method, 'sendRichMessage');
    assert.equal(post.params.message_thread_id, i ? '11' : '12');
    assert.equal(post.meta.strictDestination, true);
    assert.deepEqual(post.params.rich_message.blocks, [{ type: 'blockquote', blocks: [
      { type: 'paragraph', text: ['❓ ', { type: 'bold', text: 'Question' }, ' · ', { type: 'url', text: 'orchestrator', url: 'https://t.me/c/1/11' },
        ' → ', { type: 'url', text: 'marketing', url: 'https://t.me/c/1/12' },
        ...(i ? [' · ', { type: 'url', text: '↗ open', url: 'https://t.me/c/1/12/1' }] : [])] },
      { type: 'details', summary: 'Step B › Sub prices', is_open: false, blocks: [{ type: 'paragraph', text: body }] },
    ] }]);
  }
  const rows = f.db.raw.prepare('SELECT text, source FROM messages').all();
  assert.equal(rows.length, 2);
  for (const row of rows) { assert.match(row.text, /Question · \[orchestrator\]\(https:\/\/t\.me\/c\/1\/11\) → \[marketing\]/); assert.ok(row.text.replace(/\n> /g, '\n').includes(body)); }
});

test('rich mailbox content rejection sends one HTML fallback with the full stored body', async (t) => {
  const f = fixture(t, { rich: true, send: async (params) => { if (params.rich_message) throw { error_code: 400, description: 'Bad Request: invalid rich block' }; return { message_id: 1 }; } });
  f.mailbox.send(f.token('orchestrator'), { to: 'marketing', kind: 'tell', body: 'Text <&>' });
  await settle();
  assert.deepEqual(f.posts.map((p) => p.method), ['sendRichMessage', 'sendMessage']);
  assert.equal(f.posts[1].params.text, `📨 <b>${ORCH} → ${MKT}</b>\n<blockquote expandable>Text &lt;&amp;&gt;</blockquote>`);
  assert.equal(f.posts[1].meta.strictDestination, true);
});

test('derived rich summaries skip blank lines and cut whole characters; origin is literal', () => {
  const rich = envelope.renderRichMirror({ from_addr: 'system:agent-org', to_addr: 'role:prices', kind: 'tell', origin_name: 'Ivan <&>', body: `\n${'🙂'.repeat(100)}\nRest` });
  const [header, details] = rich[0].blocks;
  assert.deepEqual(header.text, ['📨 ', { type: 'bold', text: 'Message' }, ' · agent-org → prices · from Ivan <&>']);
  assert.equal(details.summary, `${'🙂'.repeat(79)}…`);
  assert.equal(details.is_open, false);
});

test('each message is mirrored once, as an HTML card, into the target topic after it commits', async (t) => {
  const f = fixture(t);
  const sent = f.mailbox.send(f.token('orchestrator'), { to: 'marketing', kind: 'ask', body: 'What is the Q3 budget?' });
  await settle();
  assert.equal(f.posts.length, 1);
  const [post] = f.posts;
  assert.equal(post.method, 'sendMessage');
  assert.deepEqual(post.params, { chat_id: '-1001', message_thread_id: '12', parse_mode: 'HTML', text: `❓ <b>${ORCH} asks ${MKT}</b>\n<blockquote expandable>What is the Q3 budget?</blockquote>` });
  assert.notEqual(post.meta.plainText, true); assert.equal(post.meta.strictDestination, true);
  assert.equal(post.meta.source, 'mailbox-mirror'); assert.equal(post.meta.sessionKey, session('marketing'));
  assert.equal(post.committed, 1, 'the post happens only after the row and its job are committed');
});

test('a reply is mirrored into the asker topic; duplicates and refusals are not mirrored', async (t) => {
  const f = fixture(t);
  const token = f.token('orchestrator');
  const question = f.mailbox.send(token, { to: 'marketing', kind: 'ask', body: 'Q' });
  f.mailbox.send(token, { to: 'marketing', kind: 'ask', body: 'Q' });
  assert.throws(() => f.mailbox.send(token, { to: 'orchestrator', kind: 'ask', body: 'self' }));
  const answer = f.mailbox.reply(f.mailbox.scope(session('marketing')), { inReplyTo: question.id, body: 'A' });
  await settle();
  assert.deepEqual(f.posts.map((post) => [post.params.message_thread_id, post.params.text]), [
    ['12', `❓ <b>${ORCH} asks ${MKT}</b>\n<blockquote expandable>Q</blockquote>`],
    ['11', `↩️ <b>${MKT} answered ${ORCH}</b>${QUESTION(12, 1)}\n<blockquote expandable>A</blockquote>`],
  ]);
});

test('the mirror carries the redacted body', async (t) => {
  const f = fixture(t);
  f.mailbox.send(f.token('orchestrator'), { to: 'marketing', kind: 'tell', body: 'Use AKIAABCDEFGHIJKLMNOP for uploads' });
  await settle();
  assert.doesNotMatch(f.posts[0].params.text, /AKIAABCDEFGHIJKLMNOP/);
});

test('deferred dispatch never mirrors again', async (t) => {
  let busy = true;
  const f = fixture(t, { turn: async () => (busy ? { deferred: true, reason: 'Session is busy' } : { outcome: 'succeeded', inactive: true }) });
  const sent = f.mailbox.send(f.token('orchestrator'), { to: 'marketing', kind: 'tell', body: 'FYI' });
  await f.jobs.tick(); await f.jobs.tick();
  busy = false; await f.jobs.tick();
  assert.deepEqual(f.turns, [`mailbox:${sent.id}`, `mailbox:${sent.id}`, `mailbox:${sent.id}`]);
  await settle();
  assert.equal(f.posts.length, 1);
});

test('a failed mirror is logged and never blocks delivery', async (t) => {
  const f = fixture(t, { send: async () => { throw Object.assign(new Error('Call to sendMessage failed!'), { error_code: 400, description: 'Bad Request: message thread not found' }); } });
  const sent = f.mailbox.send(f.token('orchestrator'), { to: 'marketing', kind: 'ask', body: 'Q' });
  assert.equal(sent.state, 'queued');
  await settle();
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0], new RegExp(`mirror of ${sent.id} failed: 400 Bad Request: message thread not found`), 'Telegram API text is logged; it is not user content');
  await f.jobs.tick();
  assert.deepEqual(f.turns, [`mailbox:${sent.id}`]);
  const g = fixture(t, { send: () => { throw new Error('synchronous transport failure'); } });
  assert.doesNotThrow(() => g.mailbox.send(g.token('orchestrator'), { to: 'marketing', kind: 'ask', body: 'Q' }));
  await settle();
  assert.equal(g.errors.length, 1);
});

test('mirror: false posts nothing', async (t) => {
  const f = fixture(t, { mirror: false });
  f.mailbox.send(f.token('orchestrator'), { to: 'marketing', kind: 'ask', body: 'Q' });
  await settle();
  assert.deepEqual(f.posts, []);
});

test('the mirror line is rendered from the stored row', () => {
  assert.equal(envelope.renderMirror({ id: 'm_1', kind: 'tell', from_addr: 'role:a', to_addr: 'role:b', body: 'hi' }), '📨 <b>a → b</b>\n<blockquote expandable>hi</blockquote>');
});

test('a send refused by its job submit posts no mirror', async (t) => {
  const f = fixture(t, { jobs: { maxPending: 1 } });
  const token = f.token('orchestrator');
  f.mailbox.send(token, { to: 'marketing', kind: 'ask', body: 'first' });
  assert.throws(() => f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'second' }), /queue full/);
  await settle();
  assert.deepEqual(f.posts.map((post) => post.params.text.split('\n')[1]), ['<blockquote expandable>first</blockquote>'], 'only a committed message is mirrored');
});

// The sender topic shows the same card and fallback as the target topic.

test('mirror "both" also posts a sender line into the sender topic, after the target mirror', async (t) => {
  const f = fixture(t, { mirror: 'both' });
  const sent = f.mailbox.send(f.token('orchestrator'), { to: 'marketing', kind: 'ask', body: 'What is the Q3 budget?' });
  await settle();
  assert.deepEqual(f.posts.map((post) => post.params), [
    { chat_id: '-1001', message_thread_id: '12', parse_mode: 'HTML', text: `❓ <b>${ORCH} asks ${MKT}</b>\n<blockquote expandable>What is the Q3 budget?</blockquote>` },
    { chat_id: '-1001', message_thread_id: '11', parse_mode: 'HTML', text: `❓ <b>${ORCH} asks ${MKT}</b>${OPEN(12, 1)}\n<blockquote expandable>What is the Q3 budget?</blockquote>` },
  ]);
  const sender = f.posts[1];
  assert.notEqual(sender.meta.plainText, true); assert.equal(sender.meta.strictDestination, true);
  assert.equal(sender.meta.source, 'mailbox-sender-mirror');
  assert.equal(sender.meta.sessionKey, session('orchestrator'), 'the post is attributed to the sender topic it lands in');
  assert.equal(sender.committed, 1, 'the sender line is posted only after the row and its job are committed');
});

test('mirror "both" mirrors a reply into both topics; duplicates are not mirrored again', async (t) => {
  const f = fixture(t, { mirror: 'both' });
  const token = f.token('orchestrator');
  const question = f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'Q' });
  f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'Q' });
  const ask = f.mailbox.send(token, { to: 'marketing', kind: 'ask', body: 'Budget?' });
  const answer = f.mailbox.reply(f.mailbox.scope(session('marketing')), { inReplyTo: ask.id, body: 'A' });
  await settle();
  assert.deepEqual(f.posts.map((post) => [post.params.message_thread_id, post.params.text]), [
    ['12', `📨 <b>${ORCH} → ${MKT}</b>\n<blockquote expandable>Q</blockquote>`],
    ['11', `📨 <b>${ORCH} → ${MKT}</b>${OPEN(12, 1)}\n<blockquote expandable>Q</blockquote>`],
    ['12', `❓ <b>${ORCH} asks ${MKT}</b>\n<blockquote expandable>Budget?</blockquote>`],
    ['11', `❓ <b>${ORCH} asks ${MKT}</b>${OPEN(12, 3)}\n<blockquote expandable>Budget?</blockquote>`],
    ['11', `↩️ <b>${MKT} answered ${ORCH}</b>${QUESTION(12, 3)}\n<blockquote expandable>A</blockquote>`],
    ['12', `↩️ <b>${MKT} answered ${ORCH}</b>${OPEN(11, 5)}\n<blockquote expandable>A</blockquote>`],
  ]);
});

test('mirror true and "target" never post into the sender topic', async (t) => {
  for (const mirror of [undefined, true, 'target']) {
    const f = fixture(t, { mirror });
    f.mailbox.send(f.token('orchestrator'), { to: 'marketing', kind: 'ask', body: 'Q' });
    await settle();
    assert.deepEqual(f.posts.map((post) => post.params.message_thread_id), ['12'], String(mirror));
  }
});

test('a system sender has no topic, so "both" posts only the target mirror', async (t) => {
  const f = fixture(t, { mirror: 'both', systemSenders: ['agent-org'] });
  const sent = f.mailbox.submit({ sender: 'agent-org', to: 'marketing', body: 'Task 42 is yours', key: 'k1' });
  await settle();
  assert.deepEqual(f.posts.map((post) => [post.params.message_thread_id, post.params.text]), [
    ['12', `📨 <b>agent-org → ${MKT}</b>\n<blockquote expandable>Task 42 is yours</blockquote>`],
  ]);
});

test('the sender HTML fallback carries the same redacted body as the target', async (t) => {
  const f = fixture(t, { mirror: 'both' });
  // Emoji are two UTF-16 units each, so a unit-based cut would split one.
  const body = `AKIAABCDEFGHIJKLMNOP ${'🙂'.repeat(400)}`;
  f.mailbox.send(f.token('orchestrator'), { to: 'marketing', kind: 'tell', body });
  await settle();
  const target = f.db.raw.prepare('SELECT body FROM mailbox_messages').get().body;
  const sender = f.posts[1].params.text.split('\n').slice(1).join('\n');
  assert.doesNotMatch(sender, /AKIAABCDEFGHIJKLMNOP/, 'the sender line is cut from the redacted text');
  assert.equal(sender, `<blockquote expandable>${target}</blockquote>`);
  const [targetHeader] = f.posts[0].params.text.split('\n');
  assert.equal(f.posts[1].params.text.split('\n')[0], `${targetHeader}${OPEN(12, 1)}`, 'the copy adds only its twin link');
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(sender), 'no emoji is split in half');
});

test('target cards escape the stored body and human origin without interpreting HTML or Markdown', () => {
  const text = envelope.renderMirror({ kind: 'tell', from_addr: 'system:agent-org', to_addr: 'role:prices', origin_name: 'Ivan <&>',
    body: 'Task <b>title</b> & **raw**\nRun `tasks umi show id`.' });
  assert.equal(text, '📨 <b>agent-org → prices · from Ivan &lt;&amp;&gt;</b>\n<blockquote expandable>Task &lt;b&gt;title&lt;/b&gt; &amp; **raw**\nRun `tasks umi show id`.</blockquote>');
});

const mirrorText = (html) => html.replace(/<\/?(?:b|blockquote)(?: expandable)?>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

test('HTML entity expansion does not truncate a valid 3500-byte mirror body', () => {
  const body = '&<>'.repeat(1166) + '&&';
  const html = envelope.renderMirror({ kind: 'tell', from_addr: 'role:a', to_addr: 'role:b', body });
  assert.equal(mirrorText(html), `📨 a → b\n${body}`);
  assert.ok(html.length > 4096, 'Telegram limits parsed text, not serialized HTML');
});

test('long target cards bound parsed text without cutting an entity or surrogate pair', () => {
  for (const body of ['&'.repeat(8000), '🙂'.repeat(4000), '<&🙂>'.repeat(1500)]) {
    const html = envelope.renderMirror({ kind: 'tell', from_addr: 'role:a', to_addr: 'role:b', body });
    const text = mirrorText(html);
    assert.ok(text.length <= 4096);
    assert.ok(text.endsWith('…'));
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text));
    assert.match(html, /<blockquote expandable>.*<\/blockquote>$/s);
    assert.doesNotMatch(html, /&(?!amp;|lt;|gt;)/);
  }
});

test('unbounded role names cannot overflow the header or consume the whole body budget', () => {
  const html = envelope.renderMirror({ kind: 'ask', from_addr: `role:${'<&🙂>'.repeat(2000)}`, to_addr: 'role:b', body: 'Task' });
  const text = mirrorText(html);
  assert.ok(text.length <= 4096);
  assert.ok(text.endsWith('\nTask'));
  assert.ok(text.split('\n')[0].length <= 512);
});

test('a relayed human origin appears on the system tell card and its body remains redacted', async (t) => {
  const f = fixture(t, { mirror: 'both', systemSenders: ['agent-org'] });
  f.mailbox.submit({ sender: 'agent-org', to: 'marketing', body: 'Use AKIAABCDEFGHIJKLMNOP', key: 'human', origin: { kind: 'human', name: 'Ivan' } });
  await settle();
  assert.equal(f.posts.length, 1);
  assert.ok(f.posts[0].params.text.startsWith(`📨 <b>agent-org → ${MKT} · from Ivan</b>`));
  assert.doesNotMatch(f.posts[0].params.text, /AKIAABCDEFGHIJKLMNOP/);
});

test('rich replies use the uniform Answer card without transport identifiers', () => {
  const row = { id: 'm_1', kind: 'tell', from_addr: 'role:a', to_addr: 'role:b', body: 'hi' };
  const card = envelope.renderRichMirror({ ...row, kind: 'reply' });
  assert.deepEqual(card[0].blocks[0].text, ['↩️ ', { type: 'bold', text: 'Answer' }, ' · a → b']);
  assert.equal(card[0].blocks[1].summary, 'hi');
  assert.doesNotMatch(JSON.stringify(card), /m_1|role:/);
});

test('a failed sender line is logged, never blocks delivery, and does not stop the target mirror', async (t) => {
  const f = fixture(t, { mirror: 'both', send: async (params) => {
    if (params.message_thread_id === '11') throw Object.assign(new Error('Call to sendMessage failed!'), { error_code: 403, description: 'Forbidden: bot is not a member' });
    return { message_id: 1 };
  } });
  const sent = f.mailbox.send(f.token('orchestrator'), { to: 'marketing', kind: 'ask', body: 'Q' });
  assert.equal(sent.state, 'queued');
  await settle();
  assert.deepEqual(f.posts.map((post) => post.params.message_thread_id), ['12', '11']);
  assert.deepEqual(f.errors, [`[mailbox] sender mirror of ${sent.id} failed: 403 Forbidden: bot is not a member`]);
  await f.jobs.tick();
  assert.deepEqual(f.turns, [`mailbox:${sent.id}`]);
  const g = fixture(t, { mirror: 'both', send: () => { throw new Error('synchronous transport failure'); } });
  assert.doesNotThrow(() => g.mailbox.send(g.token('orchestrator'), { to: 'marketing', kind: 'ask', body: 'Q' }));
  await settle();
  assert.equal(g.posts.length, 2, 'a failed target mirror does not suppress the sender line');
  assert.equal(g.errors.length, 2);
});

// 2026-12-02 11:26: a tell to the photoroom role committed while the daemon
// was shutting down for a deploy. Its card met the delivery fence and nothing
// posted it later, so the role's topic never showed the message. Once
// shutdown has begun (the mailbox stops before the fence goes up), the card is
// left owed to the next daemon, which posts it with its sender's copy.
const fence = () => Object.assign(new Error('reply-bearing Telegram delivery is fenced'), { code: 'DELIVERY_FENCED' });
const landed = (params) => ({ message_id: 7, chat: { id: Number(params.chat_id) }, message_thread_id: Number(params.message_thread_id) });

test('a card committed during shutdown is posted once by the next daemon', async (t) => {
  let fenced = false;
  const f = fixture(t, { mirror: 'both', send: async (params) => { if (fenced) throw fence(); return landed(params); } });
  const token = f.token('orchestrator');
  f.mailbox.stop(); fenced = true;
  const sent = f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'The drop is ready' });
  await f.mailbox.cardsSettled();
  assert.equal(f.posts.length, 0, 'nothing is sent into the fence');
  assert.equal(f.row(sent.id).target_card, null);
  fenced = false;
  f.restart(); await f.mailbox.cardsSettled();
  assert.deepEqual(f.posts.map((post) => post.params.message_thread_id), ['12', '11'],
    'nothing meets the fence; the next daemon posts the owed card, then the sender\'s copy');
  assert.equal(f.row(sent.id).target_card, 'https://t.me/c/1/12/7');
  f.restart(); await f.mailbox.cardsSettled();
  assert.equal(f.posts.length, 2, 'a posted card is never posted again');
});

// A target post that started before shutdown is not owed again, so its
// sender's copy still goes out from this daemon: nothing else would post it.
test('a sender copy follows a target post that started before shutdown', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const f = fixture(t, { mirror: 'both', send: async (params) => { if (params.message_thread_id === '12') await gate; return landed(params); } });
  f.mailbox.send(f.token('orchestrator'), { to: 'marketing', kind: 'tell', body: 'The drop is ready' });
  await settle();
  f.mailbox.stop();
  release(); await f.mailbox.cardsSettled();
  assert.deepEqual(f.posts.map((post) => post.params.message_thread_id), ['12', '11']);
});

// The IPC server opens before the mailbox starts, so a message can be
// accepted, and its card queued, first. That card is this daemon's own and
// goes out once.
test('a card queued before start is not posted again as owed', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const f = fixture(t, { send: async (params) => { await gate; return landed(params); } });
  const token = f.token('orchestrator');
  f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'First' });
  f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'Second' });
  await settle();
  f.mailbox.start();
  release(); await f.mailbox.cardsSettled();
  assert.deepEqual(f.posts.map((post) => post.params.text.match(/First|Second/)[0]), ['First', 'Second']);
});

// Any other failure may have reached Telegram (a lost receipt), so retrying
// it could post the card twice.
test('a card that failed any other way is not posted again by the next daemon', async (t) => {
  let failing = true;
  const f = fixture(t, { send: async (params) => {
    if (failing) throw Object.assign(new Error('Call to sendMessage failed!'), { error_code: 502, description: 'Bad Gateway' });
    return landed(params);
  } });
  f.mailbox.send(f.token('orchestrator'), { to: 'marketing', kind: 'tell', body: 'The drop is ready' });
  await f.mailbox.cardsSettled();
  failing = false;
  f.restart(); await f.mailbox.cardsSettled();
  assert.equal(f.posts.length, 1);
});

// A card still queued when the daemon stops was never sent, so the next
// daemon owes it; one whose post had started may have landed, so it is not
// posted twice.
test('a queued card the stopped daemon never sent is posted by the next one; a started one is not', async (t) => {
  let hang = true;
  const f = fixture(t, { send: (params) => (hang ? new Promise(() => {}) : Promise.resolve(landed(params))) });
  const token = f.token('orchestrator');
  const started = f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'First' });
  const queued = f.mailbox.send(token, { to: 'marketing', kind: 'tell', body: 'Second' });
  await settle();
  assert.equal(f.posts.length, 1, 'the first post never returns, so the second never starts');
  hang = false;
  f.restart(); await f.mailbox.cardsSettled();
  assert.equal(f.posts.length, 2);
  assert.match(f.posts[1].params.text, /Second/);
  assert.equal(f.row(queued.id).target_card, 'https://t.me/c/1/12/7');
  assert.equal(f.row(started.id).target_card, null);
});

test('deferred dispatch never posts the sender line again', async (t) => {
  let busy = true;
  const f = fixture(t, { mirror: 'both', turn: async () => (busy ? { deferred: true, reason: 'Session is busy' } : { outcome: 'succeeded', inactive: true }) });
  f.mailbox.send(f.token('orchestrator'), { to: 'marketing', kind: 'tell', body: 'FYI' });
  await f.jobs.tick(); await f.jobs.tick();
  busy = false; await f.jobs.tick();
  await settle();
  assert.deepEqual(f.posts.map((post) => post.params.message_thread_id), ['12', '11']);
});

test('a passive role tell stays visible as a collapsed card with no job or progress reactions', async (t) => {
  const f = fixture(t, { mirror: false, rich: true });
  const token = f.token('orchestrator');
  const input = { kind: 'tell', to: 'marketing', body: 'Catalog refresh', summary: 'FYI', delivery: 'passive' };
  const passive = f.mailbox.send(token, input);
  assert.equal(f.mailbox.send(token, input).duplicate, true);
  await f.mailbox.cardsSettled();
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].committed, 0);
  assert.equal(f.posts[0].params.message_thread_id, '12');
  assert.equal(f.posts[0].params.rich_message.blocks[0].blocks[1].is_open, false);
  assert.equal(f.mailbox.cardFor({ requestId: 'mailbox:' + passive.id }), null);
  const wake = f.mailbox.send(token, { ...input, delivery: 'wake' });
  assert.notEqual(wake.id, passive.id);
  assert.equal(f.mailbox.send(token, input).id, passive.id);
  assert.equal(f.mailbox.send(token, { ...input, delivery: undefined }).id, wake.id);
});
