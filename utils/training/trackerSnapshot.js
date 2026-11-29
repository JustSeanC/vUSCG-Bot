const { createHash } = require('node:crypto');
const { readSheet } = require('read-excel-file/node');
const { unzipSync } = require('fflate');
const { csvRows, sourceIdentifier } = require('./import');
const { TrainingError, pilotNumber, trainingDate, text } = require('./validation');

const MAX_SNAPSHOT = 2 * 1024 * 1024;
const claimColumns = ['mr', 'ip', 'dlq', 'hitron', 'blackjack', 'mq9'];
const checksum = bytes => createHash('sha256').update(bytes).digest('hex');
const rawText = value => value instanceof Date ? value.toISOString() : String(value ?? '');
const clean = value => rawText(value).trim();
const present = value => clean(value) !== '';

function publicNumber(value) {
  try { return pilotNumber(value); } catch { return null; }
}

function boundWorkbook(bytes) {
  let total = 0;
  let entries = 0;
  const parts = unzipSync(bytes, { filter: file => {
    total += file.originalSize;
    if (++entries > 200 || total > 16 * 1024 * 1024) throw new TrainingError('The workbook expands beyond the safe import limits.');
    return /^xl\/worksheets\/[^/]+\.xml$/i.test(file.name);
  } });
  for (const part of Object.values(parts)) {
    for (const [, column, row] of Buffer.from(part).toString('utf8').matchAll(/<(?:\w+:)?c\s[^>]*?\br=["']([A-Z]+)(\d+)["']/g)) {
      if (column.length > 2 || Number(row) > 10000) throw new TrainingError('Save a compact workbook or export the LOG tab as CSV.');
    }
  }
}

async function parseSnapshot(bytes, format) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_SNAPSHOT) {
    throw new TrainingError('Supply a nonempty LOG worksheet CSV or XLSX workbook of at most 2 MiB.');
  }
  let rows;
  if (format === 'csv') rows = csvRows(new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, ''));
  else if (format === 'xlsx') {
    try {
      boundWorkbook(bytes);
      rows = await readSheet(new Uint8Array(bytes), 'LOG', { trim: false });
    } catch (error) {
      if (error instanceof TrainingError) throw error;
      throw new TrainingError('The XLSX could not be read safely. Check that it contains a LOG worksheet or use its UTF-8 CSV export.');
    }
  } else throw new TrainingError('Use a LOG CSV or an XLSX workbook.');
  if (rows.length > 10000) throw new TrainingError('Use a snapshot of no more than 10,000 worksheet rows.');
  const expected = ['PILOT ID', 'PILOT', 'TRACK', 'ACTIVE'];
  for (let i = 1; i <= 9; i++) expected.push('FLIGHT ' + i, null);
  expected.push(...claimColumns.map(column => column.toUpperCase()));
  const headers = rows.map((row, index) => expected.every((value, col) =>
    value == null || clean(row[col]).toUpperCase() === value) ? index : -1).filter(index => index !== -1);
  if (headers.length !== 1) throw new TrainingError('Expected exactly one LOG header with the documented columns A through AB.');

  const counts = { pilot_rows: 0, distinct_pilots: 0, rw_fw: 0, missing_track: 0, nonblank_date_cells: 0,
    missing_instructor: 0, invalid_pilot_rows: 0, valid_dates: 0, invalid_date_cells: 0,
    flags_yes: Object.fromEntries(claimColumns.map(column => [column, 0])) };
  const pilots = new Set();
  const entries = [];
  for (let index = headers[0] + 1; index < rows.length; index++) {
    const row = rows[index];
    if (!row.some(present)) continue;
    const pilot = publicNumber(clean(row[0]));
    const prefix = 'LOG:' + (index + 1);
    const track = clean(row[2]).toLowerCase();
    const base = { pilot, originalPilotId: rawText(row[0]), originalTrack: rawText(row[2]), legacyActive: rawText(row[3]), row: index + 1 };
    if (!pilot) {
      counts.invalid_pilot_rows++;
      entries.push({ ...base, kind: 'row', sourceId: prefix, status: 'invalid_pilot_id' });
      continue;
    }
    counts.pilot_rows++;
    pilots.add(pilot);
    if (track === 'rw/fw') counts.rw_fw++;
    if (!track) counts.missing_track++;
    for (let lesson = 1; lesson <= 9; lesson++) {
      const index = 4 + 2 * (lesson - 1);
      const date = row[index];
      const instructor = row[index + 1];
      const effective = dateFromCell(date);
      if (present(date)) {
        counts.nonblank_date_cells++;
        if (!present(instructor)) counts.missing_instructor++;
        if (effective) counts.valid_dates++;
        else counts.invalid_date_cells++;
      }
      if (present(date) || present(instructor)) entries.push({
        ...base, kind: 'attempt', lesson: 'flight-' + lesson, sourceId: prefix + ':flight-' + lesson,
        originalDate: rawText(date), originalInstructor: rawText(instructor), date: effective,
        unsupportedDuration: !effective && /\b(?:hours?|hrs?|minutes?|mins?)\b/i.test(rawText(date)),
      });
    }
    for (const [index, qualification] of claimColumns.entries()) {
      const flag = clean(row[22 + index]).toUpperCase();
      if (flag === 'YES') counts.flags_yes[qualification]++;
      if (flag && flag !== 'NO') entries.push({
        ...base, kind: 'claim', qualification, originalFlag: rawText(row[22 + index]), sourceId: prefix + ':' + qualification,
      });
    }
  }
  counts.distinct_pilots = pilots.size;
  return { counts, entries, format, sha256: checksum(bytes) };
}

function dateFromCell(value) {
  if (value instanceof Date) value = value.toISOString().slice(0, 10);
  const raw = clean(value);
  const date = raw.replace(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/, (_, y, m, d) => `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`)
    .replace(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, (_, m, d, y) => `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`);
  try { return trainingDate(date); } catch { return null; }
}

function reviewMappings(snapshot, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TrainingError('Use a review mapping object keyed by source ID.');
  const ids = new Set(snapshot.entries.map(entry => entry.sourceId));
  const accepted = new Map();
  for (const [key, decision] of Object.entries(raw).sort(([a], [b]) => a.localeCompare(b))) {
    sourceIdentifier(key);
    if (!ids.has(key) || !decision || typeof decision !== 'object' || Array.isArray(decision) ||
        Object.keys(decision).some(k => !['program', 'instructor', 'date', 'evidence'].includes(k))) {
      throw new TrainingError('A review mapping references an unknown source row or field.');
    }
    const program = String(decision.program ?? '').toLowerCase();
    if (program && !['rw', 'fw'].includes(program)) throw new TrainingError('A reviewed flight track must be RW or FW.');
    const instructor = decision.instructor == null ? null : pilotNumber(decision.instructor);
    const date = decision.date == null ? null : trainingDate(decision.date);
    const evidence = text(decision.evidence, 'Verified evidence reference', true);
    accepted.set(key, { program, instructor, date, evidence });
  }
  return accepted;
}

module.exports = { MAX_SNAPSHOT, checksum, parseSnapshot, reviewMappings };
