const test = require('node:test');
const { createHmac } = require('node:crypto');
const assert = require('node:assert/strict');
const { ChannelType, PermissionFlagsBits: Permissions } = require('discord.js');
const { createNoticeBridge, createDiscordNotices, dispatchNotice, leaseNotices } = require('../utils/operationsNotices');

const guildId = '991000000000000001';
const botId = '991000000000000002';
const channelId = '991000000000000003';
const messageId = '991000000000000004';
const systemId = '991000000000000005';
const marker = 'OC-000000000000000000000001';
const at = '2026-12-20T14:30:00.040Z';
const later = '2026-12-20T14:32:00.040Z';
const owned = { pinOwned: true, pinAt: at };
const unowned = { pinOwned: false };

function example(pin = {}, revision = 1) {
  const job = { id: '1', lease: '00000000-0000-4000-8000-000000000001', audience: 'public', marker,
    target: { id: channelId, method: 'post' }, kind: 'ferry-status', operation: 'edit',
    edit: { channelId, messageId, revision, digest: 'a'.repeat(64), pinned: true, pinOwned: false,
      pinCleanup: true, ...pin } };
  const permit = { state: 'sending', tag: null, edit: structuredClone(job.edit), message: {
    mentions: { users: [], roles: [] }, content: '', embed: { title: 'Ferry ledger', description: 'Revision ' + revision,
      footer: { text: marker + '\nFerry update ' + revision } },
  } };
  return { job, permit, originalMessage: { id: messageId, channelId, author: { id: botId },
    content: '', embeds: [{ title: 'Original', footer: { text: marker } }] } };
}

function fixture(source = example(), settings = {}) {
  const { job } = source;
  const { channelId: roomId, messageId: originalId } = job.edit;
  const author = { id: source.botId ?? botId };
  const messages = '/channels/' + roomId + '/messages';
  const state = { current: { ...structuredClone(source.originalMessage), pinned: false }, writes: [], reads: [],
    denied: [], pinAt: at, notices: [], settlements: [], changes: {}, refresh: 0 };
  const permissions = { has: bits => [bits].flat().every(bit => !state.denied.includes(bit)) };
  const parent = { id: job.target.id, guildId, type: ChannelType.GuildForum, isThread: () => false };
  const thread = job.target.method === 'forum';
  const room = { id: roomId, guildId, parent, parentId: parent.id, type: thread ? ChannelType.PublicThread : ChannelType.GuildText,
    isThread: () => thread, permissionsFor: () => permissions, messages: { fetch: async opts => {
      assert.deepEqual(opts, { message: originalId, force: true, cache: false });
      state.refresh++;
      return structuredClone(state.current);
    } } };
  const guild = { id: guildId, roles: { fetch: async () => [] }, members: { me: author, fetchMe: async () => author },
    channels: { fetch: async id => id === roomId ? room : parent } };
  const rest = {
    post: async () => assert.fail('No post or DM'),
    patch: async (path, { body }) => {
      assert.equal(path, messages + '/' + originalId);
      assert.equal(body.content, '');
      assert.deepEqual(body.allowed_mentions, { parse: [], roles: [], users: [], replied_user: false });
      state.writes.push('edit');
      if (state.editError) throw state.editError;
      Object.assign(state.current, body, { channel_id: roomId });
      return structuredClone(state.current);
    },
    get: async (path, { query } = {}) => {
      state.reads.push(path);
      if (path === '/channels/' + roomId) {
        const proof = state.roomProofs.shift();
        if (proof instanceof Error) throw proof;
        return proof;
      }
      if (path === messages + '/pins') {
        if (state.pinReadError) throw state.pinReadError;
        if (state.repinOnProof && ++state.repinOnProof === 3) state.pinAt = later;
        if (state.old && !query.has('before')) return { items: [] };
        return { items: state.current.pinned ? [{ pinned_at: state.pinAt, message: structuredClone(state.current) }] : [] };
      }
      if (path === messages + '/' + systemId) return { ...state.notices[0], ...state.changedNotice };
      assert.equal(path, messages);
      if (query?.has('after')) {
        assert.equal(query.get('after'), originalId);
        assert.ok(Number(query.get('limit')) <= 5);
        return state.noticePages?.shift() ?? state.notices;
      }
      assert.equal(query.get('limit'), '1');
      return [structuredClone(state.current)];
    },
    put: async path => {
      assert.equal(path, messages + '/pins/' + originalId);
      state.writes.push('pin');
      if (state.pinError) throw state.pinError;
      state.current.pinned = true;
      state.notices = [{ id: systemId, channel_id: roomId, author, type: 6, timestamp: at, pinned: false,
        message_reference: { guild_id: guildId, channel_id: roomId, message_id: originalId }, ...state.changes }];
      if (state.afterPin) state.afterPin(state);
    },
    delete: async path => {
      if (path === messages + '/pins/' + originalId) {
        state.writes.push('unpin');
        if (state.unpinError) throw state.unpinError;
        state.current.pinned = false;
        return;
      }
      state.writes.push(path);
      if (state.cleanupError) throw state.cleanupError;
    },
  };
  const transport = createDiscordNotices({ user: author }, {}, guild, {
    ferryPins: 'true', ferryPinCleanup: 'true', rest, ...settings });
  async function deliver(input = source, reconcile = false) {
    let receipt;
    const delivery = reconcile ? { ...input.job, reconcile: true, expectedMessage: input.permit.message } : input.job;
    await dispatchNotice(async (operation, data) => {
      const prefix = delivery.edit?.pinned !== undefined && delivery.audience === 'public' ? 'pin-' : '';
      if (operation === prefix + 'begin') { assert.equal(reconcile, false); return input.permit; }
      assert.equal(operation, prefix + 'settle');
      state.settlements.push(structuredClone(data.receipt));
      if (state.settlements.length === 1) throw Error('lost acknowledgment');
      receipt = data.receipt;
    }, transport, delivery);
    return receipt;
  }
  return { state, transport, deliver, cleanup: messages + '/' + systemId,
    delivered: pin => ({ status: 'delivered', thread: roomId, message: originalId, ...pin }) };
}

