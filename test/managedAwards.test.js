const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { runManagedAward, startManagedAwards } = require('../utils/training/managedAwards');
const { createManagedBridge } = require('../utils/training/managed');
const { commitChange } = require('../utils/training/qualifications');

const guildId = '990000000000000001';
const instructor = '990000000000000002';
const command = '990000000000000003';
const settings = { OC_TRAINING_MANAGED_BRIDGE_ENABLED: 'true', OC_TRAINING_INSTRUCTOR_ACTIONS: 'true',
  OC_TRAINING_MANAGED_AWARDS: 'true', GUILD_ID: guildId, COMMAND_STAFF_ROLE_ID: command, INSTRUCTOR_PILOT_ROLE_ID: instructor,
  VUSCG_VIP_AWARD_OUTBOX_ENABLED: 'false' };

function fixture(t) {
  for (const [key, value] of Object.entries(settings)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old == null) delete process.env[key]; else process.env[key] = old; });
  }
  const job = { actorId: 30, actorPilot: 11, actorDiscord: '990000000000000004',
    pilotId: 24, pilotNumber: 214, pilotDiscord: '990000000000000005', program: 'fw',
    qualification: 'mr', date: new Date().toISOString().slice(0, 10), prior: null, version: '2026-01-01 00:00:00.123456',
    expires: Math.floor(Date.now() / 1000) + 180, digest: 'd'.repeat(64), requestId: 'oc123456789012345678' };
  const state = { roles: new Set([instructor]), requests: [], writes: [], job };
  const guild = { id: guildId, members: { fetch: async input => {
    assert.deepEqual(input, { user: job.actorDiscord, force: true });
    return { id: job.actorDiscord, guild: { id: guildId }, roles: { cache: state.roles } };
  } } };
  const client = { guilds: { fetch: async () => guild } };
  const secret = 'a'.repeat(64);
  const bridge = createManagedBridge({ origin: 'https://crew.fixture.invalid', secret, guild: guildId,
    fetchImpl: async (url, { body, redirect, headers }) => {
      assert.equal(url.pathname, '/api/oc/v1/service/training/award');
      assert.equal(redirect, 'error');
      const signed = ['POST', url.pathname, headers['X-OC-Training-Timestamp'], headers['X-OC-Training-Nonce'], body];
      assert.equal(createHmac('sha256', secret).update(signed.join('\n')).digest('hex'), headers['X-OC-Training-Signature']);
      const request = JSON.parse(body);
      state.requests.push(request);
      if (request.action === 'poll') return { ok: true, json: async () => ({ job: { ...job } }) };
      if (state.outage) throw new Error('private response');
      return { ok: true, json: async () => ({ job: { ...job, ...state.changed } }) };
    } });
  // Exercise the real writer through its SQL adapter. trainingMysql.test.js tests actual locks and replay.
  const db = {
    getConnection: async () => db, release() {}, beginTransaction() {}, commit() { state.committed = true; },
    async rollback() { state.rolledBack = true; },
    query: async sql => {
      if (sql.includes('VERSION()')) return [[{ version: '8.4.4', strict_mode: 1, fk_checks: 1 }]];
      if (sql.includes('TABLE_CONSTRAINTS')) return [[{ ENFORCED: 'YES' }]];
      if (sql.startsWith('SHOW CREATE')) return [[{ 'Create Table':
        'CONSTRAINT fk_training_enrollment_completion_guard FOREIGN KEY (completion_guard) REFERENCES vuscg_training_integrity_guard (allowed)' }]];
      assert.match(sql, /^SET TRANSACTION/);
    },
    execute: async (sql, values) => {
      if (/^(INSERT|UPDATE)/.test(sql)) { state.writes.push([sql, values]); return [{ affectedRows: 1 }]; }
      if (sql.includes('SELECT pilot_id, rank_id')) {
        assert.equal(values[0], '24');
        return [[{ pilot_id: 214, rank_id: 1 }]];
      }
      if (sql.includes("qualification_id='mr'")) {
        if (values[1] !== 'rw' || !state.track) return [[]];
        if (sql.includes('qualification_events')) return [[{ event_id: 'track', public_pilot_id: 214,
          action: state.track, effective: 1, candidate_id: null }]];
        return [[{ last_event_id: 'track', active: 1 }]];
      }
      if (sql.includes('FROM users')) {
        const id = Number(values[0]) === 11 ? 30 : 24;
        return [[{ id: String(id), pilot_id: Number(values[0]), deleted_at: null }]];
      }
      if (sql.includes('FROM discord_links')) {
        const discord = Number(values[0]) === 11 ? '990000000000000004' : '990000000000000005';
        return [[{ pilot_id: Number(values[0]), discord_id: discord }]];
      }
      if (sql.includes('FROM vuscg_training_qualifications')) {
        const scope = state.scope ?? (job.qualification === 'mr' ? 'program' : 'organization');
        return [[{ enabled: 1, scope, name: 'Qualification' }]];
      }
      if (sql.includes('FROM vuscg_training_programs')) return [[{ program_id: job.program }]];
      if (sql.includes('FROM vuscg_training_qualification_status')) return [[{ active: 0, last_event_id: null }]];
      if (sql.includes('FROM vuscg_training_enrollments')) {
        if (sql.startsWith('SELECT active, completion_qualification_event_id')) return [[]];
        assert.match(sql, /FOR UPDATE/);
        assert.equal(values[1], job.program);
        return [[{ active: 1, completion_qualification_event_id: null, version: job.version }]];
      }
      assert.match(sql, /FROM vuscg_training_(qualification|enrollment)_events/);
      return [[]];
    },
  };
  return Object.assign(state, { run: () => runManagedAward(client, db, guildId, bridge) });
}

