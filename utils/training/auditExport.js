const { logFailure } = require('../interactionResponses');
const { randomUUID } = require('node:crypto');
const { zipSync } = require('fflate');
const { first } = require('./service');
const { matchesQualification, qualificationForProgram, unscopedQualification } = require('./programPolicy');
const { TrainingError, durationLabel, trainingDate, pilotNumber, code, snowflake } = require('./validation');

const MAX_ROWS = 15000;
const MAX_BYTES = 8 * 1024 * 1024;
let activeExports = 0;
const STATES = ['all', 'active', 'paused', 'completed'];
const enrollState = `CASE WHEN e.completion_qualification_event_id IS NOT NULL THEN 'completed'
  WHEN e.active AND pg.enabled THEN 'active' ELSE 'paused' END`;
const key = (userId, program) => JSON.stringify([String(userId), program]);

function auditScope({ period, program, pilot, status }) {
  const value = String(period ?? '').trim().toLowerCase();
  let start = null;
  let end = null;
  if (/^[1-9][0-9]{3}$/.test(value)) {
    start = value + '-01-01';
    end = value + '-12-31';
  } else if (value !== 'all') {
    const dates = /^(\d{4}-\d{2}-\d{2})\s*\.\.\s*(\d{4}-\d{2}-\d{2})$/.exec(value);
    if (!dates) throw new TrainingError('Use a calendar year, all, or YYYY-MM-DD..YYYY-MM-DD.');
    start = trainingDate(dates[1], '9999-12-31');
    end = trainingDate(dates[2], '9999-12-31');
    if (start > end) throw new TrainingError('The audit start date must be on or before the end date.');
  }
  const state = String(status || 'all').toLowerCase();
  if (!STATES.includes(state)) throw new TrainingError('Use all, active, paused, or completed for enrollment status.');
  return { start, end, program: !program || program.toLowerCase() === 'all' ? null : code(program.toLowerCase(), 'program'),
    pilot: !pilot || pilot.toLowerCase() === 'all' ? null : pilotNumber(pilot), status: state };
}

function staff(actor) {
  if (actor?.role !== 'command_staff') throw new TrainingError('Only Command Staff may export training audits.');
}

function within(date, scope) {
  return date != null && (!scope.start || (date >= scope.start && date <= scope.end));
}

