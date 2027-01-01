const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { Collection, ChannelType, MessageFlags, PermissionsBitField, PermissionFlagsBits: P } = require('discord.js');
const registration = require('../utils/registration/bridge');
const { registrationCard } = require('../utils/registration/card');
const { processJob, poll, startRegistration } = require('../utils/registration/worker');
const { stageZeroAccess } = require('../utils/registration/access');
const { welcome } = require('../utils/registration/onboarding');
const { dispatcher } = require('../utils/dispatchInteraction');
const training = require('../utils/training/operationsDiscord');
const activate = require('../commands/activate');

const snow = n => '990000000000000' + String(n).padStart(3, '0');
const [guildId, role, actor, trainee, bot, cardRoom, parent, teacher, message, thread, review] = Array.from({ length: 11 }, (_, n) => snow(n));
const lead = '396783529327067136';
const env = { GUILD_ID: guildId, OC_TRAINING_MANAGED_BRIDGE_ENABLED: 'true',
  OC_TRAINING_MANAGED_BRIDGE_ORIGIN: 'https://crew.invalid', OC_TRAINING_MANAGED_BRIDGE_SECRET: 'b'.repeat(64),
  OC_REGISTRATION_ENABLED: 'true', OC_REGISTRATION_CHANNEL_ID: cardRoom, COMMAND_STAFF_ROLE_ID: role,
  INSTRUCTOR_PILOT_ROLE_ID: teacher, OC_REGISTRATION_ROLE_IDS: role, TRAINING_CHANNEL_ID: parent };
const url = 'https://crew.invalid/operations-center/registration?pilot=1250';
const pilot = { pilotId: '1250', name: 'Example Pilot', discordId: trainee, status: 'pending', url, revision: 'a'.repeat(64) };
const job = { ...pilot, id: '1', lease: 'f'.repeat(32), requestId: snow(100), registeredAt: '2026-01-02T01:00:00Z',
  userId: '12', actorDiscordId: actor, actorPilotId: '1100', actor: 'Example Staff', activatedAt: '2026-01-02T02:00:00Z',
  notes: 'Private note', stageZero: false, messageId: message, threadId: thread, status: 'incomplete', existingThread: false };
const cardJob = { ...job, step: 'registration', messageId: null, status: 'pending', activatedAt: null,
  cid: '9999901', profile: 'https://stats.vatsim.net/stats/9999901', pilotHours: '0h 00m' };
const hoursJob = { ...cardJob, step: 'hours', messageId: message, discordId: null, pilotHoursAt: '2026-01-02T01:15:00Z' };
const profileLink = '[9999901](https://stats.vatsim.net/stats/9999901)';
const measured = '0h 00m · Checked <t:' + Date.parse(hoursJob.pilotHoursAt) / 1000 + ':f>';
const options = { getInteger: () => 1250, getUser: () => null, getString: () => null };

