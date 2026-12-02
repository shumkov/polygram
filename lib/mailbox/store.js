'use strict';

// SQL access for mailbox_messages. Every query is scoped to one bot.
function createMailboxStore(db, { botName, now = Date.now }) {
  const byId = db.prepare('SELECT * FROM mailbox_messages WHERE id=? AND bot_name=?');
  return {
    insert(m) {
      db.prepare(`INSERT INTO mailbox_messages(id,bot_name,kind,from_addr,to_addr,route_id,body,in_reply_to,depth,body_hash,created_at,idem_key,ref,origin_name,summary,from_label,to_label,link,approved_by,delivery)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(m.id, botName, m.kind, m.from, m.to, m.routeId, m.body, m.inReplyTo ?? null, m.depth, m.bodyHash, now(),
        m.idemKey ?? null, m.ref ?? null, m.originName ?? null, m.summary ?? null, m.fromLabel ?? null, m.toLabel ?? null, m.link ?? null, m.approvedBy ?? null, m.delivery ?? 'wake');
      return byId.get(m.id, botName);
    },
    get(id) { return byId.get(id, botName) ?? null; },
    // The message a sender already created under an idempotency key.
    findByKey(from, key) {
      return db.prepare('SELECT * FROM mailbox_messages WHERE bot_name=? AND from_addr=? AND idem_key=?').get(botName, from, key) ?? null;
    },
    replyTo(askId) {
      return db.prepare("SELECT * FROM mailbox_messages WHERE bot_name=? AND in_reply_to=? AND kind='reply'").get(botName, askId) ?? null;
    },
    // Asks a sender made that have no reply yet, newest last.
    openAsks(from, limit = 50) {
      return db.prepare(`SELECT * FROM mailbox_messages m WHERE m.bot_name=? AND m.from_addr=? AND m.kind='ask'
        AND NOT EXISTS (SELECT 1 FROM mailbox_messages r WHERE r.in_reply_to=m.id AND r.kind='reply')
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`).all(botName, from, limit).reverse();
    },
    // Asks addressed to `to` that have no reply yet, oldest first, so a
    // session can find the ask it still owes an answer after compaction.
    unansweredTo(to, limit = 50) {
      return db.prepare(`SELECT * FROM mailbox_messages m WHERE m.bot_name=? AND m.to_addr=? AND m.kind='ask'
        AND NOT EXISTS (SELECT 1 FROM mailbox_messages r WHERE r.in_reply_to=m.id AND r.kind='reply')
        ORDER BY m.created_at, m.rowid LIMIT ?`).all(botName, to, limit);
    },
    countFrom(from, since) {
      return db.prepare('SELECT count(*) n FROM mailbox_messages WHERE bot_name=? AND from_addr=? AND created_at>=?').get(botName, from, since).n;
    },
    countPair(from, to, since) {
      return db.prepare(`SELECT count(*) n FROM mailbox_messages WHERE bot_name=? AND from_addr=? AND to_addr=?
        AND created_at>=? AND kind IN ('ask','tell')`).get(botName, from, to, since).n;
    },
    // Once the sender has had a notice about a message, an identical send is
    // a deliberate re-ask rather than a retry, so it no longer matches.
    findDuplicate(from, to, kind, bodyHash, since, delivery = 'wake') {
      return db.prepare(`SELECT * FROM mailbox_messages WHERE bot_name=? AND from_addr=? AND to_addr=? AND created_at>=?
        AND body_hash=? AND kind=? AND delivery = ? AND notice_sent=0 ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(botName, from, to, since, bodyHash, kind, delivery) ?? null;
    },
    enqueuePassive(row) {
      db.prepare(`INSERT INTO mailbox_passive_queue(message_id, bot_name, route_id, created_at, state)
        VALUES (?, ?, ?, ?, 'pending')`).run(row.id, botName, row.route_id, row.created_at);
    },
    passiveReceipt(id) {
      return db.prepare('SELECT state, created_at FROM mailbox_passive_queue WHERE bot_name=? AND message_id=?').get(botName, id);
    },
    expirePassive(routeId, cutoff) {
      db.prepare(`UPDATE mailbox_passive_queue SET state='expired'
        WHERE bot_name=? AND route_id=? AND state='pending' AND created_at<?`).run(botName, routeId, cutoff);
    },
    countPendingPassive(routeId) {
      return db.prepare(`SELECT count(*) n FROM mailbox_passive_queue
        WHERE bot_name=? AND route_id=? AND state='pending'`).get(botName, routeId).n;
    },
    pendingPassive(routeId, address) {
      return db.prepare(`SELECT m.* FROM mailbox_passive_queue q JOIN mailbox_messages m ON m.id=q.message_id AND m.bot_name=q.bot_name
        WHERE q.bot_name=? AND q.route_id=? AND q.state='pending' AND m.to_addr=? ORDER BY q.created_at, q.rowid`).all(botName, routeId, address);
    },
    markPassiveClaimed(id, owner, at) {
      db.prepare(`UPDATE mailbox_passive_queue SET state='in_flight', claim_owner=?, claimed_at=?
        WHERE bot_name=? AND message_id=? AND state='pending'`).run(owner, at, botName, id);
    },
    commitPassive(owner) {
      db.prepare(`UPDATE mailbox_passive_queue SET state='delivered', delivered_at=?, claim_owner=NULL, claimed_at=NULL
        WHERE bot_name=? AND state='in_flight' AND claim_owner=?`).run(now(), botName, owner);
    },
    releasePassive(owner) {
      db.prepare(`UPDATE mailbox_passive_queue SET state='pending', claim_owner=NULL, claimed_at=NULL
        WHERE bot_name=? AND state='in_flight' AND claim_owner=?`).run(botName, owner);
    },
    releaseRoutePassive(routeId) {
      db.prepare(`UPDATE mailbox_passive_queue SET state='pending', claim_owner=NULL, claimed_at=NULL
        WHERE bot_name=? AND state='in_flight' AND route_id=?`).run(botName, routeId);
    },
    recoverPassive() {
      db.prepare(`UPDATE mailbox_passive_queue SET state='pending', claim_owner=NULL, claimed_at=NULL
        WHERE bot_name=? AND state='in_flight'`).run(botName);
    },
    // Asks with no reply whose asker has not been told how the delivery
    // ended. A reply that never arrives is reported by undeliveredReplies.
    noticeCandidates() {
      return db.prepare(`SELECT * FROM mailbox_messages m WHERE m.bot_name=? AND m.kind='ask' AND m.notice_sent=0
        AND NOT EXISTS (SELECT 1 FROM mailbox_messages r WHERE r.in_reply_to=m.id AND r.kind='reply') ORDER BY m.created_at, m.rowid`).all(botName);
    },
    // Replies whose delivery failed, was interrupted or became uncertain and
    // that have no notice of their own yet, whether or not the ask already
    // had a notice: a late reply can fail after a "no reply" notice.
    undeliveredReplies() {
      return db.prepare(`SELECT r.* FROM mailbox_messages r
        JOIN external_jobs j ON j.bot_name=r.bot_name AND j.route_id=r.route_id AND j.request_id='mailbox:' || r.id
        WHERE r.bot_name=? AND r.kind='reply' AND j.state IN ('failed','interrupted','unknown')
        AND NOT EXISTS (SELECT 1 FROM external_jobs n WHERE n.bot_name=r.bot_name AND n.request_id='mailbox-notice:' || r.id)
        ORDER BY r.created_at, r.rowid`).all(botName);
    },
    // The proven link of the card posted in the target's topic.
    setTargetCard(id, link) { db.prepare('UPDATE mailbox_messages SET target_card=? WHERE id=? AND bot_name=?').run(link, id, botName); },
    // Whether the card in the target's topic is still owed, and the messages
    // whose card is, in commit order.
    setCardOwed(id, owed) { db.prepare('UPDATE mailbox_messages SET card_owed=? WHERE id=? AND bot_name=?').run(owed ? 1 : 0, id, botName); },
    owedCards() { return db.prepare('SELECT * FROM mailbox_messages WHERE bot_name=? AND card_owed=1 ORDER BY created_at, rowid').all(botName); },
    // Whether this bot sent the message at { chatId, threadId, messageId } for
    // `source`, as recorded by the outbound history both send paths write.
    sentBy(source, { chatId, threadId, messageId }) {
      return db.prepare(`SELECT 1 FROM messages WHERE chat_id=? AND msg_id=? AND bot_name=? AND source=?
        AND direction='out' AND status='sent' AND COALESCE(thread_id,'')=?`).get(String(chatId), messageId, botName, source, String(threadId ?? '')) !== undefined;
    },
    markNoticeSent(id) { db.prepare('UPDATE mailbox_messages SET notice_sent=1 WHERE id=? AND bot_name=?').run(id, botName); },
    // Mailbox-owned external jobs whose outcome is unknown and whose session
    // is not yet proven idle, so its queue stays blocked.
    unrecoveredJobs() {
      return db.prepare(`SELECT route_id, request_id FROM external_jobs WHERE bot_name=? AND state='unknown' AND inactive=0
        AND (request_id GLOB 'mailbox:*' OR request_id GLOB 'mailbox-notice:*') ORDER BY id`).all(botName);
    },
  };
}

module.exports = { createMailboxStore };
