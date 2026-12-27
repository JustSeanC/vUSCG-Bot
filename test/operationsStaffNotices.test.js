const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { Collection, ChannelType, Embed, OverwriteType, PermissionsBitField, PermissionFlagsBits: P } = require('discord.js');
const { createDiscordNotices, dispatchNotice, leaseNotices, staffAccessProof, staffProofAllows } = require('../utils/operationsNotices');

const ids = { guild: '991000000000000001', channel: '991000000000000002', message: '991000000000000004',
  bot: '991000000000000005', staff: '991000000000000006', owner: '991000000000000011',
  other: '991000000000000012', managed: '991000000000000013' };
const marker = 'OC-000000000000000000000001';
const baseJob = { id: '20', lease: '00000000-0000-4000-8000-000000000001', reconcile: false,
  kind: 'storage-capacity', audience: 'staff', marker, pilot: null, forumThread: null, discordTarget: null,
  target: { id: ids.channel, method: 'post', tag: null }, staff: { accessRoles: [ids.staff], pingRoles: [] } };
const basePermit = { state: 'sending', tag: null, message: { content: '', mentions: { roles: [], users: [] },
  embed: { title: 'Evidence capacity alert', description: 'Aggregate capacity only.', color: 0xdd8800,
    fields: [{ name: 'Current use', value: '85.0%', inline: true }], footer: { text: marker } } } };
const bits = values => new PermissionsBitField(values);
const role = (id, permissions = []) => ({ id, permissions: bits(permissions), managed: false, mentionable: true });
const overwrite = (id, allow = [], deny = [], type = OverwriteType.Role) => ({ id, type, allow: bits(allow), deny: bits(deny) });

function staffFixture(options = {}) {
  const state = { readable: true, writable: true, posts: [], fetches: 0, messages: new Collection(), ...options };
  const roles = new Collection([[ids.guild, role(ids.guild)], [ids.staff, role(ids.staff)]]);
  const owner = { id: ids.owner, roles: { cache: new Collection([[ids.staff, roles.get(ids.staff)]]) } };
  const own = { id: ids.bot };
  const room = { id: ids.channel, guildId: ids.guild, name: 'Synthetic staff channel', type: ChannelType.GuildText,
    locked: false, parent: null, isThread: () => false,
    permissionOverwrites: { cache: new Collection([
      [ids.guild, overwrite(ids.guild, [], [P.ViewChannel])], [ids.staff, overwrite(ids.staff, [P.ViewChannel])],
    ]) },
    permissionsFor(subject) {
      if (subject?.id === ids.guild) return bits(state.everyoneVisible ? [P.ViewChannel] : []);
      return bits([...(state.readable ? [P.ViewChannel, P.ReadMessageHistory] : []),
        ...(state.writable ? [P.SendMessages, P.EmbedLinks] : []), P.MentionEveryone]);
    },
    messages: { fetch: async options => {
      assert.deepEqual(options, { limit: 35 });
      state.fetches++;
      return state.messages;
    } },
  };
  const guild = { id: ids.guild, ownerId: ids.owner,
    fetch: async () => guild,
    channels: { fetch: async (id, options) => {
      if (!id) return new Collection([[room.id, room]]);
      assert.equal(id, ids.channel); assert.equal(options.force, true);
      if (state.channelError) throw state.channelError;
      return room;
    }, fetchActiveThreads: async () => ({ threads: new Collection() }) },
    roles: { everyone: roles.get(ids.guild), fetch: async id => id ? roles.get(id) : roles },
    members: { me: own, fetchMe: async options => { assert.equal(options?.force, true); return own; },
      fetch: async options => { assert.equal(options.user, ids.owner); assert.equal(options.force, true); return owner; } },
  };
  const rest = { post: async (path, request) => {
    assert.equal(path, `/channels/${ids.channel}/messages`);
    state.posts.push(structuredClone(request.body));
    if (state.postError) throw state.postError;
    const sent = { id: ids.message, channel_id: ids.channel, author: { id: ids.bot },
      content: request.body.content, embeds: request.body.embeds, attachments: [], components: [] };
    Object.assign(sent, state.responseChanges ?? {});
    state.messages.set(sent.id, sent);
    return sent;
  }, patch: async () => { throw Error('Staff notices cannot edit'); } };
  const adapter = createDiscordNotices({ user: { id: ids.bot } }, { query: async () => { throw Error('Staff notices cannot read recipient links'); } }, guild,
    { rest, dynoAccess: options.dynoAccess ?? '' });
  return { state, roles, owner, own, room, guild, adapter };
}

