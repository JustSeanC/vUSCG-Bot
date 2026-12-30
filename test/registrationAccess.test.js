const test = require('node:test');
const assert = require('node:assert/strict');
const { Client, Routes, ChannelType, PermissionFlagsBits: P, OverwriteType } = require('discord.js');
const { checkRegistrationAccess } = require('../scripts/check-registration-access');
const { trainingLead } = require('../utils/registration/access');
const { cadet, guest, guide } = require('../utils/registration/onboarding');

const id = n => '9910000000000000' + String(n).padStart(2, '0');
const [guild, bot, staff, instructor, room, parent, owner, botRole, other, exception, app] =
  Array.from({ length: 11 }, (_, i) => id(i + 1));
const approval = { guildId: guild, botId: bot, commandRoleId: staff, readerRoleIds: [staff], crewOrigin: 'https://crew.invalid',
  registrationChannelId: room, instructorRoleId: instructor, trainingChannelId: parent };
const env = { GUILD_ID: guild, CLIENT_ID: bot, COMMAND_STAFF_ROLE_ID: staff, DISCORD_TOKEN: 'fixture-only',
  TRAINING_CHANNEL_ID: parent, INSTRUCTOR_PILOT_ROLE_ID: instructor, OC_REGISTRATION_CHANNEL_ID: room,
  OC_REGISTRATION_ENABLED: 'false', OC_REGISTRATION_ROLE_IDS: staff, OC_TRAINING_MANAGED_BRIDGE_ENABLED: 'true',
  OC_TRAINING_MANAGED_BRIDGE_ORIGIN: 'https://crew.invalid', OC_TRAINING_MANAGED_BRIDGE_SECRET: 'a'.repeat(64) };
const grant = (id, allow = 0n, deny = 0n, type = OverwriteType.Role) => ({ id, type, allow: String(allow), deny: String(deny) });
const role = (id, position, permissions = 0n) => ({ id, position, permissions: String(permissions), managed: false });
const identity = id => ({ id, bot: id === bot, username: 'Synthetic', discriminator: '0' });
const channel = (id, permission_overwrites = []) => ({ id, guild_id: guild, type: ChannelType.GuildText, permission_overwrites });

function setup(t) {
  const client = new Client({ intents: [] });
  t.after(() => client.destroy());
  const roles = [
    role(guild, 0, P.ViewChannel | P.ReadMessageHistory), role(staff, 4), role(instructor, 3, P.ViewChannel),
    role(cadet, 2, P.SendMessagesInThreads), role(guest, 1), role(other, 5),
    role(botRole, 9, P.ManageNicknames | P.ManageRoles | P.CreatePrivateThreads | P.ManageThreads |
      P.SendMessagesInThreads | P.EmbedLinks | P.AttachFiles | P.SendMessages),
  ];
  const registration = channel(room, [grant(guild, 0n, P.ViewChannel), grant(staff, P.ViewChannel), grant(botRole, P.ViewChannel)]);
  roles.at(-1).managed = true;
  roles.at(-1).tags = { bot_id: bot };
  const training = channel(parent);
  const target = channel(guide);
  const lead = { user: identity(trainingLead), roles: [instructor] };
  const account = identity(bot);
  const gets = [];
  const routes = new Map([
    [Routes.user(), account], [Routes.guild(guild), { id: guild, owner_id: owner, roles }],
    [Routes.guildRoles(guild), roles], [Routes.guildMember(guild, bot), { user: account, roles: [botRole] }],
    [Routes.guildMember(guild, owner), { user: identity(owner), roles: [staff] }],
    [Routes.guildMember(guild, trainingLead), lead], [Routes.channel(room), registration],
    [Routes.channel(parent), training], [Routes.channel(guide), target],
  ]);
  t.mock.method(client.rest, 'request', assert.fail);
  t.mock.method(client.rest, 'setToken', token => { if (token !== null) assert.equal(token, env.DISCORD_TOKEN); });
  t.mock.method(client.rest, 'get', async path => {
    gets.push(path);
    if (!routes.has(path) || routes.get(path) == null) throw new Error('fixture-only ' + path);
    return structuredClone(routes.get(path));
  });
  const run = async (settings = {}, policy = approval) => {
    const config = Object.freeze({ ...env, ...settings });
    const result = await checkRegistrationAccess(client, config, policy);
    assert.doesNotMatch(JSON.stringify(result), /\d{12}|fixture-only|crew\.invalid|aaaaaa/);
    assert.ok(gets.every(path => routes.has(path)));
    assert.equal(client.rest.request.mock.callCount(), 0);
    return result;
  };
  return { roles, registration, training, target, lead, account, run, gets, routes };
}

test('disabled registration checks the approved readers and training dependencies with only scoped REST reads', async t => {
  const h = setup(t);
  assert.deepEqual(await h.run(), { registrationEnabled: false, audienceVerified: true });
  assert.equal(new Set(h.gets).size, h.routes.size);
  assert.deepEqual(await h.run({ OC_REGISTRATION_ENABLED: 'true' }), { registrationEnabled: true, audienceVerified: true });
});

test('a new cadet can reply in the private thread without permission to post in its parent', async t => {
  const h = setup(t);
  h.roles.find(r => r.id === cadet).permissions = '0';
  assert.match((await h.run()).unverified, /Cadet replies/);
  h.training.permission_overwrites.push(grant(cadet, P.SendMessagesInThreads, P.SendMessages));
  assert.equal((await h.run()).unverified, undefined);
  h.roles.find(r => r.id === cadet).permissions = String(P.SendMessagesInThreads);
  h.training.permission_overwrites.splice(0, 1, grant(cadet, 0n, P.SendMessagesInThreads));
  assert.match((await h.run()).unverified, /Cadet replies/);
});

