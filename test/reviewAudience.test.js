const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, Client, PermissionFlagsBits: P, PermissionsBitField, Routes } = require('discord.js');
const { readMembers, audienceCanRead } = require('../utils/training/reviewAudience');

const guildId = '990000000000000001', role = '990000000000000002', roomId = '990000000000000003';
const threadId = '990000000000000004', trainee = '990000000000000005';
const id = n => String(990000000000010000n + BigInt(n));
const row = n => ({ user: { id: id(n) }, roles: [role] });
const guild = get => ({ id: guildId, client: { rest: { get } } });
const full = () => Array.from({ length: 1000 }, (_, n) => row(n));
const failure = { message: 'Unable to verify server membership.' };

test('raw inventory follows the exact snowflake cursor, preserves bot holders and removes everyone', async () => {
  const pages = [full(), [{ user: { id: id(1000), bot: true }, roles: [guildId, role] }]];
  const calls = [];
  const server = guild(async (path, { query }) => {
    calls.push([path, Object.fromEntries(query)]);
    return pages.shift();
  });
  server.memberCount = 1001;
  const result = await readMembers(server);
  assert.deepEqual(calls, [
    [Routes.guildMembers(guildId), { limit: '1000' }],
    [Routes.guildMembers(guildId), { limit: '1000', after: id(999) }],
  ]);
  assert.equal(result.size, 1001);
  assert.deepEqual(result.get(id(0)), { roles: [role], bot: false });
  assert.deepEqual(result.get(id(1000)), { roles: [role], bot: true });
  const exact = [full(), []];
  assert.equal((await readMembers(guild(async () => exact.shift()))).size, 1000);
});

test('ambiguous rows, incomplete reads and cursor failures never return a partial map or raw error', async () => {
  for (const page of [null, [], [null], [row(1), row(1)], [row(2), row(1)], [...full(), row(1000)],
    [{ ...row(1), guild_id: roomId }], [{ user: { id: '123' }, roles: [] }],
    [{ user: { id: id(1), bot: 'false' }, roles: [] }], [{ user: { id: id(1) } }],
    [{ ...row(1), roles: [role, role] }], [{ ...row(1), roles: [1] }],
    [{ ...row(1), roles: ['18446744073709551616'] }]]) {
    await assert.rejects(readMembers(guild(async () => page)), failure);
  }
  const server = guild(async () => [row(1)]);
  server.memberCount = 2;
  await assert.rejects(readMembers(server), failure);
  await assert.rejects(readMembers(guild(async () => full())), failure);
  const initial = full();
  await assert.rejects(readMembers(guild(async (_, { query }) => {
    if (query.has('after')) throw new Error('Synthetic details must stay private.');
    return initial;
  })), failure);
});

test('a changing count or unending full pages fail closed within the inventory budget', async () => {
  const changing = guild(async () => {
    changing.memberCount = 1;
    return [row(1)];
  });
  changing.memberCount = 2;
  await assert.rejects(readMembers(changing), failure);
  let count = 0;
  const endless = guild(async () => {
    if (++count > 20) throw new Error();
    return Array.from({ length: 1000 }, (_, n) => row(count * 1000 + n));
  });
  await assert.rejects(readMembers(endless), failure);
  assert.equal(count, 20);
});

const holder = n => ({ id: id(n), user: { id: id(n), bot: false }, guild: { id: guildId } });
const rights = new PermissionsBitField([P.ViewChannel, P.ReadMessageHistory]);
const staff = { id: roomId, guildId, type: ChannelType.GuildText, permissionsFor: () => rights };

test('every holder must be a distinct current human reader in this guild other than the trainee', async () => {
  const a = holder(1), b = holder(2);
  assert.equal(await audienceCanRead(staff, [a, b]), true);
  for (const members of [null, [], [a, a], [a, null], [a, { ...b, guild: { id: roomId } }],
    [a, { ...b, user: a.user }], [a, { ...b, user: { ...b.user, bot: true } }],
    [a, { ...b, pending: true }], [a, { ...b, partial: true }]]) {
    assert.equal(await audienceCanRead(staff, members, trainee), false);
  }
  assert.equal(await audienceCanRead(staff, [a, b], b.id), false);
  for (const denied of [null, new PermissionsBitField(P.ViewChannel), new PermissionsBitField(P.ReadMessageHistory)]) {
    assert.equal(await audienceCanRead({ ...staff, permissionsFor: m => m === a ? rights : denied }, [a, b]), false);
  }
  assert.equal(await audienceCanRead({ ...staff, type: ChannelType.PublicThread }, [a], trainee), false);
});

test('private access rejects incomplete, stale, locked or archived cases without inviting anyone', async () => {
  const room = { ...staff, type: ChannelType.PrivateThread, archived: false, locked: false,
    members: { fetch: async () => ({ id: id(1) }) } };
  for (const extra of [{ archived: true }, { locked: true }, { archived: undefined },
    { members: { fetch: async () => { throw new Error(); } } },
    { members: { fetch: async () => ({ id: id(1), partial: true }) } }]) {
    assert.equal(await audienceCanRead({ ...room, ...extra }, [holder(1)], trainee), false);
  }
  assert.equal(await audienceCanRead(room, [holder(1)]), false);
  assert.equal(await audienceCanRead(room, [holder(1), holder(2)], trainee), false);
});

test('discord.js effective access requires current private membership for every non-moderator', async t => {
  const client = new Client({ intents: [] });
  t.after(() => client.destroy());
  const paths = [];
  const responses = new Map([
    [Routes.guild(guildId), { id: guildId, owner_id: id(5), roles: [
      { id: guildId, permissions: String(P.ViewChannel | P.ReadMessageHistory) },
      { id: role, permissions: String(P.ManageThreads) },
    ] }],
    [Routes.channel(roomId), { id: roomId, type: ChannelType.GuildText, guild_id: guildId, permission_overwrites: [] }],
    [Routes.channel(threadId), { id: threadId, type: ChannelType.PrivateThread, guild_id: guildId,
      parent_id: roomId, thread_metadata: { archived: false, locked: false } }],
    [Routes.threadMembers(threadId, id(1)), { id: threadId, user_id: id(1), flags: 0 }],
  ]);
  for (const n of [1, 2]) responses.set(Routes.guildMember(guildId, id(n)), {
    user: { id: id(n), bot: false, username: 'Synthetic', discriminator: '0' },
    joined_at: '2026-01-01T00:00:00.000Z', flags: 0, roles: n === 2 ? [role] : [],
  });
  t.mock.method(client.rest, 'request', assert.fail);
  t.mock.method(client.rest, 'get', async path => {
    paths.push(path);
    if (!responses.has(path)) throw new Error();
    return structuredClone(responses.get(path));
  });
  const server = await client.guilds.fetch(guildId);
  const parent = await server.channels.fetch(roomId);
  const thread = await server.channels.fetch(threadId);
  const members = await Promise.all([1, 2].map(n => server.members.fetch({ user: id(n), force: true })));
  assert.equal(await audienceCanRead(parent, members, trainee), true);
  await thread.members.fetch({ member: id(1) });
  paths.length = 0;
  assert.equal(await audienceCanRead(thread, members, trainee), true);
  responses.delete(Routes.threadMembers(threadId, id(1)));
  assert.equal(await audienceCanRead(thread, members, trainee), false);
  assert.deepEqual(paths, Array(2).fill(Routes.threadMembers(threadId, id(1))));
});