test('inactive worker never acquires pin authority, even if given an otherwise valid pin job', async () => {
  for (const ferryPins of [undefined, 'false', true]) {
    const { deliver, state } = fixture(example(), { ferryPins });
    assert.deepEqual(await deliver(), { status: 'failed', failure: 'invalid_message' });
    assert.deepEqual(state.writes, []);
  }
});

test('active lifecycle keeps one pin, edits without pings, unpins at completion and reopens', async () => {
  const { deliver, state, cleanup, delivered } = fixture();
  assert.deepEqual(await deliver(), delivered(owned));
  assert.deepEqual(state.writes, ['edit', 'pin', cleanup]);
  assert.deepEqual(await deliver(example(owned, 2)), delivered(owned));
  assert.deepEqual(await deliver(example({ ...owned, pinned: false }, 3)), delivered(unowned));
  assert.deepEqual(state.writes, ['edit', 'pin', cleanup, 'edit', 'edit', 'unpin']);
  assert.deepEqual(await deliver(example({ ...owned, pinned: false }, 3), true), delivered(unowned));
  assert.deepEqual(await deliver(example({ pinCleanup: false }, 4)), delivered(owned));
  assert.deepEqual(state.writes, ['edit', 'pin', cleanup, 'edit', 'edit', 'unpin', 'edit', 'pin']);
});

