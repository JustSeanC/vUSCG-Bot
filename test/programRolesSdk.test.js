const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client, ClientUser, REST, Routes, PermissionFlagsBits: P, ChannelType } = require('discord.js');
const { reviewRoleNames, ensureReviewRoles, verifiedReviewRoles } = require('../utils/training/reviewRoleStore');
const { createProgramReviews } = require('../utils/training/reviewRoles');
const { createManagedBridge } = require('../utils/training/managed');

test('Discord SDK and signed program bridge provision and reconcile isolated notification roles', async t => {
  const snow = n => String(400000000000000000n + BigInt(n));
  const [guildId, bot, ip, command, botRole, teacher, trainee, roomId] = Array.from({ length:8 }, (_, i) => snow(i));
  const env = {
    GUILD_ID: guildId, INSTRUCTOR_PILOT_ROLE_ID: ip, COMMAND_STAFF_ROLE_ID: command,
    OC_TRAINING_MANAGED_BRIDGE_ENABLED: 'true', OC_TRAINING_REVIEW_ROLES_ENABLED: 'true',
  };
  for (const [key, value] of Object.entries(env)) {
    const saved = process.env[key];
    process.env[key] = value;
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'program-mentions-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const role = (id, name, permissions = 0n, position = 1) => ({
    id, name, permissions: String(permissions), position, flags: 0, color: 0,
    hoist: false, managed: false, mentionable: false,
  });
  const roles = [
    role(guildId, '@everyone', 0n, 0),
    role(ip, 'Instructor', P.ViewChannel | P.ReadMessageHistory, 9),
    role(command, 'Command', 0n, 10),
    role(botRole, 'Pickles', P.ManageRoles | P.MentionEveryone | P.ViewChannel | P.ReadMessageHistory, 15),
  ];
  const members = [[bot, [botRole]], [teacher, [ip]], [trainee, []]].map(([id, keys]) => ({
    user: { id, username: 'Fixture', discriminator: '0', bot: id === bot },
    roles: keys, joined_at: '2026-01-01T00:00:00Z', pending: false,
  }));
  const room = { id: roomId, name: 'training', type: ChannelType.GuildText, guild_id: guildId,
    parent_id: null, position: 1, permission_overwrites: [] };
  const writes = [], unexpected = [];
  let channelReads = 0, denyAfter = Infinity;
  let allowed = ['rw'];
  const bridge = createManagedBridge({
    origin: 'https://test.invalid', guild: guildId, secret: 'a'.repeat(64),
    fetchImpl: async (endpoint, request) => {
      assert.equal(endpoint.pathname, '/api/oc/v1/service/training/program');
      assert.deepEqual(JSON.parse(request.body), { guildId, instructorIds: [teacher], projection: 'reviewRoles' });
      assert.match(request.headers['X-OC-Training-Signature'], /^[0-9a-f]{64}$/);
      return { ok: true, json: async () => ({ members: [{ id: teacher, programs: allowed }] }) };
    },
  });
  // All REST instances, including the non-retrying provisioning client, terminate here.
  t.mock.method(REST.prototype, 'request', async ({ method, fullRoute: route, body }) => {
    if (method === 'GET') {
      if (route === Routes.guildRoles(guildId)) return structuredClone(roles);
      if (route === Routes.guildRole(guildId, ip)) return structuredClone(roles[1]);
      if (route === Routes.guildChannels(guildId)) {
        const fresh = structuredClone(room);
        if (++channelReads >= denyAfter) fresh.permission_overwrites.push({
          id: teacher, type: 1, allow: '0', deny: String(P.ViewChannel | P.ReadMessageHistory),
        });
        return [fresh];
      }
      if (route === Routes.guildMembers(guildId)) return structuredClone(members);
      for (const row of members) if (route === Routes.guildMember(guildId, row.user.id)) return structuredClone(row);
    } else if (method === 'POST' && route === Routes.guildRoles(guildId)) {
      const fresh = role(snow(roles.length + 30), body.name, 0n, roles.length - 3);
      assert.deepEqual(body, { name: body.name, permissions: '0', hoist: false, mentionable: false });
      writes.push(method);
      roles.push(fresh);
      return structuredClone(fresh);
    } else if (['PUT', 'DELETE'].includes(method)) {
      for (const target of roles.slice(4)) {
        if (route !== Routes.guildMemberRole(guildId, teacher, target.id)) continue;
        writes.push([method, target.name]);
        if (method === 'PUT') members[1].roles.push(target.id);
        else members[1].roles = members[1].roles.filter(key => key !== target.id);
        return;
      }
    }
    unexpected.push([method, route]);
    throw new Error('Unexpected simulated request');
  });
  const client = new Client({ intents: [] });
  t.after(() => client.destroy());
  client.user = new ClientUser(client, members[0].user);
  client.token = 'fixture-only';
  const guild = client.guilds._add({
    id: guildId, name: 'Fixture', owner_id: trainee, member_count: members.length,
    roles: structuredClone(roles), members: structuredClone(members), channels: [structuredClone(room)],
    features: [], emojis: [], stickers: [],
  });
  const services = {
    bridge,
    ensureReviewRoles: server => ensureReviewRoles(server, directory),
    verifiedReviewRoles: server => verifiedReviewRoles(server, directory),
  };
  const controller = createProgramReviews({ client, guildId }, services);
  const lookup = key => controller.roleFor(guild, guild.channels.cache.get(roomId), key, trainee);
  assert.equal(await lookup('rw'), null);
  const done = await controller.sync();
  assert.deepEqual(unexpected, []);
  assert.equal(done, true);
  assert.deepEqual(writes, [...Object.keys(reviewRoleNames).map(() => 'POST'), ['PUT', 'RW Instructor']]);
  assert.equal(await lookup('rw'), roles.find(r => r.name === 'RW Instructor').id);
  assert.equal(await lookup('fw'), null);
  allowed = ['fw'];
  assert.equal(await lookup('rw'), null);
  assert.equal(await controller.sync(), true);
  assert.deepEqual(writes.slice(-2), [['DELETE', 'RW Instructor'], ['PUT', 'FW Instructor']]);
  const total = writes.length;
  const restart = createProgramReviews({ client, guildId }, services);
  assert.equal(await restart.sync(), true);
  assert.equal(writes.length, total);
  assert.equal(await lookup('fw'), roles.find(r => r.name === 'FW Instructor').id);
  // A member loses access between the two binding checks.
  denyAfter = channelReads + 2;
  assert.equal(await lookup('fw'), null);
  assert.deepEqual(unexpected, []);
});