function scoped(t, updates = {}) {
  for (const [key, value] of Object.entries({ ...env, ...updates })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
}

test('disabled or invalid configuration cannot lease work or fall through to the legacy writer', async t => {
  scoped(t, { OC_REGISTRATION_ENABLED: 'false' });
  assert.equal(registration.legacy(), true);
  assert.equal(startRegistration(), undefined);
  for (const patch of [{ OC_REGISTRATION_ENABLED: 'false' }, { OC_TRAINING_MANAGED_BRIDGE_ORIGIN: 'http://crew.invalid' },
    { OC_REGISTRATION_ROLE_IDS: guildId }, { OC_TRAINING_MANAGED_BRIDGE_SECRET: 'wrong' }]) {
    assert.equal(registration.createRegistrationBridge({ ...env, ...patch }), null);
  }
  for (const flag of ['true', 'on']) {
    process.env.OC_REGISTRATION_ENABLED = flag;
    process.env.OC_REGISTRATION_ROLE_IDS = '';
    assert.equal(registration.legacy(), false);
    let reply;
    await activate.execute({ interaction: { reply: async body => { reply = body; } } });
    assert.equal(reply.flags, MessageFlags.Ephemeral);
    assert.match(reply.content, /Pending Pilots/);
  }
});

test('registration signs exact paths, rejects foreign identities, redirects, changed links and unknown confirmation outcomes', async () => {
  const calls = [];
  let reply = pilot;
  const bridge = registration.createRegistrationBridge(env, async (url, request) => {
    calls.push({ url, ...request });
    return { ok: true, json: async () => reply };
  });
  const projection = await bridge.call('preview', { pilotId: pilot.pilotId });
  assert.deepEqual(projection, pilot);
  const { url: target, headers, body, redirect } = calls[0];
  const path = '/api/oc/v1/service/registration/preview';
  assert.equal(target.href, 'https://crew.invalid' + path);
  assert.equal(redirect, 'error');
  assert.equal(JSON.parse(body).guildId, guildId);
  assert.equal(headers['X-OC-Training-Signature'], createHmac('sha256', env.OC_TRAINING_MANAGED_BRIDGE_SECRET)
    .update(['POST', path, headers['X-OC-Training-Timestamp'], headers['X-OC-Training-Nonce'], body].join('\n')).digest('hex'));
  await assert.rejects(bridge.call('claim', { guildId: actor }));
  await assert.rejects(bridge.call('approve'));
  assert.equal(calls.length, 1);
  reply = { ...pilot, url: 'https://unexpected.invalid' };
  await assert.rejects(bridge.call('preview', { pilotId: '1250' }));
  reply = { ...pilot, status: 'active' };
  await assert.rejects(bridge.call('confirm', { pilotId: '1250', discordId: bot }), /No activation receipt/);
});

function setup(t) {
  scoped(t);
  const bridge = registration.createRegistrationBridge(env);
  const guild = { id: guildId, name: 'Synthetic', ownerId: actor, available: true, client: { user: { id: bot } } };
  const people = new Collection();
  for (const id of [actor, trainee, lead]) {
    const cache = new Collection([[guildId, {}]]);
    if (id === actor) cache.set(role, {});
    if (id === lead) cache.set(teacher, {});
    people.set(id, { id, guild, user: { username: 'example', bot: false }, roles: { cache } });
  }
  guild.members = { fetch: async ({ user }) => people.get(user), fetchMe: async () => guild.client.user };
  guild.fetch = async () => guild;
  const db = {
    query: async sql => {
      assert.match(sql, /^SELECT/);
      return [[{ pilot_id: 1100, id: '25' }]];
    },
    execute: async (sql, args) => {
      assert.match(sql, /^SELECT/);
      if (sql.includes('FROM discord_links')) return [[{ discord_id: args[0] === '1100' ? actor : trainee }]];
      if (sql.includes('FROM users')) return [[{ id: '12', name: pilot.name, pilot_id: '1250', rank_id: 12, state: 1, verified: 1 }]];
      if (sql.includes('FROM vuscg_training_programs')) return [[]];
      throw new Error('Unexpected lookup');
    },
  };
  const original = { id: message, channelId: cardRoom, author: guild.client.user, embeds: registrationCard(cardJob, bridge).embeds };
  return { guild, people, original, bridge, db };
}

let nextId = 120;
function staff(t, applicant = pilot) {
  const { guild, people, original, bridge, db } = setup(t);
  const calls = [], replies = [];
  bridge.call = async (op, fields) => {
    calls.push({ op, fields });
    if (op === 'preview') return applicant;
    if (op === 'confirm') return { ...job, status: 'incomplete' };
    throw new Error('Not allowed');
  };
  t.mock.method(registration, 'createRegistrationBridge', () => bridge);
  const dispatch = dispatcher({ commands: { activate }, guildId, pilotOpsPrefix: training.prefix,
    handlePilotOps: training.handle, context: { db }, roles: env });
  const interaction = (customId, extra = {}) => ({
    guildId, guild, client: guild.client, id: snow(++nextId), user: { id: actor }, inGuild: () => true,
    isButton: () => !!customId, isChatInputCommand: () => !customId, isUserSelectMenu: () => false,
    isModalSubmit: () => false, options, commandName: customId ? undefined : 'activate', customId,
    message: customId?.startsWith('reg:') ? original : { id: review },
    async deferReply(body) { replies.push(body); this.deferred = true; },
    async deferUpdate() { this.deferred = true; },
    async reply(body) { replies.push(body); this.replied = true; },
    async editReply(body) { replies.push(body); return { id: review }; },
    async showModal(body) { replies.push(body.toJSON()); this.replied = true; },
    ...extra,
  });
  const tap = (customId, overrides) => dispatch(interaction(customId, overrides));
  const control = (row, col = 0) => replies.at(-1).components[row].toJSON().components[col].custom_id;
  return { tap, control, calls, people, original, replies, bridge };
}

test('original card opens an ephemeral linked review, preserves notes and requests Stage Zero once with no automatic enrollment', async t => {
  const { tap, control, calls, replies } = staff(t);
  await tap('reg:1250');
  assert.equal(replies[0].flags, MessageFlags.Ephemeral);
  assert.match(replies.at(-1).embeds[0].data.description, /Activate as Ensign, assign the Cadet role in Discord/);
  assert.deepEqual(calls[0].fields, { pilotId: '1250', actorDiscordId: actor, roleIds: [role], guildId, messageId: message });
  await tap(control(1));
  const formId = replies.at(-1).custom_id;
  await tap(formId, { isButton: () => false, isModalSubmit: () => true, fields: { getTextInputValue: () => 'Training note' } });
  const submit = control(0);
  await tap(submit);
  assert.equal(calls[1].fields.source, 'button');
  assert.equal(calls[1].fields.messageId, message);
  assert.equal(calls[1].fields.stageZero, true);
  assert.equal(calls[1].fields.verified, false);
  assert.equal(calls[1].fields.notes, 'Training note');
  assert.equal(calls[1].fields.revision, pilot.revision);
  assert.match(replies.at(-1).embeds[0].data.title, /Optional training enrollment/);
  await tap(submit);
  assert.equal(calls.length, 2);
});

test('slash activation of an unlinked applicant needs explicit selection and confirmation, rejects a bot and never guesses', async t => {
  const { tap, control, calls, people, replies } = staff(t, { ...pilot, discordId: null });
  await tap();
  const select = id => tap(control(0), { isButton: () => false, isUserSelectMenu: () => true, values: [id] });
  people.get(trainee).user.bot = true;
  await select(trainee);
  assert.match(replies.at(-1).content, /current server member/);
  people.get(trainee).user.bot = false;
  await select(trainee);
  assert.equal(calls.length, 1);
  await tap(control(1, 1));
  assert.equal(calls[1].fields.source, 'slash');
  assert.equal(calls[1].fields.verified, true);
  assert.equal(calls[1].fields.discordId, trainee);
  assert.equal(calls[1].fields.stageZero, false);
  assert.equal(calls[1].fields.messageId, undefined);
});

test('expired activation controls give private recovery guidance without submitting again', async t => {
  const { tap, control, calls, replies } = staff(t);
  await tap('reg:1250');
  const submit = control(0);
  const expired = Date.now() + 11 * 60_000;
  t.mock.method(Date, 'now', () => expired);
  const checkExpired = async () => {
    await tap(submit);
    const reply = replies.at(-1);
    assert.equal(reply.flags, MessageFlags.Ephemeral);
    assert.match(reply.content, /expired.*Pending Pilots.*still pending/);
    assert.doesNotMatch(reply.content, /\/pilot|1250|Example Pilot/);
  };
  await checkExpired();
  await tap(); // Opening another review also removes expired sessions.
  await checkExpired();
  assert.deepEqual(calls.map(call => call.op), ['preview', 'preview']);
});

test('an interrupted confirmation reconciles read-only without re-sending', async t => {
  const { tap, control, bridge, replies } = staff(t);
  await tap('reg:1250');
  const calls = [];
  bridge.call = async op => {
    calls.push(op);
    if (op === 'confirm') throw new (require('../utils/training/validation').TrainingError)('Receipt unknown');
    return job;
  };
  await tap(control(0, 1));
  assert.equal(replies.at(-1).components[0].toJSON().components[0].label, 'Check status');
  await tap(control(0));
  assert.match(replies.at(-1).content, /is active/);
  assert.deepEqual(calls, ['confirm', 'preview']);
});

test('wrong owner, forged card, conflicting link or stale role cannot activate', async t => {
  const { tap, control, calls, original, people } = staff(t);
  await tap('reg:1250', { message: { ...original, author: { id: trainee } } });
  assert.equal(calls.length, 0);
  await tap(undefined, { options: { ...options, getUser: () => ({ id: lead }) } });
  await tap('reg:1250');
  const action = control(0);
  await tap(action, { user: { id: lead } });
  people.get(actor).roles.cache.delete(role);
  await tap(action);
  assert.deepEqual(calls.map(x => x.op), ['preview', 'preview']);
});

test('button and slash review show only the staff preview, with an optional observation time and no pings', async t => {
  const applicant = { ...pilot, cid: cardJob.cid, profile: cardJob.profile, pilotHours: '0h 00m',
    pilotHoursAt: hoursJob.pilotHoursAt };
  const { tap, calls, replies } = staff(t, applicant);
  await tap('reg:1250');
  assert.equal(replies[0].flags, MessageFlags.Ephemeral);
  const details = () => replies.at(-1).embeds[0].data.fields.map(field => field.value);
  assert.deepEqual(details(), [profileLink, measured]);
  assert.deepEqual(replies.at(-1).allowedMentions.parse, []);
  Object.assign(applicant, { pilotHours: null, discordId: null });
  await tap();
  assert.equal(replies.at(-2).flags, MessageFlags.Ephemeral);
  assert.deepEqual(details(), [profileLink, 'Unavailable']);
  assert.deepEqual(calls.map(c => c.op), ['preview', 'preview']);
  applicant.profile = 'https://unexpected.invalid';
  await tap();
  assert.doesNotMatch(JSON.stringify(replies.at(-1).embeds), /unexpected|9999901|<t:/);
});

test('selecting a member rechecks withdrawn hours without changing the reviewed link or adding a confirmation', async t => {
  const { tap, control, calls, replies, bridge } = staff(t, hoursJob);
  await tap('reg:1250');
  assert.equal(replies.at(-1).embeds[0].data.fields[1].value, measured);
  const call = bridge.call;
  bridge.call = async (op, fields) => {
    const data = await call(op, fields);
    return op === 'preview' ? { ...data, pilotHours: null, pilotHoursAt: null } : data;
  };
  await tap(control(0), { isButton: () => false, isUserSelectMenu: () => true, values: [trainee] });
  const edited = replies.at(-1).embeds[0].data;
  assert.deepEqual(edited.fields.map(field => field.value), [profileLink, 'Unavailable']);
  assert.match(edited.description, new RegExp(trainee));
  assert.deepEqual(calls[1], calls[0]);
  await tap(control(1, 1));
  assert.deepEqual(calls.map(c => c.op), ['preview', 'preview', 'confirm']);
  assert.equal(calls[2].fields.messageId, message);
  assert.equal(calls[2].fields.revision, pilot.revision);
  assert.equal(calls[2].fields.discordId, trainee);
  assert.equal(calls[2].fields.verified, true);
});

test('editing a welcome note drops expired hours, preserves the note and keeps the slash decision available', async t => {
  const { tap, control, calls, replies, bridge } = staff(t, { ...hoursJob, discordId: trainee });
  await tap();
  const call = bridge.call;
  bridge.call = async (op, fields) => {
    const data = await call(op, fields);
    return op === 'preview' ? { ...pilot, cid: cardJob.cid, profile: cardJob.profile, pilotHours: null } : data;
  };
  await tap(control(1));
  await tap(replies.at(-1).custom_id, { isButton: () => false, isModalSubmit: () => true,
    fields: { getTextInputValue: () => 'Welcome aboard' } });
  const edited = replies.at(-1).embeds[0].data;
  assert.deepEqual(edited.fields.map(field => field.value), [profileLink, 'Unavailable']);
  assert.match(edited.description, /Welcome aboard/);
  assert.deepEqual(calls[1], calls[0]);
  await tap(control(0));
  assert.deepEqual(calls.map(c => c.op), ['preview', 'preview', 'confirm']);
  assert.equal(calls[2].fields.source, 'slash');
  assert.equal(calls[2].fields.notes, 'Welcome aboard');
  assert.equal(calls[2].fields.verified, false);
});

test('member selection recovery also replaces old hours with the current private preview', async t => {
  const { tap, control, replies, people, bridge } = staff(t, hoursJob);
  await tap();
  people.get(trainee).user.bot = true;
  bridge.call = async () => ({ ...hoursJob, pilotHours: '<1m' });
  await tap(control(0), { isButton: () => false, isUserSelectMenu: () => true, values: [trainee] });
  assert.match(replies.at(-1).content, /current server member/);
  assert.match(replies.at(-1).embeds[0].data.fields[1].value, /^<1m · Checked/);
});

test('a changed or denied preview closes the edited review without displaying old or replacement details', async t => {
  const { tap, control, replies, bridge, calls } = staff(t, { ...hoursJob, discordId: trainee });
  const call = bridge.call;
  for (const patch of [{ revision: 'b'.repeat(64) }, { discordId: lead }, { pilotId: '1234' },
    { url: 'https://unexpected.invalid' }, null]) {
    bridge.call = call;
    await tap('reg:1250');
    const activateId = control(0);
    await tap(control(1));
    bridge.call = async () => {
      if (!patch) throw new (require('../utils/training/validation').TrainingError)('Check your staff role.');
      return { ...hoursJob, discordId: trainee, ...patch, name: 'Replacement Pilot' };
    };
    await tap(replies.at(-1).custom_id, { isButton: () => false, isModalSubmit: () => true,
      fields: { getTextInputValue: () => 'Welcome aboard' } });
    const closed = replies.at(-1);
    assert.deepEqual(closed.embeds, []);
    assert.deepEqual(closed.components, []);
    assert.doesNotMatch(closed.content, /9999901|Example Pilot|Replacement Pilot|Checked|Welcome aboard/);
    bridge.call = call;
    await tap(activateId);
    assert.match(replies.at(-1).content, /expired/);
    assert.ok(calls.every(c => c.op === 'preview'));
  }
});

test('a lost confirmation rechecks the current hours without submitting twice or losing the selected member', async t => {
  const { tap, control, bridge, replies } = staff(t, hoursJob);
  await tap();
  await tap(control(0), { isButton: () => false, isUserSelectMenu: () => true, values: [trainee] });
  const calls = [];
  bridge.call = async op => {
    calls.push(op);
    if (op === 'confirm') throw new (require('../utils/training/validation').TrainingError)('Receipt unknown');
    return { ...hoursJob, pilotHours: null, pilotHoursAt: null };
  };
  await tap(control(1, 1));
  await tap(control(0));
  const restored = replies.at(-1).embeds[0].data;
  assert.match(restored.description, new RegExp(trainee));
  assert.deepEqual(restored.fields.map(field => field.value), [profileLink, 'Unavailable']);
  assert.deepEqual(calls, ['confirm', 'preview']);
});

const permissions = flags => new PermissionsBitField(flags);
function roomContext(t) {
  const ctx = setup(t);
  const { guild, original } = ctx;
  const roles = new Collection([guildId, role, teacher].map(id => [id, { id, permissions: permissions([]) }]));
  guild.roles = { fetch: async id => id ? roles.get(id) : roles };
  const overwrites = new Collection([[guildId, { id: guildId, type: 0, deny: permissions(P.ViewChannel), allow: permissions([]) }],
    [role, { id: role, type: 0, deny: permissions([]), allow: permissions(P.ViewChannel) }]]);
  const shared = { guildId, type: ChannelType.GuildText, permissionsFor: () => permissions(P.Administrator) };
  const posts = [];
  original.edit = async payload => { posts.push(payload); return original; };
  const room = { ...shared, id: cardRoom, permissionOverwrites: { cache: overwrites },
    messages: { fetch: async ({ message: id }) => { assert.equal(id, original.id); return original; } },
    send: async payload => { posts.push(payload); return original; } };
  const threads = new Collection();
  const users = new Collection();
  const sent = new Collection();
  const privateThread = { id: thread, parentId: parent, type: ChannelType.PrivateThread, name: 'Training Case for C1250',
    permissionsFor: shared.permissionsFor,
    members: { fetch: async ({ member }) => member ? users.get(member) : users, add: async id => users.set(id, { id }) },
    messages: { fetch: async () => sent }, send: async payload => {
      const posted = { author: guild.client.user, id: snow(200), content: payload.content };
      posts.push(payload); sent.set(posted.id, posted); return posted;
    } };
  const trainingParent = { ...shared, id: parent, threads: {
    fetchActive: async () => ({ threads }), fetchArchived: async () => ({ threads: new Collection(), hasMore: false }),
    create: async data => {
      assert.equal(data.type, ChannelType.PrivateThread);
      assert.equal(data.invitable, false);
      threads.set(thread, privateThread);
      return privateThread;
    } } };
  guild.channels = { fetch: async id => id === parent ? trainingParent : room };
  return { ...ctx, posts, room, threads, privateThread, users, overwrites, sent };
}

test('only the reviewed private audience receives an email-enabled registration card, verified links and no pings', async t => {
  const ctx = roomContext(t);
  const pending = { ...cardJob, staffEmail: 'example@staff.invalid', email: 'private@example.invalid' };
  assert.deepEqual(await processJob(ctx, pending), { outcome: 'sent', messageId: message });
  const [card] = ctx.posts;
  assert.deepEqual(card.allowedMentions.parse, []);
  assert.equal(card.enforceNonce, true);
  assert.doesNotMatch(JSON.stringify(card), /private@example.invalid|Private note|Example Staff/);
  assert.equal(card.embeds[0].fields[3].value, '0h 00m');
  assert.equal(card.embeds[0].fields[4].value.replace(/\u200b/g, ''), pending.staffEmail);
  assert.equal(registrationCard({ ...job, staffEmail: pending.staffEmail }, ctx.bridge).embeds[0].fields.length, 4);
  assert.match(card.embeds[0].fields[2].value, /stats.vatsim.net/);
  assert.equal(card.components[0].components[0].disabled, false);
  const invalid = registrationCard({ ...cardJob, profile: 'https://untrusted.invalid' }, ctx.bridge);
  assert.equal(invalid.embeds[0].fields[3].value, 'Unavailable');
  assert.equal(registrationCard({ ...cardJob, pilotHours: '<1m' }, ctx.bridge).embeds[0].fields[3].value, '<1m');
  ctx.overwrites.delete(guildId);
  assert.deepEqual(await processJob(ctx, pending), { outcome: 'retry' });
  assert.equal(ctx.posts.length, 1);
});

test('pending web member proof is read only, scoped to the reviewing staff and never sends or creates a link', async t => {
  const ctx = roomContext(t);
  const proof = { ...cardJob, step: 'member' };
  const original = ctx.db.execute;
  let links = [];
  ctx.db.execute = async (sql, args) => {
    if (sql.startsWith('SELECT CAST(discord_id AS CHAR) AS member,')) {
      assert.deepEqual(args, [trainee, pilot.pilotId]);
      return [links];
    }
    return original(sql, args);
  };
  const member = ctx.people.get(trainee);
  member.displayName = 'Not authoritative';
  assert.deepEqual(await processJob(ctx, proof), { outcome: 'sent', memberName: 'example' });
  for (const invalid of [{ discordId: actor }, { discordId: snow(901) }, { userId: '13' }, { status: 'incomplete' }]) {
    assert.deepEqual(await processJob(ctx, { ...proof, ...invalid }), { outcome: 'retry' });
  }
  member.pending = true;
  assert.deepEqual(await processJob(ctx, proof), { outcome: 'retry' });
  member.pending = false;
  member.user.bot = true;
  assert.deepEqual(await processJob(ctx, proof), { outcome: 'retry' });
  member.user.bot = false;
  member.user.username = 'x'.repeat(33);
  assert.deepEqual(await processJob(ctx, proof), { outcome: 'retry' });
  member.user.username = 'example';
  links = [{ member: trainee, pilot: pilot.pilotId }];
  assert.deepEqual(await processJob(ctx, proof), { outcome: 'sent', memberName: 'example' });
  links.push(links[0]);
  assert.deepEqual(await processJob(ctx, proof), { outcome: 'retry' });
  links = [{ member: trainee, pilot: '9999' }];
  assert.deepEqual(await processJob(ctx, proof), { outcome: 'retry' });
  links = [];
  ctx.overwrites.delete(guildId);
  assert.deepEqual(await processJob(ctx, proof), { outcome: 'retry' });
  ctx.people.get(actor).roles.cache.delete(role);
  assert.deepEqual(await processJob(ctx, proof), { outcome: 'retry' });
  assert.equal(ctx.posts.length, 0);
  assert.equal(ctx.threads.size, 0);
});

test('status changes edit only the precise original owned card and disable activation without a repost', async t => {
  const ctx = roomContext(t);
  assert.deepEqual(await processJob(ctx, { ...job, step: 'status', incompleteStep: 'nickname' }), { outcome: 'sent', messageId: message });
  assert.match(ctx.posts[0].embeds[0].description, /Example Staff.*\n.*nickname/);
  assert.equal(ctx.posts[0].components[0].components[0].disabled, true);
  assert.deepEqual(await processJob(ctx, { ...job, step: 'status', status: 'active' }), { outcome: 'sent', messageId: message });
  assert.match(ctx.posts[1].embeds[0].description, /Onboarding complete/);
  ctx.original.embeds[0].footer.text = 'Pilot registration · C9999';
  assert.deepEqual(await processJob(ctx, { ...job, step: 'status' }), { outcome: 'retry' });
  assert.equal(ctx.posts.length, 2);
});

test('hours edits the existing pending registration, including an unlinked pilot, and clears a lost reading', async t => {
  const ctx = roomContext(t);
  const calls = [];
  ctx.room.send = async () => { throw new Error('Never post an hours update'); };
  ctx.bridge.call = async (op, data) => {
    calls.push({ op, data });
    return op === 'claim' ? { job: hoursJob } : { ok: true };
  };
  assert.equal(await poll({ guilds: { fetch: async () => ctx.guild } }, ctx.db, ctx.bridge), true);
  assert.deepEqual(calls, [{ op: 'claim', data: undefined }, { op: 'receipt',
    data: { id: hoursJob.id, lease: hoursJob.lease, outcome: 'sent', messageId: message } }]);
  const [first] = ctx.posts;
  assert.deepEqual(first.allowedMentions.parse, []);
  assert.deepEqual(first.embeds[0].fields.slice(2).map(f => f.value), [profileLink, measured]);
  assert.equal(first.embeds[0].fields[3].name, 'VATSIM pilot hours');
  assert.equal(first.components[0].components[0].disabled, false);
  assert.deepEqual(await processJob(ctx, hoursJob), { outcome: 'sent', messageId: message });
  assert.deepEqual(ctx.posts[1], first);
  assert.deepEqual(await processJob(ctx, { ...hoursJob, discordId: trainee, pilotHours: null }),
    { outcome: 'sent', messageId: message });
  assert.deepEqual(ctx.posts[2].embeds[0].fields.slice(2).map(f => f.value), [profileLink, 'Unavailable']);
  assert.equal(ctx.threads.size, 0);
});

const clearJob = { id: job.id, lease: job.lease, requestId: job.requestId, pilotId: job.pilotId,
  step: 'hours', messageId: message, clearOnly: true };

test('loss of verification clears only the original measurement and reconciles a lost edit receipt', async t => {
  const ctx = roomContext(t);
  const before = registrationCard({ ...hoursJob, staffEmail: 'private@example.invalid' }, ctx.bridge).embeds[0];
  const existing = { ...before, toJSON: () => structuredClone(before) };
  ctx.original.embeds = [existing];
  let edits = 0;
  ctx.original.edit = async payload => {
    edits++;
    const expected = structuredClone(before);
    expected.fields[3].value = 'Unavailable';
    assert.deepEqual(payload, { embeds: [expected], allowedMentions: { parse: [], repliedUser: false } });
    ctx.original.embeds = payload.embeds;
    throw new Error('The edit reached Discord but the receipt did not return');
  };
  assert.deepEqual(await processJob(ctx, clearJob), { outcome: 'retry' });
  assert.deepEqual(await processJob(ctx, clearJob), { outcome: 'sent', messageId: message });
  assert.equal(edits, 1);
  assert.equal(before.fields[3].value, measured);
  assert.equal(ctx.posts.length, 0);
  assert.equal(ctx.threads.size, 0);
});

test('restricted hours cleanup verifies the edit and never posts, restores controls or accepts a broader payload', async t => {
  const ctx = roomContext(t);
  const before = registrationCard(hoursJob, ctx.bridge).embeds[0];
  ctx.original.embeds = [before];
  for (const patch of [{ step: 'registration' }, { step: 'status' }, { url }, { name: pilot.name },
    { ...hoursJob }, { clearOnly: 1 }, { messageId: null }, { messageId: snow(101) }, { pilotId: '9999' }]) {
    assert.deepEqual(await processJob(ctx, { ...clearJob, ...patch }), { outcome: 'retry' });
  }
  ctx.original.embeds = [registrationCard(job, ctx.bridge).embeds[0]];
  assert.deepEqual(await processJob(ctx, clearJob), { outcome: 'retry' });
  ctx.original.embeds = [{ ...before, fields: [...before.fields, before.fields[3]] }];
  assert.deepEqual(await processJob(ctx, clearJob), { outcome: 'retry' });
  assert.equal(ctx.posts.length, 0);
  ctx.original.embeds = [before];
  // The fixture returns the original, unchanged message until an edit actually succeeds.
  assert.deepEqual(await processJob(ctx, clearJob), { outcome: 'retry' });
  assert.equal(ctx.posts.length, 1);
  ctx.original.edit = async payload => ({ ...ctx.original, embeds: payload.embeds });
  assert.deepEqual(await processJob(ctx, clearJob), { outcome: 'sent', messageId: message });
  ctx.overwrites.delete(guildId);
  assert.deepEqual(await processJob(ctx, clearJob), { outcome: 'retry' });
});

test('a late hours job cannot reopen an activated card, edit another post or bypass staff audience checks', async t => {
  const ctx = roomContext(t);
  const original = ctx.original;
  for (const patch of [{ messageId: null }, { messageId: '1' }, { status: 'active' }, { status: 'incomplete' },
    { discordId: 'invalid' }, { activatedAt: job.activatedAt }]) {
    assert.deepEqual(await processJob(ctx, { ...hoursJob, ...patch }), { outcome: 'retry' });
  }
  for (const patch of [{ id: snow(904) }, { author: { id: trainee } }, { webhookId: snow(903) },
    { channelId: parent }, { embeds: registrationCard({ ...job, step: 'status' }, ctx.bridge).embeds },
    { embeds: registrationCard({ ...job, status: 'active' }, ctx.bridge).embeds },
    { embeds: [{ footer: { text: 'Pilot registration · C9900' }, description: 'Pending staff review' }] }]) {
    ctx.room.messages.fetch = async () => ({ ...original, ...patch });
    assert.deepEqual(await processJob(ctx, hoursJob), { outcome: 'retry' });
  }
  ctx.room.messages.fetch = async () => original;
  ctx.overwrites.delete(guildId);
  assert.deepEqual(await processJob(ctx, hoursJob), { outcome: 'retry' });
  assert.equal(ctx.posts.length, 0);
});

test('only pending cards show valid pilot measurements for the matching profile', t => {
  const { bridge } = setup(t);
  const fields = patch => registrationCard({ ...hoursJob, ...patch }, bridge).embeds[0].fields.slice(2).map(f => f.value);
  assert.deepEqual(fields({ pilotHours: '<1m', pilotHoursAt: null }), [profileLink, '<1m']);
  assert.deepEqual(fields({ pilotHours: '123h 45m', pilotHoursAt: undefined }), [profileLink, '123h 45m']);
  assert.deepEqual(fields({ pilotHours: '1000000h 00m', pilotHoursAt: null }), [profileLink, '1000000h 00m']);
  for (const status of ['active', 'incomplete']) {
    assert.deepEqual(fields({ step: 'status', activatedAt: job.activatedAt, status }), [profileLink, 'Unavailable']);
  }
  for (const pilotHours of [['0h 00m'], '1h 60m', '1000000h 01m', '@everyone', '99h 02m\n']) {
    assert.deepEqual(fields({ pilotHours }), [profileLink, 'Unavailable']);
  }
  for (const pilotHoursAt of ['2026-02-30T01:15:00Z', '2026-01-02T10:00:00+09:00', '<@123>']) {
    assert.deepEqual(fields({ pilotHoursAt }), [profileLink, 'Unavailable']);
  }
  for (const patch of [{ cid: ['9999901'] }, { cid: '9999902' }, { profile: cardJob.profile + '?wrong' }]) {
    assert.deepEqual(fields(patch), ['Unavailable', 'Unavailable']);
  }
});

test('a failed send is only retryable on known rejection, lost receipts never cause immediate re-post', async t => {
  const ctx = roomContext(t);
  for (const [status, outcome] of [[403, 'retry'], [429, 'retry'], [500, 'uncertain'], [undefined, 'uncertain']]) {
    ctx.room.send = async () => { throw Object.assign(new Error('private'), { status }); };
    assert.deepEqual(await processJob(ctx, cardJob), { outcome });
  }
  let calls = [];
  ctx.bridge.call = async (op, data) => {
    calls.push({ op, data });
    if (op === 'claim') return { job: cardJob };
    throw new Error('timeout');
  };
  await assert.rejects(poll({ guilds: { fetch: async () => ctx.guild } }, ctx.db, ctx.bridge), /timeout/);
  assert.deepEqual(calls, [{ op: 'claim', data: undefined }, { op: 'receipt',
    data: { id: cardJob.id, lease: cardJob.lease, outcome: 'uncertain' } }]);
});

test('an ambiguous sent receipt retries only the original acknowledgment with a fresh signature', async () => {
  const seen = [];
  const bridge = registration.createRegistrationBridge(env, async (url, request) => {
    seen.push({ path: url.pathname, body: request.body, nonce: request.headers['X-OC-Training-Nonce'] });
    if (seen.length === 1) throw new Error('lost receipt');
    return { ok: true, json: async () => ({ ok: true }) };
  });
  const sent = { id: '1', lease: job.lease, messageId: message, outcome: 'sent' };
  assert.deepEqual(await bridge.call('receipt', sent), { ok: true });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].path, '/api/oc/v1/service/registration/receipt');
  assert.equal(seen[1].path, seen[0].path);
  assert.equal(seen[1].body, seen[0].body);
  assert.notEqual(seen[1].nonce, seen[0].nonce);
});

