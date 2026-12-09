const { first } = require('./service');
const { TrainingError, trainingDate, code } = require('./validation');
const { mappedProgram, matchesQualification } = require('./programPolicy');

function followupDays(value = process.env.TRAINING_FOLLOWUP_DAYS) {
  if (value == null || value === '') return 30;
  if (!/^\d{1,3}$/.test(value) || Number(value) < 1 || Number(value) > 365) {
    throw new TrainingError('TRAINING_FOLLOWUP_DAYS must be a whole number from 1 to 365.');
  }
  return Number(value);
}

function dateRange(start, end, today = new Date()) {
  const utc = today.toISOString().slice(0, 10);
  const last = trainingDate(end ?? utc, utc);
  const defaultStart = new Date(Date.parse(last) - 29 * 86400000).toISOString().slice(0, 10);
  const since = trainingDate(start ?? defaultStart, utc);
  if (since > last) throw new TrainingError('The start date must be on or before the end date.');
  return [since, last];
}

function followupStatus(track, days, now = new Date()) {
  if (!track.active) return track.status === 'completed' ? 'completed' : 'paused';
  if (!track.lastTrainingDate) return 'no_record';
  const cutoff = new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
  return track.lastTrainingDate <= cutoff ? 'follow_up' : 'recent';
}

// A correlated latest-row lookup avoids MySQL 8-only CTEs and window functions.
const metrics = (where = '') => `(
  SELECT s.*, l.instructor_pilot_id, l.source, l.training_date,
    CASE WHEN s.status <> 'active' THEN s.status WHEN l.training_date IS NULL THEN 'no_record'
      WHEN DATEDIFF(UTC_DATE(), l.training_date) >= ? THEN 'follow_up' ELSE 'recent' END AS followup,
    s.active AND ${mappedProgram('s.program_id')} AND s.configured > 0 AND s.configured = s.completed AND NOT EXISTS (
      SELECT 1 FROM vuscg_training_qualification_status q
      WHERE q.user_id = s.user_id AND q.active = TRUE AND ${matchesQualification('s.program_id', 'q')}
    ) AS review_pending
  FROM (
    SELECT e.user_id, e.program_id, p.name AS program_name, e.active AND p.enabled AS active, u.pilot_id, u.name,
      ${enrollmentState} AS status,
      COUNT(l.lesson_id) AS configured,
      SUM(EXISTS (SELECT 1 FROM vuscg_training_records r
        WHERE r.user_id = e.user_id AND r.program_id = e.program_id
          AND r.lesson_id = l.lesson_id AND r.outcome = 'passed' AND r.voided_at IS NULL
          AND r.source_key NOT LIKE 'p27:%')) AS completed
    FROM vuscg_training_enrollments e JOIN vuscg_training_programs p USING (program_id)
    JOIN users u ON u.id = e.user_id
    LEFT JOIN vuscg_training_lessons l ON l.program_id = e.program_id AND l.active = TRUE
    ${where}
    GROUP BY e.user_id, e.program_id, e.active, e.completion_qualification_event_id, p.enabled, p.name, u.pilot_id, u.name
  ) AS s LEFT JOIN vuscg_training_records l ON l.record_id = (
    SELECT r.record_id FROM vuscg_training_records r
    WHERE r.user_id = s.user_id AND r.program_id = s.program_id AND r.voided_at IS NULL
    ORDER BY r.training_date DESC, r.created_at DESC, r.record_id DESC LIMIT 1
  )
)`;

const enrollmentState = `CASE WHEN e.completion_qualification_event_id IS NOT NULL THEN 'completed'
  WHEN e.active AND p.enabled THEN 'active' ELSE 'paused' END`;

async function roster(db, { program = null, status = 'all', days, limit, offset, filter = null, sort = 'pilot' }) {
  const track = program == null ? null : code(program, 'program');
  if (!['all', 'active', 'paused', 'completed'].includes(status)) throw new TrainingError('Select a valid enrollment status.');
  const ordering = { pilot: '', recent: 'm.training_date DESC, ', oldest: 'm.training_date ASC, ' };
  if (!Object.hasOwn(ordering, sort) || ![null, 'other', 'followup', 'review'].includes(filter)) {
    throw new TrainingError('Select a valid roster filter and sort order.');
  }
  const where = [track && 'e.program_id = ?', status !== 'all' && `${enrollmentState} = ?`,
    filter === 'other' && "p.enabled AND e.program_id NOT IN ('rw', 'fw')"].filter(Boolean);
  const params = [days];
  if (track) params.push(track);
  if (status !== 'all') params.push(status);
  const followup = filter === 'followup' ? "WHERE m.active AND m.followup IN ('follow_up', 'no_record')"
    : filter === 'review' ? 'WHERE m.review_pending' : '';
  const [rows] = await db.query(`SELECT m.*, CAST(m.user_id AS CHAR) AS id, DATE_FORMAT(m.training_date, '%Y-%m-%d') AS latest_date,
      (SELECT GROUP_CONCAT(e.program_id ORDER BY e.program_id SEPARATOR ', ') FROM vuscg_training_enrollments e
        JOIN vuscg_training_programs p USING (program_id)
        WHERE e.user_id = m.user_id AND e.active AND p.enabled) AS active_programs,
      (SELECT JSON_ARRAYAGG(JSON_OBJECT('name', q.name, 'program_id', qs.program_id))
        FROM vuscg_training_qualification_status qs JOIN vuscg_training_qualifications q USING (qualification_id)
        WHERE qs.user_id = m.user_id AND qs.active) AS awards
    FROM ${metrics(where.length ? 'WHERE ' + where.join(' AND ') : '')} AS m ${followup}
    ORDER BY ${ordering[sort]}m.pilot_id, m.user_id, m.program_id LIMIT ? OFFSET ?`, [...params, limit, offset]);
  return rows;
}