async function run(fixture, job = baseJob, permit = basePermit, onBegin) {
  const calls = [];
  await dispatchNotice(async (operation, data) => {
    calls.push({ operation, data });
    if (operation === 'begin') { onBegin?.(); return permit; }
    assert.equal(operation, 'settle');
    return { state: data.receipt.status };
  }, fixture.adapter, job);
  return { calls, receipt: calls.at(-1)?.data.receipt };
}

test('capability negotiation reaches legacy create-only only after three explicit schema rejections', async () => {
  const seen = [];
  assert.deepEqual(await leaseNotices(async (_operation, data) => {
    seen.push(data);
    if (data.capabilities) throw Object.assign(Error('Old schema'), { status: 422, noticeServiceCode: 'NOTICE_INVALID' });
    return { deliveries: [] };
  }), { deliveries: [] });
  assert.deepEqual(seen, [{ capabilities: ['ferry-message-edit-v1', 'staff-storage-v1', 'training-progression-v1'] },
    { capabilities: ['ferry-message-edit-v1', 'staff-storage-v1'] }, { capabilities: ['ferry-message-edit-v1'] }, {}]);
});

test('restricted staff delivery uses one exact approved text destination with no default mentions', async () => {
  const fixture = staffFixture();
  const { receipt } = await run(fixture);
  assert.deepEqual(receipt, { status: 'delivered', thread: ids.channel, message: ids.message });
  assert.equal(fixture.state.posts.length, 1);
  assert.deepEqual(fixture.state.posts[0].allowed_mentions, { parse: [], roles: [], users: [], replied_user: false });
  assert.equal(fixture.state.posts[0].enforce_nonce, true);
  assert.equal(fixture.state.posts[0].content, '');
});

test('current effective access rejects other roles, Administrator, member overrides and uncovered guild owner', async () => {
  const variants = [
    fixture => fixture.room.permissionOverwrites.cache.delete(ids.guild),
    fixture => fixture.room.permissionOverwrites.cache.set(ids.guild, overwrite(ids.guild, [P.ViewChannel])),
    fixture => { fixture.roles.set(ids.other, role(ids.other)); fixture.room.permissionOverwrites.cache.set(ids.other, overwrite(ids.other, [P.ViewChannel])); },
    fixture => fixture.roles.set(ids.other, role(ids.other, [P.Administrator])),
    fixture => { fixture.roles.get(ids.guild).permissions = bits([P.Administrator]); },
    fixture => fixture.room.permissionOverwrites.cache.set(ids.other, overwrite(ids.other, [P.ViewChannel], [], OverwriteType.Member)),
    fixture => { fixture.owner.roles.cache.clear(); },
    fixture => { fixture.room.type = ChannelType.GuildAnnouncement; },
    fixture => { fixture.state.readable = false; },
    fixture => { fixture.state.writable = false; },
    fixture => { fixture.state.everyoneVisible = true; },
  ];
  for (const mutate of variants) {
    const fixture = staffFixture(); mutate(fixture);
    const result = await run(fixture);
    assert.equal(result.receipt.failure, 'permission_changed');
    assert.equal(result.calls.some(call => call.operation === 'begin'), false);
    assert.equal(fixture.state.posts.length, 0);
  }
  const wrong = staffFixture(); wrong.room.guildId = ids.other;
  assert.equal((await run(wrong)).receipt.failure, 'destination_missing');
});

test('approved Administrator roles and own bot access are accounted for independently of optional mentions', async () => {
  const fixture = staffFixture();
  fixture.roles.set(ids.other, role(ids.other, [P.Administrator]));
  fixture.roles.set(ids.managed, { ...role(ids.managed, [P.Administrator]), managed: true, tags: { botId: ids.bot } });
  fixture.room.permissionOverwrites.cache.set(ids.bot, overwrite(ids.bot, [P.ViewChannel], [], OverwriteType.Member));
  const job = { ...baseJob, staff: { accessRoles: [ids.other, ids.staff], pingRoles: [ids.staff] } };
  const permit = structuredClone(basePermit);
  permit.message.content = `<@&${ids.staff}>`; permit.message.mentions.roles = [ids.staff];
  assert.equal((await run(fixture, job, permit)).receipt.status, 'delivered');
  assert.deepEqual(fixture.state.posts[0].allowed_mentions.roles, [ids.staff]);
});