test('same-channel pin references without guild require fresh room proof before ownership and cleanup', async () => {
  const proof = { id: channelId, guild_id: guildId };
  for (const bad of [null, { id: botId, guild_id: guildId }, { id: channelId, guild_id: botId },
    { id: channelId }, new Error('unavailable')]) {
    for (const first of [true, false]) {
      const { state, deliver, delivered } = fixture();
      state.changes = { message_reference: { type: 0, channel_id: channelId, message_id: messageId } };
      state.roomProofs = first ? [bad] : [proof, bad];
      assert.deepEqual(await deliver(), delivered(first ? { ...unowned, pinWarning: 'pin_unverified' } :
        { ...owned, pinWarning: 'cleanup_unverified' }));
      assert.deepEqual(state.writes, ['edit', 'pin']);
    }
  }
  const { state, deliver, delivered, cleanup } = fixture();
  state.changes = { message_reference: { type: 0, channel_id: channelId, message_id: messageId } };
  state.roomProofs = [proof, proof];
  assert.deepEqual(await deliver(), delivered(owned));
  assert.equal(state.roomProofs.length, 0);
  assert.deepEqual(await deliver(example(owned, 2)), delivered(owned));
  assert.deepEqual(await deliver(example({ ...owned, pinned: false }, 3)), delivered(unowned));
  assert.deepEqual(state.writes, ['edit', 'pin', cleanup, 'edit', 'edit', 'unpin']);
});

const baseCapabilities = ['ferry-message-edit-v1', 'staff-storage-v1', 'training-progression-v1'];
const pinCapability = 'ferry-message-pin-v1';
const recoveryCapability = 'notice-recovery-v1';

function signedFixture(ferryPins = 'true') {
  const secret = 'a'.repeat(64);
  const state = { pins: true, recovery: false, operations: [], deliveries: [], calls: [] };
  state.bridge = createNoticeBridge({ origin: 'https://crew.fixture.invalid', secret, ferryPins,
    guild: guildId, environment: 'internal', fetchImpl: async (url, init) => {
      const op = url.pathname.split('/').pop();
      assert.equal(url.pathname, '/api/oc/v1/service/notifications/' + op);
      assert.equal(init.method, 'POST');
      const fields = ['POST', url.pathname, init.headers['X-VUSCG-Timestamp'], init.headers['X-VUSCG-Nonce'], init.body];
      assert.equal(init.headers['X-VUSCG-Signature'], createHmac('sha256', secret).update(fields.join('\n')).digest('hex'));
      const { data } = JSON.parse(init.body);
      state.operations.push(op);
      state.calls.push(data);
      if (state.failure) return state.failure();
      if (op === 'pin-settle' && state.loseReceipt) {
        state.loseReceipt = false;
        throw new Error('lost acknowledgment');
      }
      const headers = { 'X-OC-Ferry-Pins': state.pins && pinCapability, 'X-OC-Notice-Recovery': state.recovery && recoveryCapability };
      const result = op.endsWith('lease') ? { deliveries: state.deliveries } :
        op.endsWith('begin') ? state.permit : data.receipt ?? {};
      return { ok: true, headers: { get: name => headers[name] }, json: async () => result };
    } });
  return state;
}

test('sign a separate pin lease only after capability advertisement and local opt-in', async () => {
  for (const source of ['catalog', 'lease', 'recovery-lease']) {
    const state = signedFixture();
    state.recovery = source !== 'lease';
    if (source === 'recovery-lease') {
      state.pins = false;
      await state.bridge('catalog', { entries: [] });
      state.pins = true;
    }
    if (source === 'catalog') await state.bridge('catalog', { entries: [] });
    else await leaseNotices(state.bridge);
    assert.equal(state.operations.at(-1), source);
    const ordinary = [...baseCapabilities];
    if (state.recovery) ordinary.push(recoveryCapability);
    if (source !== 'catalog') assert.deepEqual(state.calls.at(-1), { capabilities: ordinary });
    for (let i = 0; i < 2; i++) {
      await leaseNotices(state.bridge);
      assert.equal(state.operations.at(-1), 'pin-lease');
      assert.deepEqual(state.calls.at(-1), { capabilities: [...ordinary, pinCapability] });
    }
    state.pins = false;
    await leaseNotices(state.bridge);
    await leaseNotices(state.bridge);
    assert.equal(state.operations.at(-1), state.recovery ? 'recovery-lease' : 'lease');
    assert.deepEqual(state.calls.at(-1), { capabilities: ordinary });
  }
  for (const [flag, header] of [['false', true], [true, true], ['true', false]]) {
    const state = signedFixture(flag);
    state.pins = header;
    await state.bridge('catalog', { entries: [] });
    await leaseNotices(state.bridge);
    assert.deepEqual(state.operations, ['catalog', 'lease']);
    assert.deepEqual(state.calls[1], { capabilities: baseCapabilities });
    await assert.rejects(state.bridge('pin-lease', { capabilities: [...baseCapabilities, pinCapability] }));
  }
});

