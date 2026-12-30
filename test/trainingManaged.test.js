const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { createManagedBridge, enrollmentRoute, requireEntryReview, changeEnrollment, confirmChallenge, findManagedPilot } = require('../utils/training/managed');

const guildId = '991000000000000001';
const actorId = '991000000000000002';
const instructorRole = '991000000000000003';
const chiefRole = '991000000000000004';
const interactionId = '991000000000000005';
const enrollmentVersion = '2026-01-12 15:31:00.158174';
const eventId = '10000000-0000-4000-8000-000000000104';

function interaction(t) {
  const oldGuild = process.env.GUILD_ID;
  process.env.GUILD_ID = guildId;
  t.after(() => {
    if (oldGuild === undefined) delete process.env.GUILD_ID;
    else process.env.GUILD_ID = oldGuild;
  });
  let calls = 0;
  let roles = [guildId, instructorRole, chiefRole];
  const value = { inGuild: () => true, id: interactionId, guildId, user: { id: actorId },
    guild: { members: { fetch: async input => {
      assert.deepEqual(input, { user: actorId, force: true });
      calls++;
      return { id: actorId, guild: { id: guildId }, roles: { cache: new Map(roles.map(id => [id, id])) } };
    } } } };
  return { value, calls: () => calls, setRoles: next => { roles = next; } };
}

test('training bridge signs an exact command path, body, timestamp and nonce for its one guild', async t => {
  const { value, calls, setRoles } = interaction(t);
  const secret = 'a'.repeat(64);
  const seen = [];
  const bridge = createManagedBridge({ origin: 'https://crew.fixture.invalid', secret, guild: guildId, fetchImpl: async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    assert.match(opts.headers['X-OC-Training-Nonce'], /^[a-f0-9]{32}$/);
    assert.equal(createHmac('sha256', secret).update(['POST', url.pathname, opts.headers['X-OC-Training-Timestamp'],
      opts.headers['X-OC-Training-Nonce'], opts.body].join('\n')).digest('hex'), opts.headers['X-OC-Training-Signature']);
    const data = JSON.parse(opts.body);
    seen.push({ path: url.pathname, data, nonce: opts.headers['X-OC-Training-Nonce'] });
    return { ok: true, json: async () => url.pathname.endsWith('program') ? { managed: data.program === 'rw' }
      : { managed: true, status: 'applied', enrollmentVersion, eventId } };
  } });

  assert.equal(await enrollmentRoute(value, 'fw', bridge), 'legacy');
  assert.equal(await enrollmentRoute(value, 'rw', bridge), 'managed');
  setRoles([guildId, chiefRole]);
  const result = await changeEnrollment(value, { action: 'resume', pilot: { id: '301', pilot_id: '934' }, program: 'rw',
    expected: enrollmentVersion, note: 'Synthetic private note', repeat: true }, bridge);
  assert.equal(result.eventId, eventId);
  assert.equal(calls(), 3);
  assert.notEqual(seen[0].nonce, seen[1].nonce);
  assert.deepEqual(seen[0].data.roleIds, [instructorRole, chiefRole]);
  assert.equal(seen[2].path, '/api/oc/v1/service/training/enrollment');
  assert.deepEqual(seen[2].data, { action: 'resume', pilotId: '301', program: 'rw', expected: enrollmentVersion,
    operationId: interactionId, interactionId, guildId, discordUserId: actorId, roleIds: [chiefRole],
    publicPilotId: 934, note: 'Synthetic private note', repeat: true });
  assert.equal(createManagedBridge({ origin: 'http://crew.fixture.invalid', secret, guild: guildId }), null);
  await assert.rejects(() => bridge('program', { guildId: actorId }), /authorize/);
});

