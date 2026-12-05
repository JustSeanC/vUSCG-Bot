const { importQualifications } = require('../../scripts/import-qualifications');
const service = require('./service');
const { sourceIdentifier } = require('./import');
const { checksum, reviewMappings } = require('./trackerSnapshot');
const { TrainingError, pilotNumber, text } = require('./validation');

async function person(db, cid, lock = false) {
  const [rows] = await db.execute(`SELECT CAST(id AS CHAR) AS id,pilot_id FROM users WHERE pilot_id=? LIMIT 2${lock ? ' LOCK IN SHARE MODE' : ''}`, [cid]);
  return rows.length === 1 ? rows[0] : null;
}

function flightTrack(entry, mapping) {
  const original = entry.originalTrack.trim().toLowerCase();
  if (['rw', 'fw'].includes(original)) return !mapping?.program || mapping.program === original ? original : null;
  return mapping?.program || null;
}

async function evaluateCandidate(entry, mapping, lookup, dataset, snapshot) {
  const program = entry.kind === 'attempt' ? flightTrack(entry, mapping)
    : entry.qualification === 'mr' ? mapping?.program || null : entry.qualification;
  const row = { ...entry, program, status: entry.status };
  if (row.status) return row;
  const pilot = await lookup(entry.pilot);
  if (!pilot) return { ...row, status: 'unresolved_pilot' };
  if (entry.kind === 'claim') {
    if (entry.originalFlag.trim().toUpperCase() !== 'YES') return { ...row, status: 'nonstandard_qualification_flag' };
    if (entry.qualification === 'mr' && !program) return { ...row, status: 'qualification_scope_review' };
    if (!mapping?.date) return { ...row, status: 'qualification_evidence_review' };
    const scope = entry.qualification === 'mr' ? program : '';
    if (scope === '' && mapping.program) return { ...row, status: 'qualification_scope_review' };
    return { ...row, pilotUser: pilot.id, date: mapping.date, claim: {
      source_id: entry.sourceId, pilot_id: entry.pilot, qualification_id: entry.qualification, program: scope,
      date: mapping.date, review: mapping.evidence, tracker_label: entry.sourceId, flag: 'YES',
    } };
  }

  if (!entry.date) return { ...row, status: entry.originalDate.trim() ? 'invalid_date' : 'missing_date' };
  if (!program) return { ...row, status: 'ambiguous_track' };
  const original = entry.originalInstructor.trim();
  const exact = /^(?:C)?[1-9][0-9]{3,14}$/i.test(original) ? pilotNumber(original) : null;
  const cid = mapping?.instructor ?? exact;
  if (!cid) return { ...row, status: original ? 'unresolved_instructor' : 'missing_instructor' };
  const instructor = await lookup(cid);
  if (!instructor) return { ...row, status: 'unresolved_instructor' };
  if (mapping?.date && mapping.date !== entry.date) return { ...row, status: 'conflicting_date' };
  const record = service.prepareRecord(pilot, { programId: program, lessonId: entry.lesson, date: entry.date, outcome: 'passed' }, {
    source: 'import', actor: { pilotId: cid }, provenance: {
      dataset, sourceId: entry.sourceId, snapshotSha256: snapshot.sha256, originalTrack: entry.originalTrack,
      originalDate: entry.originalDate, instructorText: entry.originalInstructor, instructorUserId: instructor.id,
      evidence: mapping?.evidence ?? null,
    },
  });
  return { ...row, pilotUser: pilot.id, instructorUser: instructor.id, instructorCid: cid, record };
}

async function currentClaim(db, row) {
  return service.first(db, `SELECT active FROM vuscg_training_qualification_status
    WHERE user_id=? AND qualification_id=? AND program_id=?`, [row.pilotUser, row.claim.qualification_id, row.claim.program]);
}

async function buildPlan(db, snapshot, dataset, rawMappings = {}) {
  sourceIdentifier(dataset);
  const mappings = reviewMappings(snapshot, rawMappings);
  const known = new Map();
  const lookup = async cid => {
    if (!known.has(cid)) known.set(cid, await person(db, cid));
    return known.get(cid);
  };
  const rows = [];
  for (const entry of snapshot.entries) {
    rows.push(await evaluateCandidate(entry, mappings.get(entry.sourceId), lookup, dataset, snapshot));
  }
  const attempts = new Map();
  for (const row of rows) {
    if (!row.record) continue;
    const record = row.record;
    const key = JSON.stringify([record.userId, record.programId, record.lessonId, record.date]);
    if (!attempts.has(key)) attempts.set(key, []);
    attempts.get(key).push(row);
  }
  for (const group of attempts.values()) {
    if (new Set(group.map(row => row.instructorUser)).size > 1) {
      for (const row of group) row.status = 'conflicting_snapshot_attempt';
    } else {
      for (const row of group.slice(1)) row.status = 'duplicate_snapshot_attempt';
    }
  }
  for (const row of rows) {
    if (row.status) continue;
    if (row.record) {
      try {
        const inspection = await service.inspectTrackerRecord(db, row.record);
        row.status = inspection.status;
        row.resultId = inspection.recordId;
      } catch (error) {
        if (!(error instanceof TrainingError)) throw error;
        row.status = 'requires_record_review';
        row.detail = error.message;
      }
    } else if (row.claim) {
      row.status = (await currentClaim(db, row))?.active ? 'already_qualified' : 'claim_ready';
    }
    row.approval = checksum(JSON.stringify([snapshot.sha256, dataset, row.sourceId, row.pilotUser,
      row.record?.payloadHash ?? row.claim]));
  }
  return { dataset, snapshot, rows };
}