test('pin leases fail closed on a bad response and never downgrade within the same poll', async () => {
  for (const failure of [
    () => { throw Error('timeout'); },
    ...[403, 422].map(status => () => ({ ok: false, status, json: async () => ({ code: 'NOTICE_INVALID' }) })),
    () => ({ ok: true, json: async () => ({ deliveries: [{ checkOnly: true }] }) }),
    () => ({ ok: true, json: async () => ({ deliveries: [example({ pinOwned: 'yes' }).job] }) }),
  ]) {
    const state = signedFixture();
    const { bridge } = state;
    await bridge('catalog', { entries: [] });
    await assert.rejects(bridge('pin-lease', { capabilities: [pinCapability] }));
    await assert.rejects(bridge('pin-lease', { capabilities: baseCapabilities }));
    await assert.rejects(bridge('lease', { capabilities: [...baseCapabilities, pinCapability] }));
    state.failure = failure;
    await assert.rejects(leaseNotices(bridge));
    assert.deepEqual(state.operations, ['catalog', 'pin-lease']);
    state.failure = null;
    await leaseNotices(bridge);
    assert.deepEqual(state.operations, ['catalog', 'pin-lease', 'lease']);
  }
});

test('unpin receipts retry only on their signed route and expire at the next lease', async () => {
  const service = signedFixture();
  const { bridge } = service;
  const pair = example({ ...owned, pinned: false });
  const { id, lease } = pair.job;
  service.deliveries = [pair.job];
  service.permit = pair.permit;
  service.loseReceipt = true;
  const { state, transport, delivered } = fixture(pair);
  state.current.pinned = true;
  await bridge('catalog', { entries: [] });
  const { deliveries } = await leaseNotices(bridge);
  await assert.rejects(bridge('pin-begin', { id, lease: 'wrong', recipient: null }));
  assert.deepEqual(await dispatchNotice(bridge, transport, deliveries[0]), delivered(unowned));
  assert.deepEqual(state.writes, ['edit', 'unpin']);
  assert.deepEqual(service.operations, ['catalog', 'pin-lease', 'pin-begin', 'pin-settle', 'pin-settle']);
  assert.deepEqual(service.calls.at(-1), service.calls.at(-2));
  service.deliveries = [];
  await leaseNotices(bridge);
  await assert.rejects(bridge('pin-settle', { id, lease, receipt: delivered(unowned) }));
  await assert.rejects(bridge('settle', { id, lease, receipt: delivered(unowned) }));
});

test('ordinary edits and check-only jobs in a combined pin lease keep their original signed routes', async () => {
  const state = signedFixture();
  const pair = example();
  for (const field of ['pinned', 'pinOwned', 'pinCleanup']) {
    delete pair.job.edit[field];
    delete pair.permit.edit[field];
  }
  state.recovery = true;
  state.deliveries = [pair.job, { id: '4', lease: '00000000-0000-4000-8000-000000000004', marker, pilot: null,
    audience: 'public', kind: 'event-published', target: { method: 'forum', id: channelId, tag: botId },
    reconcile: false, checkOnly: true, forumThread: messageId }];
  state.permit = pair.permit;
  const { bridge } = state;
  await bridge('catalog', { entries: [] });
  const { deliveries } = await leaseNotices(bridge);
  const { transport } = fixture(pair);
  await assert.rejects(bridge('pin-begin', { id: pair.job.id, lease: pair.job.lease, recipient: null }));
  await dispatchNotice(bridge, transport, deliveries[0]);
  await dispatchNotice(bridge, { check: async () => 'thread_missing' }, deliveries[1]);
  assert.deepEqual(state.operations, ['catalog', 'pin-lease', 'begin', 'settle', 'check-result']);
});