async function enrollmentStats(db, days) {
  return first(db, `SELECT COUNT(DISTINCT user_id) AS pilots, COUNT(*) AS enrollments,
        COUNT(DISTINCT CASE WHEN active THEN user_id END) AS active_pilots, SUM(active) AS active_enrollments,
        SUM(active AND program_id = 'rw') AS rw, SUM(active AND program_id = 'fw') AS fw,
        (SELECT COUNT(*) FROM (
          SELECT e.user_id FROM vuscg_training_enrollments e
          JOIN vuscg_training_programs p USING (program_id)
          JOIN users u ON u.id = e.user_id
          WHERE e.active AND p.enabled GROUP BY e.user_id HAVING COUNT(*) > 1
        ) AS multi) AS multi,
        SUM(completed) AS completed, SUM(followup = 'no_record') AS no_record,
        SUM(followup = 'follow_up') AS follow_up, SUM(followup = 'recent') AS recent,
        SUM(status = 'paused') AS paused, SUM(status = 'completed') AS completed_enrollments,
        SUM(review_pending) AS pending_review_enrollments,
        COUNT(DISTINCT CASE WHEN review_pending THEN user_id END) AS pending_review_pilots
      FROM ${metrics()} AS m`, [days]);
}

async function stats(db, [start, end], days) {
  const [enrollment, attempts, awardCounts, recent] = await Promise.all([
    enrollmentStats(db, days),
    first(db, `SELECT COUNT(*) AS attempts, SUM(outcome = 'passed') AS passed, SUM(outcome = 'needs_training') AS needs_training,
      SUM(outcome = 'in_progress') AS in_progress, SUM(source = 'import') AS imported, COUNT(DISTINCT user_id) AS trained
      FROM vuscg_training_records WHERE training_date BETWEEN ? AND ? AND voided_at IS NULL`, [start, end]),
    db.execute(`SELECT q.qualification_id, q.name, COUNT(s.user_id) AS awards, COUNT(DISTINCT s.user_id) AS pilots
      FROM vuscg_training_qualifications q LEFT JOIN vuscg_training_qualification_status s
        ON s.qualification_id = q.qualification_id AND s.active
      GROUP BY q.qualification_id, q.name ORDER BY q.qualification_id`),
    db.execute(`SELECT u.pilot_id, r.program_id, r.lesson_id, r.record_id,
      DATE_FORMAT(r.training_date, '%Y-%m-%d') AS training_date FROM vuscg_training_records r
      JOIN users u ON u.id = r.user_id WHERE r.training_date BETWEEN ? AND ? AND r.voided_at IS NULL AND r.outcome = 'passed'
      ORDER BY r.training_date DESC, r.created_at DESC, r.record_id DESC LIMIT 5`, [start, end]),
  ]);
  return { enrollment, attempts, awards: awardCounts[0], recent: recent[0] };
}

async function instructors(db, [start, end], limit, offset) {
  const [rows] = await db.query(`SELECT instructor_pilot_id, COUNT(*) AS attempts, COUNT(DISTINCT user_id) AS trainees,
      SUM(outcome = 'passed') AS passed, SUM(outcome = 'needs_training') AS needs_training,
      SUM(outcome = 'in_progress') AS in_progress, SUM(program_id = 'rw') AS rw, SUM(program_id = 'fw') AS fw,
      DATE_FORMAT(MAX(training_date), '%Y-%m-%d') AS latest
    FROM vuscg_training_records WHERE training_date BETWEEN ? AND ? AND voided_at IS NULL
      AND source IN ('manual', 'pirep') AND instructor_discord_id IS NOT NULL
    GROUP BY instructor_pilot_id ORDER BY instructor_pilot_id LIMIT ? OFFSET ?`, [start, end, limit, offset]);
  const imported = await first(db, `SELECT COUNT(*) AS attempts, COUNT(DISTINCT instructor_pilot_id) AS identifiers
    FROM vuscg_training_records WHERE training_date BETWEEN ? AND ? AND voided_at IS NULL AND source = 'import'`, [start, end]);
  return { rows, imported };
}

module.exports = { followupDays, dateRange, followupStatus, roster, enrollmentStats, stats, instructors };
