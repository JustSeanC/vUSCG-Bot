const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createProgramReviews } = require('../utils/training/reviewRoles');
const { instructorPrograms } = require('../utils/training/programPolicy');

const snow = i => String(100000000000000000n + BigInt(i));
const [guildId, bot, ip, command, other, student, first, second, former] = Array.from({ length: 9 }, (_, i) => snow(i));
const ids = new Map(instructorPrograms.map((p, i) => [p, snow(i + 20)]));
const rw = ids.get('rw'), fw = ids.get('fw'), vip = ids.get('vip');

function scenario(t) {
  const env = {
    OC_TRAINING_MANAGED_BRIDGE_ENABLED: 'true', OC_TRAINING_REVIEW_ROLES_ENABLED: 'true',
    GUILD_ID: guildId, INSTRUCTOR_PILOT_ROLE_ID: ip, COMMAND_STAFF_ROLE_ID: command,
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const data = {
    roster: new Map([[first, ['rw']], [second, ['fw']], [former, []]]),
    rows: new Map([[first, [ip, other, rw]], [second, [ip, fw]], [former, [other]], [student, []], [bot, []]]),
    calls: [], members: [], edits: [], setup: 0, verifications: 0, inventories: 0, visible: true,
  };
  const client = { user: { id: bot, bot: true }, guilds: { fetch: async id => { assert.equal(id, guildId); return guild; } } };
  const room = { id: snow(40), guildId };
  const guild = {
    id: guildId, client,
    roles: { async fetch(id) { assert.equal(id, ip); return { id, managed: false, guild }; } },
    members: { async fetch({ user: id, force, cache }) {
      assert.ok(force && !cache);
      const roles = data.rows.get(id);
      const write = (what, key) => {
        assert.equal(typeof key, 'string');
        data.edits.push([what, id, key]);
        data.rows.set(id, what === 'add' ? [...roles, key] : roles.filter(value => value !== key));
        if (data.lost) throw new Error('Uncertain result');
      };
      const keys = [guildId, ...roles];
      if (data.changed) keys.push(command);
      return { guild, id, user: { id, bot: id === bot }, roles: {
        cache: new Map(keys.map(key => [key, {}])),
        add: key => write('add', key), remove: key => write('remove', key),
      } };
    } },
  };
  const services = {
    async bridge(key, body) {
      assert.equal(key, 'reviewRoles');
      assert.equal(body.guildId, guildId);
      data.calls.push(body.instructorIds);
      const rows = body.instructorIds.map(id => ({ id, programs: data.roster.get(id) }));
      return { members: data.changeRoster?.(rows, data.calls.length) ?? rows };
    },
    async readMembers(source) {
      assert.equal(source, guild);
      data.inventories++;
      data.onRead?.(data.inventories);
      return new Map([...data.rows].map(([id, roles]) => [id, { bot: id === bot, roles: [...roles].sort() }]));
    },
    async ensureReviewRoles(source) {
      assert.equal(source, guild);
      data.setup++;
      return new Map(ids);
    },
    async verifiedReviewRoles(source) {
      assert.equal(source, guild);
      data.verifications++;
      return data.verify?.(data.verifications) ?? new Map(ids);
    },
    async audienceCanRead(target, members, trainee) {
      assert.equal(target, room);
      data.members.push(members.map(member => member.id));
      return data.visible && !members.some(member => member.id === trainee) && !data.lostAccess?.(data.members.length);
    },
  };
  data.create = () => createProgramReviews({ client, guildId }, services);
  data.controller = data.create();
  data.proof = (program = 'rw', trainee = student) => data.controller.roleFor(guild, room, program, trainee);
  data.ping = async (...args) => {
    const proof = await data.proof(...args);
    return proof && await proof.canReadIn(room) ? proof.role : null;
  };
  data.room = room;
  return data;
}

test('a mention cannot cross rooms or survive an intervening role sync', async t => {
  const s = scenario(t);
  const proof = await s.proof();
  assert.equal(await proof.canReadIn(s.room), true);
  assert.equal(await proof.canReadIn({ ...s.room, id: snow(41) }), false);
  assert.equal(await proof.canReadIn({ ...s.room, guildId: snow(42) }), false);
  assert.equal(await s.controller.sync(), true);
  assert.equal(await proof.canReadIn(s.room), false);
  s.lostAccess = count => count === s.denyAt;
  const next = await s.proof();
  s.denyAt = s.members.length + 1;
  assert.equal(await next.canReadIn(s.room), false);
});

for (const [label, mutate] of [
  ['removed IP', s => s.rows.set(first, [other, rw])],
  ['extra role holder', s => s.rows.get(former).push(rw)],
  ['teaching scope withdrawn', s => s.roster.set(first, [])],
]) {
  test('final audience must still match after native refresh with ' + label, async t => {
    const s = scenario(t);
    const proof = await s.proof();
    assert.equal(proof.role, rw);
    mutate(s);
    assert.equal(await proof.canReadIn(s.room), false);
    assert.deepEqual(s.edits, []);
  });
}

test('a single mention follows the exact IP audience, without provisioning or writes during delivery', async t => {
  const s = scenario(t);
  assert.equal(await s.ping(), rw);
  assert.equal(await s.ping('fw'), fw);
  assert.deepEqual(s.members, [[first], [first], [second], [second]]);
  assert.deepEqual(s.calls, [[first, second], [first, second], [first, second], [first, second]]);
  assert.equal(await s.ping('vip'), null);
  assert.equal(await s.ping('rw', first), null);
  s.visible = false;
  assert.equal(await s.ping(), null);
  assert.equal(s.setup, 0);
  assert.deepEqual(s.edits, []);
});

test('revoke first, then add independent specialties with single-role writes, preserve unrelated roles, rerun empty', async t => {
  const s = scenario(t);
  s.rows.get(former).push(rw);
  s.roster.set(first, ['fw', 'rw', 'vip']);
  s.roster.set(second, []);
  assert.equal(await s.ping(), null);
  assert.equal(await s.controller.sync(), true);
  assert.deepEqual(s.edits, [['remove', second, fw], ['remove', former, rw], ['add', first, fw], ['add', first, vip]]);
  assert.deepEqual(s.rows.get(first), [ip, other, rw, fw, vip]);
  assert.deepEqual(s.rows.get(former), [other]);
  assert.deepEqual(s.rows.get(second), [ip]);
  assert.equal(await s.ping('vip'), vip);
  assert.equal(await s.create().sync(), true);
  assert.equal(s.edits.length, 4);
});

test('one verified change survives a lost acknowledgement and restart without repeating the mutation', async t => {
  const s = scenario(t);
  s.rows.set(first, [ip, other]);
  s.lost = true;
  assert.equal(await s.controller.sync(), false);
  s.lost = false;
  assert.equal(await s.create().sync(), true);
  assert.deepEqual(s.edits, [['add', first, rw]]);
});

test('a private thread departure during final verification suppresses the mention', async t => {
  const s = scenario(t);
  s.lostAccess = pass => pass > 1;
  assert.equal(await s.ping(), null);
  assert.equal(s.members.length, 2);
});

test('unlinked holder stays unchanged, blocks its own mention, no broad fallback', async t => {
  const s = scenario(t);
  s.roster.set(first, null);
  assert.equal(await s.ping(), null);
  assert.equal(await s.ping('fw'), fw);
  assert.equal(await s.controller.sync(), false);
  assert.deepEqual(s.edits, []);
});

for (const [cause, change] of [
  ['older backend', () => { throw new Error('Unavailable'); }],
  ['only unresolved identities', rows => rows.map(r => ({ ...r, programs: null }))],
  ['reordered rows', rows => rows.reverse()],
  ['missing member', rows => rows.slice(1)],
  ['duplicate', rows => [...rows, rows[0]]],
  ['unknown program', rows => rows.map(row => ({ ...row, programs: ['stage-zero'] }))],
  ['duplicate assignments', rows => rows.map(row => ({ ...row, programs: ['rw', 'rw'] }))],
  ['invalid type', rows => rows.map(row => ({ ...row, programs: 'rw' }))],
]) {
  test(cause + ' cannot authorize creation, changes or pings', async t => {
    const s = scenario(t);
    s.changeRoster = change;
    assert.equal(await s.controller.sync(), false);
    assert.equal(s.setup, 0);
    assert.equal(await s.ping(), null);
    assert.deepEqual(s.edits, []);
  });
}

test('stage zero and unknown programs, absent identity, missing bridge and disabled switch are quiet', async t => {
  const s = scenario(t);
  assert.equal(await s.ping('stage-zero'), null);
  assert.equal(await s.ping('unknown'), null);
  assert.equal(await s.ping('rw', ''), null);
  process.env.OC_TRAINING_MANAGED_BRIDGE_ENABLED = 'false';
  assert.equal(await s.controller.sync(), false);
  assert.equal(await s.ping(), null);
  process.env.OC_TRAINING_MANAGED_BRIDGE_ENABLED = 'true';
  delete process.env.OC_TRAINING_REVIEW_ROLES_ENABLED;
  assert.equal(await s.controller.sync(), false);
  assert.equal(await s.ping(), null);
  assert.equal(s.inventories + s.verifications + s.setup, 0);
});

test('roles are never used as a user directory and an incompatible audience cannot receive a mention', async t => {
  const s = scenario(t);
  s.rows.get(bot).push(rw);
  assert.equal(await s.ping(), null);
  s.rows.set(bot, []);
  s.changed = true;
  assert.equal(await s.ping(), null);
  s.changed = false;
  s.rows.get(first).splice(-1);
  assert.equal(await s.ping(), null);
  s.rows.get(first).push(rw);
  for (const collision of [ip, command, guildId, bot, fw]) {
    s.verify = () => new Map(ids).set('rw', collision);
    assert.equal(await s.ping(), null);
  }
});

test('concurrent tick shares work and does not delay or ping a new report mid-pass', async t => {
  const s = scenario(t);
  const a = s.controller.sync(), b = s.controller.sync();
  assert.equal(await s.ping(), null);
  assert.equal(await a, true);
  assert.equal(await b, true);
  assert.equal(s.setup, 1);
  assert.equal(await s.ping(), rw);
});

test('discovery is bounded and no more than sixteen single-role mutations occur per pass', async t => {
  const s = scenario(t);
  for (let i = 0; i < 63; i++) {
    s.rows.set(snow(200 + i), [ip]);
    s.roster.set(snow(200 + i), ['rw']);
  }
  assert.equal(await s.controller.sync(), false);
  assert.equal(s.setup, 0);
  s.rows.delete(snow(262));
  assert.equal(await s.controller.sync(), false);
  assert.equal(s.edits.length, 16);
  assert.equal(await s.ping(), null);
  assert.equal(await s.ping('fw'), fw);
});

test('changes between checks suppress stale assignment edits, role substitutions and hidden extra holders', async t => {
  const s = scenario(t);
  s.rows.set(first, [ip, other]);
  s.changeRoster = (rows, n) => n === 3 ? [{ id: first, programs: [] }] : rows;
  assert.equal(await s.controller.sync(), false);
  assert.deepEqual(s.edits, []);
  s.changeRoster = null;
  s.verify = () => new Map(ids).set('rw', snow(44));
  assert.equal(await s.controller.sync(), false);
  assert.deepEqual(s.edits, []);
  s.verify = null;
  s.rows.get(first).push(rw);
  s.inventories = 0;
  s.onRead = n => { if (n === 2) s.rows.get(former).push(rw); };
  assert.equal(await s.ping(), null);
  s.onRead = null;
  s.rows.set(former, [other]);
  s.calls.length = 0;
  s.changeRoster = (rows, n) => n === 2 ? rows.map(row => ({ ...row, programs: [] })) : rows;
  assert.equal(await s.ping(), null);
});

test('an unresolved instructor cannot block revocation for a verified former holder', async t => {
  const s = scenario(t);
  s.roster.set(first, null);
  s.rows.set(second, [other, fw]);
  s.roster.set(second, []);
  assert.equal(await s.controller.sync(), false);
  assert.equal(s.setup, 0);
  assert.deepEqual(s.edits, [['remove', second, fw]]);
  assert.deepEqual(s.rows.get(first), [ip, other, rw]);
  assert.deepEqual(s.rows.get(second), [other]);
  assert.equal(await s.ping(), null);
  assert.equal(await s.create().sync(), false);
  assert.equal(s.edits.length, 1);
});

test('former IP loses the notification role even when the Crew Center change has not caught up', async t => {
  const s = scenario(t);
  s.rows.set(second, [fw]);
  s.rows.set(first, [rw, other]);
  assert.equal(await s.controller.sync(), true);
  assert.equal(s.setup, 0);
  assert.deepEqual(s.edits, [['remove', first, rw], ['remove', second, fw]]);
});