test('only the signed authorized public ferry message and exact pin intent can change', async () => {
  const cases = [
    data => { data.job.audience = 'staff'; },
    data => { data.job.kind = 'training-next'; },
    data => { data.job.kind = 'mission-published'; },
    data => { data.job.edit.pinAt = at; },
    data => { delete data.job.edit.pinCleanup; },
    data => { delete data.job.edit.pinned; },
    data => { data.job.edit.pinOwned = true; },
    data => { data.job.edit.pinned = 1; },
    data => { data.job.edit.pinCleanup = 'true'; },
    data => { data.job.edit.pinAt = 'yesterday'; data.job.edit.pinOwned = true; },
    data => { data.permit.edit.pinCleanup = false; },
    data => { data.permit.edit.pinned = false; },
    data => { Object.assign(data.permit.edit, owned); },
    data => { data.permit.message.mentions.roles.push(botId); },
    data => { data.permit.edit.messageId = systemId; },
    data => { data.originalMessage.author.id = guildId; },
    data => { data.originalMessage.embeds[0].footer.text = marker + '\nFerry update 2'; },
  ];
  for (const mutate of cases) {
    const data = example();
    mutate(data);
    const { deliver, state } = fixture(data);
    assert.notEqual((await deliver())?.status, 'delivered');
    assert.deepEqual(state.writes, []);
    assert.deepEqual(state.reads, []);
  }
});

test('preserve manual pins and unpins, including staff replacement of a former managed pin', async () => {
  for (const [pin, pinned, when] of [
    [unowned, true, at], [{ pinned: false }, true, at], [owned, false, at],
    [{ ...owned, pinned: false }, true, later], [owned, true, later],
  ]) {
    const { deliver, state, delivered } = fixture(example(pin));
    state.current.pinned = pinned;
    state.pinAt = when;
    assert.deepEqual(await deliver(), delivered({ ...unowned, pinWarning: 'pin_manual' }));
    assert.deepEqual(state.writes, ['edit']);
  }
});

test('no additional writes on confirmed pin, exact replay, closed-loop readback or lost settlement', async () => {
  const pair = example();
  const { deliver, state, delivered, cleanup } = fixture(pair);
  assert.deepEqual(await deliver(), delivered(owned));
  assert.deepEqual(await deliver(pair, true), delivered({ ...unowned, pinWarning: 'pin_unverified' }));
  assert.deepEqual(await deliver(example(owned), true), delivered(owned));
  assert.deepEqual(await deliver(example(owned)), delivered(owned));
  assert.deepEqual(state.writes, ['edit', 'pin', cleanup]);
  assert.deepEqual(state.settlements[0], state.settlements[1]);
});

test('no blind write on lost edit response, lost pin response or missing receipt', async () => {
  const edit = fixture();
  edit.state.editError = new Error('lost');
  assert.deepEqual(await edit.deliver(), { status: 'ambiguous', failure: 'uncertain_edit' });
  assert.deepEqual(edit.state.writes, ['edit']);
  for (const action of [
    state => { throw new Error('lost'); },
    state => { state.current.pinned = false; },
    state => { state.pinReadError = new Error('unknown'); },
    state => { state.current.author.id = guildId; },
    state => { state.current.embeds[0].footer.text = marker + '\nFerry update 2'; },
  ]) {
    const { deliver, state, delivered } = fixture();
    state.afterPin = action;
    assert.deepEqual(await deliver(), delivered({ ...unowned, pinWarning: 'pin_unverified' }));
    assert.deepEqual(state.writes, ['edit', 'pin']);
  }
});

