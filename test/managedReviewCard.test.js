const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { ChannelType, Collection, PermissionsBitField, PermissionFlagsBits: P, OverwriteType,
  Client, ClientUser, Routes } = require('discord.js');
const { tickWatcher, reconcileTrainingReview } = require('../utils/pendingPireps');

const id = 'Test-Case_A';
const revision = 'ab'.repeat(16);
const guildId = '990000000000000001', parentId = '990000000000000002', threadId = '990000000000000003';
const staffId = '990000000000000004', roleId = '990000000000000005', recipientId = '990000000000000006';
const bot = '990000000000000007', ownerId = '990000000000000008', messageId = '990000000000000009';
const programRole = '990000000000000010', commandRole = '990000000000000011', reviewer = '990000000000000012';
const details = { user_id: '17', program: 'Test course', lesson: '2.3 Practice approach',
  recording: 'not_required', evaluation: 'pending' };
const review = 'https://crew.example.test/operations-center/training-center/review?report=' + id;

function setup(t) {
  const key = 'OC_TRAINING_REVIEW_ROLES_ENABLED';
  const previous = process.env[key];
  delete process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const rec = { pirep_id: id, state: 1, user_id: '17', pilot_id: '8800', pilot_name: 'Do not send',
    discord_id: recipientId, vuscg_review_revision: revision, submitted_ts: 1800000000, flight_time: 34,
    registration: 'TEST', aircraft_icao: 'TST', dpt_airport_id: 'AAAA', arr_airport_id: 'BBBB' };
  const state = { sent: [], edited: [], cache: {}, calls: 0, failures: 0, rec, status: {
    code: 'status', state: 1, pirep_id: id, revision, review: 'managed_review', training: { ...details },
  } };
  let staged;
  t.mock.method(console, 'warn', () => {});
  const readFile = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => file === './pending_pireps_cache.json'
    ? JSON.stringify(state.cache) : readFile(file, ...args));
  t.mock.method(fs, 'writeFileSync', (_, data, options) => {
    assert.equal(options.mode, 0o600);
    assert.equal(options.flush, true);
    staged = JSON.parse(data);
  });
  t.mock.method(fs, 'renameSync', () => {
    if (state.storageError) throw new Error('Unwritable');
    state.cache = staged;
  });
  function room(channel, type) {
    const history = new Collection();
    const save = (payload, key = messageId) => {
      const item = { id: key, channelId: channel, author: { id: bot }, ...payload,
        edit: async next => {
          if (state.editError) throw new Error('Offline');
          state.edited.push({ channel, payload: next, key });
          return save(next, key);
        } };
      history.set(key, item);
      return item;
    };
    return { id: channel, type, guildId, history, save,
      send: async payload => {
        assert.equal(state.cache[id].reserved, true);
        state.calls++;
        if (state.sendError) throw new Error('Ambiguous send');
        state.sent.push({ channel, payload });
        const message = save(payload);
        if (state.lost) throw new Error('Lost acknowledgement');
        return message;
      },
      messages: { fetch: async input => input.limit ? history : history.get(input.message ?? input) },
      permissionsFor: member => new PermissionsBitField(member.id === guildId ? [] : [P.ViewChannel, P.ReadMessageHistory,
        P.SendMessages, P.SendMessagesInThreads, P.EmbedLinks, P.ManageThreads,
        ...(member.id === bot && state.canMention ? [P.MentionEveryone] : [])]),
    };
  }
  const thread = room(threadId, ChannelType.PrivateThread);
  const staff = room(staffId, ChannelType.GuildText);
  const participants = new Collection([[recipientId, { id: recipientId }], [bot, { id: bot }]]);
  Object.assign(thread, { parentId, name: 'Training Case for C8800', archived: false, locked: false,
    members: { fetch: async query => query.member ? participants.get(query.member) : participants } });
  const active = new Collection([[threadId, thread]]);
  const parent = { id: parentId, guildId, type: ChannelType.GuildText, threads: {
    fetchActive: async () => ({ threads: active }),
    fetchArchived: async () => ({ threads: new Collection(), hasMore: false }),
  } };
  const role = { id: roleId, managed: false, mentionable: true, permissions: new PermissionsBitField() };
  const everyone = { id: guildId, permissions: new PermissionsBitField() };
  const roles = new Collection([[guildId, everyone], [roleId, role]]);
  const permission = (id, allow, deny) => ({ id, type: OverwriteType.Role,
    allow: new PermissionsBitField(allow), deny: new PermissionsBitField(deny) });
  staff.permissionOverwrites = { cache: new Collection([[guildId, permission(guildId, [], [P.ViewChannel])],
    [roleId, permission(roleId, [P.ViewChannel], [])]]) };
  const guild = { id: guildId, ownerId,
    channels: { fetch: async key => ({ [parentId]: parent, [staffId]: staff, [threadId]: thread })[key] },
    roles: { everyone, fetch: async key => key ? roles.get(key) : roles },
    members: { fetchMe: async () => ({ id: bot }), fetch: async ({ user }) =>
      ({ id: user, guild, user: { id: user, bot: false }, roles: { cache: user === ownerId ? roles : new Collection() } }) } };
  const opts = { client: { user: { id: bot }, guilds: { fetch: async () => guild } }, guildId, trainingChannelId: parentId,
    fallbackChannelId: staffId, reviewerRoles: [roleId], instructorRoleId: roleId, reviewOrigin: 'https://crew.example.test',
    trainingSince: 1799999999, pirepBaseUrl: 'https://crew.example.test/pireps', bridge: {
      status: async report => { assert.equal(report, id); return state.status; }, decide: assert.fail,
    },
    db: { query: async (sql, args) => {
      assert.match(sql, /^\s*SELECT/);
      if (args.length > 1) assert.equal(args[1], id);
      return [[...(rec.state === args[0] ? [{ ...rec }] : [])]];
    }, execute: async (sql, args) => {
      assert.match(sql, /^SELECT/);
      assert.equal(args[0], id);
      return [[{ id, state: rec.state }]];
    } },
  };
  return Object.assign(state, { opts, thread, staff, participants, role, active, guild,
    tick: () => tickWatcher(opts), restart: () => tickWatcher({ ...opts, client: { ...opts.client } }),
    repair: mode => reconcileTrainingReview(opts, id, mode) });
}