async function readAudit(db, scope) {
  const connection = await db.getConnection();
  const deadline = Date.now() + 25000;
  const rows = async (sql, params) => {
    if (Date.now() >= deadline) throw new TrainingError('The report timed out. Narrow the pilot, program, or date range.');
    const [result] = await connection.query(sql + ' LIMIT ?', [...params, MAX_ROWS + 1]);
    if (result.length > MAX_ROWS) throw new TrainingError('The report exceeds the row limit. Narrow the pilot, program, or date range.');
    return result;
  };
  const eScope = `(? IS NULL OR u.pilot_id=?) AND (? IS NULL OR e.program_id=?) AND (?='all' OR ${enrollState}=?)`;
  const eArgs = [scope.pilot, scope.pilot, scope.program, scope.program, scope.status, scope.status];
  try {
    await connection.query('SET SESSION MAX_EXECUTION_TIME = 5000');
    await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await connection.beginTransaction();
    if (scope.program && !await first(connection, 'SELECT program_id FROM vuscg_training_programs WHERE program_id=?', [scope.program])) {
      throw new TrainingError('The selected program does not exist.');
    }
    if (scope.pilot && !await first(connection, 'SELECT id FROM users WHERE pilot_id=?', [scope.pilot])) {
      throw new TrainingError('The selected pilot does not exist.');
    }
    const enrollments = await rows(`SELECT u.name,u.pilot_id,e.user_id,e.program_id,pg.name AS program_name,${enrollState} AS status,
      pg.curriculum_complete,COALESCE(e.completion_qualification_event_id,c.qualification_event_id) AS completion_qualification_event_id,
      DATE_FORMAT(e.created_at,'%Y-%m-%d %H:%i:%s') AS enrollment_recorded,
      DATE_FORMAT(c.created_at,'%Y-%m-%d %H:%i:%s') AS completed_at,
      (SELECT COUNT(*) FROM vuscg_training_lessons l WHERE l.program_id=e.program_id AND l.active) AS configured,
      (SELECT COUNT(DISTINCT r.lesson_id) FROM vuscg_training_records r JOIN vuscg_training_lessons l USING(program_id,lesson_id)
        WHERE r.user_id=e.user_id AND r.program_id=e.program_id AND l.active AND r.outcome='passed' AND r.voided_at IS NULL
          AND r.source_key NOT LIKE 'p27:%') AS passed,
      (SELECT DATE_FORMAT(MIN(r.training_date),'%Y-%m-%d') FROM vuscg_training_records r
        WHERE r.user_id=e.user_id AND r.program_id=e.program_id AND r.voided_at IS NULL) AS training_start,
      (SELECT DATE_FORMAT(MAX(r.training_date),'%Y-%m-%d') FROM vuscg_training_records r
        WHERE r.user_id=e.user_id AND r.program_id=e.program_id AND r.voided_at IS NULL) AS training_last
      FROM vuscg_training_enrollments e JOIN users u ON u.id=e.user_id JOIN vuscg_training_programs pg USING(program_id)
      LEFT JOIN vuscg_training_enrollment_events c ON c.event_id=(
        SELECT h.event_id FROM vuscg_training_enrollment_events h WHERE h.user_id=e.user_id AND h.program_id=e.program_id
          AND h.action='complete' AND (e.completion_qualification_event_id IS NULL OR h.qualification_event_id=e.completion_qualification_event_id)
        ORDER BY h.created_at DESC,h.event_id DESC LIMIT 1)
      WHERE ${eScope} ORDER BY u.pilot_id,e.program_id`, eArgs);

    const signoffs = await rows(`SELECT u.name,u.pilot_id,e.user_id,e.program_id,pg.name AS program_name,r.lesson_id,l.name AS lesson_name,
      DATE_FORMAT(r.training_date,'%Y-%m-%d') AS training_date,r.outcome,i.name AS instructor_name,r.instructor_pilot_id,
      r.instructor_discord_id IS NOT NULL AS linked_instructor,r.duration_minutes,r.pirep_id,
      IF(pr.state=2 AND pr.deleted_at IS NULL AND pr.user_id=r.user_id,pr.id,NULL) AS accepted_pirep,
      IF(pr.state=2 AND pr.deleted_at IS NULL AND pr.user_id=r.user_id,pr.flight_time,NULL) AS pirep_minutes,
      r.record_id,DATE_FORMAT(r.created_at,'%Y-%m-%d %H:%i:%s') AS entered_at,r.source,r.provenance,
      DATE_FORMAT(a.archived_at,'%Y-%m-%d %H:%i:%s') AS archived_at,
      DATE_FORMAT(r.voided_at,'%Y-%m-%d %H:%i:%s') AS voided_at,r.voided_by_pilot_id,
      (SELECT COUNT(*) FROM vuscg_training_duration_changes d WHERE d.record_id=r.record_id) AS corrections
      FROM vuscg_training_records r JOIN vuscg_training_enrollments e USING(user_id,program_id)
      JOIN users u ON u.id=e.user_id JOIN vuscg_training_programs pg USING(program_id)
      JOIN vuscg_training_lessons l USING(program_id,lesson_id)
      LEFT JOIN users i ON i.pilot_id=r.instructor_pilot_id AND (
        (r.source<>'import' AND EXISTS (SELECT 1 FROM discord_links dl
          WHERE dl.pilot_id=i.pilot_id AND BINARY CAST(dl.discord_id AS CHAR)=BINARY r.instructor_discord_id)) OR
        (r.source='import' AND BINARY CAST(i.id AS CHAR)=BINARY JSON_UNQUOTE(JSON_EXTRACT(r.provenance,'$.instructorUserId'))))
      LEFT JOIN pireps pr ON pr.id=r.pirep_id AND BINARY pr.id=BINARY r.pirep_id
      LEFT JOIN vuscg_training_tracker_snapshots a ON a.dataset=
        CONVERT(JSON_UNQUOTE(JSON_EXTRACT(r.provenance,'$.dataset')) USING ascii) COLLATE ascii_bin
      WHERE ${eScope} AND (? IS NULL OR r.training_date<=?)
        AND (? IS NULL OR r.training_date>=? OR EXISTS (
          SELECT 1 FROM vuscg_training_qualification_events qe WHERE qe.user_id=e.user_id AND qe.action='grant'
            AND ${matchesQualification('e.program_id', 'qe')} AND qe.effective_date BETWEEN r.training_date AND ?))
      ORDER BY u.pilot_id,e.program_id,r.training_date,r.created_at,r.record_id`,
    [...eArgs, scope.end, scope.end, scope.start, scope.start, scope.end]);

    const award = scope.program && qualificationForProgram(scope.program);
    const qScope = !scope.program ? '' : 'AND (q.program_id=?' + (award ? ' OR (q.qualification_id=? AND q.program_id=?)' : '') + ')';
    const qArgs = !scope.program ? [] : [scope.program, ...(award ? [award.id, award.scope] : [])];
    const qualifications = await rows(`SELECT u.name,u.pilot_id,q.user_id,q.qualification_id,c.name AS qualification_name,q.program_id,
      q.action,DATE_FORMAT(q.effective_date,'%Y-%m-%d') AS effective_date,reviewer.name AS reviewer_name,q.reviewer_pilot_id,
      DATE_FORMAT(q.created_at,'%Y-%m-%d %H:%i:%s') AS entered_at,q.event_id,imp.provenance,
      COALESCE(st.active,0) AS held,st.last_event_id
      FROM vuscg_training_qualification_events q JOIN users u ON u.id=q.user_id
      JOIN vuscg_training_qualifications c ON c.qualification_id=q.qualification_id
      LEFT JOIN users reviewer ON reviewer.id=q.reviewer_user_id AND reviewer.pilot_id=q.reviewer_pilot_id
      LEFT JOIN vuscg_training_qualification_imports imp ON imp.candidate_id=q.candidate_id
      LEFT JOIN vuscg_training_qualification_status st ON st.user_id=q.user_id
        AND st.qualification_id=q.qualification_id AND st.program_id=q.program_id
      WHERE (? IS NULL OR u.pilot_id=?) ${qScope}
        AND (? IS NULL OR q.effective_date<=? OR (st.active AND st.last_event_id=q.event_id))
        AND (?='all' OR EXISTS (SELECT 1 FROM vuscg_training_enrollments e JOIN vuscg_training_programs pg USING(program_id)
          WHERE e.user_id=q.user_id AND (? IS NULL OR e.program_id=?) AND ${enrollState}=?
            AND (q.program_id=e.program_id OR ${matchesQualification('e.program_id', 'q')} OR ${unscopedQualification('q')})))
      ORDER BY u.pilot_id,q.qualification_id,q.program_id,q.effective_date,q.created_at,q.event_id`,
    [scope.pilot, scope.pilot, ...qArgs, scope.end, scope.end, scope.status, scope.program, scope.program, scope.status]);

    const archived = await rows(`SELECT r.dataset,r.source_id,r.public_pilot_id,r.program_id,r.status,r.kind,
      DATE_FORMAT(r.training_date,'%Y-%m-%d') AS training_date,r.result_id,
      JSON_UNQUOTE(JSON_EXTRACT(r.evidence,'$.unsupportedDuration'))='true' AS unsupported_duration
      FROM vuscg_training_tracker_review r
      WHERE r.status<>'imported' AND (? IS NULL OR r.public_pilot_id=?) AND (? IS NULL OR r.program_id=? OR r.program_id IS NULL)
        AND (r.training_date IS NULL OR ? IS NULL OR r.training_date BETWEEN ? AND ?)
        AND (?='all' OR EXISTS (
          SELECT 1 FROM users u JOIN vuscg_training_enrollments e ON e.user_id=u.id JOIN vuscg_training_programs pg USING(program_id)
          WHERE u.pilot_id=r.public_pilot_id AND (r.program_id IS NULL OR r.program_id=e.program_id)
            AND (? IS NULL OR e.program_id=?) AND ${enrollState}=?))
      ORDER BY r.dataset,r.source_id`, [scope.pilot, scope.pilot, scope.program, scope.program, scope.start, scope.start, scope.end,
      scope.status, scope.program, scope.program, scope.status]);
    await connection.commit();
    if (Date.now() >= deadline) throw new TrainingError('The report timed out. Narrow the pilot, program, or date range.');
    return { enrollments, signoffs, qualifications, archived };
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error.code === 'ER_QUERY_TIMEOUT' || error.errno === 3024) throw new TrainingError('The report query timed out. Narrow the scope.');
    throw error;
  } finally {
    // Destroy the dedicated session so query limits and snapshot settings never reach operational callers.
    connection.destroy();
  }
}