test('nickname and role work resumes without repeating completed changes or touching any other role', async t => {
  const ctx = setup(t);
  const member = ctx.people.get(trainee);
  const calls = [];
  const guest = '1174513627273887895', cadet = '1174513529253007370';
  member.roles.cache.set(guest, {});
  member.roles.add = async id => { calls.push('add ' + id); member.roles.cache.set(id, {}); };
  member.roles.remove = async id => { calls.push('remove ' + id); member.roles.cache.delete(id); };
  member.setNickname = async name => { calls.push(name); member.nickname = name; };
  assert.equal((await processJob(ctx, { ...job, step: 'guest' })).outcome, 'retry');
  for (const step of ['nickname', 'cadet', 'guest']) {
    for (let i = 0; i < 2; i++) assert.deepEqual(await processJob(ctx, { ...job, step }), { outcome: 'sent' });
  }
  assert.deepEqual(calls, ['C1250 Example P', 'add ' + cadet, 'remove ' + guest]);
  assert.equal((await processJob(ctx, { ...job, step: 'cadet', userId: '99' })).outcome, 'retry');
  assert.equal((await processJob(ctx, { ...job, step: 'cadet', discordId: actor })).outcome, 'retry');
  ctx.people.get(actor).roles.cache.delete(role);
  member.roles.cache.delete(cadet);
  assert.equal((await processJob(ctx, { ...job, step: 'cadet' })).outcome, 'retry');
  assert.equal(calls.length, 3);
});

