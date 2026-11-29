const { readFile, stat } = require('node:fs/promises');
const { parseArgs } = require('node:util');
const { createStrictPool } = require('../utils/databasePool');
const { TrainingError } = require('../utils/training/validation');
const { candidates, reconcile } = require('../utils/training/reconcileEnrollments');

async function main() {
  require('dotenv').config();
  const { values } = parseArgs({
    options: { 'pilot-id': { type: 'string' }, apply: { type: 'string' }, 'review-ref': { type: 'string' } },
  });
  if (values.apply ? (!values['review-ref'] || values['pilot-id']) : Boolean(values['review-ref'])) {
    throw new TrainingError('Use [--pilot-id C3270] for a dry run, or --apply <reviewed-json> --review-ref <approval>.');
  }
  const { DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME } = process.env;
  const port = Number(DB_PORT || 3306);
  if (!DB_HOST || !DB_USER || !DB_NAME || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TrainingError('Configure the explicit target training database.');
  }
  const target = { host: DB_HOST, port, database: DB_NAME };
  let reviewed;
  if (values.apply) {
    if ((await stat(values.apply)).size > 16 * 1024 * 1024) throw new TrainingError('Use a reviewed report of at most 16 MiB.');
    reviewed = JSON.parse(await readFile(values.apply, 'utf8'));
    if (reviewed?.mode !== 'dry-run' || reviewed.target?.host !== target.host || reviewed.target?.port !== target.port ||
        reviewed.target?.database !== target.database) throw new TrainingError('The report does not match the configured database target.');
  }
  const db = createStrictPool({ ...target, user: DB_USER, password: DB_PASSWORD });
  try {
    const [[{ identity }]] = await db.query('SELECT @@SERVER_UUID AS identity');
    if (reviewed && reviewed.target.identity !== identity) throw new TrainingError('The report was generated on a different database server.');
    target.identity = identity;
    const rows = reviewed ? await reconcile(db, reviewed.rows, values['review-ref'])
      : await candidates(db, values['pilot-id'] ?? null);
    const counts = reviewed ? { completed: 0, already_recorded: 0, changed: 0 } : { eligible: rows.length };
    if (reviewed) for (const row of rows) counts[row.status]++;
    console.log(JSON.stringify({ mode: reviewed ? 'applied' : 'dry-run', target, counts, rows }, null, 2));
    if (counts.changed) process.exitCode = 2;
  } finally {
    await db.end();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof TrainingError ? error.message : `Training reconciliation failed (${error.code || error.name}).`);
    process.exitCode = 1;
  });
}