test('stop before Discord when service settings, an independent audience or either training dependency is missing or inconsistent', async t => {
  const h = setup(t);
  for (const change of [{ CLIENT_ID: other }, { OC_REGISTRATION_ENABLED: 'typo' },
    { OC_TRAINING_MANAGED_BRIDGE_ENABLED: 'false' }, { OC_TRAINING_MANAGED_BRIDGE_SECRET: '' },
    { OC_TRAINING_MANAGED_BRIDGE_ORIGIN: 'https://other.invalid' },
    { COMMAND_STAFF_ROLE_ID: other }, { OC_REGISTRATION_CHANNEL_ID: other },
    { OC_REGISTRATION_ROLE_IDS: staff + ',' + other }, { TRAINING_CHANNEL_ID: '' }, { INSTRUCTOR_PILOT_ROLE_ID: other },
    { GUILD_ID: other }, { TRAINING_CHANNEL_ID: room }, { OC_REGISTRATION_DYNO_ACCESS: 'unapproved' }]) {
    assert.ok((await h.run(change)).unverified);
  }
  for (const policy of [null, {}, { ...approval, crewOrigin: undefined }, { ...approval, readerRoleIds: [staff, other] }]) {
    assert.ok((await h.run({}, policy)).unverified);
  }
  assert.equal(h.gets.length, 0);
});

test('matching a widened configuration and live channel cannot authorize additional readers', async t => {
  const h = setup(t);
  h.registration.permission_overwrites.push(grant(other, P.ViewChannel));
  assert.equal((await h.run({ OC_REGISTRATION_ROLE_IDS: staff + ',' + other })).audienceVerified, false);
  assert.equal(h.gets.length, 0);
  assert.equal((await h.run()).audienceVerified, false);
  h.registration.permission_overwrites.pop();
  h.registration.permission_overwrites.push(grant(other, P.ViewChannel, 0n, OverwriteType.Member));
  assert.equal((await h.run()).audienceVerified, false);
});

test('even matching settings cannot approve a pilot or guest role as a staff reader', async t => {
  const h = setup(t);
  for (const roleId of [cadet, guest, guild]) {
    const readerRoleIds = [staff, roleId];
    const result = await h.run({ OC_REGISTRATION_ROLE_IDS: readerRoleIds.join(',') }, { ...approval, readerRoleIds });
    assert.ok(result.unverified);
  }
  assert.equal(h.gets.length, 0);
});

test('only the preapproved exact managed administrator exception works, never a direct channel grant', async t => {
  const h = setup(t);
  const dynoAccess = [guild, room, exception, app].join(':');
  const config = { OC_REGISTRATION_DYNO_ACCESS: dynoAccess }, policy = { ...approval, dynoAccess };
  h.roles.push({ ...role(exception, 5, P.Administrator), managed: true, tags: { bot_id: app } });
  assert.ok((await h.run(config)).unverified);
  assert.ok((await h.run()).unverified);
  assert.equal((await h.run(config, policy)).unverified, undefined);
  const invalid = [guild, parent, exception, app].join(':');
  assert.ok((await h.run({ OC_REGISTRATION_DYNO_ACCESS: invalid }, { ...approval, dynoAccess: invalid })).unverified);
  h.registration.permission_overwrites.push(grant(exception, P.ViewChannel));
  assert.ok((await h.run(config, policy)).unverified);
});

test('a failed audience read gives only the next check and stops before inspecting training', async t => {
  const h = setup(t);
  h.routes.set(Routes.guildMember(guild, owner), null);
  const result = await h.run();
  assert.equal(result.audienceVerified, false);
  assert.match(result.unverified, /registration channel/);
  assert.ok(!h.gets.includes(Routes.guildMember(guild, trainingLead)));
  assert.ok(!h.gets.includes(Routes.channel(parent)));
});

test('incomplete identity, role order, private training or Stage Zero permissions produce only a bounded failure reason', async t => {
  for (const [change, reason] of [
    [h => { h.account.id = other; }, /identity/],
    [h => { h.registration.permission_overwrites.at(-1).deny = String(P.EmbedLinks); }, /registration channel/],
    [h => { h.roles.find(r => r.id === guest).position = 12; }, /role order/],
    [h => { h.roles.find(r => r.id === cadet).managed = true; }, /role order/],
    [h => { h.lead.roles = [other]; }, /training lead/],
    [h => { h.lead.roles = [staff]; }, /training lead/],
    [h => { h.training.permission_overwrites.push(grant(cadet, 0n, P.ViewChannel)); }, /training lead/],
    [h => { h.training.permission_overwrites.push(grant(botRole, 0n, P.CreatePrivateThreads)); }, /thread creation/],
    [h => { h.training.permission_overwrites.push(grant(botRole, 0n, P.AttachFiles)); }, /Stage Zero/],
    [h => { h.target.permission_overwrites.push(grant(cadet, 0n, P.ViewChannel)); }, /welcome guide/],
  ]) {
    const h = setup(t);
    change(h);
    assert.match((await h.run()).unverified, reason);
  }
  const h = setup(t);
  assert.match((await h.run({ TRAINING_INSTRUCTION_DELIVERY_ENABLED: 'false' })).unverified, /Stage Zero/);
});
