const test = require('node:test');
const assert = require('node:assert/strict');
const { historyContext } = require('../utils/aviationTourAchievements');
const { previewHistory, dispatchHistory, reserveRetrospective,
  inspectAchievement, projectionState } = require('../utils/aviationTourHistory');
const { completionFromVisits } = require('../utils/cgas');
const { legacy, tours: [cgas, base] } = historyContext();
const visits = legacy.stations.map((station, i) => ({
  code: station.airportCodes[0], user_id: 7, first_visit: new Date(Date.UTC(2024, 3, i + 1)),
  first_pirep_id: 'synthetic-' + i,
}));

function receipt(tour) {
  const earned = completionFromVisits(tour, visits);
  return {
    id: 11, user_id: 7, pilot_id: '0007', state: 1, tour_version: tour.version,
    completed_at: earned.completedAt, final_station_id: earned.finalStation.id,
    final_station_name: earned.finalStation.name, final_pirep_id: earned.finalPirepId,
    announcement_status: 'none', announcement_attempts: 0, award_status: 'disabled', award_attempts: 0,
  };
}

test('the original roster and exact PIREP govern historical recognition', () => {
  const old = receipt(legacy);
  const row = { ...old, id: 25, legacy_completion_id: old.id };
  assert.ok(inspectAchievement(row, [old], visits, cgas, legacy));
  assert.equal(inspectAchievement(row, [], visits, cgas, legacy), null);
  assert.equal(inspectAchievement(row, [old], visits.slice(0, -1), cgas, legacy), null);
  // Changing membership status does not invalidate an earned historical achievement.
  assert.ok(inspectAchievement({ ...row, state: 2 }, [old], visits, cgas, legacy));
  assert.equal(inspectAchievement({ ...row, pilot_id: null }, [old], visits, cgas, legacy), null);
  assert.equal(inspectAchievement({ ...row, final_pirep_id: 'other' }, [old], visits, cgas, legacy), null);
  assert.equal(inspectAchievement({ ...row, completed_at: new Date() }, [old], visits, cgas, legacy), null);
  assert.ok(inspectAchievement(receipt(base), [], visits, base, legacy));
});

test('confirmed, pending or ambiguous legacy outcomes never become fresh jobs', () => {
  const row = receipt(cgas);
  for (const announcement_status of ['pending', 'sending', 'sent', 'uncertain']) {
    const prior = { ...receipt(legacy), announcement_status, award_status: 'failed' };
    const decision = projectionState(row, [prior], false, true, true, 'verified');
    assert.notEqual(decision.announcement, 'missing');
    assert.equal(decision.award, 'legacy job');
  }
  assert.equal(projectionState(row, [], true, true, true, 'verified').award, 'present');
  assert.equal(projectionState(row, [], false, false, false, null).announcement.includes('review'), true);
  assert.deepEqual(projectionState(row, [], false, true, true, 'verified'),
    { award: 'missing', announcement: 'missing' });
});

test('automatic recognition accepts only the two mapped awards and the exact mission-notices destination', () => {
  assert.throws(() => historyContext({ base: { awardId: 27 } }), /22/);
  assert.throws(() => historyContext({ cgas: { awardId: 22 } }), /16/);
  const { channelName } = historyContext().delivery[0];
  for (const name of ['mission-notices', '📢│mission-notices', '⚓️-mission-notices']) assert.match(name, channelName);
  for (const name of ['mission-notices-old', 'test-mission-notices', '📢📢mission-notices']) assert.doesNotMatch(name, channelName);
});

test('retrospective pacing is shared across tours and persists between worker instances', async () => {
  const attempts = [];
  let recent = false;
  const connection = () => ({
    async query(sql, values) {
      if (sql.startsWith('SELECT 1 FROM bot_aviation_tour_approvals')) {
        assert.match(sql, /INTERVAL 5 MINUTE/);
        return [recent ? [{}] : []];
      }
      assert.match(sql, /INSERT INTO bot_aviation_tour_approvals/);
      assert.equal(values[2], 'FB-057 retrospective');
      attempts.push(JSON.parse(values[1]));
      recent = true;
      return [{ affectedRows: 1 }];
    },
  });
  assert.ok(await reserveRetrospective(connection(), receipt(cgas), cgas));
  assert.equal(await reserveRetrospective(connection(), receipt(base), base), false);
  recent = false;
  assert.ok(await reserveRetrospective(connection(), receipt(base), base));
  assert.deepEqual(attempts.map(event => event[0]), [cgas.id, base.id]);
});

