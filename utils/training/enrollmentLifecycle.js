const { randomUUID } = require('node:crypto');
const { first, transaction, findPilot, enrollment, getProgram } = require('./service');
const { programForQualification, instructorProgram } = require('./programPolicy');
const { requireEnrollmentAdmission } = require('./enrollmentAdmission');
const { TrainingError, code, recordId, text, snowflake, pilotNumber } = require('./validation');

async function completeEnrollment(connection, { userId, programId, qualificationEvent, actor, origin = 'grant', reason = '' }) {
  // Qualification and reconciliation writers lock users, qualification status, then enrollment.
  const current = await enrollment(connection, userId, programId, true);
  if (!current || current.completion_qualification_event_id || (origin === 'reconciliation' && !current.active)) return false;
  if (await first(connection, `SELECT event_id FROM vuscg_training_enrollment_events
    WHERE user_id=? AND program_id=? AND qualification_event_id=? AND action='complete'`,
  [userId, programId, qualificationEvent])) return false;

  await connection.execute(`INSERT INTO vuscg_training_enrollment_events
    (event_id,user_id,program_id,qualification_event_id,action,origin,actor_discord_id,actor_pilot_id,reason,created_at)
    VALUES (?,?,?,?,'complete',?,?,?,?,UTC_TIMESTAMP(6))`,
  [randomUUID(), userId, programId, qualificationEvent, origin, actor?.discordId ?? null, actor?.pilotId ?? null, reason]);
  await connection.execute(`UPDATE vuscg_training_enrollments SET active=FALSE,
    completion_qualification_event_id=?, updated_at=UTC_TIMESTAMP(6),
    updated_by_discord_id=COALESCE(?,updated_by_discord_id), updated_by_pilot_id=COALESCE(?,updated_by_pilot_id)
    WHERE user_id=? AND program_id=?`, [qualificationEvent, actor?.discordId ?? null, actor?.pilotId ?? null, userId, programId]);
  return true;
}

async function reopenEnrollment(db, { pilot, programId, qualificationEvent, expectedVersion, reason, actor, requestId }) {
  const program = code(programId, 'program');
  if (actor?.role !== 'command_staff' && !(actor?.role === 'instructor_pilot' && instructorProgram(program))) {
    throw new TrainingError('You do not have permission to reopen this enrollment.');
  }
  const request = snowflake(requestId);
  const discordId = snowflake(actor.discordId);
  const instructor = pilotNumber(actor.pilotId);
  const explanation = text(reason, 'Reopening reason', true);
  const completedBy = recordId(qualificationEvent);
  const receipt = async connection => {
    const row = await first(connection, `SELECT event_id, user_id, program_id, qualification_event_id, action,
      actor_discord_id, actor_pilot_id, reason FROM vuscg_training_enrollment_events WHERE request_id=?`, [request]);
    if (!row) return null;
    if (String(row.user_id) !== pilot.id || row.program_id !== program || row.qualification_event_id !== completedBy ||
        row.action !== 'reopen' || row.actor_discord_id !== discordId || String(row.actor_pilot_id) !== instructor || row.reason !== explanation) {
      throw new TrainingError('This request has already reopened a different enrollment.');
    }
    return row.event_id;
  };
  try {
    return await transaction(db, async connection => {
      const currentPilot = await findPilot(connection, pilot.pilot_id, true);
      if (currentPilot.id !== pilot.id) throw new TrainingError('The target pilot mapping changed.');
      const prior = await receipt(connection);
      if (prior) return prior;
      await getProgram(connection, program, true);
      const current = await enrollment(connection, pilot.id, program, true);
      if (current?.completion_qualification_event_id !== completedBy || current.version !== expectedVersion) {
        throw new TrainingError('This enrollment changed. Review its current status before reopening.');
      }
      await requireEnrollmentAdmission(connection, pilot.id, program);
      const id = randomUUID();
      await connection.execute(`INSERT INTO vuscg_training_enrollment_events
        (event_id,user_id,program_id,qualification_event_id,action,origin,actor_discord_id,actor_pilot_id,request_id,reason,created_at)
        VALUES (?,?,?,?,'reopen','staff',?,?,?,?,UTC_TIMESTAMP(6))`,
      [id, pilot.id, program, completedBy, discordId, instructor, request, explanation]);
      await connection.execute(`UPDATE vuscg_training_enrollments SET active=TRUE, completion_qualification_event_id=NULL,
        updated_at=UTC_TIMESTAMP(6), updated_by_discord_id=?, updated_by_pilot_id=? WHERE user_id=? AND program_id=?`,
      [discordId, instructor, pilot.id, program]);
      return id;
    }, { lifecycle: true });
  } catch (error) {
    if (error instanceof TrainingError) throw error;
    const saved = await receipt(db);
    if (saved) return saved;
    throw error;
  }
}

async function history(db, userId, limit, offset) {
  const [rows] = await db.query(`SELECT h.event_id, h.program_id, p.name AS program_name, h.qualification_event_id,
    h.action, h.origin, h.actor_pilot_id, h.reason, DATE_FORMAT(h.created_at, '%Y-%m-%d %H:%i:%s') AS created_at
    FROM vuscg_training_enrollment_events h JOIN vuscg_training_programs p USING(program_id)
    WHERE h.user_id=? ORDER BY h.created_at DESC, h.event_id DESC LIMIT ? OFFSET ?`, [userId, limit, offset]);
  return rows;
}

async function completeFromGrant(connection, { userId, qualification, program, qualificationEvent, actor }) {
  const programId = programForQualification(qualification, program);
  if (programId) return completeEnrollment(connection, { userId, programId, qualificationEvent, actor });
  return false;
}

module.exports = { completeEnrollment, completeFromGrant, reopenEnrollment, history };