test('private thread, verified members and welcome reconcile safely on reuse, preserve unrelated history and guard Stage Zero', async t => {
  const ctx = roomContext(t);
  const claim = { ...job, step: 'thread', threadId: null };
  assert.deepEqual(await processJob(ctx, claim), { outcome: 'sent', threadId: thread, existingThread: false });
  assert.deepEqual(await processJob(ctx, claim), { outcome: 'retry' });
  assert.deepEqual(await processJob(ctx, { ...job, step: 'members' }), { outcome: 'sent' });
  assert.deepEqual([...ctx.users.keys()], [trainee, actor, lead]);
  assert.deepEqual(await processJob(ctx, claim), { outcome: 'sent', threadId: thread, existingThread: true });
  const introduction = { ...job, step: 'welcome' };
  assert.deepEqual(await processJob(ctx, { ...introduction, existingThread: true }), { outcome: 'uncertain' });
  assert.deepEqual(await processJob(ctx, introduction), { outcome: 'sent', messageId: snow(200) });
  assert.equal(ctx.posts[0].content, welcome(job));
  assert.deepEqual(await processJob(ctx, { ...introduction, existingThread: true }), { outcome: 'sent', messageId: snow(200) });
  assert.deepEqual(await processJob(ctx, { ...introduction, notes: 'Changed' }), { outcome: 'uncertain' });
  assert.equal(ctx.posts.length, 1);
  ctx.threads.set(snow(201), { ...ctx.privateThread, id: snow(201) });
  assert.deepEqual(await processJob(ctx, claim), { outcome: 'retry' });
  ctx.people.get(actor).roles.cache.delete(role);
  assert.deepEqual(await processJob(ctx, { ...job, step: 'stageZero', stageZero: true }), { outcome: 'retry' });
});

