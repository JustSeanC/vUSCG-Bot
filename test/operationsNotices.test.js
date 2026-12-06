const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { Collection, ChannelType } = require('discord.js');
const { createNoticeBridge, dispatchNotice, createDiscordNotices, classify } = require('../utils/operationsNotices');

const guildId = '991000000000000001';
const forumId = '991000000000000002';
const threadId = '991000000000000003';
const messageId = '991000000000000004';
const botId = '991000000000000005';
const marker = 'OC-000000000000000000000001';
const identity = { id: '1', lease: '00000000-0000-4000-8000-000000000001' };
const job = { ...identity, marker, audience: 'public', target: { method: 'forum', id: forumId } };
const permit = { state: 'sending', tag: null, message: { embed: { title: 'Atlantic City exercise', footer: { text: marker } },
  content: '', mentions: { roles: [], users: [] } } };

test('signs exact request, isolates environments and refuses redirects', async () => {
  const secret = 'a'.repeat(64);
  const bridge = createNoticeBridge({ origin: 'https://crew.fixture.invalid', secret, environment: 'internal', guild: guildId,
    fetchImpl: async (url, opts) => {
      assert.equal(opts.redirect, 'error');
      assert.equal(url.pathname, '/api/oc/v1/service/notifications/lease');
      assert.deepEqual(JSON.parse(opts.body), { environment: 'internal', guild: guildId, data: {} });
      const signed = createHmac('sha256', secret).update(['POST', url.pathname, opts.headers['X-VUSCG-Timestamp'],
        opts.headers['X-VUSCG-Nonce'], opts.body].join('\n')).digest('hex');
      assert.equal(signed, opts.headers['X-VUSCG-Signature']);
      return { ok: true, json: async () => ({ deliveries: [] }) };
    } });
  assert.deepEqual(await bridge('lease', {}), { deliveries: [] });
  assert.equal(createNoticeBridge({ origin: 'http://crew.fixture.invalid', secret, environment: 'internal', guild: guildId }), null);
});

test('lost acknowledgment retries the exact receipt without duplicating forum creation', async () => {
  const receipts = [];
  let calls = 0;
  const bridge = async (operation, data) => {
    if (operation === 'begin') return permit;
    receipts.push(data);
    if (receipts.length === 1) throw new Error('Receipt connection closed');
    return { state: 'delivered' };
  };
  const result = await dispatchNotice(bridge, { resolve: async () => ({}), send: async () => {
    calls++; return { thread: threadId, message: messageId };
  } }, job);
  assert.equal(calls, 1);
  assert.deepEqual(receipts[0], receipts[1]);
  assert.equal(result.state, 'delivered');
});

test('uncertain send requires marker reconciliation and never blindly reopens forum', async () => {
  const history = [];
  const bridge = async (operation, data) => {
    history.push({ operation, data });
    return operation === 'begin' ? permit : { state: data.receipt.status };
  };
  await dispatchNotice(bridge, { resolve: async () => ({}), send: async () => { throw new Error('connection lost'); } }, job);
  assert.equal(history.at(-1).data.receipt.status, 'ambiguous');
  await dispatchNotice(bridge, { find: async () => ({ thread: threadId, message: messageId }) }, { ...job, reconcile: true });
  assert.equal(history.filter(entry => entry.operation === 'begin').length, 1);
  assert.equal(history.at(-1).data.receipt.status, 'delivered');
  await dispatchNotice(bridge, { find: async () => null }, { ...job, reconcile: true });
  assert.equal(history.at(-1).data.receipt.failure, 'marker_not_found');
});

test('Discord rate limits, inaccessible destinations and closed DMs have distinct receipts', async () => {
  assert.deepEqual(classify({ status: 429, retryAfter: 6510 }, true), { status: 'retry', failure: 'rate_limit', retryAfter: 7 });
  assert.deepEqual(classify({ status: 403, code: 50007 }, true), { status: 'failed', failure: 'private_delivery_closed' });
  assert.deepEqual(classify({ status: 404 }, false), { status: 'failed', failure: 'destination_missing' });
  const result = await dispatchNotice(async (operation, input) => {
    assert.equal(operation, 'settle'); return input.receipt;
  }, { resolve: async () => { throw { status: 403 }; } }, { ...job, audience: 'individual', target: { method: 'dm' } });
  assert.equal(result.failure, 'permission_changed');
});

test('forum creation and existing post send use bounded permissions and reject unintended mentions', async () => {
  const allowed = { has: () => true };
  const forbidden = { has: () => false };
  const forum = { id: forumId, guildId, type: ChannelType.GuildForum, name: 'Mission briefings', availableTags: [],
    isThread: () => false, permissionsFor: role => role.everyone ? forbidden : allowed };
  const thread = { id: threadId, guildId, type: ChannelType.PublicThread, parentId: forumId, name: 'Briefing', parent: forum,
    isThread: () => true, permissionsFor: forum.permissionsFor };
  const locations = new Collection([[forumId, forum], [threadId, thread]]);
  const guild = { id: guildId, members: { me: {} }, roles: { everyone: { everyone: true } },
    channels: { fetch: async id => locations.get(id) } };
  const calls = [];
  const rest = { post: async (url, input) => {
    calls.push({ url, body: input.body });
    return url.endsWith('/threads') ? { id: threadId, message: { id: messageId } } : { id: messageId, channel_id: threadId };
  } };
  const transport = createDiscordNotices({ user: { id: botId } }, {}, guild, { rest });
  const opened = await transport.resolve(job);
  assert.deepEqual(await transport.send(job, opened, permit), { thread: threadId, message: messageId });
  const followup = { ...job, forumThread: threadId };
  await transport.send(followup, await transport.resolve(followup), permit);
  assert.equal(calls[0].url, `/channels/${forumId}/threads`);
  assert.equal(calls[1].url, `/channels/${threadId}/messages`);
  assert.deepEqual(calls[0].body.message.allowed_mentions.parse, []);
  assert.equal(calls[1].body.enforce_nonce, true);
  await assert.rejects(() => transport.send(job, opened, { ...permit, message: { ...permit.message, content: '@everyone' } }), /invalid_message/);
  await assert.rejects(() => transport.resolve({ ...job, target: { method: 'forum', id: '999000000000000001' } }), /destination_missing/);
});
