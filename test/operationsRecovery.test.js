const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { ChannelType, ChannelFlags, PermissionFlagsBits: P } = require('discord.js');
const { createDiscordNotices, createNoticeBridge, dispatchNotice, leaseNotices } = require('../utils/operationsNotices');

const [guildId, bot, forum, old, fresh, post, tag, other] =
  Array.from({ length: 8 }, (_, n) => '99000000000000000' + n);
const marker = 'OC-000000000000000000000001';
const base = { id: '4', lease: '00000000-0000-4000-8000-000000000001', marker, pilot: null,
  audience: 'public', kind: 'event-published', target: { method: 'forum', id: forum, tag }, reconcile: false };
const check = { ...base, checkOnly: true, forumThread: old };
const replace = { ...base, replacement: true, missingThread: old, forumThread: null };
const permit = { state: 'sending', tag, message: { content: '', mentions: { users: [], roles: [] },
  embed: { title: 'Coastal exercise', footer: { text: 'Operations · ' + marker } } } };
const gone = { status: 404, code: 10003 };

function fixture() {
  const state = { reads: [], calls: [], posts: [], registry: new Map(), loseReceipt: false };
  const room = (id, type) => ({
    id, type, guildId, denied: [],
    isThread() { return [ChannelType.PublicThread, ChannelType.PrivateThread].includes(this.type); },
    permissionsFor(own) {
      assert.equal(own.id, bot);
      return { has: list => [list].flat().every(perm => !this.denied.includes(perm)) };
    },
  });
  state.forum = { ...room(forum, ChannelType.GuildForum), availableTags: [{ id: tag }],
    flags: { has: flag => flag === ChannelFlags.RequireTag },
    threads: {
      fetchActive: async () => ({ threads: state.registry }),
      fetchArchived: async () => ({ threads: new Map() }),
    },
  };
  state.child = { ...room(old, ChannelType.PublicThread), parentId: forum, archived: false, locked: false };
  state.text = room(other, ChannelType.GuildText);
  const guild = {
    id: guildId, members: { me: { id: bot }, fetchMe: async options => {
      assert.equal(options.force, true);
      if (state.memberError) throw state.memberError;
      return { id: bot };
    } },
    roles: { fetch: async id => {
      if (id === other && state.lookupError) throw state.lookupError;
      return id === undefined ? [] : { id, managed: false, mentionable: true };
    } },
    channels: { fetch: async (id, options) => {
      assert.equal(options.force, true);
      state.reads.push(id);
      if (id === forum && state.parentError) throw state.parentError;
      if (id === old && state.childError) throw state.childError;
      if (id === other && state.lookupError) throw state.lookupError;
      return id === old ? state.child : id === forum ? state.forum : state.text;
    } },
  };
  const rest = { post: async (path, { body }) => {
    state.posts.push({ path, body });
    if (path.endsWith('/messages')) {
      if (state.lostSend) throw Error('Response lost');
      return { id: post, channel_id: old };
    }
    const message = { ...body.message, id: post, author: { id: bot }, channel_id: fresh, channelId: fresh };
    state.registry.set(fresh, { ...room(fresh, ChannelType.PublicThread), ownerId: bot, parentId: forum,
      fetchStarterMessage: async () => message });
    if (state.lostSend) throw Error('Response lost');
    return { id: fresh, parent_id: forum, message, ...state.response };
  } };
  state.adapter = createDiscordNotices({ user: { id: bot } }, null, guild, { rest });
  state.bridge = async (operation, body) => {
    state.calls.push({ operation, body });
    if (operation === 'begin') {
      state.onBegin?.();
      return state.permit ?? permit;
    }
    assert.equal(operation, body.receipt.status === 'checked' ? 'check-result' : 'settle');
    if (state.loseReceipt) { state.loseReceipt = false; throw Error('Response lost'); }
    return body.receipt;
  };
  state.run = job => dispatchNotice(state.bridge, state.adapter, job);
  return state;
}