test('delayed registration Stage Zero requires both native accounts to remain active, unique and verified', async t => {
  const ctx = roomContext(t);
  for (const id of [trainee, actor, lead]) ctx.users.set(id, { id });
  const event = { guild_id: guildId, channel_id: thread, owner_id: job.userId, public_pilot_id: job.pilotId,
    trainee_discord_id: trainee, actor_pilot_id: job.actorPilotId, actor_discord_id: actor };
  const traineeAccount = { id: job.userId, state: 1, verified: 1, rank_id: 12 };
  const reviewerAccount = { id: '25', state: 1, verified: 1, rank_id: 15 };
  const accounts = new Map([[job.pilotId, [traineeAccount]], [job.actorPilotId, [reviewerAccount]]]);
  const execute = ctx.db.execute;
  ctx.db.execute = async (sql, args) => sql.includes('FROM users') ? [accounts.get(args[0])] : execute(sql, args);
  const check = () => stageZeroAccess(ctx.db, ctx.guild, event, ctx.privateThread);
  await check();
  for (const [pilotId, [account]] of accounts) {
    for (const rows of [[{ ...account, verified: 0 }], [{ ...account, state: 0 }], [], [account, account]]) {
      accounts.set(pilotId, rows);
      await assert.rejects(check());
    }
    accounts.set(pilotId, [account]);
    await check();
  }
});

