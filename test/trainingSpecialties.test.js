const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
const training = require('../commands/training');
const qualification = require('../commands/qualification');
const managed = require('../utils/training/managed');
const service = require('../utils/training/service');
const qualifications = require('../utils/training/qualifications');
const { TrainingError } = require('../utils/training/validation');

const guildId = '991000000000000001';
const roles = { COMMAND_STAFF_ROLE_ID: '991000000000000002', INSTRUCTOR_PILOT_ROLE_ID: '991000000000000003' };
const actor = { id: '50', pilot_id: 3250, name: 'Synthetic instructor' };
const trainee = { id: '51', pilot_id: 4567, name: 'Synthetic trainee' };
let serial = 0;

function fixture(t, action, { track = 'fw', command = false, onConfirm } = {}) {
  for (const [key, value] of Object.entries({ GUILD_ID: guildId, OC_TRAINING_MANAGED_BRIDGE_ENABLED: 'true' })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const user = { id: String(991000000000000100n + BigInt(++serial)) };
  const cached = new Set([roles.INSTRUCTOR_PILOT_ROLE_ID]);
  if (command) cached.add(roles.COMMAND_STAFF_ROLE_ID);
  const current = new Set(cached);
  const teaching = ['rw'];
  const bridge = t.mock.fn(async () => ({ teaching: [...teaching] }));
  t.mock.method(managed, 'configuredBridge', () => bridge);
  t.mock.method(service, 'linkedPilot', async () => actor);
  const fetch = t.mock.fn(async () => ({ id: user.id, guild: { id: guildId }, roles: { cache: new Set(current) } }));
  const replies = [];
  const interaction = {
    id: '991000000000000099', user, guildId, inGuild: () => true, guild: { id: guildId, members: { fetch } },
    options: {
      getSubcommand: () => action,
      getInteger: key => key === 'pilot_id' ? trainee.pilot_id : null,
      getString: key => ({ track, program: track, qualification: 'mr', lesson: 'flight-4',
        result: 'passed', date: '2025-11-05' }[key] ?? null),
      getBoolean: () => null,
    },
    reply: async payload => { replies.push(payload); },
    deferReply: async payload => { interaction.deferred = true; replies.push(payload); },
    editReply: async payload => {
      replies.push(payload);
      return { awaitMessageComponent: async ({ filter }) => {
        const button = { user, guildId, isButton: () => true, customId: 'training:' + interaction.id + ':confirm',
          deferUpdate: async () => {} };
        assert.equal(filter(button), true);
        onConfirm({ current, teaching });
        return button;
      } };
    },
  };
  const blocked = t.mock.fn(async () => { throw new TrainingError('Unexpected pilot data access.'); });
  const ctx = { interaction, roles, hasRole: id => cached.has(id), db: { execute: blocked, query: blocked, getConnection: blocked } };
  function verify(projections) {
    assert.equal(replies[0].flags, MessageFlags.Ephemeral);
    assert.equal(blocked.mock.calls.length, 0);
    assert.ok(fetch.mock.calls.length >= projections);
    for (const call of fetch.mock.calls) assert.deepEqual(call.arguments, [{ user: user.id, force: true }]);
    assert.equal(bridge.mock.calls.length, projections);
    for (const call of bridge.mock.calls) {
      assert.deepEqual(call.arguments, ['teaching', { guildId, discordUserId: user.id, roleIds: [roles.INSTRUCTOR_PILOT_ROLE_ID] }]);
    }
    return replies.at(-1);
  }
  return { ctx, current, blocked, fetch, bridge, verify };
}

for (const [handler, action, denial] of [
  [training, 'record', /not authorized to evaluate Fixed Wing/],
  [training, 'pilot', /\/training manage/],
  [qualification, 'grant', /not authorized to approve a Fixed Wing qualification/],
  [qualification, 'history', /\/training manage/],
]) {
  test('/' + handler.name + ' ' + action + ' checks instructor specialties before reading a trainee', async t => {
    const { ctx, blocked, verify } = fixture(t, action);
    t.mock.method(service, 'findPilot', blocked);
    t.mock.method(service, 'previewEvaluation', blocked);
    t.mock.method(qualifications, 'preview', blocked);
    await handler.execute(ctx);
    assert.match(verify(1).content, denial);
  });
}

// The signed IP list can be empty even for a chief instructor. It cannot
// speak for the separately authorized actions in the Crew Center workspace.
for (const [handler, action, text] of [
  [training, 'record', 'evaluate Fixed Wing'],
  [training, 'pilot', 'view this training history'],
  [qualification, 'grant', 'approve a Fixed Wing qualification'],
]) {
  test('empty IP scope limits ' + action + ' to the attempted Discord action', async t => {
    const { ctx, bridge, blocked, verify } = fixture(t, action);
    bridge.mock.mockImplementation(async () => ({ teaching: [] }));
    t.mock.method(service, 'findPilot', blocked);
    t.mock.method(service, 'previewEvaluation', blocked);
    t.mock.method(qualifications, 'preview', blocked);
    await handler.execute(ctx);
    const { content } = verify(1);
    assert.ok(content.includes('not authorized to ' + text + ' with this Discord command.'));
    assert.match(content, /Crew Center → Training Center → Manage training/);
    assert.doesNotMatch(content, /any ratings|C4567|trainee|99100000/i);
  });
}

for (const lost of ['role', 'specialty']) {
  test('/training record rechecks the instructor after review when their ' + lost + ' is removed', async t => {
    const onConfirm = t.mock.fn(({ current, teaching }) => {
      if (lost === 'role') current.clear();
      else teaching.length = 0;
    });
    const { ctx, blocked, verify } = fixture(t, 'record', { track: 'rw', onConfirm });
    t.mock.method(service, 'previewEvaluation', async (_, __, data) => ({
      pilot: trainee, lesson: { name: 'Flight 4', program_name: 'Rotary Wing' }, data,
    }));
    t.mock.method(service, 'findPilot', blocked);
    t.mock.method(service, 'createRecord', blocked);
    await training.execute(ctx);
    assert.equal(onConfirm.mock.calls.length, 1);
    assert.match(verify(lost === 'role' ? 1 : 2).content, lost === 'role' ? /permissions/ : /not authorized to evaluate Rotary Wing with this Discord command/);
  });
}

test('/training progress stays on the linked pilot without requiring teaching access', async t => {
  const { ctx, blocked, verify } = fixture(t, 'progress');
  t.mock.method(service, 'findPilot', blocked);
  const progress = t.mock.method(service, 'progress', async () => []);
  const awards = t.mock.method(qualifications, 'activeAwards', async () => []);
  await training.execute(ctx);
  assert.match(verify(0).embeds[0].data.title, /C3250/);
  for (const read of [progress, awards]) assert.deepEqual(read.mock.calls[0].arguments, [ctx.db, actor.id]);
});

test('/training pilot preserves fresh Command authority even with the instructor role', async t => {
  const { ctx, fetch, verify } = fixture(t, 'pilot', { command: true });
  t.mock.method(service, 'findPilot', async () => trainee);
  t.mock.method(service, 'progress', async () => []);
  t.mock.method(qualifications, 'activeAwards', async () => []);
  await training.execute(ctx);
  assert.ok(fetch.mock.calls.length > 0);
  assert.match(verify(0).embeds[0].data.title, /C4567/);
});

for (const action of ['duration', 'void', 'pause']) {
  test('stale Command cannot preview another pilot via ' + action, async t => {
    const { ctx, current, blocked, verify } = fixture(t, action, { command: true });
    current.delete(roles.COMMAND_STAFF_ROLE_ID);
    t.mock.method(service, 'findPilot', blocked);
    const read = ctx.interaction.options.getString;
    ctx.interaction.options.getString = key => ({ record_id: '10000000-0000-4000-8000-000000000104',
      reason: 'Synthetic record correction' }[key] ?? read(key));
    t.mock.method(managed, 'enrollmentRoute', async () => 'legacy');
    await training.execute(ctx);
    assert.match(verify(0).content, /Command/);
  });
}

test('Command-only local access uses live membership before the bridge proof size limit', async t => {
  const { ctx, current, verify } = fixture(t, 'pilot', { command: true });
  for (let i = 0; i < 101; i++) current.add(String(991000000000000900n + BigInt(i)));
  t.mock.method(service, 'findPilot', async () => trainee);
  t.mock.method(service, 'progress', async () => []);
  t.mock.method(qualifications, 'activeAwards', async () => []);
  await training.execute(ctx);
  assert.match(verify(0).embeds[0].data.title, /C4567/);
  await assert.rejects(() => managed.freshRoleProof(ctx.interaction), /authorize/);
});

for (const result of [{ managed: false }, { teaching: ['rw', 'rw'] }, { teaching: ['rw', 'stage-zero'] },
  { teaching: ['rw'], extra: true }, null]) {
  test('a missing or malformed teaching response is not a specialty refusal · ' + JSON.stringify(result), async t => {
    const { ctx, bridge, verify } = fixture(t, 'pilot');
    bridge.mock.mockImplementation(async () => result);
    await training.execute(ctx);
    assert.match(verify(1).content, /couldn’t verify your instructor access/);
  });
}

test('a previously configured but disabled bridge never implies all ratings', async t => {
  const { ctx, verify } = fixture(t, 'pilot');
  const old = process.env.OC_TRAINING_MANAGED_BRIDGE_ORIGIN;
  t.after(() => {
    if (old == null) delete process.env.OC_TRAINING_MANAGED_BRIDGE_ORIGIN;
    else process.env.OC_TRAINING_MANAGED_BRIDGE_ORIGIN = old;
  });
  process.env.OC_TRAINING_MANAGED_BRIDGE_ENABLED = 'false';
  process.env.OC_TRAINING_MANAGED_BRIDGE_ORIGIN = 'https://fixture.invalid';
  await training.execute(ctx);
  assert.match(verify(0).content, /couldn’t verify your instructor access/);
});

test('/training pilot cannot use a stale Command role to read mixed training records', async t => {
  const { ctx, current, blocked, verify } = fixture(t, 'pilot', { command: true });
  current.delete(roles.COMMAND_STAFF_ROLE_ID);
  t.mock.method(service, 'findPilot', blocked);
  await training.execute(ctx);
  assert.match(verify(1).content, /\/training manage/);
});