test('credit before grading updates the same review without implying a pass or sending a second mention', async t => {
  const h = programReview(t);
  await h.tick();
  h.rec.state = h.status.state = 2;
  await h.restart();
  assert.equal(h.calls, 1);
  assert.equal(h.edited.length, 1);
  assert.match(h.edited[0].payload.embeds[0].description, /Flight credit approved.*still needs to evaluate/);
  assert.deepEqual(h.edited[0].payload.allowedMentions.roles, []);
  h.status.training.evaluation = 'recorded';
  await h.restart();
  assert.equal(h.edited.length, 2);
  assert.equal(h.edited[1].key, h.edited[0].key);
  assert.doesNotMatch(h.edited[1].payload.embeds[0].description, /still needs to evaluate/);
  await h.restart();
  assert.equal(h.edited.length, 2);
  assert.equal(h.calls, 1);
});

function roleProof(role = programRole) {
  return { role, canReadIn: async () => true };
}

function programReview(t) {
  const h = setup(t);
  h.canMention = true;
  h.status.training.program_id = 'rw';
  h.opts.reviewerRoles.push(reviewer);
  h.opts.commandRoleId = commandRole;
  h.opts.programReviews = { roleFor: t.mock.fn(async () => roleProof()) };
  return h;
}

function silentCard(payload) {
  assert.equal(payload.content, null);
  assert.deepEqual(payload.allowedMentions, { parse: [], users: [], roles: [], repliedUser: false });
  assert.equal(payload.embeds[0].title, 'Training flight · Review pending');
  assert.equal(payload.embeds[0].fields.find(field => field.name === 'Program').value, details.program);
  assert.equal(payload.components[0].components[0].url, review);
}