test('only a specific, matching instructor refusal can explain a rating restriction', async () => {
  const bridge = (type, status = 403, code = 'TRAINING_COMMAND_DENIED') => createManagedBridge({
    origin: 'https://crew.fixture.invalid', secret: 'a'.repeat(64), guild: guildId,
    fetchImpl: async () => ({ ok: false, status, json: async () => ({ code, type, detail: 'private text @everyone' }) }),
  });
  const prefix = 'urn:vuscg:problem:training-instructor-scope:';
  const data = { guildId, program: 'fw' };
  for (const [action, phrase] of Object.entries({
    evaluate: 'evaluate Fixed Wing', review: 'review Fixed Wing', teach: 'teach Fixed Wing',
    qualify: 'approve a Fixed Wing qualification', assign: 'assign Fixed Wing lessons', enroll: 'enroll pilots in Fixed Wing',
  })) {
    await assert.rejects(() => bridge(prefix + action + ':fw')('challenge', { guildId }),
      error => error.message === 'You’re not authorized to ' + phrase + '. Ask a Fixed Wing instructor or Command for help.');
  }
  for (const args of [['evaluate:rw'], ['evaluate:stage-zero'], ['evaluate:fw '], ['evaluate:fw:other'],
    ['evaluate:fw\n'], ['evaluate:FW'], ['evaluate:fw', 401], ['evaluate:fw', 403, 'OTHER'],
    ['evaluate:fw', 500], ['__proto__:fw'], ['constructor:fw'], ['review:__proto__'], ['evaluate:@everyone']]) {
    await assert.rejects(() => bridge(prefix + args[0], ...args.slice(1))('enrollment', data),
      error => !/Fixed Wing|Rotary Wing|private|@everyone|Stage Zero|__proto__/.test(error.message));
  }
  await assert.rejects(() => bridge(prefix + 'evaluate:fw')('request', data), /authorize|available/);
  await assert.rejects(() => bridge(prefix + 'evaluate:fw')('progress', data), /did not authorize/);
});

test('teaching scope uses a fresh signed actor-only program request, separate from enrollment routing', async t => {
  const { value } = interaction(t);
  const secret = 'c'.repeat(64);
  let calls = 0;
  const bridge = createManagedBridge({ origin: 'https://crew.fixture.invalid', guild: guildId, secret,
    fetchImpl: async (url, opts) => {
      calls++;
      assert.equal(url.pathname, '/api/oc/v1/service/training/program');
      assert.deepEqual(JSON.parse(opts.body), { guildId, discordUserId: actorId, roleIds: [instructorRole, chiefRole], projection: 'teaching' });
      assert.equal(opts.redirect, 'error');
      assert.equal(opts.headers['X-OC-Training-Signature'], createHmac('sha256', secret)
        .update(['POST', url.pathname, opts.headers['X-OC-Training-Timestamp'], opts.headers['X-OC-Training-Nonce'], opts.body].join('\n'))
        .digest('hex'));
      return { ok: true, json: async () => ({ teaching: ['dlq', 'rw'] }) };
    } });
  const proof = await require('../utils/training/managed').freshRoleProof(value);
  assert.deepEqual(await bridge('teaching', proof), { teaching: ['dlq', 'rw'] });
  assert.equal(calls, 1);
});

test('reviewRoles signs only an ordered instructor list on the read-only program route', async () => {
  const secret = 'd'.repeat(64);
  const nonces = new Set();
  const bridge = createManagedBridge({ origin: 'https://crew.fixture.invalid', guild: guildId, secret,
    fetchImpl: async (url, opts) => {
      const path = '/api/oc/v1/service/training/program';
      assert.equal(url.pathname, path);
      assert.equal(opts.method, 'POST');
      assert.equal(opts.redirect, 'error');
      const nonce = opts.headers['X-OC-Training-Nonce'];
      nonces.add(nonce);
      assert.equal(opts.headers['X-OC-Training-Signature'], createHmac('sha256', secret)
        .update(['POST', path, opts.headers['X-OC-Training-Timestamp'], nonce, opts.body].join('\n')).digest('hex'));
      const data = JSON.parse(opts.body);
      assert.deepEqual(data, { guildId, instructorIds, projection: 'reviewRoles' });
      return { ok: true, json: async () => ({ members: data.instructorIds.map((id, i) => ({
        id, programs: i === 0 ? ['dlq', 'rw'] : i === 1 ? null : [],
      })) }) };
    } });
  // Adjacent snowflakes would collapse into the same Number. Keep the exact string order.
  const instructorIds = Object.freeze(Array.from({ length: 64 }, (_, i) => String(10000000000000000064n - BigInt(i))));
  for (let i = 0; i < 2; i++) {
    const { members } = await bridge('reviewRoles', { guildId, instructorIds });
    assert.deepEqual(members.map(member => member.id), instructorIds);
    assert.deepEqual(members.slice(0, 3).map(member => member.programs), [['dlq', 'rw'], null, []]);
  }
  assert.equal(nonces.size, 2);
});

