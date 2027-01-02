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
  let includeType20 = true;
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
        if (!includeType20) return [fresh];
        // The pinned SDK keeps this ID in its collection but cannot materialize type 20.
        const unsupported = { id: snow(19), guild_id: guildId, type: 20, permission_overwrites: [] };
        return channelReads % 2 ? [fresh, unsupported] : [unsupported, fresh];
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
  const lookup = async key => {
    const target = guild.channels.cache.get(roomId);
    const proof = await controller.roleFor(guild, target, key, trainee);
    return proof && await proof.canReadIn(target) ? proof.role : null;
  };
  assert.equal(await lookup('rw'), null);
  const done = await controller.sync();
  includeType20 = false;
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

  const teacherRoles = [...members[1].roles];
  for (const change of ['overwrite', 'lost IP', 'unchanged']) {
    await t.test('final native read rechecks staff mention with ' + change, async t => {
      const { tickWatcher } = require('../utils/pendingPireps');
      // Reuse the bound FW role. The staff room remains private and writable
      // throughout, even if an instructor loses access between checks.
      members[1].roles = [...teacherRoles];
      members.length = 3;
      denyAfter = Infinity;
      guild.ownerId = snow(10);
      members.push({ ...members[1], user: { ...members[1].user, id: guild.ownerId }, roles: [command] });
      guild.memberCount = members.length;
      const read = P.ViewChannel | P.ReadMessageHistory;
      room.permission_overwrites = [
        { id: guildId, type: 0, allow: '0', deny: String(P.ViewChannel) },
        ...[ip, command].map(id => ({ id, type: 0, allow: String(read), deny: '0' })),
        { id: bot, type: 1, allow: String(read | P.SendMessages | P.EmbedLinks), deny: '0' },
      ];
      const get = client.rest.get.bind(client.rest);
      t.mock.method(client.rest, 'get', async (route, options) =>
        route === Routes.channel(roomId) ? structuredClone(room) : get(route, options));
      const sends = [];
      t.mock.method(client.rest, 'post', async (route, { body }) => {
        assert.equal(route, Routes.channelMessages(roomId));
        sends.push(body);
        return { ...JSON.parse(JSON.stringify(body)), id: snow(11), channel_id: roomId, author: members[0].user,
          type: 0, attachments: [], mentions: [], mention_roles: body.allowed_mentions.roles };
      });
      const readFile = fs.readFileSync;
      let cache = {}, staged;
      t.mock.method(fs, 'existsSync', () => false);
      t.mock.method(fs, 'readFileSync', (file, ...args) => file === './pending_pireps_cache.json'
        ? JSON.stringify(cache) : readFile(file, ...args));
      t.mock.method(fs, 'writeFileSync', (_, data) => { staged = JSON.parse(data); });
      t.mock.method(fs, 'renameSync', () => { cache = staged; });
      const rec = { pirep_id: 'Test-Case_A', state: 1, user_id: '17', pilot_id: '8800', discord_id: trainee,
        vuscg_review_revision: 'ab'.repeat(16), submitted_ts: 1800000000, flight_time: 34 };
      let reads = 0;
      await guild.members.fetch({ user: teacher, force: true });
      const holderCanRead = () => guild.channels.cache.get(roomId).permissionsFor(teacher).has(read);
      await tickWatcher({
        client, guildId, fallbackChannelId: roomId, trainingSince: 1, programReviews: restart,
        pirepBaseUrl: 'https://test.invalid/pireps', reviewOrigin: 'https://test.invalid',
        db: { query: async () => [[rec]] },
        bridge: { status: async id => {
          if (++reads === 2) {
            assert.ok(holderCanRead());
            if (change === 'overwrite') room.permission_overwrites.push({ id: teacher, type: 1, allow: '0', deny: String(read) });
            if (change === 'lost IP') {
              members[1].roles = teacherRoles.filter(id => id !== ip);
              await guild.members.fetch({ user: teacher, force: true });
            }
          }
          return { code: 'status', pirep_id: id, state: 1, revision: rec.vuscg_review_revision, review: 'managed_review',
            training: { user_id: rec.user_id, program: 'Fixed Wing', program_id: 'fw', lesson: 'Practice approach',
              recording: 'not_required', evaluation: 'pending' } };
        } },
      });
      assert.deepEqual(unexpected, []);
      assert.equal(reads, 2);
      assert.equal(holderCanRead(), change === 'unchanged');
      assert.equal(sends.length, 1);
      assert.equal(cache[rec.pirep_id].messageId, snow(11));
      assert.deepEqual(sends[0].allowed_mentions.roles, change === 'unchanged' ? teacherRoles.filter(id => id !== ip) : []);
    });
  }
});