function reportRows(rows) {
  return rows.map(({ record, claim, pilotUser, instructorUser, ...row }) => row);
}

function summarize(plan, mode, stop) {
  const counts = {};
  for (const row of plan.rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return { mode, dataset: plan.dataset, snapshot_sha256: plan.snapshot.sha256, source_counts: plan.snapshot.counts,
    counts, ...(stop && { stopped: stop }), rows: reportRows(plan.rows) };
}

async function saveReview(connection, dataset, row, reference) {
  const evidence = JSON.stringify({ originalDate: row.originalDate ?? null, originalInstructor: row.originalInstructor ?? null,
    originalTrack: row.originalTrack, originalFlag: row.originalFlag ?? null, legacyActive: row.legacyActive,
    reference, detail: row.detail ?? null, stagedQualification: row.qualification ?? null, unsupportedDuration: row.unsupportedDuration ?? false });
  await connection.execute(`INSERT INTO vuscg_training_tracker_review
    (dataset,source_id,public_pilot_id,program_id,training_date,kind,status,evidence,result_id,reviewed_at)
    VALUES (?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(6))
    ON DUPLICATE KEY UPDATE
      reviewed_at=IF(status IN ('imported','staged'),reviewed_at,VALUES(reviewed_at)),
      result_id=IF(status IN ('imported','staged'),result_id,VALUES(result_id)),
      evidence=IF(status IN ('imported','staged'),evidence,VALUES(evidence)),
      program_id=IF(status IN ('imported','staged'),program_id,VALUES(program_id)),
      training_date=IF(status IN ('imported','staged'),training_date,VALUES(training_date)),
      status=IF(status IN ('imported','staged'),status,VALUES(status))`,
  [dataset, row.sourceId, row.pilot ?? null, row.program ?? null, row.date ?? null, row.kind, row.status, evidence, row.resultId ?? null]);
}

async function applyRow(connection, row, dataset) {
  const pilot = await person(connection, row.pilot, true);
  if (pilot?.id !== row.pilotUser) return { ...row, status: 'pilot_changed' };
  if (row.record) {
    const instructor = await person(connection, row.instructorCid, true);
    if (instructor?.id !== row.instructorUser) return { ...row, status: 'instructor_changed' };
    const result = await service.writeTrackerRecord(connection, row.record);
    return { ...row, status: result.status ?? (result.created ? 'imported' : 'existing'), resultId: result.recordId };
  }
  if ((await currentClaim(connection, row))?.active) return { ...row, status: 'already_qualified' };
  const [result] = await importQualifications(connection, [row.claim], { dataset, stage: true });
  if (result.status === 'rejected') return { ...row, status: 'requires_qualification_review', detail: result.reason };
  return { ...row, status: 'staged', resultId: result.candidateId };
}

async function applyPlan(db, plan, bytes, approval) {
  if (approval?.snapshot_sha256 !== plan.snapshot.sha256 || checksum(bytes) !== plan.snapshot.sha256 ||
      approval.dataset !== plan.dataset || !approval.selected || typeof approval.selected !== 'object' || Array.isArray(approval.selected)) {
    throw new TrainingError('Approval must identify the exact frozen snapshot, dataset, and selected row tokens.');
  }
  const reference = text(approval.review_ref, 'Approval reference', true);
  const rowsById = new Map(plan.rows.map(row => [row.sourceId, row]));
  const selected = new Map(Object.entries(approval.selected));
  if (!selected.size) throw new TrainingError('Select at least one reviewed row.');
  for (const [id, token] of selected) {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || rowsById.get(id)?.approval !== token) {
      throw new TrainingError('A selected review token no longer matches the source, mapping, or database identity.');
    }
  }
  await service.transaction(db, async connection => {
    await connection.execute(`INSERT INTO vuscg_training_tracker_snapshots
      (dataset,sha256,source_format,source_bytes,archived_at) VALUES (?,?,?,?,UTC_TIMESTAMP(6))
      ON DUPLICATE KEY UPDATE dataset=vuscg_training_tracker_snapshots.dataset`,
    [plan.dataset, plan.snapshot.sha256, plan.snapshot.format, bytes]);
    const saved = await service.first(connection, 'SELECT sha256 FROM vuscg_training_tracker_snapshots WHERE dataset=? FOR UPDATE', [plan.dataset]);
    if (saved?.sha256 !== plan.snapshot.sha256) throw new TrainingError('The dataset name or snapshot digest is already assigned to a different archive.');
  });

  let stopped;
  for (const [index, row] of plan.rows.entries()) {
    const approved = selected.has(row.sourceId);
    try {
      plan.rows[index] = await service.transaction(db, async connection => {
        const current = approved && ['ready', 'existing', 'claim_ready'].includes(row.status)
          ? await applyRow(connection, row, plan.dataset)
          : !approved && ['ready', 'claim_ready'].includes(row.status) ? { ...row, status: 'awaiting_explicit_approval' } : row;
        await saveReview(connection, plan.dataset, current, approved ? reference : null);
        return current;
      });
    } catch (error) {
      if (error instanceof TrainingError) {
        const rejected = { ...row, status: 'changed_since_review', detail: error.message };
        await service.transaction(db, connection => saveReview(connection, plan.dataset, rejected, approved ? reference : null));
        plan.rows[index] = rejected;
        continue;
      }
      stopped = { sourceId: row.sourceId, code: error.code || error.name };
      break;
    }
  }
  return summarize(plan, 'apply', stopped);
}

module.exports = { buildPlan, applyPlan, summarize };