function signedFixture() {
  const secret = 'd'.repeat(64);
  const state = { calls: [] };
  state.bridge = createNoticeBridge({ origin: 'https://crew.fixture.invalid', guild: guildId, environment: 'internal', secret,
    fetchImpl: async (url, options) => {
      const { headers, body } = options;
      const signed = ['POST', url.pathname, headers['X-VUSCG-Timestamp'], headers['X-VUSCG-Nonce'], body].join('\n');
      assert.equal(headers['X-VUSCG-Signature'], createHmac('sha256', secret).update(signed).digest('hex'));
      const op = url.pathname.split('/').at(-1);
      assert.equal(url.pathname, '/api/oc/v1/service/notifications/' + op);
      const { data } = JSON.parse(body);
      state.calls.push(op);
      if (op === 'lease' || op === 'recovery-lease') {
        const capabilities = ['ferry-message-edit-v1', 'staff-storage-v1', 'training-progression-v1'];
        if (op === 'recovery-lease') capabilities.push('notice-recovery-v1');
        assert.deepEqual(data, { capabilities });
      }
      if (op === 'check-result') assert.deepEqual(data.receipt, { status: 'checked', failure: 'thread_missing' });
      const reply = { ok: true, json: async () => ({ deliveries: [] }),
        headers: { get: name => name === 'X-OC-Notice-Recovery' ? state.header : null } };
      return state.override ? state.override(op, reply) : reply;
    },
  });
  return state;
}

test('only a successful signed catalog or ordinary lease can advertise the separate recovery routes', async () => {
  for (const source of ['catalog', 'lease']) {
    const state = signedFixture();
    state.header = 'notice-recovery-v2';
    await leaseNotices(state.bridge);
    assert.equal(state.bridge.recoveryAvailable(), false);
    await assert.rejects(state.bridge('recovery-lease', {}));
    state.header = 'notice-recovery-v1';
    if (source === 'lease') await leaseNotices(state.bridge);
    else await state.bridge('catalog', { entries: [] });
    state.header = undefined;
    state.override = (op, reply) => op === 'recovery-lease' ? { ...reply, json: async () => ({ deliveries: [check] }) } : reply;
    const response = await leaseNotices(state.bridge);
    const local = fixture();
    local.childError = gone;
    await dispatchNotice(state.bridge, local.adapter, response.deliveries[0]);
    await leaseNotices(state.bridge);
    await assert.rejects(state.bridge('settle', { receipt: { status: 'checked' } }));
    await assert.rejects(state.bridge('check-result', { receipt: { status: 'delivered' } }));
    await assert.rejects(state.bridge('lease', { capabilities: ['notice-recovery-v1'] }));
    assert.equal(local.posts.length, 0);
    assert.deepEqual(state.calls, ['lease', source, 'recovery-lease', 'check-result', 'recovery-lease']);
  }
});

test('a failed recovery poll stops without downgrade and the next poll uses ordinary lease discovery', async () => {
  for (const override of [
    () => { throw Error('Transport failure'); },
    () => ({ ok: false, status: 403, json: async () => ({}) }),
    () => ({ ok: false, status: 422, json: async () => ({ code: 'NOTICE_INVALID' }) }),
    () => ({ ok: true, json: async () => ({}) }),
    () => ({ ok: true, json: async () => { throw Error('Malformed response'); } }),
  ]) {
    const state = signedFixture();
    state.header = 'notice-recovery-v1';
    await leaseNotices(state.bridge);
    state.override = override;
    await assert.rejects(leaseNotices(state.bridge));
    assert.equal(state.bridge.recoveryAvailable(), false);
    state.override = null;
    await leaseNotices(state.bridge);
    assert.deepEqual(state.calls, ['lease', 'recovery-lease', 'lease']);
  }
  const state = signedFixture();
  state.header = 'notice-recovery-v1';
  state.override = (op, reply) => ({ ...reply, json: async () => ({ deliveries: [replace] }) });
  await assert.rejects(leaseNotices(state.bridge), /Invalid notice lease/);
  assert.equal(state.bridge.recoveryAvailable(), false);
});

