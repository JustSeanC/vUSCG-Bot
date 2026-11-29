const { test } = require('node:test');
const assert = require('node:assert/strict');
const { zipSync, unzipSync } = require('fflate');
const { parseSnapshot, reviewMappings } = require('../utils/training/trackerSnapshot');
const { auditScope, writeZip, safeCell, exportAudit } = require('../utils/training/auditExport');
const { durationMinutes, durationLabel } = require('../utils/training/validation');

const headers = ['PILOT ID','PILOT','TRACK','ACTIVE', ...Array.from({ length: 9 }, (_, i) => ['FLIGHT ' + (i + 1), '']).flat(),
  'MR','IP','DLQ','HITRON','BLACKJACK','MQ9'];
const verified = '7400,Fixture,RW/FW,YES,2026-01-01,C03,invalid,,2026-02-20,';

test('tracker CSV inventories the physical header and rows, retains raw exceptions, and never interprets an empty lesson', async () => {
  const csv = Buffer.from(['Tracker heading', headers.join(','), verified].join('\r\n'));
  const result = await parseSnapshot(csv, 'csv');
  assert.equal(result.counts.nonblank_date_cells, 3);
  assert.equal(result.counts.valid_dates, 2);
  assert.equal(result.counts.missing_instructor, 2);
  assert.equal(result.counts.rw_fw, 1);
  assert.equal(result.entries.length, 3);
  assert.equal(result.entries[0].sourceId, 'LOG:3:flight-1');
  assert.equal(result.entries[0].originalInstructor, 'C03');
  assert.equal(result.entries[1].date, null);
  assert.throws(() => reviewMappings(result, { 'LOG:9:flight-2': { program: 'rw', evidence: 'Fixture' } }), /unknown/);
  assert.throws(() => reviewMappings(result, { 'LOG:3:flight-1': { program: 'rw' } }), /evidence/);
  await assert.rejects(parseSnapshot(Buffer.from(headers.join(',').replace('FLIGHT 5', 'CHANGED')), 'csv'), /header/);
});

test('an XLSX archive reads only the LOG tab for import and preserves physical row IDs', async () => {
  const wrap = (columns, row) => columns.map((value, i) => {
    if (!value) return '';
    const col = i < 26 ? String.fromCharCode(65 + i) : 'A' + String.fromCharCode(65 + i - 26);
    return `<c r="${col}${row}" t="inlineStr"><is><t>${value}</t></is></c>`;
  }).join('');
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const relations = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const file = Buffer.from(zipSync(Object.fromEntries(Object.entries({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    'xl/workbook.xml': `<workbook xmlns="${main}" xmlns:r="${relations}"><sheets><sheet name="LOG" sheetId="1" r:id="rId1"/><sheet name="DASHBOARD" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relations}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${relations}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${main}"><sheetData><row r="2">${wrap(headers, 2)}</row><row r="5">${wrap(['7400','Fixture','RW','YES','2026-01-01','C7421'], 5)}</row></sheetData></worksheet>`,
    'xl/worksheets/sheet2.xml': `<worksheet xmlns="${main}"><sheetData><row r="1">${wrap(['ignored'], 1)}</row></sheetData></worksheet>`,
  }).map(([name, value]) => [name, Buffer.from(value)]))));
  const result = await parseSnapshot(file, 'xlsx');
  assert.deepEqual(result.entries.map(row => row.sourceId), ['LOG:5:flight-1']);
  assert.equal(result.entries[0].originalInstructor, 'C7421');
});

test('report scope, duration and ZIP encoding enforce hard limits and spreadsheet safety', async () => {
  assert.deepEqual(auditScope({ period: '2026', pilot: 'C7400', program: 'RW', status: 'completed' }),
    { start: '2026-01-01', end: '2026-12-31', pilot: '7400', program: 'rw', status: 'completed' });
  assert.throws(() => auditScope({ period: '2026-02-29..2026-03-01' }), /calendar/);
  assert.throws(() => auditScope({ period: '2026-03-02..2026-03-01' }), /before/);
  assert.throws(() => auditScope({ period: 'all', status: 'enrolled' }), /enrollment status/);
  assert.equal(durationMinutes('90'), 90);
  assert.equal(durationLabel(90), '1 h 30 min');
  assert.equal(durationMinutes(null), null);
  assert.throws(() => durationMinutes('12.5'), /whole minutes/);
  for (const value of ['=SUM(1)', '+cmd', '-1+1', '@test', '  \uFEFF=1', '\tname', '\nname']) {
    assert.ok(safeCell(value).startsWith('"\''));
  }
  const zip = writeZip({ Test: [['a','b'],['=1','comma,"quoted"']] });
  assert.equal(Buffer.from(unzipSync(zip)['Test.csv']).toString(), '\uFEFF"a","b"\r\n"\'=1","comma,""quoted"""\r\n');
  assert.throws(() => writeZip({ Test: [[1]] }, 10), /upload limit/);
  await assert.rejects(exportAudit({}, { role: 'instructor_pilot' }), /Only Command Staff/);
});