test('Stage Zero uses the existing keyed instruction and waits for actual delivery, never grants enrollment or qualifications', async t => {
  const ctx = roomContext(t);
  ctx.threads.set(thread, ctx.privateThread);
  for (const id of [trainee, actor, lead]) ctx.users.set(id, { id });
  const attempts = [];
  const saved = { event_id: 'same-event', activation_key: job.userId, user_id: Number(job.userId),
    public_pilot_id: Number(job.pilotId), guild_id: guildId, kind: 'stage0', trainee_discord_id: trainee,
    discord_channel_id: thread, discord_state: 'pending' };
  let sends = 0;
  t.mock.method(require('../utils/training/instructions'), 'saveInstruction', async (db, details) => {
    attempts.push(details);
    return { ...saved };
  });
  t.mock.method(require('../utils/training/instructions'), 'instruction', async (_, id) => {
    assert.equal(id, saved.event_id);
    return { ...saved };
  });
  t.mock.method(require('../utils/training/instructionDelivery'), 'tryInstructionDelivery', async (_, guild, id) => {
    assert.equal(id, 'same-event');
    ++sends;
    saved.discord_state = 'retry'; // Discord rejected. Only the training worker handles the next attempt.
    return { state: saved.discord_state };
  });
  const event = { ...job, step: 'stageZero' };
  assert.deepEqual(await processJob(ctx, event), { outcome: 'retry' });
  assert.equal(attempts.length, 0);
  const observe = () => processJob(ctx, { ...event, stageZero: true });
  for (const state of ['pending', 'retry', 'sending', 'uncertain']) {
    saved.discord_state = state;
    assert.deepEqual(await observe(), { outcome: state === 'uncertain' ? 'uncertain' : 'queued' });
  }
  saved.discord_state = 'complete';
  saved.discord_channel_id = null;
  assert.deepEqual(await observe(), { outcome: 'retry' });
  saved.discord_channel_id = snow(445);
  saved.discord_message_id = snow(446);
  assert.deepEqual(await observe(), { outcome: 'retry' });
  saved.discord_channel_id = thread;
  saved.discord_message_id = Number(snow(446));
  assert.deepEqual(await observe(), { outcome: 'retry' });
  saved.discord_message_id = snow(446);
  assert.deepEqual(await observe(), { outcome: 'sent' });
  assert.deepEqual(await observe(), { outcome: 'sent' }); // lost registration acknowledgement
  saved.trainee_discord_id = actor;
  assert.deepEqual(await observe(), { outcome: 'retry' });
  assert.equal(sends, 1);
  assert.deepEqual(attempts[0], { source: 'stage0', pilot: { id: job.userId, pilot_id: job.pilotId },
    registrationThread: thread,
    traineeDiscordId: trainee, actor: { pilotId: job.actorPilotId, discordId: actor }, interactionId: job.requestId, guildId });
  assert.deepEqual(attempts[0], attempts[2]);
  assert.equal(ctx.posts.length, 0);
});