test('read-only checks distinguish a verified missing thread, an unavailable forum, access and uncertainty', async () => {
  for (const [change, expected] of [
    [{}, 'available'],
    [{ childError: gone }, 'thread_missing'],
    [{ parentError: gone }, 'destination_missing'],
    [{ parentError: { status: 403 } }, 'access_denied'],
    [{ childError: { status: 403, code: 50001 } }, 'access_denied'],
    [{ childError: { status: 403, code: 50013 } }, 'permission_missing'],
    [{ childError: { status: 404 } }, 'check_unavailable'],
    [{ childError: { status: 503, code: 10003 } }, 'check_unavailable'],
    [{ memberError: gone }, 'check_unavailable'],
    [{ childError: { status: 429 } }, 'check_unavailable'],
    [{ childError: Error('Lost reply') }, 'check_unavailable'],
    [{ child: null }, 'check_unavailable'],
  ]) {
    const state = Object.assign(fixture(), change);
    assert.deepEqual(await state.run(check), { status: 'checked', failure: expected });
    assert.deepEqual(state.calls.map(x => x.operation), ['check-result']);
    assert.equal(state.posts.length, 0);
  }
});

test('check never begins or sends, including lost settle and post destinations', async () => {
  const state = fixture();
  state.loseReceipt = true;
  const job = { ...check, target: { method: 'post', id: other }, forumThread: null };
  assert.equal((await state.run(job)).failure, 'available');
  assert.deepEqual(state.calls.map(x => x.operation), ['check-result', 'check-result']);
  assert.deepEqual(state.calls[0].body, state.calls[1].body);
  await assert.rejects(state.adapter.send(job, { channel: state.text }, permit), /invalid_message/);
  assert.equal(state.posts.length, 0);
});

test('a check never looks up a pilot, staff recipient or unapproved channel', async () => {
  for (const change of [
    { audience: 'individual' }, { staff: {} }, { pilot: '301' }, { audience: 'training' },
    { kind: 'mission-assigned' }, { kind: 'staff-notice-test' }, { discordTarget: other },
    { target: { method: 'dm', id: other } }, { kind: 'training-status' },
    { checkOnly: 'true' }, { reconcile: true }, { checkOnly: false },
  ]) {
    const state = fixture();
    assert.equal((await state.run({ ...check, ...change })).failure, 'invalid_message');
    assert.deepEqual(state.reads, []);
    assert.deepEqual(state.calls.map(x => x.operation), ['settle']);
    assert.equal(state.posts.length, 0);
  }
  const state = fixture();
  assert.equal((await state.run({ ...check, kind: 'mission-published', forumThread: null })).failure, 'available');
  assert.deepEqual(state.reads, [forum]);
});

test('ordinary public follow-ups distinguish a missing topic from missing forum, access and uncertainty before begin', async () => {
  const followUp = { ...base, forumThread: old };
  for (const [mutation, failure] of [
    [{ childError: gone }, 'thread_missing'], [{ parentError: gone }, 'destination_missing'],
    [{ childError: { status: 403 } }, 'permission_changed'], [{ childError: { code: 50013 } }, 'permission_changed'],
    [{ childError: { status: 404 } }, 'forum_inaccessible'], [{ parentError: { status: 404 } }, 'forum_inaccessible'],
    [{ childError: { status: 429 } }, 'rate_limit'], [{ childError: Error('Timeout') }, 'temporary'],
  ]) {
    const state = Object.assign(fixture(), mutation);
    assert.equal((await state.run(followUp)).failure, failure);
    assert.deepEqual(state.calls.map(x => x.operation), ['settle']);
    assert.equal(state.posts.length, 0);
  }
  const beta = fixture();
  beta.childError = gone;
  assert.equal((await beta.run({ ...followUp, audience: 'beta' })).failure, 'destination_missing');
});