const dynoId = '991000000000000017';
const approved = [ids.guild, ids.channel, ids.managed, dynoId].join(':');
function withDyno(dynoAccess) {
  const fixture = staffFixture({ dynoAccess });
  fixture.roles.set(ids.managed, { ...role(ids.managed, [P.Administrator]), managed: true, tags: { botId: dynoId } });
  return fixture;
}

test('exact Dyno approval matches the catalog, refresh, delivery and reconciliation without adding a ping target', async () => {
  const fixture = withDyno(approved);
  const catalog = await fixture.adapter.catalog();
  assert.equal(catalog.some(entry => entry.id === ids.managed), false);
  const full = catalog.find(entry => entry.id === ids.channel).staff;
  const [refresh] = await fixture.adapter.staffCatalog([ids.channel]);
  assert.deepEqual(refresh.staff, full);
  assert.equal(staffProofAllows(full, [ids.staff]), true);
  // Other consumers such as pending report checks retain the complete administrator set.
  assert.equal(staffProofAllows(staffAccessProof(fixture.room, fixture.roles, ids.bot, fixture.owner), [ids.staff]), false);
  assert.equal((await run(fixture)).receipt.status, 'delivered');
  const job = { ...baseJob, reconcile: true, expectedMessage: basePermit.message };
  assert.equal((await run(fixture, job)).receipt.status, 'delivered');
  assert.equal(fixture.state.posts.length, 1);
  assert.deepEqual(fixture.state.posts[0].allowed_mentions.roles, []);
  assert.equal((await run(fixture, { ...baseJob, staff: { accessRoles: [ids.staff], pingRoles: [ids.managed] } })).receipt.failure,
    'invalid_message');
  fixture.roles.get(ids.managed).tags = null;
  assert.equal((await run(fixture, job)).receipt.failure, 'permission_changed');
  assert.equal(fixture.state.posts.length, 1);
});

test('unset or mismatched Dyno approval and other visible identities still hold staff alerts', async () => {
  for (const setting of ['', approved + ':extra', ...approved.split(':').map(id => approved.replace(id, ids.other))]) {
    const fixture = withDyno(setting);
    assert.equal((await run(fixture)).receipt.failure, 'permission_changed');
    assert.equal(fixture.state.posts.length, 0);
  }
  for (const change of [
    f => { f.roles.get(ids.managed).managed = false; },
    f => { f.roles.get(ids.managed).tags = null; },
    f => { f.roles.get(ids.managed).tags = { botId: ids.other }; },
    f => f.room.permissionOverwrites.cache.set(ids.managed, overwrite(ids.managed, [P.ViewChannel])),
    f => { f.roles.get(ids.managed).permissions = bits([]); f.room.permissionOverwrites.cache.set(ids.managed, overwrite(ids.managed, [P.ViewChannel])); },
    f => f.roles.set(ids.other, { ...role(ids.other, [P.Administrator]), managed: true, tags: { botId: dynoId } }),
    f => f.room.permissionOverwrites.cache.set(dynoId, overwrite(dynoId, [P.ViewChannel], [], OverwriteType.Member)),
    f => f.owner.roles.cache.clear(),
  ]) {
    const fixture = withDyno(approved);
    const result = await run(fixture, baseJob, basePermit, () => change(fixture));
    assert.equal(result.calls[0].operation, 'begin');
    assert.equal(result.receipt.failure, 'permission_changed');
    assert.equal(fixture.state.posts.length, 0);
  }
});

test('private staff proof bounds and malformed permission metadata fail closed', () => {
  const fixture = staffFixture();
  assert.equal(staffProofAllows(staffAccessProof(fixture.room, fixture.roles, ids.bot, fixture.owner), [ids.staff]), true);
  fixture.room.permissionOverwrites.cache.set(ids.other, overwrite(ids.other, [P.ViewChannel]));
  assert.equal(staffAccessProof(fixture.room, fixture.roles, ids.bot, fixture.owner).complete, false);
  fixture.room.permissionOverwrites.cache.delete(ids.other);
  for (let i = 20; i < 321; ++i) { const id = `99100000000000${String(i).padStart(4, '0')}`; fixture.roles.set(id, role(id)); }
  assert.equal(staffAccessProof(fixture.room, fixture.roles, ids.bot, fixture.owner).complete, false);
});