test('managed graduation is independently off and never polls with any required gate off', async t => {
  const { run, requests } = fixture(t);
  for (const key of Object.keys(settings).filter(name => name.startsWith('OC_'))) {
    delete process.env[key];
    assert.equal(startManagedAwards(null, null, guildId), undefined);
    assert.equal(await run(), undefined);
    process.env[key] = 'true';
  }
  assert.deepEqual(requests, []);
});

test('rejects stale, unscoped, self-directed and unrelated awards without writing', async t => {
  const state = fixture(t);
  for (const [key, value] of Object.entries({ program: 'stage-zero', qualification: 'ip', actorId: 24,
    actorPilot: 214, actorDiscord: state.job.pilotDiscord, requestId: '990000000000000006',
    expires: Math.floor(Date.now() / 1000) - 1, digest: 'bad', date: '2020-01-01', action: 'revoke' })) {
    const old = state.job[key];
    state.job[key] = value;
    await assert.rejects(state.run(), /no longer verifiable/);
    if (old === undefined) delete state.job[key]; else state.job[key] = old;
  }
  state.roles.clear();
  await assert.rejects(state.run(), /no longer verifiable/);
  assert.deepEqual(state.writes, []);
});

test('a changed witness or bridge outage rolls back before any grant even for Command Staff', async t => {
  const state = fixture(t);
  state.roles = new Set([command]);
  state.changed = { program: 'rw' };
  await assert.rejects(state.run(), /no longer verifiable/);
  assert.equal(state.rolledBack, true);
  state.outage = true;
  await assert.rejects(state.run(), /Crew Center could not confirm/);
  assert.equal(state.committed, undefined);
  assert.ok(state.writes.every(([sql]) => sql.startsWith('INSERT INTO vuscg_training_qualification_status')));
});

test('stale authority, pilot relink and a prior changed qualification cannot be silently replaced', async t => {
  const state = fixture(t);
  state.job.actorDiscord = '990000000000000006';
  await assert.rejects(state.run(), /linked pilot account changed/);
  state.job.actorDiscord = '990000000000000004';
  state.job.pilotDiscord = '990000000000000007';
  await assert.rejects(state.run(), /no longer verifiable/);
  state.job.pilotDiscord = '990000000000000005';
  state.job.prior = '10000000-0000-4000-8000-000000000104';
  await assert.rejects(state.run(), /qualification changed/);
  assert.equal(state.committed, undefined);
  assert.ok(state.requests.every(request => request.action === 'poll'));
});

