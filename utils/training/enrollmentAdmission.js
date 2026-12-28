const { TrainingError } = require('./validation');

const vipAdmissionRequired = 'VIP training requires a current Rotary Wing or Fixed Wing Mission Ready qualification. Ask Training Staff to verify the pilot’s qualifications before starting VIP training.';
const legacyRank = 13;
const tracks = { rw: 'HELI_USCG', fw: 'FW_CG' };

async function row(db, sql, values) {
  const [[result]] = await db.execute(sql, values);
  return result;
}

async function matchingLegacyRating(db, userId, rank, rating) {
  const column = process.env.VUSCG_TYPE_RATING_CODE_COLUMN ?? 'type';
  if (Number(rank) < legacyRank || !['type', 'code'].includes(column)) return false;
  if (!await row(db, `SELECT id FROM ranks WHERE id=? AND EXISTS (SELECT id FROM ranks WHERE id=?)`,
    [rank, legacyRank])) return false;
  const [ratings] = await db.execute(`SELECT id, active, \`${column}\` AS rating_code
    FROM typeratings WHERE \`${column}\`=? LIMIT 2`, [rating]);
  return ratings.length === 1 && ratings[0].rating_code === rating && Number(ratings[0].active) === 1 &&
    Boolean(await row(db, 'SELECT user_id FROM typerating_user WHERE user_id=? AND typerating_id=?', [userId, ratings[0].id]));
}

// Read the same current scoped and corroborated legacy evidence as TrainingReview::taskMissionReady.
// Legacy Discord writes already hold the native user row, serializing the check with current ledger mutations.
async function hasCurrentMissionReady(db, userId) {
  const pilot = await row(db, `SELECT pilot_id, rank_id FROM users WHERE id=? AND deleted_at IS NULL
    AND (SELECT COUNT(*) FROM vuscg_training_programs WHERE program_id IN ('stage-zero','rw','fw'))=3
    AND EXISTS (SELECT qualification_id FROM vuscg_training_qualifications WHERE qualification_id='mr' AND scope='program')`, [userId]);
  if (pilot?.pilot_id == null) return false;

  const legacyCandidates = [];
  for (const [track, rating] of Object.entries(tracks)) {
    const scope = [userId, track];
    const last = await row(db, `SELECT event_id, public_pilot_id, action, candidate_id, effective_date<=UTC_DATE() AS effective
      FROM vuscg_training_qualification_events WHERE user_id=? AND qualification_id='mr' AND program_id=?
      ORDER BY created_at DESC, event_id DESC LIMIT 1`, scope);
    const status = await row(db, `SELECT active, last_event_id FROM vuscg_training_qualification_status
      WHERE user_id=? AND qualification_id='mr' AND program_id=?`, scope);
    if ((last || status) && (!last || !status || last.event_id !== status.last_event_id ||
      Number(status.active) !== 1 || last.action !== 'grant' || Number(last.effective) !== 1 ||
      String(last.public_pilot_id) !== String(pilot.pilot_id))) continue;

    // An imported tracker entry must not revive a revoked track through a leftover rating.
    if (last?.candidate_id != null && await row(db, `SELECT event_id FROM vuscg_training_qualification_events
      WHERE user_id=? AND qualification_id='mr' AND program_id=? AND action='revoke' LIMIT 1`, scope)) continue;

    const enrollment = await row(db, `SELECT active, completion_qualification_event_id FROM vuscg_training_enrollments
      WHERE user_id=? AND program_id=?`, scope);
    if (enrollment && (!['0', '1'].includes(String(enrollment.active)) ||
      (enrollment.completion_qualification_event_id !== null && (Number(enrollment.active) !== 0 ||
        !await row(db, `SELECT event_id FROM vuscg_training_qualification_events WHERE user_id=? AND qualification_id='mr'
          AND program_id=? AND event_id=? AND public_pilot_id=? AND action='grant' AND effective_date<=UTC_DATE()`,
        [...scope, enrollment.completion_qualification_event_id, pilot.pilot_id]))))) continue;

    if (last?.candidate_id === null) return true;
    legacyCandidates.push(rating);
  }
  for (const rating of legacyCandidates) {
    if (await matchingLegacyRating(db, userId, pilot.rank_id, rating)) return true;
  }
  return false;
}

async function requireEnrollmentAdmission(db, userId, programId) {
  if (programId !== 'vip') return;
  try {
    if (await hasCurrentMissionReady(db, userId)) return;
  } catch (error) {
    if (!['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR'].includes(error.code)) throw error;
    throw new TrainingError('VIP prerequisites could not be verified. Ask Training Staff to check access to the current qualification records.');
  }
  throw new TrainingError(vipAdmissionRequired);
}

module.exports = { hasCurrentMissionReady, requireEnrollmentAdmission, vipAdmissionRequired };