test('reviewRoles rejects ambiguous identities, extra fields and oversized batches before signing', async () => {
  let calls = 0;
  const bridge = createManagedBridge({ origin: 'https://crew.fixture.invalid', guild: guildId, secret: 'd'.repeat(64),
    fetchImpl: async () => { calls++; throw new Error('Unexpected request'); } });
  for (const instructorIds of [[], {}, null, [actorId, actorId], [guildId], [Number(actorId)], ['0' + actorId],
    [actorId + ' '], [actorId.slice(2)], Array(1), Array.from({ length: 65 }, (_, i) => String(100000000000000001n + BigInt(i)))]) {
    await assert.rejects(() => bridge('reviewRoles', { guildId, instructorIds }), /authorize/);
  }
  for (const extra of [{ guildId: chiefRole }, { action: 'confirm' }, { projection: 'teaching' }, { interactionId }]) {
    await assert.rejects(() => bridge('reviewRoles', { guildId, instructorIds: [actorId], ...extra }), /authorize/);
  }
  assert.equal(calls, 0);
});

test('an unavailable review roster neither retries nor falls through to a training action', async () => {
  const paths = [];
  const bridge = createManagedBridge({ origin: 'https://crew.fixture.invalid', guild: guildId, secret: 'd'.repeat(64),
    fetchImpl: async url => { paths.push(url.pathname); throw new Error('private transport detail'); } });
  await assert.rejects(() => bridge('reviewRoles', { guildId, instructorIds: [actorId] }),
    error => /could not confirm/.test(error.message) && !/private transport/.test(error.message));
  assert.deepEqual(paths, ['/api/oc/v1/service/training/program']);
});

test('the signed bridge explains a verified VIP prerequisite denial and keeps other denials generic', async () => {
  const prerequisite = 'urn:vuscg:problem:training-prerequisite';
  const bridge = problem => createManagedBridge({
    origin: 'https://crew.fixture.invalid', secret: 'a'.repeat(64), guild: guildId,
    fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({ ...problem, title: 'Synthetic private detail' }) }),
  });
  await assert.rejects(() => bridge({ code: 'TRAINING_COMMAND_DENIED', type: prerequisite })('enrollment', { guildId }),
    error => /Rotary Wing or Fixed Wing Mission Ready/.test(error.message) && !error.message.includes('Synthetic'));
  await assert.rejects(() => bridge({ code: 'TRAINING_COMMAND_DENIED', type: 'about:blank' })('challenge', { guildId }), /authorize/);
  await assert.rejects(() => bridge({ code: 'OTHER', type: prerequisite })('enrollment', { guildId }), /authorize/);
});

test('a lost managed write or an invalid response cannot fall through to a native legacy action', async t => {
  const { value } = interaction(t);
  let requests = 0;
  const bridge = createManagedBridge({ origin: 'https://crew.fixture.invalid', secret: 'a'.repeat(64), guild: guildId,
    fetchImpl: async () => { requests++; throw new Error('response was lost'); } });
  const input = { action: 'enroll', pilot: { id: '301' }, program: 'rw', expected: null };
  await assert.rejects(() => changeEnrollment(value, input, bridge), /check the current enrollment/i);
  assert.equal(requests, 1);
  await assert.rejects(() => changeEnrollment(value, input, async () => ({ managed: false })), /could not confirm/);
  await assert.rejects(() => changeEnrollment(value, input, async () => ({
    managed: true, status: 'applied', success: false, enrollmentVersion, eventId,
  })), /could not confirm/);
  await assert.rejects(() => enrollmentRoute(value, 'rw', async () => ({})), /could not confirm/);
});