test('fresh signed poll and exact in-transaction check record one scoped graduation with separate delivery', async t => {
  const state = fixture(t);
  const { requestId, digest } = state.job;
  const receipt = await state.run();
  assert.equal(receipt.created, true);
  assert.equal(state.committed, true);
  assert.deepEqual(state.requests, [{ guildId, action: 'poll' }, { guildId, action: 'verify', requestId, digest }]);
  const writes = table => state.writes.filter(([sql]) => sql.startsWith('INSERT INTO vuscg_training_' + table)).map(([, args]) => args);
  assert.deepEqual(writes('qualification_events'), [[receipt.id, '24', 214, 'mr', 'fw', 'grant', state.job.date,
    '30', '11', state.job.actorDiscord, 'instructor_pilot', '', requestId, null, state.job.pilotDiscord]]);
  assert.equal(writes('enrollment_events').length, 1);
  assert.deepEqual(writes('qualification_sync'), ['award', 'type_rating', 'graduation'].map(target => [receipt.id, target]));
});

test('specialty decisions use only the matching native qualification, enrollment and delivery targets', async t => {
  for (const program of ['dlq', 'hitron', 'blackjack', 'mq9', 'vip']) {
    await t.test(program, async subtest => {
      const state = fixture(subtest);
      Object.assign(state.job, { program, qualification: program });
      state.track = 'grant';
      const receipt = await state.run();
      assert.equal(receipt.created, true);
      const writes = table => state.writes.filter(([sql]) => sql.startsWith('INSERT INTO vuscg_training_' + table)).map(([, args]) => args);
      assert.deepEqual(writes('qualification_events'), [[receipt.id, '24', 214, program, '', 'grant', state.job.date,
        '30', '11', state.job.actorDiscord, 'instructor_pilot', '', state.job.requestId, null, null]]);
      assert.equal(writes('enrollment_events').length, 1);
      assert.deepEqual(writes('enrollment_events')[0].slice(1, 4), ['24', program, receipt.id]);
      const targets = program === 'vip' ? [] : ['blackjack', 'mq9'].includes(program) ? ['award', 'type_rating'] : ['award'];
      assert.deepEqual(writes('qualification_sync'), targets.map(target => [receipt.id, target]));
      assert.equal(state.requests.at(-1).action, 'verify');
    });
  }
});

test('the existing separate VIP outbox option enables only the native award target', async t => {
  const state = fixture(t);
  process.env.VUSCG_VIP_AWARD_OUTBOX_ENABLED = 'true';
  Object.assign(state.job, { program: 'vip', qualification: 'vip' });
  state.track = 'grant';
  state.roles = new Set([command]);
  const receipt = await state.run();
  const queued = state.writes.filter(([sql]) => sql.startsWith('INSERT INTO vuscg_training_qualification_sync'));
  assert.deepEqual(queued.map(([, values]) => values), [[receipt.id, 'award']]);
});

test('missing or revoked MR, wrong pilot link, wrong scope and a mismatched specialty cannot issue', async t => {
  const state = fixture(t);
  Object.assign(state.job, { program: 'dlq', qualification: 'vip' });
  await assert.rejects(state.run(), /no longer verifiable/);
  state.job.qualification = 'dlq';
  await assert.rejects(state.run(), /Mission Ready/);
  state.track = 'revoke';
  await assert.rejects(state.run(), /Mission Ready/);
  state.track = 'grant';
  state.scope = 'program';
  await assert.rejects(state.run(), /valid program identifier/);
  state.scope = 'unverified';
  await assert.rejects(state.run(), /qualification scope changed/);
  state.scope = 'organization';
  state.job.pilotDiscord = '990000000000000011';
  await assert.rejects(state.run(), /linked pilot account changed/);
  assert.equal(state.committed, undefined);
  assert.ok(state.writes.every(([sql]) => sql.startsWith('INSERT INTO vuscg_training_qualification_status')));
});

test('a managed receipt cannot be passed through a Discord grant or omit the managed policy', async () => {
  const actor = { id: '30', role: 'instructor_pilot' };
  const change = { pilot: { id: '24' }, action: 'grant', qualification: 'mr', program: 'rw' };
  const review = { requestId: 'oc123456789012345678', authorizeActor: async () => actor };
  await assert.rejects(commitChange(null, change, actor, review), /Invalid Discord identity/);
  await assert.rejects(commitChange(null, change, actor, { ...review, managedAward: true }), /not a reviewed/);
});