function safeCell(value) {
  if (value == null) return '""';
  let clean = String(value).replace(/\u0000/g, '');
  if (typeof value !== 'number' && (/^[\p{White_Space}\p{Cf}\p{Cc}]*[=+@-]/u.test(clean) || /^[\t\r\n]/.test(clean))) clean = "'" + clean;
  return '"' + clean.replaceAll('"', '""') + '"';
}

function writeZip(sheets, limit = MAX_BYTES) {
  const files = {};
  let bytes = 0;
  for (const [name, rows] of Object.entries(sheets)) {
    if (rows.length > MAX_ROWS + 1) throw new TrainingError('The audit report exceeds the row limit. Narrow the scope.');
    const lines = [];
    for (const row of rows) {
      const line = row.map(safeCell).join(',') + '\r\n';
      bytes += Buffer.byteLength(line);
      if (bytes > 24 * 1024 * 1024) throw new TrainingError('The audit report is too large. Narrow the scope.');
      lines.push(line);
    }
    files[name + '.csv'] = Buffer.from('\uFEFF' + lines.join(''));
  }
  const zip = Buffer.from(zipSync(files, { level: 4 }));
  if (zip.length > Math.min(limit, MAX_BYTES)) throw new TrainingError('The complete ZIP exceeds the Discord upload limit. Narrow the scope.');
  return zip;
}