for (const destination of ['thread', 'staff']) {
  test('only the signed program is mentioned once in the verified ' + destination + ' destination', async t => {
    const h = programReview(t);
    h.thread.locked = destination === 'staff';
    const room = h[destination];
    h.lost = true;
    await h.tick();
    assert.equal(h.cache[id].reserved, true);
    assert.equal(h.sent[0].channel, room.id);
    const { payload } = h.sent[0];
    assert.equal(payload.content, '<@&' + programRole + '> Instructor review requested.');
    assert.deepEqual(payload.allowedMentions, { parse: [], users: [], roles: [programRole], repliedUser: false });
    assert.equal(payload.embeds[0].title, 'Training flight · Review pending');
    assert.equal(payload.components[0].components[0].url, review);
    await h.restart();
    assert.equal(h.cache[id].messageId, messageId);
    await h.restart();
    h.status.training.recording = 'available';
    await h.restart();
    assert.equal(h.calls, 1);
    assert.equal(h.edited.length, 1);
    assert.equal(h.edited[0].key, messageId);
    silentCard(h.edited[0].payload);
    const { calls } = h.opts.programReviews.roleFor.mock;
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].arguments, [h.guild, room, 'rw', recipientId]);
  });
}

for (const failure of ['missing program', 'stage-zero', 'unknown', 'denied', 'error', 'not a role', 'overflow',
  'everyone', 'instructor', 'command', 'reviewer', 'permission lost', 'missing service', 'disabled', 'invalid flag']) {
  test('program routing keeps the private card without a broad mention on ' + failure, async t => {
    const h = programReview(t);
    const lookup = h.opts.programReviews.roleFor;
    const unsafe = { everyone: guildId, instructor: roleId, command: commandRole, reviewer,
      'not a role': '<@&' + programRole + '>', overflow: '99999999999999999999', denied: null };
    if (Object.hasOwn(unsafe, failure)) lookup.mock.mockImplementation(async () => roleProof(unsafe[failure]));
    else if (failure === 'missing program') delete h.status.training.program_id;
    else if (failure === 'stage-zero' || failure === 'unknown') h.status.training.program_id = failure;
    else if (failure === 'error') lookup.mock.mockImplementation(async () => { throw new Error('offline'); });
    else if (failure === 'permission lost') lookup.mock.mockImplementation(async () => {
      h.canMention = false;
      return roleProof();
    });
    else if (failure === 'disabled') h.opts.programReviews = null;
    else {
      delete h.opts.programReviews;
      process.env.OC_TRAINING_REVIEW_ROLES_ENABLED = failure === 'missing service' ? 'true' : 'invalid';
    }
    await h.tick();
    assert.equal(h.calls, 1);
    silentCard(h.sent[0].payload);
    if (['missing program', 'stage-zero', 'unknown'].includes(failure)) assert.equal(lookup.mock.callCount(), 0);
    h.canMention = true;
    h.opts.programReviews = { roleFor: assert.fail };
    await h.restart();
    assert.equal(h.calls, 1);
    assert.equal(h.edited.length, 0);
  });
}

for (const failure of ['lost access', 'unavailable', 'missing proof']) {
  test('final audience check keeps one private card silent on ' + failure, async t => {
    const h = programReview(t);
    h.opts.programReviews.roleFor.mock.mockImplementation(async () => failure === 'missing proof' ? programRole : {
      role: programRole,
      async canReadIn() {
        if (failure === 'unavailable') throw new Error('Unavailable');
        return false;
      },
    });
    await h.tick();
    await h.restart();
    assert.equal(h.calls, 1);
    silentCard(h.sent[0].payload);
  });
}

test('losing Mention Everyone on the final native refresh keeps the card silent', async t => {
  const h = programReview(t);
  const read = h.opts.bridge.status;
  h.opts.bridge.status = async report => {
    if (h.opts.programReviews.roleFor.mock.callCount()) h.canMention = false;
    return read(report);
  };
  await h.tick();
  assert.equal(h.opts.programReviews.roleFor.mock.callCount(), 1);
  assert.equal(h.calls, 1);
  silentCard(h.sent[0].payload);
});

