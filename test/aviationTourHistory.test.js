const test = require('node:test');
const assert = require('node:assert/strict');
const { historyContext } = require('../utils/aviationTourAchievements');
const { previewHistory, approveHistory, dispatchHistoricalBatch,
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
  assert.equal(inspectAchievement({ ...row, state: 2 }, [old], visits, cgas, legacy), null);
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

test('preview, stale decisions, bounded transactional approval, replay and paused destination', async () => {
  const context = historyContext({ guildId: 'guild', base: { channelId: 'announcements', awardId: 22 } });
  const request = { tourId: base.id, action: 'announcement' };
  const row = receipt(base);
  let saved, approvals = 0, updates = 0, rollbacks = 0;
  const db = {
    async beginTransaction() {},
    async commit() {},
    async rollback() { rollbacks++; },
    async query(sql, values) {
      if (/SET TRANSACTION|START TRANSACTION|RELEASE_LOCK/.test(sql)) return [[]];
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
      if (sql.includes('FROM bot_cgas_tour_versions WHERE')) return [[{ requirement_hash: legacy.requirementHash }]];
      if (sql.includes('AS orphans')) return [[{ orphans: 0 }]];
      if (sql.includes('FROM bot_aviation_tour_versions')) return [[{ requirement_hash: base.requirementHash, tour_id: base.id }]];
      if (sql.startsWith('SHOW TABLES')) return [[{ name: 'user_awards' }]];
      if (sql.includes('SELECT name FROM awards')) return [[{ name: base.name }]];
      if (sql.includes('FROM user_awards')) return [[]];
      if (sql.includes('FROM bot_aviation_tour_completions c')) {
        assert.match(sql, /c.baselined=1/);
        assert.match(sql, /LIMIT 10/);
        return [[row]];
      }
      if (sql.includes('FROM pireps')) return [visits];
      if (sql.includes('FROM bot_aviation_tour_approvals')) return [saved ? [saved] : []];
      if (sql.includes('INSERT INTO bot_aviation_tour_approvals')) {
        approvals++;
        saved = { batch_json: values[1] };
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('UPDATE bot_aviation_tour_completions')) {
        assert.match(sql, /announcement_status='none'/);
        assert.deepEqual(values, ['announcements', base.id, row.id]);
        updates++;
        return [{ affectedRows: 1 }];
      }
      assert.fail('Unexpected query ' + sql);
    },
  };
  const preview = await previewHistory(db, context, request);
  assert.equal(approvals + updates, 0);
  assert.equal(preview.jobs.length, 1);
  assert.doesNotMatch(JSON.stringify(preview), /synthetic-/);
  const auth = { digest: preview.digest, operator: 'Test', reason: 'Approved isolated rehearsal' };
  await assert.rejects(approveHistory(db, context, request, { ...auth, reason: ' ' }), /reason/);
  row.state = 2;
  await assert.rejects(approveHistory(db, context, request, auth), /Selection changed/);
  row.state = 1;
  assert.equal((await approveHistory(db, context, request, auth)).queued, 1);
  assert.equal((await approveHistory(db, context, request, auth)).replay, true);
  assert.deepEqual([approvals, updates, rollbacks], [1, 1, 2]);
  context.delivery[1].channelId = 'different';
  await assert.rejects(dispatchHistoricalBatch(db, {}, context, preview.digest), /destination changed/);
  await assert.rejects(dispatchHistoricalBatch(db, {}, context, '0'.repeat(64)), /integrity check/);
});