const cid = id => id == null ? '' : 'C' + id;
const provenance = entry => entry ? [entry.dataset, entry.sourceId].filter(Boolean).join(' / ') : '';
function trainingEvidence(row) {
  if (row.source === 'import') return row.provenance?.instructorUserId && row.instructor_name
    ? 'Reviewed historical signoff; instructor identity mapped' : 'Historical signoff; current instructor identity unverified';
  if (row.source === 'pirep' && !row.accepted_pirep) return 'Staff signoff; report acceptance or ownership unavailable at export';
  if (row.linked_instructor) return row.instructor_name ? 'Staff signoff with recorded Discord attribution' :
    'Staff signoff with recorded Discord attribution; current identity unresolved';
  return 'Instructor attribution unverified';
}

function assemble(data, scope, actor, id, staffName, now = new Date()) {
  const summaries = [[
    'Pilot name','CID','Program','Enrollment status now','Configured lessons','Curriculum confirmed','Configured lessons passed now',
    'First effective training date','Last effective training date','Recorded duration in period','Recorded minutes in period',
    'Attempts with unknown duration in period','Qualification currently held','Qualification effective date','Qualification reviewer',
    'Completion recorded UTC','Completion qualification event','Historical attribution','Enrollment recorded UTC',
  ]];
  const details = [[
    'Pilot name','CID','Program','Lesson ID','Lesson name','Effective training date','Report inclusion','Outcome','Instructor name',
    'Instructor CID','Original historical instructor','Recorded training duration','Recorded training minutes','Duration evidence',
    'Accepted PIREP reference','Current PIREP flight duration (separate)','Original PIREP reference','Record ID','Record entered UTC',
    'Record source','Import dataset / source','Snapshot archived UTC','Voided UTC','Voided by CID','Duration corrections','Training evidence',
  ]];
  const history = [[
    'Pilot name','CID','Qualification','Program scope','Action','Effective date','Report inclusion','Reviewer name','Reviewer CID',
    'Event recorded UTC','Event ID','Historical import reference','Currently held','Current event ID',
  ]];
  const exceptions = [['Pilot name','CID','Program','Effective date','Category','Record or qualification event','Import dataset / source']];
  const byProgram = new Map();
  const current = new Map();
  const byPilotAwards = new Map();
  const groups = new Map();
  let minutes = 0;
  let withDuration = 0;
  let primarySignoffs = 0;
  for (const row of data.signoffs) {
    const inPeriod = within(row.training_date, scope);
    const k = key(row.user_id, row.program_id);
    if (!groups.has(k)) groups.set(k, { minutes: 0, known: 0, missing: 0, imported: 0, any: 0 });
    const group = groups.get(k);
    group.any++;
    if (row.source === 'import') group.imported++;
    if (inPeriod) {
      primarySignoffs++;
      if (!row.voided_at && row.duration_minutes == null) group.missing++;
      if (!row.voided_at && row.duration_minutes != null) {
        group.minutes += Number(row.duration_minutes);
        group.known++;
        minutes += Number(row.duration_minutes);
        withDuration++;
      }
    }
    if (!row.voided_at && row.outcome === 'passed') {
      if (!byProgram.has(k)) byProgram.set(k, []);
      byProgram.get(k).push(row.training_date);
    }
    const source = provenance(row.provenance);
    details.push([
      row.name,cid(row.pilot_id),row.program_name,row.lesson_id,row.lesson_name,row.training_date,
      inPeriod ? 'Reporting period' : 'Prior qualification evidence',row.outcome,row.instructor_name,cid(row.instructor_pilot_id),
      row.provenance?.instructorText,durationLabel(row.duration_minutes),row.duration_minutes,row.duration_minutes == null ? 'Unknown' :
        row.corrections ? 'Staff-recorded correction' : 'Staff-recorded training time',row.accepted_pirep,
      row.pirep_minutes == null ? '' : durationLabel(row.pirep_minutes),row.pirep_id,row.record_id,row.entered_at,row.source,
      source,row.archived_at,row.voided_at,cid(row.voided_by_pilot_id),row.corrections,trainingEvidence(row),
    ]);
    for (const category of [!row.instructor_name && 'unresolved_instructor_identity',
      !row.voided_at && row.duration_minutes == null && 'missing_recorded_duration', row.pirep_id && !row.accepted_pirep && 'pirep_evidence_unavailable'].filter(Boolean)) {
      exceptions.push([row.name,cid(row.pilot_id),row.program_name,row.training_date,category,row.record_id,source]);
    }
  }
  for (const row of data.qualifications) {
    const scopeKey = key(row.user_id, row.qualification_id + ':' + row.program_id);
    if (!byPilotAwards.has(String(row.user_id))) byPilotAwards.set(String(row.user_id), []);
    if (row.held && row.event_id === row.last_event_id) {
      current.set(scopeKey, row);
      byPilotAwards.get(String(row.user_id)).push(row);
    }
    history.push([row.name,cid(row.pilot_id),row.qualification_name,row.program_id,row.action,row.effective_date,
      within(row.effective_date, scope) ? 'Reporting period' : row.effective_date > scope.end ? 'Current award after period' : 'Prior qualification history',
      row.reviewer_name,cid(row.reviewer_pilot_id),row.entered_at,row.event_id,provenance(row.provenance),
      row.held ? 'Yes' : 'No',row.last_event_id]);
    const program = row.qualification_id === 'mr' ? row.program_id : row.qualification_id;
    const mapped = qualificationForProgram(program);
    const evidence = mapped?.id === row.qualification_id && byProgram.get(key(row.user_id, program))?.some(date => date <= row.effective_date);
    if (row.action === 'grant' && !evidence) exceptions.push([row.name,cid(row.pilot_id),program,row.effective_date,
      'qualification_without_matching_detailed_training_evidence',row.event_id,provenance(row.provenance)]);
  }
  for (const row of data.enrollments) {
    const group = groups.get(key(row.user_id, row.program_id));
    const mapped = qualificationForProgram(row.program_id);
    const award = mapped && current.get(key(row.user_id, mapped.id + ':' + mapped.scope));
    summaries.push([row.name,cid(row.pilot_id),row.program_name,row.status,row.configured,row.curriculum_complete ? 'Yes' : 'No',row.passed,
      row.training_start,row.training_last,group?.known ? durationLabel(group.minutes) : 'Not recorded',group?.known ? group.minutes : null,
      group?.missing ?? 0,award?.qualification_name,award?.effective_date,award ? [award.reviewer_name,cid(award.reviewer_pilot_id)].filter(Boolean).join(' · ') : '',
      row.completed_at,row.completion_qualification_event_id,group?.imported ? `${group.imported} historical signoff(s) in export` :
        group?.any ? 'Staff signoffs' : 'No signoffs in export',row.enrollment_recorded]);
    if (award) byPilotAwards.set(String(row.user_id), byPilotAwards.get(String(row.user_id)).filter(item => item.event_id !== award.event_id));
  }
  for (const awards of byPilotAwards.values()) for (const row of awards) {
    summaries.push([row.name,cid(row.pilot_id),row.program_id || 'Organization-wide', 'Qualification only',null,null,null,null,null,
      'Not recorded',null,0,row.qualification_name,row.effective_date,
      [row.reviewer_name,cid(row.reviewer_pilot_id)].filter(Boolean).join(' · '),null,null,provenance(row.provenance),null]);
  }
  for (const row of data.archived) {
    const source = [row.dataset,row.source_id].join(' / ');
    exceptions.push(['',cid(row.public_pilot_id),row.program_id,row.training_date,row.status,row.result_id,source]);
    if (row.unsupported_duration) exceptions.push(['',cid(row.public_pilot_id),row.program_id,row.training_date,
      'unsupported_legacy_duration_claim',row.result_id,source]);
  }
  const counts = { summary: summaries.length - 1, signoffs: details.length - 1, period_signoffs: primarySignoffs,
    qualifications: history.length - 1, exceptions: exceptions.length - 1, recorded_minutes: minutes, attempts_with_duration: withDuration };
  const metadata = [
    ['Field','Value'],['Organization','Virtual United States Coast Guard (vUSCG)'],['Title','Annual training audit export'],
    ['Export ID',id],['Report version','1'],['Database source','phpVMS/MySQL training tables'],['Generated UTC',now.toISOString()],
    ['Exporting reviewer',staffName],['Exporting reviewer CID',cid(actor.pilotId)],['Period',scope.start ? scope.start + '..' + scope.end : 'All time'],
    ['Pilot filter',scope.pilot ? cid(scope.pilot) : 'All'],['Program filter',scope.program || 'All'],['Enrollment status filter',scope.status],
    ...Object.entries(counts),
    ['Effective dates','Inclusive training dates and qualification effective dates, distinct from UTC entry and snapshot archive timestamps.'],
    ['Prior context','Earlier signoffs supporting grants are itemized separately. Current awards can be shown after the reporting period.'],
    ['Recorded hours','Sum of explicit training minutes on nonvoided signoffs inside the period. PIREP flight time is separate and never added.'],
    ['Enrollment snapshot','Status, configured slots and credit reflect the current database. Earliest and latest dates come from nonvoided signoffs.'],
    ['Historical evidence','Legacy flags and unresolved archived rows are claims for review. Mapped identities do not independently verify the original flight.'],
    ['Exceptions','Archive rows without a usable date or track remain visible when scope can be determined. Unknown pilot rows require all pilots and statuses.'],
  ];
  return { sheets: { '01-Pilot Training Summary': summaries,'02-Detailed Training Signoffs': details,
    '03-Qualification History': history,'04-Exceptions and Missing Evidence': exceptions,'05-Report Metadata': metadata }, counts };
}