test('raw overwrite deny bits cannot inherit Administrator semantics or fabricate a ViewChannel deny', async () => {
  const fixture = staffFixture({ everyoneVisible: true });
  fixture.roles.get(ids.guild).permissions = bits([P.ViewChannel]);
  fixture.room.permissionOverwrites.cache.set(ids.guild, overwrite(ids.guild, [], [P.Administrator]));
  const deny = fixture.room.permissionOverwrites.cache.get(ids.guild).deny;
  assert.equal(deny.has(P.ViewChannel), true, 'Pinned discord.js has() includes Administrator by default.');
  assert.equal(deny.has(P.ViewChannel, false), false);
  const proof = staffAccessProof(fixture.room, fixture.roles, ids.bot, fixture.owner);
  assert.equal(proof.everyoneDenied, false);
  assert.equal(staffProofAllows(proof, [ids.staff]), false);
  const result = await run(fixture);
  assert.equal(result.receipt.failure, 'permission_changed');
  assert.equal(result.calls.some(call => call.operation === 'begin'), false);
  assert.equal(fixture.state.posts.length, 0);
});

test('permissions are freshly rechecked after begin and immediately before a staff create', async () => {
  const fixture = staffFixture();
  const result = await run(fixture, baseJob, basePermit, () => fixture.roles.set(ids.other, role(ids.other, [P.Administrator])));
  assert.equal(result.receipt.failure, 'permission_changed');
  assert.equal(result.receipt.status, 'failed');
  assert.equal(fixture.state.posts.length, 0);
});

test('staff jobs cannot use public fallback, a forum, private recipient, edit or unapproved mention', async () => {
  for (const change of [
    { audience: 'public' }, { audience: 'beta' }, { audience: 'individual' }, { kind: 'mission-published' },
    { target: { id: ids.channel, method: 'forum' } }, { pilot: '12' }, { forumThread: ids.other },
    { operation: 'edit' }, { operation: 'create' }, { staff: { accessRoles: [], pingRoles: [] } },
    { staff: { accessRoles: [ids.staff], pingRoles: [ids.other] } },
    { kind: 'staff-notice-test', staff: { accessRoles: [ids.staff], pingRoles: [ids.staff] } },
  ]) {
    const fixture = staffFixture();
    const result = await run(fixture, { ...baseJob, ...change });
    assert.equal(result.receipt.failure, 'invalid_message');
    assert.equal(result.calls.some(call => call.operation === 'begin'), false);
    assert.equal(fixture.state.posts.length, 0);
  }
});

test('synthetic test is explicit, fixed audience and cannot inherit storage mentions', async () => {
  const fixture = staffFixture();
  assert.equal((await run(fixture, { ...baseJob, kind: 'staff-notice-test' })).receipt.status, 'delivered');
  const badPermit = structuredClone(basePermit);
  badPermit.message.mentions.roles = [ids.staff]; badPermit.message.content = `<@&${ids.staff}>`;
  const denied = staffFixture();
  assert.equal((await run(denied, { ...baseJob, kind: 'staff-notice-test' }, badPermit)).receipt.failure, 'invalid_message');
  assert.equal(denied.state.posts.length, 0);
});

test('staff permission failure, provider retry and ambiguous transport remain distinct with no immediate resend', async () => {
  for (const [error, receipt] of [
    [{ status: 403 }, { status: 'failed', failure: 'permission_changed' }],
    [{ status: 429, retryAfter: 4100 }, { status: 'retry', failure: 'rate_limit', retryAfter: 5 }],
    [Error('Unconfirmed transport'), { status: 'ambiguous', failure: 'uncertain_send' }],
  ]) {
    const fixture = staffFixture({ postError: error });
    assert.deepEqual((await run(fixture)).receipt, receipt);
    assert.equal(fixture.state.posts.length, 1);
  }
});

test('staff create receipt requires exact bot ownership, destination and expected payload', async () => {
  for (const responseChanges of [{ author: { id: ids.other } }, { channel_id: ids.other },
    { content: 'Changed' }, { embeds: [] }, { attachments: [{}] }, { webhook_id: ids.other }]) {
    const fixture = staffFixture({ responseChanges });
    assert.deepEqual((await run(fixture)).receipt, { status: 'ambiguous', failure: 'uncertain_send' });
    assert.equal(fixture.state.posts.length, 1);
  }
});