test('a staff fallback rechecks bot authority after the native read and recovers once', async t => {
  const h = programReview(t);
  h.thread.locked = true;
  const read = h.opts.bridge.status;
  let disabled = false;
  h.opts.bridge.status = async report => {
    if (h.opts.programReviews.roleFor.mock.callCount()) disabled = true;
    return read(report);
  };
  h.guild.members.fetchMe = async ({ force }) => ({ id: bot, isCommunicationDisabled: () => force && disabled });
  await h.tick();
  assert.equal(h.calls, 0);
  assert.deepEqual(h.cache, {});
  h.opts.bridge.status = read;
  disabled = false;
  await h.restart();
  await h.restart();
  assert.deepEqual(h.sent.map(event => event.channel), [staffId]);
  assert.deepEqual(h.sent[0].payload.allowedMentions.roles, [programRole]);
});

for (const change of ['program', 'link', 'thread audience', 'staff access']) {
  test('the final native and audience checks catch a changed ' + change + ' during program lookup', async t => {
    const h = programReview(t);
    h.thread.locked = change === 'staff access';
    h.opts.programReviews.roleFor.mock.mockImplementation(async () => {
      if (change === 'program') h.status = { ...h.status, training: { ...h.status.training, program_id: 'fw' } };
      if (change === 'link') h.rec.discord_id = ownerId;
      if (change === 'thread audience') h.participants.set('excess', { id: 'excess' });
      if (change === 'staff access') h.staff.permissionOverwrites.cache.delete(guildId);
      return roleProof();
    });
    await h.tick();
    assert.equal(h.opts.programReviews.roleFor.mock.callCount(), 1);
    assert.equal(h.calls, 0);
    assert.deepEqual(h.cache, {});
  });
}

test('program review repair never requests a role or pings a reviewer', async t => {
  const h = programReview(t);
  assert.equal(await h.repair('check'), 'ready');
  assert.equal(await h.repair('deliver'), 'confirmed');
  assert.equal(await h.repair('deliver'), 'verified');
  assert.equal(h.opts.programReviews.roleFor.mock.callCount(), 0);
  assert.equal(h.calls, 1);
  silentCard(h.sent[0].payload);
});

test('a recorded evaluation posted for the first time requests no program review', async t => {
  const h = programReview(t);
  h.status.training.evaluation = 'recorded';
  await h.tick();
  assert.equal(h.opts.programReviews.roleFor.mock.callCount(), 0);
  assert.equal(h.sent[0].payload.content, null);
  assert.deepEqual(h.sent[0].payload.allowedMentions.roles, []);
  assert.match(JSON.stringify(h.sent[0].payload), /Recorded/);
});

test('managed review opens the exact evaluation and edits the same card for recording, evaluation and disposition changes', async t => {
  const h = setup(t);
  await h.tick();
  assert.equal(h.sent.length, 1);
  const { channel, payload } = h.sent[0];
  assert.equal(channel, threadId);
  assert.equal(payload.content, '<@&' + roleId + '> Instructor review requested.');
  assert.deepEqual(payload.allowedMentions, { parse: [], users: [], roles: [roleId], repliedUser: false });
  assert.match(JSON.stringify(payload), /Practice approach/);
  assert.match(JSON.stringify(payload), /Not required/);
  assert.match(JSON.stringify(payload), /34 min/);
  assert.match(JSON.stringify(payload), /AAAA → BBBB/);
  assert.doesNotMatch(JSON.stringify(payload), /Do not send|Record Training|custom_id|VATSIM/);
  assert.equal(payload.components[0].components[0].label, 'Review Flight');
  assert.equal(payload.components[0].components[0].url, review);
  assert.equal(payload.enforceNonce, true);
  await h.restart();
  assert.equal(h.edited.length, 0);
  h.status.training.recording = 'available';
  await h.tick();
  assert.match(JSON.stringify(h.edited[0]), /Available in Training Center/);
  h.status.training.evaluation = 'recorded';
  h.editError = true;
  await h.tick();
  h.editError = false;
  await h.restart();
  assert.match(JSON.stringify(h.edited[1]), /Recorded/);
  for (const [state, text] of [[2, 'Approved'], [6, 'Rejected'], [1, 'Pending']]) {
    h.rec.state = h.status.state = state;
    h.status.review = state === 1 ? 'managed_review' : undefined;
    await h.restart();
    assert.match(JSON.stringify(h.edited.at(-1)), new RegExp(text));
  }
  assert.equal(h.edited.length, 5);
  assert.ok(h.edited.every(edit => edit.key === messageId && edit.channel === threadId &&
    !edit.payload.content && !edit.payload.allowedMentions.roles.length));
  assert.equal(h.sent.length, 1);
});