test('missing permission, capacity and rate limits retain the exact edit, with pin-only retry', async () => {
  for (const [error, pinWarning] of [
    [{ code: 30003, status: 400 }, 'pin_capacity'],
    [{ status: 429 }, 'pin_rate'],
    [{ code: 50013, status: 403 }, 'pin_permission'],
  ]) {
    const { deliver, state, delivered, cleanup } = fixture();
    state.pinError = error;
    assert.deepEqual(await deliver(), delivered({ ...unowned, pinWarning }));
    state.pinError = null;
    assert.deepEqual(await deliver(), delivered(owned));
    assert.deepEqual(state.writes, ['edit', 'pin', 'pin', cleanup]);
  }
  const { deliver, state, delivered } = fixture();
  state.denied = [1n << 51n];
  assert.deepEqual(await deliver(), delivered({ ...unowned, pinWarning: 'pin_permission' }));
  assert.deepEqual(state.writes, ['edit']);
});

test('terminal unpin failure retains the managed generation and only a later fresh permit can retry', async () => {
  const pair = example({ ...owned, pinned: false });
  const { deliver, state, delivered } = fixture(pair);
  state.current.pinned = true;
  state.unpinError = { status: 403 };
  assert.deepEqual(await deliver(), delivered({ ...owned, pinWarning: 'pin_permission' }));
  assert.deepEqual(await deliver(pair, true), delivered({ ...owned, pinWarning: 'pin_unverified' }));
  assert.deepEqual(state.writes, ['edit', 'unpin']);
  state.unpinError = null;
  assert.deepEqual(await deliver(), delivered(unowned));
  assert.deepEqual(state.writes, ['edit', 'unpin', 'unpin']);
});

test('unknown or mismatched type-6 notices are never deleted and never prove ownership', async () => {
  const reference = { guild_id: guildId, channel_id: channelId, message_id: messageId };
  for (const changes of [
    { type: 0 }, { author: { id: guildId } }, { guild_id: botId }, { channel_id: botId },
    { webhook_id: botId }, { id: messageId }, { timestamp: later },
    { message_reference: null }, { message_reference: { ...reference, type: 1 } },
    { message_reference: { ...reference, guild_id: botId } },
    { message_reference: { ...reference, channel_id: botId } }, { message_reference: { ...reference, message_id: systemId } },
  ]) {
    const { deliver, state, delivered } = fixture();
    state.changes = changes;
    assert.deepEqual(await deliver(), delivered({ ...unowned, pinWarning: 'pin_unverified' }));
    assert.deepEqual(state.writes, ['edit', 'pin']);
  }
  for (const notices of [list => [], list => list.concat(list), list => list.concat(Array(4).fill({ type: 0 }))]) {
    const { deliver, state, delivered } = fixture();
    state.afterPin = s => { s.notices = notices(s.notices); };
    assert.deepEqual(await deliver(), delivered({ ...unowned, pinWarning: 'pin_unverified' }));
    assert.deepEqual(state.writes, ['edit', 'pin']);
  }
});

test('system notice cleanup is separately controlled, permission checked and bound to fresh exact evidence', async () => {
  for (const [settings, input, pinWarning] of [
    [{ ferryPinCleanup: 'false' }, {}, 'cleanup_permission'],
    [{}, { denied: [Permissions.ManageMessages] }, 'cleanup_permission'],
    [{}, { changedNotice: { id: messageId } }, 'cleanup_unverified'],
    [{}, { changedNotice: { type: 0 } }, 'cleanup_unverified'],
    [{}, { changedNotice: { author: { id: guildId } } }, 'cleanup_unverified'],
    [{}, { changes: { pinned: true } }, 'cleanup_unverified'],
    [{}, { changedNotice: { pinned: true } }, 'cleanup_unverified'],
    [{}, { changedNotice: { pinned: undefined } }, 'cleanup_unverified'],
    [{}, { changedNotice: { timestamp: '2026-12-20T14:30:00.090Z' } }, 'cleanup_unverified'],
  ]) {
    const { deliver, state, delivered } = fixture(example(), settings);
    Object.assign(state, input);
    assert.deepEqual(await deliver(), delivered({ ...owned, pinWarning }));
    assert.deepEqual(state.writes, ['edit', 'pin']);
  }
  const { deliver, state, delivered, cleanup } = fixture();
  state.cleanupError = { status: 429 };
  assert.deepEqual(await deliver(), delivered({ ...owned, pinWarning: 'cleanup_unverified' }));
  assert.deepEqual(await deliver(example(owned, 2)), delivered(owned));
  assert.deepEqual(state.writes, ['edit', 'pin', cleanup, 'edit']);
});

