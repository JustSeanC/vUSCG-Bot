const { readFile, stat } = require('node:fs/promises');
const { extname } = require('node:path');
const { parseArgs } = require('node:util');
const { createStrictPool } = require('../utils/databasePool');
const { parseSnapshot, MAX_SNAPSHOT } = require('../utils/training/trackerSnapshot');
const { buildPlan, applyPlan, summarize } = require('../utils/training/trackerImport');
const { TrainingError } = require('../utils/training/validation');

async function boundedFile(path, max = MAX_SNAPSHOT) {
  const info = await stat(path);
  if (!info.isFile() || info.size > max) throw new TrainingError('Supply a local input file within the documented size limit.');
  return readFile(path);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: { dataset: { type: 'string' }, mappings: { type: 'string' },
      apply: { type: 'string' }, inventory: { type: 'boolean' } },
  });
  if (positionals.length !== 1 || (!values.inventory && !values.dataset) || (values.inventory && (values.apply || values.mappings))) {
    throw new TrainingError('Use --inventory or --dataset <stable-id> [--mappings review.json] [--apply approval.json] with a local LOG CSV/XLSX.');
  }
  const [path] = positionals;
  const bytes = await boundedFile(path);
  const snapshot = await parseSnapshot(bytes, extname(path).toLowerCase().slice(1));
  if (values.inventory) {
    console.log(JSON.stringify({ mode: 'inventory', snapshot_sha256: snapshot.sha256, source_counts: snapshot.counts }, null, 2));
    return;
  }
  require('dotenv').config();
  const { DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME } = process.env;
  const port = Number(DB_PORT || 3306);
  if (!DB_HOST || !DB_USER || !DB_NAME || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TrainingError('Configure the explicit target training database.');
  }
  const db = createStrictPool({ host: DB_HOST, port, user: DB_USER, password: DB_PASSWORD, database: DB_NAME, timezone: 'Z' });
  try {
    const [[{ id }]] = await db.query('SELECT @@SERVER_UUID AS id');
    const target = { host: DB_HOST, port, database: DB_NAME, server_uuid: id };
    const approval = values.apply ? JSON.parse(await boundedFile(values.apply)) : null;
    if (values.apply && (!approval?.target || Object.keys(target).some(key => approval.target[key] !== target[key]))) {
      throw new TrainingError('The approval file does not identify the configured database target.');
    }
    const mappings = values.mappings ? JSON.parse(await boundedFile(values.mappings)) : {};
    const plan = await buildPlan(db, snapshot, values.dataset, mappings);
    const report = approval ? await applyPlan(db, plan, bytes, approval) : summarize(plan, 'dry-run');
    console.log(JSON.stringify({ target, ...report }, null, 2));
    if (report.stopped) process.exitCode = 1;
    else if (approval && report.rows.some(row => Object.hasOwn(approval.selected, row.sourceId) &&
        !['imported', 'staged', 'existing', 'duplicate', 'already_qualified'].includes(row.status))) process.exitCode = 2;
  } finally {
    await db.end();
  }
}

if (require.main === module) main().catch(error => {
  console.error(error instanceof TrainingError ? error.message : `Tracker import failed (${error.code || error.name}).`);
  process.exitCode = 1;
});
