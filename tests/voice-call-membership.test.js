'use strict';

// A typed message stops reaching a group's agent the moment its sender
// leaves or is removed: Telegram no longer lets them post. A call's tasks
// reach the same agent, so a caller who left must be refused too, and an
// answer nobody could confirm must refuse rather than let the call go on.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { createCallMembership, FRESH_MS, VALID_MS } = require('../lib/voice-call/membership');

const GROUP = '-1004462674958';
const DINA = '451328391';

function harness({ answers = [] } = {}) {
  let clock = 1_000_000;
  const lookups = [];
  const membership = createCallMembership({
    getChatMember: async (chatId, userId) => {
      lookups.push([chatId, userId]);
      const next = answers.shift();
      if (next instanceof Error) throw next;
      if (next === 'hang') return new Promise(() => {});
      return next;
    },
    now: () => clock,
    lookupMs: 20,
    logger: { warn() {} },
  });
  return { membership, lookups, advance: (ms) => { clock += ms; } };
}

describe('voice call membership', () => {
  test('nobody is a member until something proves it', () => {
    const h = harness();
    assert.equal(h.membership.state(GROUP, DINA), 'unknown');
  });

  test('a message from the person in the group (their /talk) proves membership', () => {
    const h = harness();
    h.membership.note(GROUP, DINA);
    assert.equal(h.membership.state(GROUP, DINA), 'member');
  });

  test('a proof older than ten minutes no longer counts', () => {
    const h = harness();
    h.membership.note(GROUP, DINA);
    h.advance(VALID_MS + 1);
    assert.equal(h.membership.state(GROUP, DINA), 'unknown');
  });

  test('a refresh asks Telegram once the answer is older than a minute; left or kicked is not a member', async () => {
    const h = harness({ answers: [{ status: 'left' }] });
    h.membership.note(GROUP, DINA);
    await h.membership.refresh(GROUP, DINA);
    assert.deepEqual(h.lookups, [], 'a fresh answer is not asked again');
    h.advance(FRESH_MS + 1);
    await h.membership.refresh(GROUP, DINA);
    assert.deepEqual(h.lookups, [[GROUP, Number(DINA)]]);
    assert.equal(h.membership.state(GROUP, DINA), 'non-member');
  });

  // A call stops when typing stops: a member an admin muted cannot post.
  test('statuses that can post count as members; restricted counts only while still a member who may post', async () => {
    for (const [answer, expected] of [
      [{ status: 'member' }, 'member'], [{ status: 'administrator' }, 'member'], [{ status: 'creator' }, 'member'],
      [{ status: 'restricted', is_member: true }, 'member'], [{ status: 'restricted', is_member: false }, 'non-member'],
      [{ status: 'restricted', is_member: true, can_send_messages: false }, 'non-member'],
      [{ status: 'restricted', is_member: true, can_send_messages: true }, 'member'],
      [{ status: 'kicked' }, 'non-member'], [{ status: 'left' }, 'non-member'],
    ]) {
      const h = harness({ answers: [answer] });
      await h.membership.refresh(GROUP, DINA);
      assert.equal(h.membership.state(GROUP, DINA), expected, JSON.stringify(answer));
    }
  });

  test('a failed or slow lookup keeps the last answer while it is valid, then nothing counts', async () => {
    const h = harness({ answers: [new Error('Telegram down'), 'hang'] });
    h.membership.note(GROUP, DINA);
    h.advance(FRESH_MS + 1);
    await h.membership.refresh(GROUP, DINA);
    assert.equal(h.membership.state(GROUP, DINA), 'member');
    h.advance(FRESH_MS + 1);
    await h.membership.refresh(GROUP, DINA);
    assert.equal(h.membership.state(GROUP, DINA), 'member');
    h.advance(VALID_MS - FRESH_MS);
    assert.equal(h.membership.state(GROUP, DINA), 'unknown');
  });

  // During a Telegram outage every task would otherwise wait out its own
  // lookup.
  test('after a failed lookup the next refresh within a minute does not ask again', async () => {
    const h = harness({ answers: [new Error('Telegram down'), { status: 'member' }] });
    h.membership.note(GROUP, DINA);
    h.advance(FRESH_MS + 1);
    await h.membership.refresh(GROUP, DINA);
    await h.membership.refresh(GROUP, DINA);
    assert.equal(h.lookups.length, 1);
    h.advance(FRESH_MS + 1);
    await h.membership.refresh(GROUP, DINA);
    assert.equal(h.lookups.length, 2);
  });

  test('concurrent refreshes share one lookup', async () => {
    const h = harness({ answers: [{ status: 'member' }] });
    await Promise.all([h.membership.refresh(GROUP, DINA), h.membership.refresh(GROUP, DINA)]);
    assert.equal(h.lookups.length, 1);
  });

  test('without a Telegram client a refresh changes nothing', async () => {
    const membership = createCallMembership({ getChatMember: null, logger: { warn() {} } });
    await membership.refresh(GROUP, DINA);
    assert.equal(membership.state(GROUP, DINA), 'unknown');
  });
});