for (const problem of ['locked', 'archived', 'unknown member', 'wrong guild', 'duplicate', 'unlinked']) {
  test('managed ' + problem + ' uses only the verified private staff destination', async t => {
    const h = setup(t);
    if (problem === 'unknown member') h.participants.set('excess', { id: 'excess' });
    else if (problem === 'wrong guild') h.thread.guildId = 'other';
    else if (problem === 'duplicate') h.active.set('second', { ...h.thread, id: 'second' });
    else if (problem === 'unlinked') h.rec.discord_id = null;
    else h.thread[problem] = true;
    await h.tick();
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].channel, staffId);
    assert.equal(h.sent[0].payload.components[0].components[0].url, review);
    assert.deepEqual(h.sent[0].payload.allowedMentions.roles, [roleId]);
  });
}

test('no open fallback, unverified role mention, substituted pilot, stale status or unsafe edits', async t => {
  const h = setup(t);
  h.thread.locked = true;
  h.staff.permissionOverwrites.cache.delete(guildId);
  await h.tick();
  h.thread.locked = false;
  h.status.training.user_id = '18';
  await h.tick();
  h.status.training.user_id = '17';
  h.status.revision = 'legacy';
  await h.tick();
  assert.equal(h.calls, 0);
  h.status.revision = revision;
  h.role.mentionable = false;
  await h.tick();
  assert.deepEqual(h.sent[0].payload.allowedMentions.roles, []);
  assert.equal(h.sent[0].payload.content, null);
  h.status.training.evaluation = 'recorded';
  h.thread.history.get(messageId).author.id = 'untrusted';
  await h.tick();
  h.thread.history.get(messageId).author.id = bot;
  h.rec.discord_id = ownerId;
  await h.tick();
  h.rec.discord_id = recipientId;
  h.status = { code: 'busy' };
  await h.restart();
  assert.equal(h.edited.length, 0);
  assert.equal(h.calls, 1);
});

for (const change of ['pilot left', 'unknown observer joined during edit', 'staff channel became public']) {
  test('managed review rechecks the selected private audience after the final Crew Center read when ' + change, async t => {
    const h = setup(t);
    const edit = change === 'unknown observer joined during edit';
    if (edit) {
      await h.tick();
      h.status.training.recording = 'available';
    }
    const staff = change === 'staff channel became public';
    h.thread.locked = staff;
    const before = structuredClone(h.cache);
    const check = h.opts.bridge.status;
    let reads = 0;
    h.opts.bridge.status = async report => {
      const result = await check(report);
      if (++reads === 2) {
        if (edit) h.participants.set('excess', { id: 'excess' });
        else if (staff) h.staff.permissionOverwrites.cache.delete(guildId);
        else h.participants.delete(recipientId);
      }
      return result;
    };
    await h.tick();
    assert.equal(reads, 2);
    assert.equal(h.sent.length, Number(edit));
    assert.equal(h.edited.length, 0);
    assert.deepEqual(h.cache, before);
    h.participants.delete('excess');
    h.participants.set(recipientId, { id: recipientId });
    h.thread.locked = false;
    await h.restart();
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].channel, threadId);
    assert.equal(h.edited.length, Number(edit));
  });
}