test('ordinary forum follow-ups never reopen a closed topic, even if closure races begin', async () => {
  const job = { ...base, forumThread: old };
  for (const flag of ['archived', 'locked']) {
    for (const when of ['before', 'during']) {
      const s = fixture();
      const close = () => { s.child[flag] = true; };
      if (when === 'before') close();
      else s.onBegin = close;
      const result = await s.run(job);
      assert.equal(s.posts.length, 0, flag + ' ' + when);
      assert.equal(result.status, 'failed');
      assert.equal(result.failure, flag === 'archived' ? 'forum_inaccessible' : 'permission_changed');
      assert.deepEqual(s.calls.map(call => call.operation), when === 'before' ? ['settle'] : ['begin', 'settle']);
      assert.equal((await s.run(check)).failure, 'thread_closed');
      s.child[flag] = false;
      s.onBegin = undefined;
      assert.equal((await s.run(check)).failure, 'available');
      assert.equal(s.posts.length, 0);
      assert.equal((await s.run(job)).status, 'delivered');
      assert.deepEqual(s.posts.map(p => p.path), ['/channels/' + old + '/messages']);
    }
  }
});

test('a public follow-up checks current membership, access and the exact topic again after begin', async () => {
  for (const [change, failure] of [
    [s => { s.child.denied.push(P.SendMessagesInThreads); }, 'permission_changed'],
    [s => { s.child.archived = null; }, 'forum_inaccessible'],
    [s => { s.child.parentId = other; }, 'destination_missing'],
    [s => { s.child.type = ChannelType.PrivateThread; }, 'destination_missing'],
    [s => { s.memberError = { status: 403 }; }, 'permission_changed'],
    [s => { s.childError = gone; }, 'thread_missing'],
    [s => { s.childError = { status: 429 }; }, 'rate_limit'],
    [s => { s.childError = Error('Timeout'); }, 'temporary'],
  ]) {
    const s = fixture();
    s.onBegin = () => change(s);
    const result = await s.run({ ...base, forumThread: old });
    assert.equal(s.posts.length, 0, failure);
    assert.equal(result.failure, failure);
    assert.deepEqual(s.calls.map(x => x.operation), ['begin', 'settle']);
  }
});

test('a lost follow-up response remains uncertain and lookup can recover an archived original without writing', async () => {
  const s = fixture();
  const job = { ...base, forumThread: old };
  s.lostSend = true;
  assert.equal((await s.run(job)).failure, 'uncertain_send');
  assert.equal(s.posts.length, 1);
  s.child.archived = true;
  s.child.messages = { fetch: async () => [{ id: post, author: { id: bot }, embeds: [permit.message.embed] }] };
  const found = await s.run({ ...job, reconcile: true });
  assert.equal(found.status, 'delivered');
  assert.equal(found.message, post);
  assert.equal(s.posts.length, 1);
  assert.deepEqual(s.calls.map(x => x.operation), ['begin', 'settle', 'settle']);
});

test('a directly configured thread has the same close and fresh-access checks as a forum follow-up', async () => {
  const job = { ...base, target: { method: 'post', id: old, tag: null }, forumThread: null };
  for (const [change, expected] of [
    [{ archived: true }, 'thread_closed'], [{ locked: true }, 'thread_closed'],
    [{ archived: null }, 'check_unavailable'], [{ locked: undefined }, 'check_unavailable'],
  ]) {
    for (const when of ['before', 'during']) {
      const s = fixture();
      const stop = () => Object.assign(s.child, change);
      if (when === 'before') stop();
      else s.onBegin = stop;
      assert.equal((await s.run(job)).status, 'failed');
      assert.equal(s.posts.length, 0);
      assert.deepEqual(s.calls.map(x => x.operation), when === 'before' ? ['settle'] : ['begin', 'settle']);
      assert.equal((await s.run({ ...job, checkOnly: true })).failure, expected);
    }
  }
  const open = fixture();
  assert.equal((await open.run(job)).status, 'delivered');
  assert.equal(open.posts.length, 1);
  assert.equal(open.posts[0].path, '/channels/' + old + '/messages');
});

test('missing thread metadata cannot clear a forum check', async () => {
  const s = fixture();
  s.child.archived = null;
  assert.equal((await s.run(check)).failure, 'check_unavailable');
  assert.equal(s.posts.length, 0);
});