test('private staff receipt accepts observed scan metadata without relaxing content or privacy', async () => {
  const providerEmbed = { type: 'rich', ...structuredClone(basePermit.message.embed), content_scan_version: 4 };
  const fixture = staffFixture({ responseChanges: { embeds: [providerEmbed] } });
  assert.deepEqual((await run(fixture)).receipt, { status: 'delivered', thread: ids.channel, message: ids.message });
  assert.equal(Object.hasOwn(fixture.state.posts[0].embeds[0], 'content_scan_version'), false);

  const job = { ...baseJob, reconcile: true, expectedMessage: basePermit.message };
  const message = fixture.state.messages.get(ids.message);
  message.embeds = [new Embed(providerEmbed)];
  assert.equal((await run(fixture, job)).receipt.status, 'delivered');
  message.embeds = [new Embed({ ...providerEmbed, content_scan_version: '4' })];
  assert.deepEqual((await run(fixture, job)).receipt, { status: 'ambiguous', failure: 'message_changed' });
  message.embeds = [new Embed(providerEmbed)];
  fixture.roles.set(ids.other, role(ids.other, [P.Administrator]));
  assert.deepEqual((await run(fixture, job)).receipt, { status: 'ambiguous', failure: 'permission_changed' });
  assert.equal(fixture.state.posts.length, 1);

  const altered = structuredClone(basePermit);
  altered.message.embed.content_scan_version = 4;
  const denied = staffFixture();
  assert.equal((await run(denied, baseJob, altered)).receipt.failure, 'invalid_message');
  assert.equal(denied.state.posts.length, 0);
});

test('ambiguous staff reconciliation reads exact expected content and cannot replay a create', async () => {
  const fixture = staffFixture();
  await run(fixture);
  const job = { ...baseJob, reconcile: true, expectedMessage: basePermit.message };
  assert.equal((await run(fixture, job)).receipt.status, 'delivered');
  assert.equal(fixture.state.posts.length, 1);
  fixture.state.messages.get(ids.message).content = 'Changed after send';
  assert.deepEqual((await run(fixture, job)).receipt, { status: 'ambiguous', failure: 'message_changed' });
  fixture.state.messages.clear();
  assert.deepEqual((await run(fixture, job)).receipt, { status: 'ambiguous', failure: 'marker_not_found' });
  fixture.roles.set(ids.other, role(ids.other, [P.Administrator]));
  assert.deepEqual((await run(fixture, job)).receipt, { status: 'ambiguous', failure: 'permission_changed' });
  assert.equal(fixture.state.posts.length, 1);
});

test('staff catalog refresh is bounded and missing routes clear the private access observation', async () => {
  const fixture = staffFixture();
  const catalog = await fixture.adapter.staffCatalog([ids.channel]);
  assert.equal(catalog[0].staff.complete, true);
  assert.equal(catalog[0].staff.ownerCovered, true);
  assert.deepEqual(catalog[0].staff.roles, [ids.staff]);
  await assert.rejects(() => fixture.adapter.staffCatalog([ids.channel, ids.channel]), /invalid_message/);
  fixture.state.channelError = { status: 404 };
  const missing = await fixture.adapter.staffCatalog([ids.channel]);
  assert.equal(missing[0].usable, false); assert.equal(missing[0].staff, undefined);
});

test('actual PHP staff renderer contract creates and reconciles through the bot adapter', {
  skip: process.env.OC_STAFF_CONTRACT_FIXTURE ? false : 'Set OC_STAFF_CONTRACT_FIXTURE to the PHP renderer output.',
}, async () => {
  const contract = JSON.parse(readFileSync(process.env.OC_STAFF_CONTRACT_FIXTURE, 'utf8'));
  const fixture = staffFixture();
  assert.equal((await run(fixture, contract.job, contract.permit)).receipt.status, 'delivered');
  const reconcile = { ...contract.job, reconcile: true, expectedMessage: contract.permit.message };
  assert.equal((await run(fixture, reconcile)).receipt.status, 'delivered');
  assert.equal(fixture.state.posts.length, 1);
});
