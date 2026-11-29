const { transaction, first } = require('./service');
const { completeEnrollment } = require('./enrollmentLifecycle');
const { matchesQualification, qualificationForProgram } = require('./programPolicy');
const { TrainingError, pilotNumber, recordId, code, text } = require('./validation');

const limit = 25000;

async function candidates(db, pilotId = null) {
  const pilot = pilotId === null ? null : pilotNumber(pilotId);
  const [rows] = await db.query(`SELECT CAST(u.id AS CHAR) AS user_id, CAST(u.pilot_id AS CHAR) AS pilot_id,
      e.program_id, q.last_event_id AS qualification_event_id,
      DATE_FORMAT(e.updated_at, '%Y-%m-%d %H:%i:%s.%f') AS version
    FROM vuscg_training_enrollments e JOIN users u ON u.id=e.user_id
    JOIN vuscg_training_programs p ON p.program_id=e.program_id AND p.enabled=TRUE
    JOIN vuscg_training_qualification_status q ON q.user_id=e.user_id
      AND q.active=TRUE AND ${matchesQualification('e.program_id', 'q')}
    JOIN vuscg_training_qualification_events grant_event ON grant_event.event_id=q.last_event_id
      AND grant_event.user_id=q.user_id AND grant_event.public_pilot_id=u.pilot_id
      AND grant_event.qualification_id=q.qualification_id AND grant_event.program_id=q.program_id
      AND grant_event.action='grant'
    WHERE e.active=TRUE AND e.completion_qualification_event_id IS NULL AND (? IS NULL OR u.pilot_id=?)
      AND NOT EXISTS (SELECT 1 FROM vuscg_training_enrollment_events h
        WHERE h.user_id=e.user_id AND h.program_id=e.program_id AND h.action='reopen')
    ORDER BY u.pilot_id,e.program_id LIMIT ?`, [pilot, pilot, limit + 1]);
  if (rows.length > limit) throw new TrainingError('Too many reconciliation rows. Scope the report to a pilot.');
  return rows;
}

function reviewedRows(rows) {
  if (!Array.isArray(rows) || rows.length > limit) throw new TrainingError('Use the rows from a bounded reconciliation dry run.');
  const seen = new Set();
  return rows.map(row => {
    const userId = row?.user_id;
    const pilotId = pilotNumber(row?.pilot_id);
    const program = code(row?.program_id, 'training program');
    const award = qualificationForProgram(program);
    const event = recordId(row?.qualification_event_id);
    const version = row?.version;
    const key = `${userId}:${program}`;
    if (typeof userId !== 'string' || !/^[1-9]\d{0,19}$/.test(userId) || !award || seen.has(key) ||
        !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/.test(version ?? '')) {
      throw new TrainingError('The reviewed report has an invalid or duplicate enrollment row.');
    }
    seen.add(key);
    return { userId, pilotId, program, award, event, version };
  });
}

async function reconcile(db, rows, reference) {
  const reason = text(reference, 'Approval reference', true);
  const result = [];
  for (const row of reviewedRows(rows)) {
    const status = await transaction(db, async connection => {
      const pilot = await first(connection, 'SELECT pilot_id FROM users WHERE id=? FOR UPDATE', [row.userId]);
      if (!pilot || String(pilot.pilot_id) !== row.pilotId) return 'changed';
      const prior = await first(connection, `SELECT h.event_id FROM vuscg_training_enrollment_events h
        WHERE h.user_id=? AND h.program_id=? AND h.qualification_event_id=? AND h.action='complete'`,
      [row.userId, row.program, row.event]);
      if (prior) return 'already_recorded';
      const held = await first(connection, `SELECT q.last_event_id FROM vuscg_training_qualification_status q
        JOIN vuscg_training_qualification_events g ON g.event_id=q.last_event_id AND g.user_id=q.user_id
          AND g.public_pilot_id=? AND g.qualification_id=q.qualification_id AND g.program_id=q.program_id AND g.action='grant'
        WHERE q.user_id=? AND q.qualification_id=? AND q.program_id=? AND q.active=TRUE FOR UPDATE`,
      [row.pilotId, row.userId, row.award.id, row.award.scope]);
      if (held?.last_event_id !== row.event) return 'changed';
      const current = await first(connection, `SELECT e.active, e.completion_qualification_event_id,
        DATE_FORMAT(e.updated_at, '%Y-%m-%d %H:%i:%s.%f') AS version
        FROM vuscg_training_enrollments e JOIN vuscg_training_programs p USING(program_id)
        WHERE e.user_id=? AND e.program_id=? AND p.enabled=TRUE FOR UPDATE`, [row.userId, row.program]);
      if (!current?.active || current.completion_qualification_event_id || current.version !== row.version ||
          await first(connection, `SELECT event_id FROM vuscg_training_enrollment_events
            WHERE user_id=? AND program_id=? AND action='reopen' LIMIT 1`, [row.userId, row.program])) return 'changed';
      return await completeEnrollment(connection, { userId: row.userId, programId: row.program, qualificationEvent: row.event,
        origin: 'reconciliation', reason }) ? 'completed' : 'changed';
    }, { lifecycle: true });
    result.push({ user_id: row.userId, pilot_id: row.pilotId, program_id: row.program, qualification_event_id: row.event, status });
  }
  return result;
}

module.exports = { candidates, reconcile };