test('lost acknowledgement is reconciled read-only in the original thread without a second ping', async t => {
  const h = setup(t);
  h.lost = true;
  await h.tick();
  assert.equal(h.cache[id].reserved, true);
  await h.restart();
  assert.equal(h.cache[id].messageId, messageId);
  assert.equal(h.calls, 1);
  assert.equal(h.edited.length, 0);
});

test('missing ambiguous card stays reserved across restart, withheld access and one-report retries', async t => {
  const h = setup(t);
  h.sendError = true;
  await h.tick();
  h.sendError = false;
  assert.equal(await h.repair('deliver'), 'uncertain');
  h.thread.archived = true;
  await h.restart();
  assert.equal(h.calls, 1);
  assert.equal(h.cache[id].reserved, true);
});

test('only explicit outstanding one-report repair creates a missing private card and retains the earlier staff receipt', async t => {
  const h = setup(t);
  h.opts.trainingSince = h.rec.submitted_ts;
  await h.tick();
  assert.equal(h.calls, 0);
  h.cache[id] = { channelId: staffId, messageId };
  h.staff.save({ embeds: [{ footer: { text: 'PIREP: ' + id } }] });
  await h.restart();
  assert.equal(h.calls, 0);
  assert.equal(await h.repair('check'), 'ready');
  assert.equal(h.calls, 0);
  assert.equal(await h.repair('deliver'), 'confirmed');
  assert.deepEqual(h.cache[id].training.previousStaff, { channelId: staffId, messageId });
  assert.equal(await h.repair('deliver'), 'verified');
  assert.equal(await h.repair('check'), 'verified');
  await h.restart();
  assert.equal(h.calls, 1);
  assert.equal(h.sent[0].channel, threadId);
  assert.equal(h.edited.length, 0);
  h.rec.state = h.status.state = 2;
  h.status.training.evaluation = 'recorded';
  await h.restart();
  assert.deepEqual(h.edited.map(edit => edit.channel), [threadId, staffId]);
  await h.restart();
  assert.equal(h.edited.length, 2);
});

test('one-report recovery refuses an evaluated, changed or resolved flight and cannot send to staff instead', async t => {
  const h = setup(t);
  h.thread.locked = true;
  assert.equal(await h.repair('deliver'), 'no-private-destination');
  h.thread.locked = false;
  h.status.training.evaluation = 'recorded';
  assert.equal(await h.repair('deliver'), 'not-outstanding');
  h.status.training.evaluation = 'pending';
  let reads = 0;
  h.opts.bridge.status = async () => (++reads === 1 ? h.status : { ...h.status, state: 2 });
  assert.equal(await h.repair('deliver'), 'changed');
  h.rec.state = 2;
  assert.equal(await h.repair('deliver'), 'not-pending');
  assert.equal(h.calls, 0);
  assert.deepEqual(h.cache, {});
});

test('missing cache after cutover, failed save or active operator lock holds all new sends', async t => {
  const h = setup(t);
  const exists = t.mock.method(fs, 'existsSync', file => file === './pending_training_repair.lock');
  await h.tick();
  exists.mock.mockImplementation(file => file === './pending_training_since');
  const read = t.mock.method(fs, 'readFileSync', () => { throw Object.assign(new Error(), { code: 'ENOENT' }); });
  await h.restart();
  read.mock.restore();
  h.storageError = true;
  await h.restart();
  assert.equal(h.calls, 0);
});

test('a previously sent managed staff fallback stays pinned through recovery and later changes', async t => {
  const h = setup(t);
  h.thread.locked = true;
  await h.tick();
  h.thread.locked = false;
  assert.equal(await h.repair('deliver'), 'destination-changed');
  h.status.training.evaluation = 'recorded';
  await h.restart();
  await h.restart();
  assert.deepEqual(h.sent.map(event => event.channel), [staffId]);
  assert.deepEqual(h.edited.map(event => event.channel), [staffId]);
});