test('a follow-up lookup timeout before the write is a safe retry, never an uncertain send', async () => {
  for (const kind of ['role', 'channel']) {
    const s = fixture();
    const message = kind === 'role'
      ? { ...permit.message, content: '<@&' + other + '>', mentions: { users: [], roles: [other] } }
      : { ...permit.message, embed: { ...permit.message.embed, description: 'Read <#' + other + '>' } };
    s.permit = { ...permit, message };
    s.onBegin = () => { s.lookupError = Error('Read timeout'); };
    const result = await s.run({ ...base, forumThread: old });
    assert.equal(s.posts.length, 0);
    assert.equal(result.status, 'retry', kind);
    assert.equal(result.failure, 'temporary');
    assert.deepEqual(s.calls.map(x => x.operation), ['begin', 'settle']);
  }
});

test('closed threads, wrong parent, private threads and missing history are never replaceable', async () => {
  for (const [change, expected] of [
    [{ locked: true }, 'thread_closed'], [{ archived: true }, 'thread_closed'],
    [{ parentId: other }, 'check_unavailable'], [{ guildId: other }, 'check_unavailable'],
    [{ type: ChannelType.PrivateThread }, 'check_unavailable'],
    [{ denied: [P.ReadMessageHistory] }, 'permission_missing'],
    [{ denied: [P.ViewChannel] }, 'access_denied'],
    [{ denied: [P.SendMessagesInThreads] }, 'permission_missing'],
  ]) {
    const state = fixture();
    Object.assign(state.child, change);
    assert.equal((await state.run(check)).failure, expected);
    assert.equal((await state.run(replace)).status, 'failed');
    assert.equal(state.posts.length, 0);
    assert.deepEqual(state.calls.map(x => x.operation), ['check-result', 'settle']);
  }
});

test('no missing-thread proof without the correct accessible, postable parent and tag', async () => {
  for (const change of [
    { guildId: other }, { id: other }, { type: ChannelType.GuildText },
    { denied: [P.SendMessages] }, { denied: [P.EmbedLinks] }, { availableTags: [] },
    { availableTags: [{ id: tag, moderated: true }], denied: [P.ManageThreads] },
  ]) {
    const state = fixture();
    state.childError = gone;
    Object.assign(state.forum, change);
    assert.notEqual((await state.run(check)).failure, 'thread_missing');
    assert.equal((await state.run(replace)).status, 'failed');
    assert.equal(state.reads.includes(old), false);
    assert.equal(state.posts.length, 0);
  }
  assert.equal((await fixture().run({ ...check, target: { method: 'forum', id: forum } })).failure, 'permission_missing');
});

test('a replacement requires an approved event, public forum and explicit original thread', async () => {
  for (const change of [
    { kind: undefined }, { kind: 'event-cancelled' }, { kind: 'mission-published' }, { kind: 'training-status' },
    { audience: 'individual' }, { audience: 'beta' }, { audience: 'staff' }, { audience: 'training' },
    { staff: {} }, { pilot: '301' }, { edit: {} }, { operation: 'edit' }, { checkOnly: true },
    { replacement: false }, { missingThread: null }, { missingThread: forum }, { forumThread: old },
    { target: { method: 'post', id: forum } }, { target: { method: 'dm' } },
  ]) {
    const state = fixture();
    state.childError = gone;
    assert.equal((await state.run({ ...replace, ...change })).failure, 'invalid_message');
    assert.deepEqual(state.reads, []);
    assert.equal(state.posts.length, 0);
  }
});

test('a valid replacement checks twice and posts once with no mentions even if settlement is interrupted', async () => {
  for (const kind of ['event-published', 'event-changed', 'event-resumed']) {
    const state = fixture();
    state.childError = gone;
    state.loseReceipt = true;
    assert.deepEqual(await state.run({ ...replace, kind }), { status: 'delivered', thread: fresh, message: post });
    assert.deepEqual(state.reads, [forum, old, forum, old]);
    assert.deepEqual(state.calls.map(x => x.operation), ['begin', 'settle', 'settle']);
    assert.deepEqual(state.calls[1].body, state.calls[2].body);
    assert.equal(state.posts.length, 1);
    assert.equal(state.posts[0].path, '/channels/' + forum + '/threads');
    assert.deepEqual(state.posts[0].body.applied_tags, [tag]);
    assert.deepEqual(state.posts[0].body.message.allowed_mentions, { parse: [], roles: [], users: [], replied_user: false });
    assert.equal(state.posts[0].body.message.content, '');
  }
});