test('automatic recognition pages past holds, pins evidence and resumes only the original job', async () => {
  const context = historyContext({
    guildId: 'guild', cgas: { channelId: 'notices', awardId: 16 }, base: { channelId: 'notices', awardId: 22 },
  });
  const request = { tourId: base.id, action: 'announcement' };
  const row = receipt(base);
  const held = Array.from({ length: 10 }, (_, i) => ({ ...row, id: i + 1, final_pirep_id: 'unverified' }));
  const audit = new Map();
  let queued = 0, rollbacks = 0, interrupted = true;
  let pending;
  const db = {
    async beginTransaction() { pending = null; },
    async commit() { if (pending) audit.set(...pending); pending = null; },
    async rollback() { pending = null; rollbacks++; },
    async query(sql, values) {
      if (/SET TRANSACTION|START TRANSACTION/.test(sql)) return [[]];
      if (sql.includes('FROM bot_cgas_tour_versions WHERE')) return [[{ requirement_hash: legacy.requirementHash }]];
      if (sql.includes('AS orphans')) return [[{ orphans: 0 }]];
      const tour = values?.[0] === cgas.version || values?.[0] === 16 ? cgas : base;
      if (sql.includes('FROM bot_aviation_tour_versions')) return [[{ requirement_hash: tour.requirementHash, tour_id: tour.id }]];
      if (sql.startsWith('SHOW TABLES')) return [values[0] === 'user_awards' ? [{ name: 'user_awards' }] : []];
      if (sql.includes('SELECT name FROM awards')) return [[{ name: tour.name }]];
      if (sql.includes('FROM user_awards')) return [[{ user_id: row.user_id }]];
      if (sql.includes('FROM bot_aviation_tour_completions c') && sql.includes('LEFT JOIN users')) {
        assert.match(sql, /c.baselined=1/);
        assert.match(sql, /LIMIT 10/);
        if (values[0] !== base.id) return [[]];
        return [[...held, row].filter(item => item.id > values[1]).slice(0, 10)];
      }
      if (sql.includes('FROM pireps')) return [visits];
      if (sql.includes('SELECT digest FROM bot_aviation_tour_approvals')) return [audit.has(values[0]) ? [{ digest: values[0] }] : []];
      if (sql.includes('INSERT INTO bot_aviation_tour_approvals')) {
        assert.equal(values[2], 'FB-057 automatic');
        pending = values.slice(0, 2);
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('UPDATE bot_aviation_tour_completions')) {
        assert.match(sql, /announcement_status='none'/);
        assert.deepEqual(values, ['notices', base.id, row.id]);
        if (interrupted) throw new Error('interrupted before queue commit');
        queued++;
        row.announcement_target_id = values[0];
        row.announcement_status = 'pending';
        return [{ affectedRows: 1 }];
      }
      assert.fail('Unexpected query ' + sql);
    },
  };
  const first = await previewHistory(db, context, request);
  const preview = await previewHistory(db, context, { ...request, after: first.next });
  assert.equal(first.jobs.length, 0);
  assert.equal(preview.jobs.length, 1);
  assert.equal(queued + audit.size, 0);
  assert.doesNotMatch(JSON.stringify(preview), /synthetic-/);
  const client = { channels: { async fetch() { throw new Error('stopped after durable queue'); } } };
  const run = () => dispatchHistory(db, client, context);
  await assert.rejects(run(), /interrupted before queue commit/);
  assert.deepEqual([audit.size, queued, rollbacks], [0, 0, 1]);
  interrupted = false;
  assert.deepEqual(await run(), { award: 0, announcement: 1 });
  assert.equal(audit.size, 1);
  context.delivery[1].channelId = 'different';
  assert.equal((await run()).announcement, 0);
  context.delivery[1].channelId = 'notices';
  const original = visits[0].first_pirep_id;
  visits[0].first_pirep_id = 'changed';
  assert.equal((await run()).announcement, 0);
  visits[0].first_pirep_id = original;
  assert.equal((await run()).announcement, 1);
  assert.deepEqual([audit.size, queued], [1, 1]);
});