test('private confirmation takes a fresh member snapshot and agrees only with an exact live code', async t => {
  const { value, calls } = interaction(t);
  const bridge = async (operation, data) => {
    assert.equal(operation, 'challenge');
    assert.deepEqual(data, { code: 'aabbccddeeff', interactionId, guildId, discordUserId: actorId,
      roleIds: [instructorRole, chiefRole] });
    return { status: 'confirmed' };
  };
  await assert.rejects(() => confirmChallenge(value, 'not-an-allowed-code', bridge), /12-character/);
  assert.equal(calls(), 0);
  assert.deepEqual(await confirmChallenge(value, 'AABBCCDDEEFF', bridge), { status: 'confirmed' });
  assert.equal(calls(), 1);
  await assert.rejects(() => confirmChallenge({ ...value, guildId: actorId }, 'aabbccddeeff', bridge), /authorize/);
});

test('managed pilot preview denies ambiguous current native identity', async () => {
  const p = { id: '301', pilot_id: '934', name: 'Synthetic pilot' };
  const db = { execute: async (sql, values) => {
    assert.match(sql, /deleted_at IS NULL LIMIT 2/);
    assert.deepEqual(values, ['934']);
    return [[p]];
  } };
  assert.equal(await findManagedPilot(db, 934), p);
  await assert.rejects(() => findManagedPilot({ execute: async () => [[p, { ...p, id: '302' }]] }, 934), /one current/);
});


async function resumeCommand(t, lostReply) {
  const { value } = interaction(t);
  if (lostReply) value.user.id = '991000000000000006';
  const managed = require('../utils/training/managed');
  const command = require('../commands/training');
  const { TrainingError } = require('../utils/training/validation');
  const replies = [];
  const commands = [];
  let receiptAttempts = 0;
  t.mock.method(managed, 'enabled', () => true);
  t.mock.method(managed, 'enrollmentRoute', async (_interaction, program) => program === 'rw' ? 'managed' : 'legacy');
  t.mock.method(managed, 'changeEnrollment', async (_interaction, input) => {
    commands.push(input);
    if (lostReply) return { managed: true, status: 'applied', enrollmentVersion, eventId: null };
    throw new TrainingError('Could not confirm the write. Check the current enrollment before retrying.');
  });
  const target = { id: '301', pilot_id: 934, name: 'Synthetic Trainee' };
  const ctx = {
    interaction: Object.assign(value, {
      deferReply: async function () { this.deferred = true; },
      editReply: async payload => {
        replies.push(payload);
        if (lostReply && commands.length && ++receiptAttempts === 1) throw new Error('Acknowledgement lost');
        return { awaitMessageComponent: async ({ filter }) => {
          const click = { isButton: () => true, guildId, user: value.user,
            customId: 'training:' + interactionId + ':confirm', deferUpdate: async () => {} };
          assert.equal(filter(click), true);
          return click;
        } };
      },
      options: { getSubcommand: () => 'enroll', getInteger: field => field === 'pilot_id' ? 934 : null,
        getBoolean: () => null, getString: field => field === 'track' ? 'rw' : null },
    }),
    db: {
      execute: async sql => {
        if (sql.includes('FROM users WHERE pilot_id')) return [[target]];
        if (sql.includes('FROM vuscg_training_programs')) return [[{ program_id: 'rw', name: 'Rotary Wing' }]];
        if (sql.includes('FROM vuscg_training_enrollments')) return [[{ active: 0, version: enrollmentVersion }]];
        if (sql.includes('FROM discord_links')) return [[]];
        assert.fail('Unexpected database work: ' + sql);
      },
    },
    roles: {},
    hasRole: () => false,
  };
  await command.execute(ctx);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].action, 'resume');
  assert.equal(commands[0].expected, enrollmentVersion);
  assert.equal(commands[0].pilot, target);
  return replies;
}

test('the existing enrollment command resumes through the managed adapter and never calls a native writer after failure', async t => {
  const replies = await resumeCommand(t, false);
  assert.match(replies.at(-1).content, /check the current enrollment/i);
});

test('resuming a paused enrollment retries the private receipt with a clear outcome, never the change', async t => {
  const replies = await resumeCommand(t, true);
  assert.match(replies.at(-1).content, /^Training resumed\./);
  assert.deepEqual(replies.at(-1), replies.at(-2));
  assert.deepEqual(replies.at(-1).components, []);
});