test('one-report recovery recognizes an existing exact message and adopts it without any send or edit', async t => {
  const h = setup(t);
  await h.tick();
  h.cache = {};
  assert.equal(await h.repair('check'), 'found');
  assert.equal(await h.repair('deliver'), 'confirmed');
  assert.equal(await h.repair('check'), 'verified');
  assert.equal(h.calls, 1);
  assert.equal(h.edited.length, 0);
});

test('an instructor without moderator visibility must be independently verified in the case', async t => {
  const h = setup(t);
  const permissions = h.thread.permissionsFor;
  h.thread.permissionsFor = member => member.id === roleId ? new PermissionsBitField([P.ViewChannel]) : permissions(member);
  const guild = await h.opts.client.guilds.fetch(guildId);
  h.participants.set(ownerId, { id: ownerId, guildMember: await guild.members.fetch({ user: ownerId }) });
  assert.equal(await h.repair('check'), 'ready');
  guild.members.fetch = async ({ user }) => ({ id: user, roles: { cache: new Collection() } });
  assert.equal(await h.repair('deliver'), 'no-private-destination');
  assert.equal(h.calls, 0);
});

function restCase(t) {
  const h = setup(t);
  const client = new Client({ intents: [], rest: { retries: 0 } });
  t.after(() => client.destroy());
  const user = id => ({ id, username: 'Synthetic', discriminator: '0', bot: id === bot });
  const role = { id: roleId, name: 'Instructor', managed: false, mentionable: true,
    permissions: String(P.ViewChannel | P.ManageThreads) };
  const sender = { id: '990000000000000013', permissions: String(P.SendMessagesInThreads | P.EmbedLinks | P.MentionEveryone) };
  const roles = [role, sender, { id: guildId, permissions: String(P.ViewChannel | P.ReadMessageHistory) }];
  const member = id => ({ user: user(id), roles: id === bot ? [sender.id] : [], flags: 0,
    joined_at: '2026-01-01T00:00:00Z', pending: false });
  const memberInfo = id => ({ id: threadId, user_id: id, member: member(id), flags: 0 });
  const responses = new Map([
    [Routes.guild(guildId), { id: guildId, owner_id: ownerId, roles }],
    [Routes.guildRoles(guildId), roles],
    [Routes.guildRole(guildId, roleId), role],
    [Routes.guildMember(guildId, bot), member(bot)],
    [Routes.guildMember(guildId, recipientId), member(recipientId)],
    [Routes.channel(parentId), { id: parentId, type: ChannelType.GuildText, guild_id: guildId, permission_overwrites: [] }],
    [Routes.guildActiveThreads(guildId), { threads: [{ id: threadId, type: ChannelType.PrivateThread,
      guild_id: guildId, parent_id: parentId, name: h.thread.name, thread_metadata: { archived: false, locked: false } }],
    members: [] }],
    [Routes.channelJoinedArchivedThreads(parentId), { threads: [], members: [], has_more: false }],
    [Routes.threadMembers(threadId, recipientId), memberInfo(recipientId)],
    [Routes.threadMembers(threadId), [memberInfo(recipientId), memberInfo(bot)]],
    [Routes.channelMessages(threadId), []],
  ]);
  const sends = [];
  t.mock.method(client.rest, 'request', assert.fail);
  t.mock.method(client.rest, 'get', async path => {
    assert.ok(responses.has(path), path);
    return structuredClone(responses.get(path));
  });
  t.mock.method(client.rest, 'post', async (path, { body }) => {
    assert.equal(path, Routes.channelMessages(threadId));
    assert.equal(body.enforce_nonce, true);
    assert.equal(body.components[0].components[0].url, review);
    sends.push(body);
    const message = { ...JSON.parse(JSON.stringify(body)), id: messageId, channel_id: threadId, author: user(bot),
      type: 0, attachments: [], mentions: [], mention_roles: body.allowed_mentions.roles };
    responses.set(Routes.channelMessage(threadId, messageId), message);
    return structuredClone(message);
  });
  client.user = new ClientUser(client, user(bot));
  h.opts.client = client;
  delete h.opts.fallbackChannelId;
  return Object.assign(h, { responses, sender, memberInfo, sends });
}