test('a fast staff repin cannot become a managed pin within the timestamp tolerance', async () => {
  for (const pinCleanup of [true, false]) {
    const { deliver, state, delivered } = fixture(example({ pinCleanup }));
    state.afterPin = s => {
      s.pinAt = '2026-12-20T14:30:00.540Z';
      s.notices.push({ ...s.notices[0], id: '991000000000000006', author: { id: guildId }, timestamp: s.pinAt });
    };
    assert.deepEqual(await deliver(), delivered({ ...unowned, pinWarning: 'pin_unverified' }));
    assert.deepEqual(state.writes, ['edit', 'pin']);
  }
});

test('a late pin notice gets one bounded readback, without another pin or any unrelated deletion', async () => {
  const { deliver, state, delivered, cleanup } = fixture();
  state.afterPin = s => {
    const other = { ...s.notices[0], id: '991000000000000006',
      message_reference: { ...s.notices[0].message_reference, message_id: guildId } };
    s.noticePages = [[]];
    s.notices.push(other, { ...other, id: '991000000000000007', type: 0 });
  };
  assert.deepEqual(await deliver(), delivered(owned));
  assert.deepEqual(state.writes, ['edit', 'pin', cleanup]);
  assert.equal(state.reads.filter(path => path.endsWith('/messages')).length, 3);
  const missing = fixture();
  missing.state.afterPin = s => { s.notices = []; };
  assert.deepEqual(await missing.deliver(), missing.delivered({ ...unowned, pinWarning: 'pin_unverified' }));
  assert.deepEqual(missing.state.writes, ['edit', 'pin']);
  assert.equal(missing.state.reads.filter(path => path.endsWith('/messages')).length, 3);
});

test('a forum post stays bound to the approved child and uses only message pins', async () => {
  const data = example();
  data.job.target = { id: '991000000000000006', method: 'forum' };
  data.job.forumThread = channelId;
  const { deliver, delivered, state, cleanup } = fixture(data);
  assert.deepEqual(await deliver(), delivered(owned));
  assert.deepEqual(state.writes, ['edit', 'pin', cleanup]);
  data.job.forumThread = guildId;
  assert.equal((await deliver()).status, 'failed');
  assert.equal(state.writes.length, 3);
});

test('worker never changes pin state on a legacy edit or unsupported lease', async () => {
  const data = example();
  for (const field of ['pinned', 'pinOwned', 'pinCleanup']) {
    delete data.job.edit[field];
    delete data.permit.edit[field];
  }
  const { deliver, state, delivered } = fixture(data);
  assert.deepEqual(await deliver(), delivered({}));
  assert.deepEqual(state.writes, ['edit']);
  const bridge = createNoticeBridge({ origin: 'https://crew.fixture.invalid', secret: 'a'.repeat(64),
    guild: guildId, environment: 'internal', fetchImpl: async () =>
      ({ ok: true, json: async () => ({ deliveries: [example().job] }) }) });
  await assert.rejects(leaseNotices(bridge), /Invalid notice lease/);
});

test('two simultaneous callbacks for the same lease perform only one edit, pin, cleanup and settlement', async () => {
  const pair = example();
  const { state, transport, cleanup } = fixture(pair);
  const calls = [];
  const bridge = async (method, command) => {
    calls.push(method);
    return method === 'pin-begin' ? pair.permit : command.receipt;
  };
  const results = await Promise.all([1, 2].map(() => dispatchNotice(bridge, transport, structuredClone(pair.job))));
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(calls, ['pin-begin', 'pin-settle']);
  assert.deepEqual(state.writes, ['edit', 'pin', cleanup]);
});

