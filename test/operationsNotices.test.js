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

const trainingRoleId = '1186042519029555330';
const studentId = '991000000000000021';
const instructorId = '991000000000000022';
const trainingJob = { ...identity, marker, audience: 'training', kind: 'training-requested', pilot: '934',
  target: { method: 'training' } };
const trainingPermit = { state: 'sending', tag: null, message: { embed: { title: 'Training request', footer: { text: marker } },
  content: '<@&' + trainingRoleId + '>', mentions: { roles: [trainingRoleId], users: [] } } };

function trainingNoticeFixture({ linked = true, archived = false, locked = false, roleAccess = true } = {}) {
  const permissions = { has: () => true };
  const parent = { id: forumId, guildId, type: ChannelType.GuildText,
    threads: { fetchActive: async () => ({ threads: new Collection([[threadId, thread]]) }),
      fetchArchived: async () => ({ threads: new Collection(), hasMore: false }) } };
  const role = { id: trainingRoleId, mentionable: true };
  const eligible = { id: instructorId, roles: { cache: new Collection([[trainingRoleId, role]]) } };
  const thread = { id: threadId, guildId, type: ChannelType.PrivateThread, parentId: forumId,
    name: 'Training Case for C934', archived, locked,
    isThread: () => true, permissionsFor: subject => subject === role && !roleAccess ? null : permissions,
    members: { fetch: async options => {
      if (options.member) {
        assert.equal(options.member, studentId);
        assert.equal(options.force, true);
        return { id: studentId };
      }
      return new Collection([[instructorId, { id: instructorId, guildMember: eligible }]]);
    } },
    messages: { fetch: async () => new Collection([[messageId, { id: messageId, author: { id: botId },
      embeds: [{ footer: { text: marker } }] }]]) } };
  const calls = [];
  const guild = { id: guildId, members: { me: {}, fetch: async ({ user, force }) => {
    assert.equal(force, true);
    return user === instructorId ? eligible : { id: user };
  } }, roles: { fetch: async id => id === trainingRoleId ? role : null }, channels: {
    fetch: async id => id === forumId ? parent : id === threadId ? thread : null,
  } };
  const db = { query: async (_sql, args) => {
    assert.deepEqual(args, ['934']);
    return [linked ? [{ id: studentId }] : []];
  } };
  const rest = { post: async (url, data) => {
    calls.push({ url, body: data.body });
    return { id: messageId, channel_id: threadId };
  } };
  const transport = createDiscordNotices({ user: { id: botId }, users: { createDM: () => assert.fail('Private training must not fall back to DM') } },
    db, guild, { rest, trainingParent: forumId });
  return { transport, calls, thread };
}

test('one approved Instructor Pilot mention stays in the verified private thread and exact acknowledgment replays', async () => {
  const { transport, calls } = trainingNoticeFixture();
  const receipts = [];
  await dispatchNotice(async (operation, payload) => {
    if (operation === 'begin') {
      assert.deepEqual(payload, { ...identity, recipient: studentId, thread: threadId });
      return trainingPermit;
    }
    receipts.push(payload);
    if (receipts.length === 1) throw new Error('Acknowledgment lost');
    return { state: 'delivered' };
  }, transport, trainingJob);
  assert.deepEqual(receipts[0], receipts[1]);
  assert.deepEqual(receipts[0].receipt, { status: 'delivered', thread: threadId, message: messageId });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/channels/' + threadId + '/messages');
  assert.deepEqual(calls[0].body.allowed_mentions, { parse: [], users: [], roles: [trainingRoleId], replied_user: false });
  const destination = await transport.resolve(trainingJob);
  await assert.rejects(() => transport.send(trainingJob, destination, { ...trainingPermit, message: {
    ...trainingPermit.message, content: '<@&' + instructorId + '>', mentions: { roles: [instructorId], users: [] },
  } }), /invalid_message/);
  await assert.rejects(() => transport.send({ ...trainingJob, kind: 'training-feedback' }, destination, trainingPermit), /invalid_message/);
  assert.equal(calls.length, 1);
});