test('registration projection, jobs and receipt contract' + (process.env.OC_REGISTRATION_CONTRACT_FIXTURE ? ' from PHP' : ' from synthetic fixture'), async () => {
  const { validJob } = require('../utils/registration/worker');
  const fixture = process.env.OC_REGISTRATION_CONTRACT_FIXTURE ?
    JSON.parse(require('node:fs').readFileSync(process.env.OC_REGISTRATION_CONTRACT_FIXTURE, 'utf8').replace(/^\uFEFF/, '')) :
    { preview: pilot, confirm: job, jobs: [cardJob, hoursJob, { ...cardJob, step: 'member' },
      ...['nickname', 'cadet', 'guest', 'thread', 'members', 'welcome', 'stageZero', 'status']
      .map(step => ({ ...job, step, stageZero: true }))] };
  const { preview, confirm, jobs } = fixture;
  const bridge = registration.createRegistrationBridge({ ...env, OC_TRAINING_MANAGED_BRIDGE_ORIGIN: new URL(preview.url).origin },
    async endpoint => ({ ok: true, json: async () => {
      if (endpoint.pathname.endsWith('/receipt')) return { ok: true };
      if (endpoint.pathname.endsWith('/claim')) return { job: jobs[0] };
      return endpoint.pathname.endsWith('/preview') ? preview : confirm;
    } }));
  assert.equal((await bridge.call('preview', { pilotId: preview.pilotId })).status, 'pending');
  assert.notEqual((await bridge.call('confirm', { pilotId: preview.pilotId, discordId: confirm.discordId })).status, 'pending');
  assert.equal((await bridge.call('claim')).job.step, 'registration');
  const observed = new Set();
  for (const step of jobs) {
    assert.ok(validJob(step), 'invalid registration projection for ' + step.step);
    assert.equal(step.pilotId, preview.pilotId);
    if (step.clearOnly === true) {
      assert.deepEqual(Object.keys(step).sort(), Object.keys(clearJob).sort());
      assert.equal(step.step, 'hours');
      continue;
    }
    assert.equal(step.url, bridge.pilotUrl(preview.pilotId));
    if (['registration', 'hours', 'status'].includes(step.step)) {
      const card = registrationCard(step, bridge);
      assert.equal(card.components[0].components[0].disabled, step.status !== 'pending');
      if (step.step === 'hours') {
        assert.equal(step.status, 'pending');
        assert.match(step.messageId, /^\d{17,20}$/);
      }
    }
    if (step.step === 'member') {
      assert.match(step.actorDiscordId, /^\d{17,20}$/);
      assert.match(step.actorPilotId, /^[1-9]\d*$/);
      assert.equal(step.status, 'pending');
    }
    if (step.step === 'welcome') {
      assert.equal(typeof step.notes, 'string');
      assert.ok(welcome(step).length <= 2000);
    }
    observed.add(step.step);
  }
  for (const step of ['registration', 'nickname', 'cadet', 'guest', 'thread', 'members', 'welcome', 'status']) {
    assert.ok(observed.has(step), 'Missing ' + step);
  }
  assert.equal((await bridge.call('receipt', { id: jobs[0].id, lease: jobs[0].lease,
    outcome: 'sent', messageId: message })).ok, true);
});