test('only an authorized multi-track probe redirects new and reopened runs to a private review', async t => {
  const { value } = interaction(t);
  const route = response => enrollmentRoute(value, 'fw', async () => response);
  const review = await route({ managed: true, requiresTrackReview: true });
  assert.equal(review, 'review');
  assert.throws(() => requireEntryReview(review, 'enroll', null), /Mobile or Little Rock.*training confirm/);
  assert.throws(() => requireEntryReview(review, 'reopen', true), /Stage 3/);
  for (const action of ['pause', 'resume', 'enroll']) requireEntryReview(review, action, enrollmentVersion);
  assert.equal(await route({ managed: false }), 'legacy');
  assert.equal(await route({ managed: true, requiresTrackReview: false }), 'managed');
  assert.equal(await route({ managed: true }), 'managed');
  for (const invalid of [{ managed: false, requiresTrackReview: true }, { managed: true, requiresTrackReview: 1 }, null]) {
    await assert.rejects(() => route(invalid), /could not confirm/);
  }
  await assert.rejects(() => enrollmentRoute(value, 'rw', async () =>
    ({ managed: true, requiresTrackReview: true })), /could not confirm/);
});

test('managed training distinguishes choice, stale revision, expired code, access and uncertain responses', async () => {
  let calls = 0;
  for (const [operation, status, code, type, expected] of [
    ['enrollment', 422, 'INVALID', 'training-track-required', /crew.fixture.invalid.*Mobile or Little Rock.*training confirm/],
    ['challenge', 409, 'CONFLICT', 'training-track-changed', /curriculum changed.*Stage 3/],
    ['challenge', 409, 'EXPIRED', '', /expired or does not match/],
    ['challenge', 403, 'DENIED', 'training-track-required', /did not authorize/],
    ['challenge', 409, 'CONFLICT', '', /record changed/],
    ['enrollment', 422, 'INVALID', '', /could not use this selection/],
    ['enrollment', 503, 'INVALID', 'training-track-required', /could not confirm/],
  ]) {
    const bridge = createManagedBridge({ origin: 'https://crew.fixture.invalid', guild: guildId, secret: 'a'.repeat(64),
      fetchImpl: async () => {
        calls++;
        return { status, ok: false, json: async () => ({ code: 'TRAINING_COMMAND_' + code,
          type: 'urn:vuscg:problem:' + type, title: 'Private text @everyone' }) };
      } });
    await assert.rejects(() => bridge(operation, { guildId }), error =>
      expected.test(error.message) && !error.message.includes('Private text'));
  }
  assert.equal(calls, 7);
});

test('Fixed Wing slash commands hand off before confirmation, delivery or native writing', async t => {
  const { value } = interaction(t);
  const managed = require('../utils/training/managed');
  const command = require('../commands/training');
  t.mock.method(managed, 'enabled', () => true);
  t.mock.method(managed, 'enrollmentRoute', async () => 'review');
  const write = t.mock.method(managed, 'changeEnrollment', async () => assert.fail('no write'));
  for (const action of ['enroll', 'reopen']) {
    const replies = [];
    const ctx = {
      interaction: { ...value, user: { id: action === 'enroll' ? '991000000000000080' : '991000000000000081' },
        deferReply: async function (opts) { assert.ok(opts.flags); this.deferred = true; },
        editReply: async payload => replies.push(payload),
        options: { getSubcommand: () => action, getInteger: () => 934, getBoolean: () => null,
          getString: key => ({ track: 'fw', reason: 'Synthetic reason' })[key] ?? null } },
      db: { execute: async sql => {
        if (sql.includes('FROM users WHERE pilot_id')) return [[{ id: '301', pilot_id: 934, name: 'Synthetic Trainee' }]];
        if (sql.includes('FROM vuscg_training_programs')) return [[{ program_id: 'fw', name: 'Fixed Wing' }]];
        if (sql.includes('FROM vuscg_training_enrollments')) return [action === 'enroll' ? [] :
          [{ active: 0, version: enrollmentVersion, completion_qualification_event_id: eventId }]];
        assert.fail('Unexpected database work');
      } }, roles: {}, hasRole: () => false,
    };
    await command.execute(ctx);
    assert.equal(replies.length, 1);
    assert.match(replies[0].content, /Mobile or Little Rock.*training confirm/);
    assert.doesNotMatch(replies[0].content, /Synthetic|934|301/);
    assert.deepEqual(replies[0].components, []);
  }
  assert.equal(write.mock.callCount(), 0);
});