test('missing link, locked or archived thread and revoked instructor access cannot fall back to another destination', async () => {
  for (const [options, expected] of [
    [{ linked: false }, 'recipient_unlinked'], [{ archived: true }, 'thread_missing'],
    [{ locked: true }, 'thread_missing'], [{ roleAccess: false }, 'permission_changed'],
  ]) {
    const { transport, calls } = trainingNoticeFixture(options);
    await dispatchNotice(async (operation, payload) => {
      assert.equal(operation, 'settle');
      assert.equal(payload.receipt.failure, expected);
    }, transport, trainingJob);
    assert.equal(calls.length, 0);
  }
});

test('training reconciliation finds the marker in its pinned thread after it closes or loses role mention rights', async () => {
  const { transport, calls } = trainingNoticeFixture({ archived: true, locked: true, roleAccess: false });
  const original = { ...trainingJob, reconcile: true, discordTarget: studentId, discordThread: threadId };
  await dispatchNotice(async (operation, payload) => {
    assert.equal(operation, 'settle');
    assert.equal(payload.receipt.status, 'delivered');
    assert.equal(payload.receipt.message, messageId);
  }, transport, original);
  await dispatchNotice(async (operation, payload) => {
    assert.equal(operation, 'settle');
    assert.deepEqual(payload.receipt, { status: 'ambiguous', failure: 'marker_not_found' });
  }, transport, { ...original, discordThread: forumId });
  assert.deepEqual(calls, []);
});


test('progression notices pin the original private destination and never mention a role', async () => {
  for (const kind of ['training-assigned', 'training-next', 'training-repeat']) {
    const { transport, calls } = trainingNoticeFixture({ roleAccess: false });
    const job = { ...trainingJob, kind };
    const permit = { ...trainingPermit, message: { embed: { title: 'Training Center', footer: { text: marker } },
      content: '', mentions: { roles: [], users: [] } } };
    const receipts = [];
    await dispatchNotice(async (operation, payload) => {
      if (operation === 'begin') {
        assert.deepEqual(payload, { ...identity, recipient: studentId, thread: threadId });
        return permit;
      }
      receipts.push(payload.receipt);
      if (receipts.length === 1) throw new Error('Acknowledgment lost');
      return { state: 'delivered' };
    }, transport, job);
    assert.deepEqual(receipts[0], receipts[1]);
    assert.deepEqual(receipts[0], { status: 'delivered', thread: threadId, message: messageId });
    assert.deepEqual(calls[0].body.allowed_mentions, { parse: [], users: [], roles: [], replied_user: false });
    assert.equal(calls.length, 1);
    const destination = await transport.resolve(job);
    await assert.rejects(() => transport.send(job, destination, trainingPermit), /invalid_message/);
    await dispatchNotice(async (operation, payload) => {
      assert.equal(operation, 'settle');
      assert.deepEqual(payload.receipt, { status: 'ambiguous', failure: 'marker_not_found' });
    }, transport, { ...job, reconcile: true, discordTarget: studentId, discordThread: forumId });
    await dispatchNotice(() => assert.fail('A training progression notice must have a private destination'), transport,
      { ...job, audience: 'public' });
    assert.equal(calls.length, 1);
  }
});

test('progression notice fails safely if private thread closes between lease and send', async () => {
  const { transport, calls, thread } = trainingNoticeFixture();
  const job = { ...trainingJob, kind: 'training-next' };
  await dispatchNotice(async (operation, payload) => {
    if (operation === 'begin') {
      thread.locked = true;
      return { ...trainingPermit, message: { ...trainingPermit.message, content: '', mentions: { roles: [], users: [] } } };
    }
    assert.deepEqual(payload.receipt, { status: 'failed', failure: 'thread_missing' });
    return { state: 'failed' };
  }, transport, job);
  assert.deepEqual(calls, []);
});
