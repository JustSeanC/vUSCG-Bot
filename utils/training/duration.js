const { randomUUID } = require('node:crypto');
const { first, transaction } = require('./service');
const { readReport } = require('../pirepEvidence');
const { managedEvaluationError, isManagedEvaluationFence } = require('./coveredReview');
const { TrainingError, durationMinutes, pilotNumber, recordId, snowflake, text } = require('./validation');

function commandStaff(actor) {
  if (actor?.role !== 'command_staff') throw new TrainingError('Only Command Staff may correct recorded duration.');
}

async function durationRecord(db, value, lock = false) {
  const id = recordId(value);
  const row = await first(db, `SELECT r.record_id,r.public_pilot_id,r.duration_minutes,r.voided_at,r.pirep_id,r.source_key,
    (SELECT c.change_id FROM vuscg_training_duration_changes c WHERE c.record_id=r.record_id
      ORDER BY c.created_at DESC,c.change_id DESC LIMIT 1) AS latest_change
    FROM vuscg_training_records r WHERE r.record_id=?${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!row) throw new TrainingError('Training record not found.');
  if (row.voided_at) throw new TrainingError('A voided record retains its existing duration history.');
  return row;
}

async function correctDuration(db, actor, { target, duration, reason, requestId }) {
  commandStaff(actor);
  const id = recordId(target.record_id);
  const minutes = durationMinutes(duration);
  const explanation = text(reason, 'Correction reason', true);
  const request = snowflake(requestId);
  const cid = pilotNumber(actor.pilotId);
  if (target.source_key?.startsWith('p27:')) throw managedEvaluationError(target.pirep_id);
  return transaction(db, async connection => {
    if (target.pirep_id != null) await readReport(connection, target.pirep_id, { lock: true });
    const current = await durationRecord(connection, id, true);
    if (current.pirep_id !== target.pirep_id) throw new TrainingError('The linked report changed. Review the evaluation again.');
    const prior = await first(connection, 'SELECT * FROM vuscg_training_duration_changes WHERE request_id=?', [request]);
    if (prior) {
      if (prior.record_id !== id || String(prior.actor_user_id) !== String(actor.id) ||
          prior.new_minutes !== minutes || prior.reason !== explanation) throw new TrainingError('This correction request is already in use.');
      return false;
    }
    if (current.duration_minutes !== target.duration_minutes || current.latest_change !== target.latest_change) {
      throw new TrainingError('The record changed after review. Open a fresh correction.');
    }
    if (current.duration_minutes === minutes) return false;
    await connection.execute(`INSERT INTO vuscg_training_duration_changes
      (change_id,request_id,record_id,previous_minutes,new_minutes,actor_user_id,actor_pilot_id,reason,created_at)
      VALUES (?,?,?,?,?,?,?,?,UTC_TIMESTAMP(6))`,
    [randomUUID(), request, id, current.duration_minutes, minutes, actor.id, cid, explanation]);
    await connection.execute('UPDATE vuscg_training_records SET duration_minutes=? WHERE record_id=?', [minutes, id]);
    return true;
  }).catch(error => {
    if (isManagedEvaluationFence(error)) throw managedEvaluationError(target.pirep_id);
    throw error;
  });
}

module.exports = { durationRecord, correctDuration };