test('replacements reject changed tags, markers and mention injection', async () => {
  for (const change of [
    { tag: other }, { message: { ...permit.message, mentions: { users: [other], roles: [] } } },
    { message: { ...permit.message, content: '<@&' + other + '>', mentions: { roles: [other], users: [] } } },
    { message: { ...permit.message, embed: { ...permit.message.embed, title: '@everyone' } } },
    { message: { ...permit.message, embed: { ...permit.message.embed, description: '<@' + other + '>' } } },
    { message: { ...permit.message, embed: { ...permit.message.embed, footer: { text: 'other' + marker } } } },
  ]) {
    const state = fixture();
    state.childError = gone;
    state.permit = { ...permit, ...change };
    assert.equal((await state.run(replace)).failure, 'invalid_message');
    assert.equal(state.posts.length, 0);
  }
});

test('the service or a new observation can stop replacement after preflight', async () => {
  for (const mutation of [
    state => { state.permit = { state: 'obsolete' }; },
    state => { state.childError = null; },
    state => { state.childError = Error('Network interrupted'); },
    state => { state.parentError = gone; },
    state => { state.forum.denied.push(P.SendMessages); },
  ]) {
    const state = fixture();
    state.childError = gone;
    state.onBegin = () => mutation(state);
    assert.notEqual((await state.run(replace))?.status, 'delivered');
    assert.equal(state.calls[0].operation, 'begin');
    assert.equal(state.posts.length, 0);
  }
});

test('ambiguous replies use the unique original marker without another create or permit', async () => {
  const state = fixture();
  state.childError = gone;
  state.lostSend = true;
  assert.equal((await state.run(replace)).status, 'ambiguous');
  const reconcile = { ...replace, reconcile: true, discordTarget: forum };
  assert.deepEqual(await state.run(reconcile), { status: 'delivered', thread: fresh, message: post });
  state.registry.set(other, { ...state.registry.get(fresh), id: other, fetchStarterMessage: async () => ({
    id: other, author: { id: bot }, channelId: other, embeds: [permit.message.embed],
  }) });
  assert.equal((await state.run(reconcile)).status, 'ambiguous');
  state.registry.clear();
  assert.equal((await state.run(reconcile)).status, 'ambiguous');
  assert.equal(state.posts.length, 1);
  assert.equal(state.calls.filter(x => x.operation === 'begin').length, 1);
});

test('a wrong-parent, old thread or forum id cannot confirm a new post or reconcile an ambiguous reply', async () => {
  for (const [response, id, parentId] of [[{ parent_id: other }, fresh, other], [{ id: old }, old, forum], [{ id: forum }, forum, forum]]) {
    const state = fixture();
    state.childError = gone;
    state.response = response;
    assert.equal((await state.run(replace)).status, 'ambiguous');
    const observed = state.registry.get(fresh);
    const starter = await observed.fetchStarterMessage();
    state.registry.clear();
    state.registry.set(id, { ...observed, id, parentId, fetchStarterMessage: async () => ({ ...starter, channelId: id }) });
    assert.equal((await state.run({ ...replace, reconcile: true, discordTarget: forum })).status, 'ambiguous');
    assert.equal(state.posts.length, 1);
  }
});

test('a cached starter cannot confirm a missing replacement message', async () => {
  const state = fixture();
  state.childError = gone;
  state.lostSend = true;
  assert.equal((await state.run(replace)).status, 'ambiguous');
  const thread = state.registry.get(fresh);
  const cached = await thread.fetchStarterMessage();
  let reads = 0;
  thread.fetchStarterMessage = async options => {
    if (!options?.force) return cached;
    reads++;
    throw Object.assign(Error('Starter unavailable'), { status: 404, code: 10008 });
  };
  assert.equal((await state.run({ ...replace, reconcile: true, discordTarget: forum })).status, 'ambiguous');
  assert.equal(reads, 1);
  assert.equal(state.posts.length, 1);
});