for (const change of ['observer still approved', 'observer lost role', 'archived', 'locked', 'renamed', 'replaced', 'pilot denied',
  'bot left', 'bot lost role', 'bot lost permission', 'bot timed out', 'bot lost mention']) {
  test('managed case REST recheck with ' + change, async t => {
    const h = restCase(t);
    const { responses, sender, sends } = h;
    const threads = responses.get(Routes.guildActiveThreads(guildId)).threads;
    const observer = h.memberInfo(reviewer);
    observer.member.roles = [roleId];
    responses.set(Routes.guildMember(guildId, reviewer), observer.member);
    responses.get(Routes.threadMembers(threadId)).push(observer);
    const me = responses.get(Routes.guildMember(guildId, bot));
    h.status.training.program_id = 'rw';
    h.opts.programReviews = { roleFor: t.mock.fn(async () => roleProof()) };
    const status = h.opts.bridge.status;
    let reads = 0;
    h.opts.bridge.status = async report => {
      const result = await status(report);
      if (++reads === 2) {
        if (change === 'observer lost role' || change === 'observer still approved') {
          // The SDK retains the cached GuildMember when the next list omits it.
          if (change === 'observer lost role') observer.member.roles = [];
          delete observer.member;
        } else if (change === 'archived' || change === 'locked') threads[0].thread_metadata[change] = true;
        else if (change === 'renamed') threads[0].name = 'Training Case for C8801';
        else if (change === 'replaced') {
          threads[0].id = '990000000000000014';
          for (const user of [recipientId, undefined]) {
            responses.set(Routes.threadMembers(threads[0].id, user), responses.get(Routes.threadMembers(threadId, user)));
          }
        } else if (change === 'pilot denied') responses.get(Routes.channel(parentId)).permission_overwrites.push({
          type: OverwriteType.Member, id: recipientId, allow: '0', deny: String(P.ViewChannel),
        });
        else if (change === 'bot left') responses.set(Routes.threadMembers(threadId), [h.memberInfo(recipientId), observer]);
        else if (change === 'bot lost role') me.roles = [];
        else if (change === 'bot lost permission') sender.permissions = String(P.SendMessagesInThreads);
        else if (change === 'bot timed out') me.communication_disabled_until = '2099-01-01T00:00:00Z';
        else sender.permissions = String(P.SendMessagesInThreads | P.EmbedLinks);
      }
      return result;
    };
    await h.tick();
    assert.equal(reads, 2);
    assert.equal(h.opts.programReviews.roleFor.mock.callCount(), 1);
    if (change === 'bot lost mention' || change === 'observer still approved') {
      await h.restart();
      assert.equal(sends.length, 1);
      const allowed = change === 'observer still approved' ? [programRole] : [];
      assert.deepEqual(sends[0].allowed_mentions, { parse: [], users: [], roles: allowed, replied_user: false });
      assert.equal(h.cache[id].messageId, messageId);
    } else {
      assert.equal(sends.length, 0);
      assert.deepEqual(h.cache, {});
    }
  });
}

test('one-report REST recovery works without a gateway, checks the visible card and never sends twice', async t => {
  const h = restCase(t);
  const { sends, responses } = h;
  assert.equal(await h.repair('check'), 'ready');
  assert.equal(sends.length, 0);
  assert.equal(await h.repair('deliver'), 'confirmed');
  assert.deepEqual(sends[0].allowed_mentions.roles, [roleId]);
  assert.equal(await h.repair('check'), 'verified');
  assert.equal(await h.repair('deliver'), 'verified');
  responses.get(Routes.channelMessage(threadId, messageId)).embeds[0].fields[0].value = 'Wrong pilot';
  assert.equal(await h.repair('check'), 'unverified');
  assert.equal(sends.length, 1);
});