test('read the previous pin generation on a full channel and refuse a change before unpin or cleanup', async () => {
  const data = example({ ...owned, pinned: false });
  const old = fixture(data);
  old.state.current.pinned = true;
  old.state.old = true;
  assert.deepEqual(await old.deliver(), old.delivered(unowned));
  assert.deepEqual(old.state.writes, ['edit', 'unpin']);
  const collision = fixture(data);
  collision.state.current.pinned = true;
  collision.state.repinOnProof = 1;
  assert.deepEqual(await collision.deliver(), collision.delivered({ ...owned, pinWarning: 'pin_unverified' }));
  assert.deepEqual(collision.state.writes, ['edit']);
  const race = fixture();
  race.state.repinOnProof = 1;
  assert.deepEqual(await race.deliver(), race.delivered({ ...owned, pinWarning: 'cleanup_unverified' }));
  assert.deepEqual(race.state.writes, ['edit', 'pin']);
});

test('no write after ambiguous pin or ambiguous unpin, until a distinct staff decision', async () => {
  const pair = example();
  const { deliver, state, delivered } = fixture(pair);
  state.afterPin = () => { throw Error('lost receipt'); };
  assert.deepEqual(await deliver(), delivered({ ...unowned, pinWarning: 'pin_unverified' }));
  assert.deepEqual(await deliver(pair, true), delivered({ ...unowned, pinWarning: 'pin_unverified' }));
  assert.deepEqual(state.writes, ['edit', 'pin']);
  const terminal = example({ ...owned, pinned: false }, 2);
  state.unpinError = new Error('timeout');
  assert.deepEqual(await deliver(terminal), delivered({ ...owned, pinWarning: 'pin_unverified' }));
  state.current.pinned = false;
  assert.deepEqual(await deliver(terminal, true), delivered(unowned));
  assert.deepEqual(state.writes, ['edit', 'pin', 'edit', 'unpin']);
});

if (process.env.OC_NOTICE_PIN_FIXTURE) {
  test('pinned PHP lease and permit retain original identity and request only one pin', async () => {
    const pair = JSON.parse(require('node:fs').readFileSync(process.env.OC_NOTICE_PIN_FIXTURE, 'utf8'));
    const { transport, state, delivered, cleanup } = fixture(pair);
    const service = signedFixture();
    const { bridge } = service;
    service.deliveries = [pair.job];
    service.permit = pair.permit;
    await bridge('catalog', { entries: [] });
    const { deliveries } = await leaseNotices(bridge);
    const identity = { id: pair.job.id, lease: pair.job.lease };
    await assert.rejects(bridge('begin', { ...identity, recipient: null }));
    await assert.rejects(bridge('settle', { ...identity, receipt: delivered(owned) }));
    assert.deepEqual(await dispatchNotice(bridge, transport, deliveries[0]), delivered(owned));
    assert.deepEqual(service.calls.at(-1), { ...identity, receipt: delivered(owned) });
    assert.equal(state.writes.filter(item => item === 'pin').length, 1);
    if (pair.job.edit.pinCleanup) assert.equal(state.writes.at(-1), cleanup);
    service.deliveries = [{ ...pair.job, reconcile: true, expectedMessage: pair.permit.message }];
    const next = await leaseNotices(bridge);
    const receipt = await dispatchNotice(bridge, transport, next.deliveries[0]);
    assert.equal(receipt.status, 'delivered');
    assert.equal(receipt.pinOwned, false);
    assert.equal(state.writes.filter(item => item === 'pin').length, 1);
    assert.deepEqual(service.operations, ['catalog', 'pin-lease', 'pin-begin', 'pin-settle', 'pin-lease', 'pin-settle']);
  });
}
