const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { REST, Routes, PermissionFlagsBits } = require('discord.js');
const { reviewRoleNames, ensureReviewRoles, verifiedReviewRoles } = require('../utils/training/reviewRoleStore');

const guildId = '111111111111111111', botId = '222222222222222222', other = '333333333333333333';
const denied = promise => assert.rejects(promise, e => e.constructor === Error && e.message === '' && !e.cause);

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pickles-review-roles-'));
  const file = path.join(directory, 'pending_training_review_roles.json');
  const previous = process.env.GUILD_ID;
  process.env.GUILD_ID = guildId;
  t.after(() => {
    if (previous === undefined) delete process.env.GUILD_ID;
    else process.env.GUILD_ID = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const roles = new Map(), channels = new Map(), posts = [];
  const reads = { roles: 0, channels: 0, me: 0 };
  const me = {
    id: botId, guild: { id: guildId },
    permissions: { has: bit => bit === PermissionFlagsBits.ManageRoles },
    roles: { cache: new Map() },
  };
  const guild = {
    id: guildId, client: { user: { id: botId, bot: true }, token: 'synthetic' },
    roles: { async fetch(...args) { assert.deepEqual(args, []); reads.roles++; return new Map(roles); } },
    channels: { async fetch(...args) { assert.deepEqual(args, []); reads.channels++; return new Map(channels); } },
    members: { async fetchMe(options) { assert.equal(options.force, true); reads.me++; return me; } },
  };
  const everyone = { id: guildId, guild, name: '@everyone' };
  const top = { id: '444444444444444444', guild, name: 'Test bot', comparePositionTo: () => 1 };
  me.roles.highest = top;
  for (const role of [everyone, top]) {
    roles.set(role.id, role);
    me.roles.cache.set(role.id, role);
  }
  for (const [type, id] of [[4, '555555555555555555'], [0, '666666666666666666']]) {
    channels.set(id, { type, id, guildId, permissionOverwrites: { cache: new Map() } });
  }
  const f = {
    directory, file, guild, roles, channels, reads, me, top, posts,
    ensure: () => ensureReviewRoles(guild, directory),
    verify: () => verifiedReviewRoles(guild, directory),
    receipt: () => JSON.parse(fs.readFileSync(file, 'utf8')),
  };
  // Exercise the pinned SDK's own retry logic, replacing the transport before dispatch.
  const queue = REST.prototype.queueRequest;
  t.mock.method(REST.prototype, 'queueRequest', function(request) {
    this.options.makeRequest = async (url, options) => {
      assert.equal(this.options.retries, 0);
      assert.equal(new URL(url).pathname, '/api/v10' + Routes.guildRoles(guildId));
      assert.equal(options.method, 'POST');
      const body = JSON.parse(options.body);
      const id = String(700000000000000000n + BigInt(posts.length));
      posts.push(body);
      const created = { ...body, id, managed: false };
      roles.set(id, { ...created, guild, permissions: { bitfield: 0n }, editable: true, flags: { bitfield: 0 } });
      return await f.onCreate?.(created) ?? Response.json(created);
    };
    return queue.call(this, request);
  });
  return f;
}

function type20Fixture(t) {
  const f = fixture(t);
  const [category, room] = f.channels.values();
  const unsupported = '888888888888888888';
  f.channels.set(unsupported, null);
  const entries = [guildId, other].map((id, type) => ({ id, type, allow: '0', deny: '1024' }));
  for (const { id, type } of entries) room.permissionOverwrites.cache.set(id,
    { id, type, allow: { bitfield: 0n }, deny: { bitfield: 1024n } });
  f.rows = [
    { id: unsupported, type: 20, guild_id: guildId, permission_overwrites: [] },
    { id: room.id, type: room.type, guild_id: guildId, permission_overwrites: entries.reverse() },
    { id: category.id, type: category.type, guild_id: guildId, permission_overwrites: [] },
  ];
  f.reads.raw = 0;
  f.guild.client.rest = { async get(...args) {
    assert.deepEqual(args, [Routes.guildChannels(guildId)]);
    f.reads.raw++;
    return structuredClone(f.rows);
  } };
  return f;
}

test('one empty type 20 is verified by ID on every inventory and never exempts a role overwrite', async t => {
  const f = type20Fixture(t);
  const roles = await f.ensure();
  assert.equal(f.posts.length, 7);
  assert.deepEqual(await f.verify(), roles);
  assert.equal(f.reads.raw, f.reads.channels);
  const role = roles.get('rw');
  const entry = { id: role, type: 0, allow: '0', deny: '0' };
  for (const row of f.rows) {
    const cache = f.channels.get(row.id)?.permissionOverwrites.cache;
    cache?.set(role, { ...entry, allow: { bitfield: 0n }, deny: { bitfield: 0n } });
    row.permission_overwrites.push(entry);
    await denied(f.verify());
    await denied(f.ensure());
    row.permission_overwrites.pop();
    cache?.delete(role);
  }
  assert.deepEqual(await f.verify(), roles);
  assert.equal(f.posts.length, 7);
});

test('a null SDK entry requires one complete, unambiguous and matching guild response', async t => {
  const f = type20Fixture(t);
  const [missing, room, category] = f.rows;
  const [a, b] = room.permission_overwrites;
  async function reject(rows) {
    f.rows = rows;
    await denied(f.ensure());
  }
  for (const rows of [null, {}, [], [missing, room], [...f.rows, category], [missing, room, room],
    [null, room, category], [missing, room, { ...category, id: other }]]) await reject(rows);
  for (const change of [{ type: 0 }, { type: '20' }, { type: 21 }, { id: 'bad' }, { id: other },
    { guild_id: other }, { permission_overwrites: null }, { permission_overwrites: undefined },
    { permission_overwrites: {} }, { permission_overwrites: [a] }]) {
    await reject([{ ...missing, ...change }, room, category]);
  }
  for (const permission_overwrites of [undefined, [], [a, a], [a, null], [a, { ...b, id: botId }],
    [a, { ...b, type: 1 }], [a, { ...b, allow: '1' }], [a, { ...b, deny: undefined }]]) {
    await reject([missing, { ...room, permission_overwrites }, category]);
  }
  await reject([missing, { ...room, guild_id: other }, category]);
  await reject([missing, { ...room, type: 4 }, category]);
  f.rows = [missing, room, { ...category, type: 20 }];
  f.channels.set(category.id, null);
  await denied(f.ensure());
  assert.equal(f.posts.length, 0);
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

test('a failed raw reread preserves the confirmed role and never repeats its creation', async t => {
  const f = type20Fixture(t);
  const read = f.guild.client.rest.get;
  f.onCreate = () => { f.guild.client.rest.get = async () => { throw new Error('private'); }; };
  await denied(f.ensure());
  assert.equal(f.posts.length, 1);
  const { rw } = f.receipt().roles;
  f.guild.client.rest.get = read;
  delete f.onCreate;
  assert.equal((await f.ensure()).get('rw'), rw);
  assert.equal(f.posts.length, 7);
});

test('one inert role per teaching program, exact durable IDs, repeat and verify without writes', async t => {
  const f = fixture(t);
  assert.deepEqual(reviewRoleNames, {
    rw: 'RW Instructor', fw: 'FW Instructor', dlq: 'DLQ Instructor', hitron: 'HITRON Instructor',
    blackjack: 'Blackjack Instructor', mq9: 'MQ-9 Instructor', vip: 'VIP Instructor',
  });
  await denied(f.verify());
  assert.deepEqual(fs.readdirSync(f.directory), []);
  const result = await f.ensure();
  assert.deepEqual(f.posts, Object.values(reviewRoleNames).map(name => ({
    name, permissions: '0', mentionable: false, hoist: false,
  })));
  assert.deepEqual([...result.keys()], Object.keys(reviewRoleNames));
  for (const [key, id] of result) assert.equal(f.roles.get(id).name, reviewRoleNames[key]);
  assert.deepEqual(f.receipt(), { version: 1, guildId, botId, roles: Object.fromEntries(result) });
  assert.deepEqual(fs.readdirSync(f.directory), [path.basename(f.file)]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  const writes = t.mock.method(fs, 'writeFileSync');
  const reads = { ...f.reads };
  assert.deepEqual(await f.ensure(), result);
  delete f.guild.client.token;
  assert.deepEqual(await f.verify(), result);
  for (const key in reads) assert.equal(f.reads[key], reads[key] + 2);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(f.posts.length, 7);
});

test('preflight rejects foreign identities, lost Manage Roles, insufficient hierarchy or incomplete inventory', async t => {
  const f = fixture(t);
  for (const [object, key, replacement] of [
    [process.env, 'GUILD_ID', other], [f.guild, 'id', other], [f.guild.client.user, 'bot', false],
    [f.me, 'id', other], [f.me.guild, 'id', other], [f.me.permissions, 'has', () => false],
    [f.me.roles, 'highest', f.roles.get(guildId)], [f.guild.client, 'token', ''],
    [f.guild.roles, 'fetch', async () => new Map()], [f.guild.channels, 'fetch', async () => null],
    [f.channels.values().next().value, 'permissionOverwrites', null],
  ]) {
    const original = object[key];
    object[key] = replacement;
    await denied(f.ensure());
    object[key] = original;
  }
  assert.equal(f.posts.length, 0);
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

test('no adoption by name, even for a later program, or after missing or replaced bindings', async t => {
  const f = fixture(t);
  f.roles.set(other, { id: other, name: ' vip   INSTRUCTOR ', guild: f.guild });
  await denied(f.ensure());
  assert.equal(f.posts.length, 0);
  f.roles.delete(other);
  const id = (await f.ensure()).get('rw');
  const role = f.roles.get(id);
  f.roles.set(other, { ...role, id: other });
  await denied(f.verify());
  f.roles.delete(id);
  await denied(f.ensure());
  f.roles.delete(other);
  await denied(f.ensure());
  f.roles.set(id, role);
  fs.unlinkSync(f.file);
  await denied(f.ensure());
  assert.equal(f.posts.length, 7);
});

test('permission, role, hierarchy, guild and channel or category drift block both helpers', async t => {
  const f = fixture(t);
  const result = await f.ensure();
  const role = f.roles.get(result.get('rw'));
  const receipt = f.receipt();
  for (const [object, key, replacement] of [
    [role, 'managed', true], [role, 'name', 'Renamed'], [role, 'editable', false], [role, 'hoist', true],
    [role, 'mentionable', true], [role, 'tags', { botId }], [role.flags, 'bitfield', 1],
    [role.permissions, 'bitfield', 1n], [role, 'guild', { id: other }], [f.top, 'comparePositionTo', () => 0],
    [f.me.permissions, 'has', () => false], [f.guild.client.user, 'id', other],
  ]) {
    const original = object[key];
    object[key] = replacement;
    await denied(f.verify());
    await denied(f.ensure());
    object[key] = original;
  }
  for (const channel of f.channels.values()) {
    const overwrites = channel.permissionOverwrites.cache;
    overwrites.set(role.id, { id: role.id, allow: 0n, deny: 1n });
    await denied(f.ensure());
    await denied(f.verify());
    overwrites.clear();
  }
  assert.deepEqual(await f.verify(), result);
  assert.equal(f.posts.length, 7);
  assert.deepEqual(f.receipt(), receipt);
});

test('a confirmed creation survives a failed inventory read and resumes at the next program', async t => {
  const f = fixture(t);
  const fetch = f.guild.channels.fetch;
  f.onCreate = () => { f.guild.channels.fetch = async () => { throw new Error('hidden detail'); }; };
  await denied(f.ensure());
  const { rw } = f.receipt().roles;
  assert.equal(f.posts.length, 1);
  f.guild.channels.fetch = fetch;
  delete f.onCreate;
  await denied(f.verify());
  assert.equal((await f.ensure()).get('rw'), rw);
  assert.equal(f.posts.length, 7);
});

test('a newly privileged role stops further creates until fresh inventory is safe', async t => {
  const f = fixture(t);
  f.onCreate = created => { f.roles.get(created.id).permissions.bitfield = PermissionFlagsBits.ManageRoles; };
  await denied(f.ensure());
  delete f.onCreate;
  await denied(f.ensure());
  assert.equal(f.posts.length, 1);
  const { rw } = f.receipt().roles;
  f.roles.get(rw).permissions.bitfield = 0n;
  assert.equal((await f.ensure()).get('rw'), rw);
  assert.equal(f.posts.length, 7);
});

test('interruption replacing a receipt preserves both the last good IDs and pending evidence', async t => {
  const f = fixture(t);
  const rename = fs.renameSync;
  const guard = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.file && f.posts.length === 2) throw new Error('hidden detail');
    return rename(from, to);
  });
  await denied(f.ensure());
  guard.mock.restore();
  const { rw } = f.receipt().roles;
  assert.deepEqual(f.receipt().roles, { rw });
  const staged = JSON.parse(fs.readFileSync(f.file + '.tmp', 'utf8'));
  assert.equal(staged.roles.rw, rw);
  assert.equal(f.roles.get(staged.roles.fw).name, reviewRoleNames.fw);
  assert.ok(fs.existsSync(f.file + '.pending'));
  await denied(f.ensure());
  await denied(f.verify());
  assert.equal(f.posts.length, 2);
});

for (const fault of ['timeout', '503', 'wrong receipt']) {
  test('ambiguous creation stops retries and retains intent after ' + fault, async t => {
    const f = fixture(t);
    f.onCreate = created => {
      if (f.posts.length === 1) return;
      if (fault === 'timeout') throw Object.assign(new Error('hidden detail'), { name: 'AbortError' });
      if (fault === '503') return new Response('', { status: 503 });
      return Response.json({ ...created, id: f.top.id });
    };
    await denied(f.ensure());
    assert.equal(f.posts.length, 2);
    assert.deepEqual(Object.keys(f.receipt().roles), ['rw']);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.file + '.pending', 'utf8')), {
      version: 1, guildId, botId, program: 'fw', name: 'FW Instructor',
    });
    // Even an apparently empty slot on the next read cannot settle the prior request.
    f.roles.delete([...f.roles.keys()].at(-1));
    delete f.onCreate;
    await denied(f.ensure());
    await denied(f.verify());
    assert.equal(f.posts.length, 2);
  });
}

test('exclusive intent prevents a second watcher from creating the same role', async t => {
  const f = fixture(t);
  f.onCreate = async () => {
    delete f.onCreate;
    await denied(f.ensure());
    await denied(f.verify());
  };
  await f.ensure();
  assert.equal(f.posts.length, 7);
});

test('stale temporary state and corrupt or mismatched receipts stop without replacing evidence', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.file + '.tmp', '');
  await denied(f.ensure());
  fs.unlinkSync(f.file + '.tmp');
  await f.ensure();
  const original = fs.readFileSync(f.file, 'utf8');
  const { rw, fw } = f.receipt().roles;
  for (const raw of ['{', original.replace(guildId, other), original.replace(botId, other),
    original.replace(rw, guildId), original.replace(rw, fw), original.replace('"rw"', '"stage-zero"')]) {
    fs.writeFileSync(f.file, raw);
    await denied(f.ensure());
    await denied(f.verify());
    assert.equal(fs.readFileSync(f.file, 'utf8'), raw);
  }
  assert.equal(f.posts.length, 7);
});
