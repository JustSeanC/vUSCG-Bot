const test = require('node:test');
const assert = require('node:assert/strict');
const { requireEnrollmentAdmission } = require('../utils/training/enrollmentAdmission');

const held = /VIP training requires a current Rotary Wing or Fixed Wing Mission Ready qualification/;
const freshGrant = { event_id: 'mr-event', public_pilot_id: 620, action: 'grant', effective: 1, candidate_id: null };
const activeStatus = { last_event_id: freshGrant.event_id, active: 1 };

function evidence({ revoked = false, track = {}, rank = 12, ranksExist = true, ratings = {}, links = [], nativeError } = {}) {
  return {
    async execute(sql, values) {
      let rows;
      if (sql.includes('FROM users')) rows = [{ pilot_id: 620, rank_id: rank }];
      else if (sql.includes('FROM vuscg_training_qualification_events') && sql.includes('AS effective')) {
        rows = [track[values[1]]?.last];
      } else if (sql.includes('FROM vuscg_training_qualification_status')) rows = [track[values[1]]?.status];
      else if (sql.includes('FROM vuscg_training_enrollments')) rows = [track[values[1]]?.enrollment];
      else if (sql.includes("action='revoke'")) rows = track[values[1]]?.revocation ? [{ event_id: 'old-revocation' }] : [];
      else if (sql.includes('FROM vuscg_training_qualification_events')) rows = revoked ? [] : [{ event_id: values[2] }];
      else if (sql.includes('FROM ranks')) {
        if (nativeError) throw nativeError;
        rows = ranksExist ? [{ id: rank }] : [];
      } else if (sql.includes('FROM typeratings')) rows = ratings[values[0]] ?? [];
      else if (sql.includes('FROM typerating_user')) rows = links.includes(values[1]) ? [{ user_id: values[0] }] : [];
      else assert.fail('Unexpected admission query: ' + sql);
      return [rows.filter(Boolean)];
    },
  };
}

test('VIP admission accepts a current exact track grant and leaves other specialty policies untouched', async () => {
  const problem = Object.assign(new Error('native fallback unavailable'), { code: 'ER_TABLEACCESS_DENIED_ERROR' });
  await requireEnrollmentAdmission(evidence({ rank: 13, nativeError: problem,
    track: { fw: { last: freshGrant, status: activeStatus } } }), '45', 'vip');
  for (const program of ['dlq', 'hitron', 'blackjack', 'mq9', 'stage-zero', 'rw', 'fw']) {
    await requireEnrollmentAdmission({ execute() { assert.fail('Non-VIP admission did not use this gate'); } }, '45', program);
  }
});

test('legacy imports never undo a prior revocation for VIP but a separate current track still qualifies', async () => {
  for (const [scope, rating, other] of [['rw', 'HELI_USCG', 'fw'], ['fw', 'FW_CG', 'rw']]) {
    const data = { rank: 13, ratings: { [rating]: [{ id: 73, active: 1, rating_code: rating }] }, links: [73],
      track: { [scope]: { revocation: true, last: { ...freshGrant, candidate_id: 'old-tracker' }, status: activeStatus } } };
    await assert.rejects(requireEnrollmentAdmission(evidence(data), '45', 'vip'), held);
    data.track[other] = { last: freshGrant, status: activeStatus };
    await requireEnrollmentAdmission(evidence(data), '45', 'vip');
  }
});

test('VIP admission denies stale, future, mismatched and imported-only grants', async () => {
  for (const change of [
    { status: { ...activeStatus, last_event_id: 'older' } },
    { last: { ...freshGrant, public_pilot_id: 621 } },
    { last: { ...freshGrant, candidate_id: 'historical' } },
    { last: { ...freshGrant, effective: 0 } },
    { last: { ...freshGrant, action: 'revoke' }, status: { ...activeStatus, active: 0 } },
    { enrollment: { active: 1, completion_qualification_event_id: 'mr' } },
  ]) {
    const proof = { last: freshGrant, status: activeStatus, ...change };
    await assert.rejects(requireEnrollmentAdmission(evidence({ track: { rw: proof } }), '45', 'vip'), held);
  }
  await assert.rejects(requireEnrollmentAdmission(evidence({
    revoked: true, track: { rw: { last: freshGrant, status: activeStatus,
      enrollment: { active: 0, completion_qualification_event_id: 'bad-completion' } } },
  }), '45', 'vip'), held);
});

test('VIP legacy proof requires matching active linked rating and corroborated rank', async t => {
  const previousColumn = process.env.VUSCG_TYPE_RATING_CODE_COLUMN;
  process.env.VUSCG_TYPE_RATING_CODE_COLUMN = 'type';
  t.after(() => {
    if (previousColumn === undefined) delete process.env.VUSCG_TYPE_RATING_CODE_COLUMN;
    else process.env.VUSCG_TYPE_RATING_CODE_COLUMN = previousColumn;
  });
  const heli = { id: 73, active: 1, rating_code: 'HELI_USCG' };
  const valid = { rank: 13, ratings: { HELI_USCG: [heli] }, links: [73] };
  await requireEnrollmentAdmission(evidence(valid), '45', 'vip');
  await requireEnrollmentAdmission(evidence({ ...valid,
    track: { rw: { last: { ...freshGrant, candidate_id: 'historical' }, status: activeStatus } },
  }), '45', 'vip');
  for (const change of [
    { rank: 12 }, { links: [] }, { ranksExist: false },
    { ratings: { HELI_USCG: [{ ...heli, active: 0 }] } },
    { ratings: { HELI_USCG: [{ ...heli, rating_code: 'heli_uscg' }] } },
    { ratings: { HELI_USCG: [heli, { ...heli, id: 74 }] } },
    { track: { rw: { last: { ...freshGrant, action: 'revoke' }, status: { ...activeStatus, active: 0 } } } },
  ]) {
    await assert.rejects(requireEnrollmentAdmission(evidence({ ...valid, ...change }), '45', 'vip'), held);
  }
  const missing = Object.assign(new Error('native fallback unavailable'), { code: 'ER_TABLEACCESS_DENIED_ERROR' });
  await assert.rejects(requireEnrollmentAdmission(evidence({ ...valid, nativeError: missing }), '45', 'vip'), /could not be verified/);
});