async function exportAudit(db, actor, request, scope, deliver) {
  staff(actor);
  const requestId = snowflake(request);
  const id = randomUUID();
  const reviewer = await first(db, 'SELECT name FROM users WHERE id=? AND pilot_id=?', [actor.id, pilotNumber(actor.pilotId)]);
  if (!reviewer) throw new TrainingError('Your verified pilot identity changed.');
  const [insert] = await db.execute(`INSERT INTO vuscg_training_audit_exports
    (export_id,request_id,actor_user_id,actor_pilot_id,scope,created_at,updated_at) VALUES (?,?,?,?,?,UTC_TIMESTAMP(6),UTC_TIMESTAMP(6))
    ON DUPLICATE KEY UPDATE export_id=vuscg_training_audit_exports.export_id`,
  [id, requestId, actor.id, actor.pilotId, JSON.stringify(scope)]);
  if (!insert.affectedRows) throw new TrainingError('This export request was already processed. Start a fresh export if needed.');
  // Recheck the stored request ID because mysql2 can report the no-op as affected under CLIENT_FOUND_ROWS.
  const receipt = await first(db, 'SELECT export_id FROM vuscg_training_audit_exports WHERE request_id=?', [requestId]);
  if (receipt?.export_id !== id) throw new TrainingError('This export request was already processed. Start a fresh export if needed.');
  if (activeExports >= 2) {
    await db.execute(`UPDATE vuscg_training_audit_exports SET status='failed',updated_at=UTC_TIMESTAMP(6) WHERE export_id=?`, [id]);
    throw new TrainingError('Audit export is busy. Try again after a current export finishes.');
  }
  activeExports++;
  try {
    const data = await readAudit(db, scope);
    const { sheets, counts } = assemble(data, scope, actor, id, reviewer.name);
    const zip = writeZip(sheets);
    await db.execute(`UPDATE vuscg_training_audit_exports SET status='generated',counts=?,updated_at=UTC_TIMESTAMP(6) WHERE export_id=?`,
      [JSON.stringify(counts), id]);
    await deliver({ id, zip, counts });
    await db.execute(`UPDATE vuscg_training_audit_exports SET status='delivered',updated_at=UTC_TIMESTAMP(6) WHERE export_id=?`, [id])
      .catch(error => logFailure('Training audit delivery status could not be saved:', error));
    return id;
  } catch (error) {
    await db.execute(`UPDATE vuscg_training_audit_exports SET status='failed',updated_at=UTC_TIMESTAMP(6) WHERE export_id=?`, [id]).catch(() => {});
    throw error;
  } finally {
    activeExports--;
  }
}

module.exports = { auditScope, readAudit, assemble, writeZip, safeCell, exportAudit };
