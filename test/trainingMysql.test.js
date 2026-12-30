const { test } = require('node:test');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { tickWatcher } = require('../utils/pendingPireps');
const { requireTrainingIntegrity } = require('../utils/training/schema');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const mysql = require('mysql2/promise');
const { createStrictPool } = require('../utils/databasePool');
const training = require('../utils/training/service');
const qualifications = require('../utils/training/qualifications');
const dashboard = require('../utils/training/dashboard');
const { importQualifications } = require('../scripts/import-qualifications');
const { promoteRank, runGraduations } = require('../utils/training/graduation');
const { Collection, ChannelType, MessageFlags } = require('discord.js');
const { parseInput, importRows } = require('../utils/training/import');

const { saveInstruction, instruction } = require('../utils/training/instructions');
const { prepareResource, changeResource, listResources } = require('../utils/training/materials');
const { tryInstructionDelivery } = require('../utils/training/instructionDelivery');
const trainingCommand = require('../commands/training');
const trainingConfig = require('../commands/trainingConfig');
const activate = require('../commands/activate');
const operations = require('../utils/training/operations');
const lifecycle = require('../utils/training/enrollmentLifecycle');
const reconciliation = require('../utils/training/reconcileEnrollments');

const port = process.env.TRAINING_TEST_MYSQL_PORT;
const version = process.env.TRAINING_TEST_MYSQL_VERSION;
const actor = { discordId: '123456789012345678', pilotId: 11 };

test(`Training against disposable MySQL ${version ?? ''}`.trim(), { skip: !port && 'Set the fixture port and expected version' }, async t => {
  assert.match(port, /^[0-9]+$/);
  assert.ok(['5.7.44', '8.4'].includes(version), 'Set TRAINING_TEST_MYSQL_VERSION to the expected server');
  const mysql57 = version === '5.7.44';
  const sql = relative => readFile(path.join(__dirname, '..', relative), 'utf8');
  const phaseSql = file => sql(`migrations/${mysql57 ? 'mysql57/' : ''}${file}`);
  const options = {
    host: '127.0.0.1', port: Number(port),
    database: 'vuscg_training_test', user: 'training_test', password: 'training_test_local_only',
    connectionLimit: 5, multipleStatements: true, timezone: '-08:00', flags: '-IGNORE_SPACE',
  };
  const db = createStrictPool(options);
  t.after(() => db.end());

  const [[{ detected }]] = await db.query('SELECT VERSION() AS detected');
  assert.match(detected, mysql57 ? /^5[.]7[.]44(?:-|$)/ : /^8[.]4[.]/);
  assert.doesNotMatch(detected, /MariaDB/i);
  t.diagnostic(`Verified MySQL server ${detected}`);

  const [[{ tables }]] = await db.query(`SELECT COUNT(*) AS tables FROM information_schema.tables WHERE table_schema = DATABASE()`);
  assert.equal(tables, 0, 'Start with a new empty disposable fixture database');
  await db.query(`
    CREATE TABLE users (id INT UNSIGNED PRIMARY KEY, pilot_id INT UNSIGNED NOT NULL UNIQUE, name VARCHAR(80), flight_time INT);
    CREATE TABLE pireps (
      id VARCHAR(64) PRIMARY KEY, user_id INT UNSIGNED, state INT, deleted_at DATETIME NULL, vuscg_filing_pending TINYINT NOT NULL DEFAULT 0,
      vuscg_review_revision CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL
    );
    CREATE TABLE discord_links (discord_id VARCHAR(20) PRIMARY KEY, pilot_id INT UNSIGNED NOT NULL);
    INSERT INTO users VALUES (10, 3250, 'Example Pilot', 105), (30, 11, 'Example Instructor', 200);
    INSERT INTO discord_links VALUES ('123456789012345678', 11);
    INSERT INTO pireps (id, user_id, state, deleted_at) VALUES ('AbC-3250', 10, 2, NULL), ('Rejected', 10, 6, NULL), ('Pending', 10, 1, NULL),
      ('Deleted', 10, 2, UTC_TIMESTAMP()), ('Reassigned', 10, 2, NULL), ('OtherPilot', 30, 2, NULL),
      ('Changing', 10, 2, NULL);
    INSERT INTO pireps (id, user_id, state, vuscg_filing_pending) VALUES ('Filing', 10, 1, 1), ('Paused', 10, 7, 0);
  `);
  for (const file of ['001_cgas_tour.sql', '002_cgas_historical_announcements.sql', '003_cgas_phpvms_awards.sql']) {
    await db.query(await sql('migrations/' + file));
  }
  await db.query(await sql('integrations/phpvms7/bridge-nonces.sql'));
  await assert.rejects(training.progress(db, '10'), { code: 'ER_NO_SUCH_TABLE' });
  if (mysql57) {
    await assert.rejects(requireTrainingIntegrity(db), /verified MySQL 5.7.44 migration path/);
    for (const file of ['005_training_pirep_link.sql', '006_training_qualifications.sql']) {
      // Windows MySQL normalizes the deliberate unknown-table guard name to lowercase.
      await assert.rejects(db.query(await phaseSql(file)), /VUSCG_STOP_WRONG_VERSION/i);
    }
  } else {
    await assert.rejects(db.query(await sql('migrations/mysql57/004_training_records.sql')), /VUSCG_STOP_WRONG_VERSION/i);
  }
  if (mysql57) {
    const uninitialized = await mysql.createConnection(options);
    try {
      const [[modes]] = await uninitialized.query('SELECT @@GLOBAL.sql_mode AS global_mode, @@SESSION.sql_mode AS session_mode');
      assert.deepEqual(modes, { global_mode: '', session_mode: '' }, 'Start the disposable 5.7.44 fixture with --sql-mode=');
      await assert.rejects(uninitialized.query(await phaseSql('004_training_records.sql')), /VUSCG_STOP_WRONG_VERSION/i);
    } finally {
      await uninitialized.end();
    }
  }

  const migration = await phaseSql('004_training_records.sql');
  await db.query(migration);
  await db.query(migration);
  const input = {
    programId: 'rw', lessonId: 'flight-3', outcome: 'needs_training', date: '2025-11-01', comments: 'First attempt',
  };
  const pilot = await training.findPilot(db, 'C3250');
  assert.equal(pilot.id, '10');
  assert.equal(pilot.pilot_id, 3250);
  const makeRecord = (suffix, options) => training.prepareRecord(pilot, { ...input, ...options }, {
    source: 'manual', actor, interactionId: '2200000000000000' + String(suffix).padStart(2, '0'),
  });

  await t.test('strict mode is installed before pooled, pinned and replacement connections run SQL', async () => {
    const inspect = 'SELECT CONNECTION_ID() AS id, @@SESSION.sql_mode AS mode, @@GLOBAL.sql_mode AS global_mode';
    const assertStrict = ({ mode, global_mode }) => {
      assert.ok(mode.split(',').includes('STRICT_TRANS_TABLES'));
      assert.ok(mode.split(',').includes('NO_ENGINE_SUBSTITUTION'));
      if (mysql57) assert.equal(global_mode, '');
    };
    const [[pooledQuery]] = await db.query(inspect);
    const [[pooledExecute]] = await db.execute(inspect);
    assertStrict(pooledQuery);
    assertStrict(pooledExecute);
    const active = await Promise.all(Array.from({ length: 3 }, () => db.getConnection()));
    try {
      const sessions = await Promise.all(active.map(async connection => (await connection.execute(inspect))[0][0]));
      sessions.forEach(assertStrict);
      assert.equal(new Set(sessions.map(session => session.id)).size, active.length);
    } finally {
      active.forEach(connection => connection.release());
    }

    const single = createStrictPool({ ...options, connectionLimit: 1 });
    try {
      const lease = await single.getConnection();
      const [[original]] = await lease.query(inspect);
      await lease.query("SET SESSION sql_mode = 'ONLY_FULL_GROUP_BY'");
      lease.release();
      const renewed = await single.getConnection();
      const [[renewedSession]] = await renewed.query(inspect);
      assert.equal(renewedSession.id, original.id);
      assertStrict(renewedSession);
      assert.ok(renewedSession.mode.split(',').includes('ONLY_FULL_GROUP_BY'));
      renewed.destroy();
      const [[replacement]] = await single.execute(inspect);
      assert.notEqual(replacement.id, original.id);
      assertStrict(replacement);
    } finally {
      await single.end();
    }

    // A protected transaction must reject an out-of-range write rather than clip it.
    const statement = "UPDATE vuscg_training_lessons SET sort_order = -1 WHERE program_id = 'rw' AND lesson_id = 'flight-1'";
    await assert.rejects(training.transaction(db, connection => connection.query(statement)), { code: 'ER_WARN_DATA_OUT_OF_RANGE' });
    const [[lesson]] = await db.query("SELECT sort_order FROM vuscg_training_lessons WHERE program_id = 'rw' AND lesson_id = 'flight-1'");
    assert.equal(lesson.sort_order, 1);
  });

  await t.test('validates identities, enrollment, and program-specific lessons', async () => {
    await assert.rejects(training.findPilot(db, 'C999'), /missing from phpVMS/);
    const linked = await training.linkedPilot(db, { user: { id: actor.discordId } });
    assert.equal(linked.id, 30);
    await assert.rejects(training.linkedPilot(db, { user: { id: '321456789012345678' }, member: { nickname: 'C3250' } }),
      /needs a valid phpVMS pilot link/);
    await assert.rejects(training.getProgram(db, 'stage-zero'), /unavailable/);
    await assert.rejects(training.previewEvaluation(db, 3250, { ...input, lessonId: 'flight-50' }), /lesson is unavailable/);
    await assert.rejects(training.previewEvaluation(db, 3250, input), /needs an active enrollment/);
    for (const programId of ['rw', 'fw']) {
      await training.setEnrollment(db, { userId: pilot.id, programId, active: true, actor });
    }
    const preview = await training.previewEvaluation(db, 3250, input);
    assert.equal(preview.lesson.name, 'Flight 3');
    assert.deepEqual((await training.progress(db, pilot.id)).map(row => [row.id, row.active, row.remaining.length]), [
      ['fw', true, 9], ['rw', true, 9],
    ]);
  });

  const integrityError = error => ['ER_NO_REFERENCED_ROW_2', 'ER_CHECK_CONSTRAINT_VIOLATED'].includes(error.code);
  let passedId;
  await t.test('serializes duplicate clicks and identical attempts but keeps different attempts', async () => {
    const identical = makeRecord(1);
    const submissions = await Promise.all([training.createRecord(db, identical), training.createRecord(db, identical)]);
    assert.deepEqual(submissions.map(row => row.created).sort(), [false, true]);
    assert.equal(submissions[0].recordId, submissions[1].recordId);
    await assert.rejects(training.createRecord(db, makeRecord(1, { comments: 'Changed' })), /different values/);
    const races = await Promise.allSettled([
      training.createRecord(db, makeRecord(2, { outcome: 'in_progress', date: '2025-11-03' })),
      training.createRecord(db, makeRecord(3, { outcome: 'in_progress', date: '2025-11-03' })),
    ]);
    assert.equal(races.filter(item => item.status === 'fulfilled').length, 1);
    assert.match(races.find(item => item.status === 'rejected').reason.message, /matching active attempt/);
    const rw = (await training.progress(db, pilot.id)).find(item => item.id === 'rw');
    assert.equal(rw.completed.length, 0);
    assert.equal(rw.lastTrainingDate, '2025-11-03');
    const passed = await training.createRecord(db, makeRecord(4, { outcome: 'passed', date: '2025-11-05' }));
    passedId = passed.recordId;
    await training.createRecord(db, makeRecord(5, { programId: 'fw', outcome: 'passed', date: '2025-11-03' }));
    const tracks = await training.progress(db, pilot.id);
    assert.deepEqual(tracks.map(item => [item.id, item.completed.map(lesson => lesson.id)]), [
      ['fw', ['flight-3']], ['rw', ['flight-3']],
    ]);
    assert.equal(tracks.find(item => item.id === 'rw').lastInstructor, 11);
  });

  await t.test('voids once, preserves original audit, excludes voided passes, and pauses changes per track', async () => {
    assert.equal(await training.voidRecord(db, { id: passedId, reason: 'Incorrect lesson', actor, interactionId: '330000000000000001' }), true);
    assert.equal(await training.voidRecord(db, { id: passedId, reason: 'Would overwrite it', actor, interactionId: '330000000000000002' }), false);
    const attempts = await training.history(db, pilot.id, 3, 0);
    assert.equal(attempts[0].record_id, passedId);
    assert.equal(attempts[0].training_date, '2025-11-05');
    assert.equal(attempts[0].outcome, 'passed');
    assert.equal(attempts[0].void_reason, 'Incorrect lesson');
    assert.equal(attempts[0].voided_by_pilot_id, 11);
    const [[audit]] = await db.execute(`SELECT public_pilot_id, instructor_discord_id, voided_by_discord_id, pirep_id
      FROM vuscg_training_records WHERE record_id = ?`, [passedId]);
    assert.deepEqual(audit, { public_pilot_id: 3250, instructor_discord_id: actor.discordId,
      voided_by_discord_id: actor.discordId, pirep_id: null });
    const tracks = await training.progress(db, pilot.id);
    assert.deepEqual(tracks.map(item => [item.id, item.completed.length]), [['fw', 1], ['rw', 0]]);
    await training.setEnrollment(db, { userId: pilot.id, programId: 'rw', active: false, actor });
    await assert.rejects(training.createRecord(db, makeRecord(6, { lessonId: 'flight-2' })), /needs an active enrollment/);
    const replay = await training.createRecord(db, makeRecord(4, { outcome: 'passed', date: '2025-11-05' }));
    assert.deepEqual(replay, { recordId: passedId, created: false, voided: true });
  });

  await t.test('import previews valid rows without writes and stores idempotent unverified provenance', async () => {
    const row = {
      source_id: 'log-23-flight-4', pilot_id: 'C3250', track: 'RW/FW', mapped_track: 'FW',
      lesson: 'flight-4', instructor: 'C003', date: '2025/11/5', result: 'passed', comments: 'Historical attempt',
    };
    const entries = parseInput('attempts.json', JSON.stringify([
      row,
      { ...row, source_id: 'needs-review', mapped_track: '' },
      { ...row, source_id: 'bad-date', date: '11/05/25' },
      { ...row, source_id: 'unavailable-pilot', pilot_id: 9000 },
      { ...row, source_id: 'blank-lesson', lesson: '' },
      { ...row, source_id: 'duplicate' },
    ]));
    const dry = await importRows(db, entries, { dataset: '2026-log' });
    assert.deepEqual(dry.counts, { ready: 1, imported: 0, existing: 0, blank: 1, duplicate: 1, rejected: 3 });
    assert.equal((await training.history(db, pilot.id, 10, 0)).length, 4);
    const applied = await importRows(db, entries.slice(0, 1), { dataset: '2026-log', apply: true });
    assert.equal(applied.counts.imported, 1);
    const rerun = await importRows(db, entries.slice(0, 1), { dataset: '2026-log', apply: true });
    assert.equal(rerun.counts.existing, 1);
    assert.equal(rerun.rows[0].recordId, applied.rows[0].recordId);
    const [[historic]] = await db.execute(`SELECT instructor_discord_id, instructor_pilot_id, provenance
      FROM vuscg_training_records WHERE record_id = ?`, [applied.rows[0].recordId]);
    assert.equal(historic.instructor_discord_id, null);
    assert.equal(historic.instructor_pilot_id, 3);
    assert.equal(historic.provenance.originalTrack, 'RW/FW');
    assert.equal(historic.provenance.dataset, '2026-log');
    assert.equal((await training.history(db, pilot.id, 10, 0))[0].training_date, '2025-11-05');
    const [[user]] = await db.execute('SELECT flight_time FROM users WHERE id = ?', [10]);
    assert.equal(user.flight_time, 105);
  });

  await t.test('explicit repeats preserve distinct records without double-counting progress', async () => {
    const details = { programId: 'fw', outcome: 'passed', date: '2025-11-03' };
    const deliberate = await training.createRecord(db, makeRecord(88, details), { allowRepeat: true });
    assert.equal(deliberate.created, true);
    const fw = (await training.progress(db, pilot.id)).find(item => item.id === 'fw');
    assert.equal(fw.completed.length, 2);
    assert.equal((await training.history(db, pilot.id, 10, 0)).length, 6);
    const duplicate = await training.createRecord(db, makeRecord(88, details), { allowRepeat: true });
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.recordId, deliberate.recordId);
  });

  await t.test('005 preserves standalone and imported history and rejects invalid evidence', async () => {
    const [[{ count }]] = await db.query('SELECT COUNT(*) AS count FROM vuscg_training_records');
    const linkedMigration = await phaseSql('005_training_pirep_link.sql');
    await db.query(linkedMigration);
    await assert.rejects(db.query(linkedMigration), { code: 'ER_DUP_FIELDNAME' });
    const [[{ retained }]] = await db.query("SELECT COUNT(*) AS retained FROM vuscg_training_records WHERE source IN ('manual', 'import')");
    assert.equal(retained, count);
    assert.ok((await training.history(db, pilot.id, 10, 0)).some(row => row.source === 'import'));
    for (const [id, error] of [
      ['AbC/3250', /valid PIREP ID/], ['Missing', /missing or was deleted/], ['abc-3250', /missing or was deleted/],
      ['Rejected', /submitted PIREP/], ['Filing', /submitted PIREP/], ['Paused', /submitted PIREP/],
      ['Deleted', /missing or was deleted/], ['OtherPilot', /different pilot/],
    ]) {
      await assert.rejects(training.previewEvaluation(db, 3250, { ...input, programId: 'fw', pirepId: id }), error);
    }
    const preview = await training.previewEvaluation(db, null, { ...input, programId: 'fw', pirepId: 'AbC-3250' });
    assert.equal(preview.pilot.id, '10');
    const pending = await training.previewEvaluation(db, null, { ...input, programId: 'fw', pirepId: 'Pending' });
    assert.equal(pending.pilot.id, '10');
  });

  await t.test('record and void audit constraints reject invalid SQL writes without changing history', async () => {
    const [[record]] = await db.execute("SELECT record_id, comments FROM vuscg_training_records WHERE source='manual' AND voided_at IS NULL LIMIT 1");
    for (const update of [
      'instructor_discord_id=NULL',
      "source='import'",
      "source='pirep', pirep_id=NULL",
      "source='pirep', pirep_id='AbC-3250', instructor_discord_id=NULL",
      'voided_at=UTC_TIMESTAMP(6)',
      "void_interaction_id='990000000000000001'",
    ]) {
      await assert.rejects(db.execute(`UPDATE vuscg_training_records SET ${update} WHERE record_id=?`, [record.record_id]), integrityError);
    }
    assert.deepEqual(await training.getRecord(db, record.record_id).then(row => row.voided_at), null);
    await assert.rejects(training.transaction(db, async connection => {
      await connection.execute("UPDATE vuscg_training_records SET comments='Fixture rollback' WHERE record_id=?", [record.record_id]);
      await connection.execute('UPDATE vuscg_training_records SET voided_at=UTC_TIMESTAMP(6) WHERE record_id=?', [record.record_id]);
    }), integrityError);
    assert.deepEqual(await training.first(db, 'SELECT comments FROM vuscg_training_records WHERE record_id=?', [record.record_id]),
      { comments: record.comments });
    if (mysql57) {
      await assert.rejects(db.execute('INSERT INTO vuscg_training_integrity_guard (id) VALUES (2)'), { code: 'ER_DUP_ENTRY' });
      const connection = await db.getConnection();
      try {
        await connection.query('SET SESSION foreign_key_checks=0');
        await assert.rejects(requireTrainingIntegrity(connection), /foreign keys/);
        await connection.query('SET SESSION foreign_key_checks=1');
        await connection.query("SET SESSION sql_mode=''");
        await assert.rejects(requireTrainingIntegrity(connection), /strict SQL mode/);
      } finally {
        connection.destroy();
      }
    }
  });

  let linkedPass;
  const linked = (suffix, detail = {}) => training.prepareRecord(pilot, {
    ...input, programId: 'fw', lessonId: 'flight-5', pirepId: 'AbC-3250', ...detail,
  }, { source: 'pirep', actor, interactionId: '5500000000000000' + String(suffix).padStart(2, '0') });

  await t.test('review state and revision must still match under the native shared report lock', async () => {
    for (const review of [{ state: 1, revision: 'legacy' }, { state: 2, revision: 'a'.repeat(32) }]) {
      await assert.rejects(training.createRecord(db, { ...linked(98), review }), /report changed during review/);
    }
    const [rows] = await db.execute('SELECT record_id FROM vuscg_training_records WHERE source_key=?', [linked(98).sourceKey]);
    assert.equal(rows.length, 0);
  });

  await t.test('linked paths use one durable receipt and one active evaluation per outcome', async () => {
    const records = await Promise.all([
      training.createRecord(db, linked(1)), training.createRecord(db, linked(1)),
    ]);
    assert.equal(records[0].recordId, records[1].recordId);
    assert.equal(records.filter(row => row.created).length, 1);
    await assert.rejects(training.createRecord(db, linked(2, { comments: 'Different comments' }), { allowRepeat: true }), /already has an active evaluation/);
    const firstPasses = await Promise.allSettled([
      training.createRecord(db, linked(3, { outcome: 'passed' })),
      training.createRecord(db, linked(4, { outcome: 'passed' })),
    ]);
    assert.equal(firstPasses.filter(row => row.status === 'fulfilled').length, 1);
    linkedPass = firstPasses.find(row => row.status === 'fulfilled').value.recordId;
    await training.createRecord(db, linked(5, { lessonId: 'flight-6', outcome: 'passed' }));
    await assert.rejects(db.execute(`INSERT INTO vuscg_training_records
      (record_id, user_id, public_pilot_id, program_id, lesson_id, outcome, training_date, created_at,
       instructor_discord_id, instructor_pilot_id, comments, source, source_key, payload_hash, attempt_hash, pirep_id)
      SELECT UUID(), user_id, public_pilot_id, program_id, lesson_id, outcome, training_date, created_at,
        instructor_discord_id, instructor_pilot_id, comments, source, UUID(), payload_hash, attempt_hash, pirep_id
      FROM vuscg_training_records WHERE record_id=?`, [linkedPass]), { code: 'ER_DUP_ENTRY' });
    const fw = (await training.progress(db, pilot.id)).find(track => track.id === 'fw');
    assert.ok(fw.completed.some(item => item.id === 'flight-5'));
    assert.ok(fw.completed.some(item => item.id === 'flight-6'));
    assert.equal(fw.lastSource, 'pirep');
    assert.equal(fw.lastPirepId, 'AbC-3250');
    const recent = (await training.history(db, pilot.id, 20, 0)).find(row => row.record_id === linkedPass);
    assert.equal(recent.source, 'pirep');
    assert.equal(recent.pirep_id, 'AbC-3250');

    // Training can reference the same accepted report repeatedly without touching aviation accounting.
    const [[owner]] = await db.execute('SELECT flight_time FROM users WHERE id = ?', [10]);
    const [[pirep]] = await db.execute('SELECT state FROM pireps WHERE id = ?', ['AbC-3250']);
    assert.equal(owner.flight_time, 105);
    assert.equal(pirep.state, 2);
  });

  await t.test('transaction rechecks report state, owner, enrollment and lesson after preview', async () => {
    for (const [i, report, mutation, expected] of [
      [11, 'Changing', 'UPDATE pireps SET state = 6 WHERE id = ?', /submitted PIREP/],
      [12, 'Reassigned', 'UPDATE pireps SET user_id = 30 WHERE id = ?', /different pilot/],
    ]) {
      await training.previewEvaluation(db, 3250, { ...input, programId: 'fw', pirepId: report });
      await db.execute(mutation, [report]);
      await assert.rejects(training.createRecord(db, linked(i, { pirepId: report })), expected);
    }
    await training.previewEvaluation(db, 3250, { ...input, programId: 'fw', lessonId: 'flight-7', pirepId: 'AbC-3250' });
    await db.execute("UPDATE vuscg_training_lessons SET active = FALSE WHERE program_id = 'fw' AND lesson_id = 'flight-7'");
    await assert.rejects(training.createRecord(db, linked(13, { lessonId: 'flight-7' })), /lesson is unavailable/);
    await training.setEnrollment(db, { userId: pilot.id, programId: 'fw', active: false, actor });
    await assert.rejects(training.createRecord(db, linked(14)), /needs an active enrollment/);
    await training.setEnrollment(db, { userId: pilot.id, programId: 'fw', active: true, actor });
  });

  await t.test('voiding linked credit keeps audit and allows an explicit replacement', async () => {
    await training.voidRecord(db, { id: linkedPass, reason: 'Incorrect evaluation', actor, interactionId: '550000000000000090' });
    const fw = (await training.progress(db, pilot.id)).find(track => track.id === 'fw');
    assert.equal(fw.completed.some(item => item.id === 'flight-5'), false);
    const replacement = await training.createRecord(db, linked(90, { outcome: 'passed' }));
    assert.notEqual(replacement.recordId, linkedPass);
    const original = (await training.history(db, pilot.id, 20, 0)).find(row => row.record_id === linkedPass);
    assert.equal(original.void_reason, 'Incorrect evaluation');
    assert.equal(original.pirep_id, 'AbC-3250');
  });


  await t.test('recovers the saved receipt when a commit acknowledgement is lost', async () => {
    const request = linked(92, { lessonId: 'flight-8', outcome: 'passed' });
    const interrupted = {
      execute: db.execute.bind(db),
      async getConnection() {
        const connection = await db.getConnection();
        return {
          query: connection.query.bind(connection),
          execute: connection.execute.bind(connection),
          beginTransaction: connection.beginTransaction.bind(connection),
          rollback: connection.rollback.bind(connection),
          release: connection.release.bind(connection),
          async commit() {
            await connection.commit();
            throw new Error('Connection lost after commit');
          },
        };
      },
    };
    const recovered = await training.createRecord(interrupted, request);
    assert.equal(recovered.created, false);
    assert.equal((await training.createRecord(db, request)).recordId, recovered.recordId);
    const [rows] = await db.execute('SELECT record_id FROM vuscg_training_records WHERE source_key = ?', [request.sourceKey]);
    assert.deepEqual(rows, [{ record_id: recovered.recordId }]);
  });


  await t.test('006 preserves training rows and audits authorized qualification changes and delivery jobs', async () => {
    const migration = await phaseSql('006_training_qualifications.sql');
    if (mysql57) await assert.rejects(requireTrainingIntegrity(db, { qualifications: true }), /verified MySQL 5.7.44/);
    const [[before]] = await db.query('SELECT COUNT(*) AS total FROM vuscg_training_records');
    await db.query(migration);
    await db.query(migration);
    assert.deepEqual((await db.query('SELECT COUNT(*) AS total FROM vuscg_training_records'))[0][0], before);
    const completionMigration = await sql('migrations/010_training_enrollment_completion.sql');
    await db.query(completionMigration);
    await db.query(completionMigration);
    assert.deepEqual((await db.query('SELECT COUNT(*) AS total FROM vuscg_training_records'))[0][0], before);
    const eventInsert = `INSERT INTO vuscg_training_qualification_events
      (event_id, user_id, public_pilot_id, qualification_id, program_id, action, effective_date,
       reviewer_user_id, reviewer_pilot_id, reviewer_discord_id, reviewer_role, reason, created_at, interaction_id)
      VALUES (UUID(), 10, 3250, ?, '', ?, '2025-11-05', 30, 11, ?, ?, ?, UTC_TIMESTAMP(6), ?)`;
    await assert.rejects(db.execute(eventInsert, ['ip', 'grant', actor.discordId, 'instructor_pilot', '', actor.discordId]), integrityError);
    for (const qualification of ['mr', 'dlq', 'hitron', 'blackjack', 'mq9', 'ip']) {
      await assert.rejects(db.execute(eventInsert, [qualification, 'revoke', actor.discordId, 'instructor_pilot', 'Reason', actor.discordId]), integrityError);
    }
    await assert.rejects(db.execute(eventInsert, ['ip', 'revoke', actor.discordId, 'command_staff', '  ', actor.discordId]), integrityError);
    assert.equal((await db.query('SELECT COUNT(*) AS total FROM vuscg_training_qualification_events'))[0][0].total, 0);
    await db.query(`
      ALTER TABLE users ADD rank_id INT NOT NULL DEFAULT 12, ADD deleted_at DATETIME NULL;
      CREATE TABLE ranks (id INT PRIMARY KEY, name VARCHAR(80));
      INSERT INTO ranks VALUES (13, 'LTJG');
      CREATE TABLE typeratings (id INT UNSIGNED PRIMARY KEY, type VARCHAR(16), active BOOLEAN NOT NULL);
      INSERT INTO typeratings VALUES (100, 'HELI_USCG', TRUE), (101, 'FW_CG', TRUE);
      INSERT INTO users (id, pilot_id, name, flight_time) VALUES (50, 55, 'Command Reviewer', 0);
      INSERT INTO discord_links VALUES ('100000000000000325', 3250), ('100000000000000055', 55);
    `);

    const previous = process.env.GUILD_ID;
    process.env.GUILD_ID = 'qualification-fixture';
    t.after(() => { if (previous === undefined) delete process.env.GUILD_ID; else process.env.GUILD_ID = previous; });
    let sequence = 0;
    const context = role => ({
      db, roles: { COMMAND_STAFF_ROLE_ID: 'command', INSTRUCTOR_PILOT_ROLE_ID: 'instructor' },
      interaction: {
        id: '66000000000000' + String(++sequence).padStart(4, '0'),
        user: { id: role === 'command' ? '100000000000000055' : actor.discordId },
        inGuild: () => true, guildId: 'qualification-fixture',
        guild: { members: { fetch: async options => {
          assert.equal(options.force, true);
          return { roles: { cache: new Set([role]) } };
        } } },
      },
    });
    const change = async (qualification, program, action = 'grant', reason = '') =>
      qualifications.preview(db, { pilotId: 3250, qualification, program, action, date: '2025-11-20', reason });
    const apply = async (ctx, request) => qualifications.commitConfirmedChange(ctx, request, await qualifications.authorize(ctx, request));

    await assert.rejects(apply(context('instructor'), await change('ip')), /require Command Staff/);
    await assert.rejects(change('mr', 'stage-zero'), /explicit rw or fw/);
    const mrRw = await change('mr', 'rw');
    const mrFw = await change('mr', 'fw');
    const [rw, fw] = await Promise.all([apply(context('instructor'), mrRw), apply(context('instructor'), mrFw)]);
    const ip = await apply(context('command'), await change('ip'));
    for (const key of ['dlq', 'hitron', 'blackjack', 'mq9']) {
      await apply(context('instructor'), await change(key));
    }
    const newKind = await db.query("INSERT INTO vuscg_training_qualifications (qualification_id, name, scope) VALUES ('test-track', 'Test track', 'program')");
    assert.ok(newKind);
    const byStaff = await change('test-track', 'fw');
    const runs = await Promise.allSettled([apply(context('command'), byStaff), apply(context('command'), byStaff)]);
    assert.equal(runs.filter(result => result.status === 'fulfilled').length, 1);
    assert.match(runs.find(result => result.status === 'rejected').reason.message, /already active/);
    const revoke = await change('ip', null, 'revoke', 'Correction');
    await assert.rejects(apply(context('instructor'), revoke), /require Command Staff/);
    const reviewing = context('command');
    const receipt = await apply(reviewing, revoke);
    assert.deepEqual(await apply(reviewing, revoke), { id: receipt.id, created: false });
    const history = await qualifications.history(db, pilot.id, 20, 0);
    const revoked = history.find(row => row.event_id === receipt.id);
    assert.equal(revoked.reviewer_role, 'command_staff');
    assert.equal(revoked.reason, 'Correction');
    assert.equal(revoked.reviewer_pilot_id, 55);
    assert.equal(revoked.reviewer_discord_id, '100000000000000055');
    assert.ok((await qualifications.activeAwards(db, pilot.id)).some(row => row.qualification_id === 'mr' && row.program_id === 'fw'));
    assert.ok(!(await qualifications.activeAwards(db, pilot.id)).some(row => row.qualification_id === 'ip'));

    const targets = async id => (await db.execute('SELECT target FROM vuscg_training_qualification_sync WHERE event_id=? ORDER BY target', [id]))[0].map(row => row.target);
    assert.deepEqual(await targets(rw.id), ['award', 'type_rating', 'graduation']);
    assert.deepEqual(await targets(fw.id), ['award', 'type_rating', 'graduation']);
    assert.deepEqual(await targets(ip.id), ['award', 'ip_role']);
    const [events] = await db.execute('SELECT * FROM vuscg_training_qualification_events WHERE event_id IN (?, ?)', [rw.id, fw.id]);
    const rankFor = async () => (await db.execute('SELECT rank_id FROM users WHERE id=10'))[0][0].rank_id;
    assert.equal(await rankFor(), 12);
    assert.equal(await promoteRank(db, events[0], 'LTJG'), true);
    assert.equal(await rankFor(), 13);
    assert.equal(await promoteRank(db, events[1], 'LTJG'), false);
    await db.execute('UPDATE users SET rank_id=16 WHERE id=10');
    assert.equal(await promoteRank(db, events[1], 'LTJG'), false);
    assert.equal(await rankFor(), 16);
    const revokedMr = await apply(context('command'), await change('mr', events[0].program_id, 'revoke', 'Review required'));
    assert.deepEqual(await targets(revokedMr.id), ['award', 'type_rating']);
    assert.equal(await rankFor(), 16);

    const file = [
      { source_id: 'historical-ip', pilot_id: 3250, qualification_id: 'ip', tracker_label: 'IP', flag: 'YES',
        date: '2025-11-20', review: 'Reviewed approved evidence' },
      { source_id: 'no', flag: 'NO' },
      { source_id: 'ambiguous', flag: 'YES' },
    ];
    const report = await importQualifications(db, file, { dataset: 'tracker' });
    assert.deepEqual(report.map(item => item.status), ['ready', 'ignored_no', 'rejected']);
    const [[stagingCount]] = await db.query('SELECT COUNT(*) AS total FROM vuscg_training_qualification_imports');
    assert.equal(stagingCount.total, 0);
    await importQualifications(db, file, { dataset: 'tracker', stage: true });
    await importQualifications(db, file, { dataset: 'tracker', stage: true });
    const candidate = await qualifications.preview(db, { candidateId: report[0].candidateId, reason: 'Verified staff review' });
    assert.equal(candidate.source.provenance.trackerLabel, 'IP');
    await assert.rejects(apply(context('instructor'), candidate), /require Command Staff/);
    const historical = await apply(context('command'), candidate);
    assert.deepEqual(await targets(historical.id), []);
    await db.query("INSERT INTO users (id, pilot_id, name, flight_time) VALUES (51, 3251, 'Historical Pilot', 0)");
    const [historicalMr] = await importQualifications(db, [{
      ...file[0], source_id: 'historical-mr', pilot_id: 3251, qualification_id: 'mr', program: 'rw', tracker_label: 'MR',
    }], { dataset: 'tracker', stage: true });
    const historicalChange = await qualifications.preview(db, { candidateId: historicalMr.candidateId, reason: 'Evidence reviewed' });
    assert.equal(historicalChange.graduateDiscordId, null);
    assert.deepEqual(await targets((await apply(context('instructor'), historicalChange)).id), []);

    const lost = context('instructor');
    const lostChange = await qualifications.preview(db, { pilotId: 3251, qualification: 'dlq', action: 'grant', date: '2025-11-20' });
    const actorBeforeLoss = await qualifications.authorize(lost, lostChange);
    lost.db = {
      query: db.query.bind(db), execute: db.execute.bind(db),
      async getConnection() {
        const connection = await db.getConnection();
        const commit = connection.commit.bind(connection);
        connection.commit = async () => {
          connection.commit = commit;
          await commit();
          throw new Error('Commit response lost');
        };
        return connection;
      },
    };
    const recovered = await qualifications.commitConfirmedChange(lost, lostChange, actorBeforeLoss);
    assert.equal(recovered.created, false);
    assert.deepEqual(await targets(recovered.id), ['award']);
    const historyOnly = (await qualifications.history(db, pilot.id, 20, 0)).find(row => row.event_id === historical.id);
    assert.equal(historyOnly.delivery, null);
    assert.equal(historyOnly.provenance.sourceId, 'historical-ip');
    const recordedDelivery = (await qualifications.history(db, pilot.id, 20, 0)).find(row => row.event_id === fw.id);
    assert.ok(recordedDelivery.delivery.some(job => job.target === 'graduation' && job.state === 'pending'));
    await assert.rejects(apply(reviewing, { ...revoke, reason: 'Changed after confirmation' }), /different qualification change/);
  });

  await t.test('dashboard paginates enrollments and separates dates, verified instructors, and imported activity', async () => {
    await training.setEnrollment(db, { userId: '30', programId: 'rw', active: true, actor });
    const firstRows = await dashboard.roster(db, { days: 30, limit: 1, offset: 0 });
    const secondRows = await dashboard.roster(db, { days: 30, limit: 1, offset: 1 });
    assert.equal(firstRows[0].pilot_id, 11);
    assert.equal(firstRows[0].followup, 'no_record');
    assert.equal(Number(firstRows[0].review_pending), 0);
    assert.equal(secondRows[0].pilot_id, 3250);
    assert.ok(secondRows[0].awards.length > 1);
    assert.deepEqual((await dashboard.roster(db, { program: 'fw', days: 14, status: 'active', limit: 5, offset: 0 }))
      .map(item => item.program_id), []);
    const stats = await dashboard.stats(db, ['2025-11-05', '2025-11-05'], 60);
    assert.equal(stats.enrollment.pilots, 2);
    assert.equal(stats.enrollment.enrollments, 3);
    assert.equal(stats.enrollment.multi, 0);
    assert.equal(Number(stats.enrollment.completed_enrollments), 2);
    assert.equal(Number(stats.attempts.attempts), 1);
    assert.equal(Number(stats.attempts.imported), 1);
    const counts = await dashboard.instructors(db, ['2025-11-01', '2025-11-30'], 5, 0);
    assert.deepEqual(counts.rows.map(item => item.instructor_pilot_id), [11]);
    assert.equal(counts.rows[0].trainees, 1);
    assert.equal(counts.imported.attempts, 1);
    const none = await dashboard.instructors(db, ['2020-01-01', '2020-12-31'], 5, 0);
    assert.deepEqual(none.rows, []);
  });


  await t.test('007 preserves manual native pivots and supports precise owned-row removal', async () => {
    await db.query(`
      CREATE TABLE user_awards (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, user_id INT UNSIGNED NOT NULL, award_id INT UNSIGNED NOT NULL,
        KEY ix_user_awards_pilot_award (user_id, award_id)
      ) ENGINE=InnoDB;
      CREATE TABLE role_user (
        role_id INT UNSIGNED NOT NULL, user_id INT UNSIGNED NOT NULL, user_type VARCHAR(191) NOT NULL,
        PRIMARY KEY (role_id, user_id, user_type)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
      CREATE TABLE typerating_user (
        typerating_id INT UNSIGNED NOT NULL, user_id INT UNSIGNED NOT NULL, PRIMARY KEY (typerating_id, user_id)
      ) ENGINE=InnoDB;
    `);
    const userType = 'App\\Models\\User';
    await db.execute('INSERT INTO role_user (user_id, role_id, user_type) VALUES (10, 2, ?)', [userType]);
    await db.execute('INSERT INTO user_awards (user_id, award_id) VALUES (10, 8), (30, 7)');
    await db.execute('INSERT INTO typerating_user (user_id, typerating_id) VALUES (10, 1), (10, 3)');
    await db.query(await sql('migrations/007_training_native_ownership.sql'));

    const owned = 'b'.repeat(64);
    // Preserve the installed award table's nonunique pair and prevent duplicate integration markers.
    await db.execute('INSERT INTO user_awards (user_id, award_id, vuscg_qualification_owner) VALUES (10, 8, ?)', [owned]);
    await assert.rejects(db.execute('INSERT INTO user_awards (user_id, award_id, vuscg_qualification_owner) VALUES (10, 8, ?)',
      [owned]), { code: 'ER_DUP_ENTRY' });
    await assert.rejects(db.execute('INSERT INTO role_user (user_id, role_id, user_type, vuscg_qualification_owner) VALUES (10, 2, ?, ?)',
      [userType, owned]), { code: 'ER_DUP_ENTRY' });
    await assert.rejects(db.execute('INSERT INTO typerating_user (user_id, typerating_id, vuscg_qualification_owner) VALUES (10, 1, ?)',
      [owned]), { code: 'ER_DUP_ENTRY' });
    await db.execute('INSERT INTO role_user (user_id, role_id, user_type, vuscg_qualification_owner) VALUES (30, 2, ?, ?)', [userType, owned]);
    await db.execute('INSERT INTO typerating_user (user_id, typerating_id, vuscg_qualification_owner) VALUES (10, 9, ?)', [owned]);

    await db.execute('DELETE FROM user_awards WHERE user_id=10 AND award_id=8 AND vuscg_qualification_owner=?', [owned]);
    await db.execute('DELETE FROM role_user WHERE user_id=30 AND role_id=2 AND user_type=? AND vuscg_qualification_owner=?', [userType, owned]);
    await db.execute('DELETE FROM typerating_user WHERE user_id=10 AND typerating_id=9 AND vuscg_qualification_owner=?', [owned]);

    const [awards] = await db.query('SELECT user_id, award_id, vuscg_qualification_owner FROM user_awards ORDER BY user_id');
    assert.deepEqual(awards, [{ user_id: 10, award_id: 8, vuscg_qualification_owner: null },
      { user_id: 30, award_id: 7, vuscg_qualification_owner: null }]);
    const [roles] = await db.query('SELECT user_id, role_id, user_type, vuscg_qualification_owner FROM role_user');
    assert.deepEqual(roles, [{ user_id: 10, role_id: 2, user_type: userType, vuscg_qualification_owner: null }]);
    const [ratings] = await db.query('SELECT typerating_id, vuscg_qualification_owner FROM typerating_user WHERE user_id=10 ORDER BY typerating_id');
    assert.deepEqual(ratings, [{ typerating_id: 1, vuscg_qualification_owner: null },
      { typerating_id: 3, vuscg_qualification_owner: null }]);
  });


  await t.test('audited graduation resumes after Discord outage and announces once after dependencies', async () => {
    const [[event]] = await db.query(`SELECT e.* FROM vuscg_training_qualification_status s
      JOIN vuscg_training_qualification_events e ON e.event_id = s.last_event_id
      WHERE s.qualification_id = 'mr' AND s.active AND s.user_id = 10`);
    const roleIds = { pilot: '110000000000000001', cadet: '110000000000000002', rw: '110000000000000003',
      fw: '110000000000000004', o2: '110000000000000005' };
    const previous = {};
    const settings = { TRAINING_GRADUATION_RANK_NAME: 'LTJG', TRAINING_CHANNEL_ID: 'fixture-parent',
      ...Object.fromEntries(Object.entries(roleIds).map(([key, value]) => [`TRAINING_GRADUATION_${key.toUpperCase()}_ROLE_ID`, value])) };
    for (const [key, value] of Object.entries(settings)) { previous[key] = process.env[key]; process.env[key] = value; }
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const opposite = roleIds[event.program_id === 'rw' ? 'fw' : 'rw'];
    const roles = new Set([opposite, roleIds.cadet, 'senior']);
    let failed = false;
    let announcements = 0;
    const user = {
      manageable: true,
      roles: { cache: roles, add: async id => {
        if (id === roleIds[event.program_id] && !failed) { failed = true; throw new Error('Discord unavailable'); }
        roles.add(id);
      }, remove: async id => { roles.delete(id); } },
      setNickname: async name => { user.nickname = name; },
    };
    const thread = {
      id: 'thread', parentId: 'fixture-parent', type: ChannelType.PrivateThread, name: 'Training Case for C3250',
      members: { fetch: async ({ member }) => member === event.graduate_discord_id },
      send: async message => { assert.deepEqual(message.allowedMentions.parse, []); announcements++; },
    };
    const guild = {
      roles: { fetch: async () => new Map(Object.values(roleIds).map(id => [id, { editable: true, permissions: { has: () => false } }])) },
      members: { fetch: async opts => { assert.equal(opts.user, event.graduate_discord_id); return user; } },
      channels: { fetch: async () => ({ id: 'fixture-parent', threads: {
        fetchActive: async () => ({ threads: new Collection([[thread.id, thread]]) }),
        fetchArchived: async () => ({ threads: new Collection(), hasMore: false }),
      } }) },
    };
    const client = { guilds: { fetch: async () => guild } };
    const due = () => db.execute("UPDATE vuscg_training_qualification_sync SET next_attempt_at=UTC_TIMESTAMP() WHERE event_id=? AND target='graduation'", [event.event_id]);
    const state = async () => (await db.execute("SELECT state FROM vuscg_training_qualification_sync WHERE event_id=? AND target='graduation'", [event.event_id]))[0][0].state;
    await runGraduations(client, db, 'qualification-fixture');
    assert.equal(await state(), 'retry');
    assert.equal(failed, false);
    for (const target of ['award', 'type_rating']) {
      await db.execute("UPDATE vuscg_training_qualification_sync SET state='complete' WHERE event_id=? AND target=?", [event.event_id, target]);
      await db.execute(`INSERT INTO vuscg_training_qualification_sync_attempts (event_id,target,result,created_at)
        VALUES (?,?,?,UTC_TIMESTAMP(6))`, [event.event_id, target,
        target === 'type_rating' ? 'inserted:trainee_preserved:2' : 'inserted']);
    }
    await due();
    await runGraduations(client, db, 'qualification-fixture');
    assert.equal(await state(), 'retry');
    assert.ok(roles.has(roleIds.cadet));
    await due();
    await runGraduations(client, db, 'qualification-fixture');
    await runGraduations(client, db, 'qualification-fixture');
    assert.equal(await state(), 'complete');
    assert.equal(announcements, 1);
    assert.ok(roles.has(roleIds[event.program_id]) && roles.has(opposite) && roles.has('senior'));
    assert.ok(roles.has(roleIds.cadet) && !roles.has(roleIds.o2));
    assert.equal(user.nickname, 'C3250 CDR Example P');
  });


  await t.test('P01 watcher selects pending reports and nonce reservations reject replay', async subtest => {
    await db.query(`
      CREATE TABLE aircraft (id INT UNSIGNED PRIMARY KEY, registration VARCHAR(12), icao VARCHAR(8), status CHAR(1));
      CREATE TABLE user_field_values (user_id INT UNSIGNED, user_field_id INT, value VARCHAR(32));
      ALTER TABLE pireps ADD aircraft_id INT UNSIGNED, ADD dpt_airport_id VARCHAR(4), ADD arr_airport_id VARCHAR(4),
        ADD flight_time INT, ADD distance INT, ADD source_name VARCHAR(32), ADD submitted_at DATETIME;
      INSERT INTO aircraft VALUES (1, 'N42CG', 'H60', 'A');
      UPDATE pireps SET aircraft_id=1, dpt_airport_id='KAST', arr_airport_id='KACV', flight_time=40,
        distance=100, source_name='Fixture', submitted_at=UTC_TIMESTAMP() WHERE id='Pending';
    `);
    let cache = '{}';
    subtest.mock.method(fs, 'readFileSync', path => {
      assert.equal(path, './pending_pireps_cache.json');
      return cache;
    });
    subtest.mock.method(fs, 'writeFileSync', (path, contents) => {
      assert.equal(path, './pending_pireps_cache.json.tmp');
      cache = contents;
    });
    subtest.mock.method(fs, 'renameSync', () => {});
    const reports = [];
    const thread = {
      id: 'thread', parentId: 'training', type: ChannelType.PrivateThread, name: 'Training Case for C3250',
      members: { fetch: async ({ member }) => member === '100000000000000325' },
      send: async payload => {
        reports.push(payload.embeds[0].toJSON().footer.text);
        return { id: 'message', channelId: 'thread' };
      },
    };
    const guild = { channels: { fetch: async () => ({
      id: 'training', threads: {
        fetchActive: async () => ({ threads: new Collection([[thread.id, thread]]) }),
        fetchArchived: async () => ({ threads: new Collection(), hasMore: false }),
      },
    }) } };
    const opts = { db,
      bridge: { status: async id => ({ code: 'status', pirep_id: id, state: 1, revision: 'legacy', review: 'evaluation_required' }) },
      client: { guilds: { fetch: async () => guild } }, guildId: 'fixture', trainingChannelId: 'training',
      pirepBaseUrl: 'https://example.test/pireps' };
    await tickWatcher(opts);
    await tickWatcher({ ...opts, client: { ...opts.client, channels: { fetch: async () => assert.fail('Pending cache must not be edited') } } });
    assert.deepEqual(reports, ['PIREP: Pending']);

    const [firstNonce] = await db.execute(
      'INSERT IGNORE INTO vuscg_pirep_review_nonces (nonce, expires_at) VALUES (?, UNIX_TIMESTAMP() + 60)', ['a'.repeat(32)],
    );
    const [replayedNonce] = await db.execute(
      'INSERT IGNORE INTO vuscg_pirep_review_nonces (nonce, expires_at) VALUES (?, UNIX_TIMESTAMP() + 60)', ['a'.repeat(32)],
    );
    assert.equal(firstNonce.affectedRows, 1);
    assert.equal(replayedNonce.affectedRows, 0);
  });

  await t.test('reviewed migration order preserves CGAS state and read-only schema inventory executes', async () => {
    await db.query(await sql('integrations/phpvms7/bridge-nonces.sql'));
    const [inventory] = await db.query(await sql('integrations/phpvms7/training-schema-preflight.sql'));
    assert.equal(inventory[1][0].selected_schema, 'vuscg_training_test');
    assert.equal(inventory[1][0].training_migration_path, mysql57 ? 'migrations/mysql57' : 'migrations');
    assert.ok(inventory[2].some(row => row.TABLE_NAME === 'bot_cgas_completions'));
    assert.ok(inventory[3].some(row => row.TABLE_NAME === 'bot_cgas_completions' && row.COLUMN_NAME === 'award_status'));
    assert.ok(inventory[3].some(row => row.TABLE_NAME === 'user_awards' && row.COLUMN_NAME === 'vuscg_qualification_owner'));
    assert.ok(inventory[5].some(row => mysql57
      ? row.CONSTRAINT_NAME === 'fk_training_actor_guard' && row.CONSTRAINT_TYPE === 'FOREIGN KEY'
      : row.CONSTRAINT_NAME === 'chk_training_qual_actor' && row.ENFORCED === 'YES'));
    const [[count]] = await db.query('SELECT COUNT(*) AS count FROM bot_cgas_completions');
    assert.equal(count.count, 0);
  });


  await t.test('008 catalogs, staff enrollment, independent sharing and private delivery recovery', async subtest => {
    const base = Date.now();
    let time = 0;
    subtest.mock.method(Date, 'now', () => base + (time += 2500));
    const sql = await readFile(path.join(__dirname, '../migrations/008_training_materials_and_delivery.sql'), 'utf8');
    await db.query(sql);
    await db.query(sql);
    await db.query(`
      ALTER TABLE users ADD state INT NOT NULL DEFAULT 1, ADD email_verified_at DATETIME NULL;
      INSERT INTO users (id,pilot_id,name,flight_time) VALUES
        (87,3387,'Example Trainee',0), (88,3388,'Stage Zero Pilot',0);
      INSERT INTO discord_links VALUES ('130000000000003387',3387);
      ALTER TABLE discord_links ADD linked_at DATETIME NULL;
    `);
    const configured = { GUILD_ID: '130000000000000001', TRAINING_CHANNEL_ID: '130000000000000002', TRAINING_INSTRUCTION_DELIVERY_ENABLED: 'true' };
    const previous = Object.fromEntries(Object.keys(configured).map(key => [key, process.env[key]]));
    Object.assign(process.env, configured);
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    const publicId = 3387;
    const trainee = '130000000000003387';
    const reviewer = '100000000000000055';
    const staff = { pilotId: 55, discordId: reviewer };
    const memberRole = { roles: { cache: new Set(['command']) } };
    const ordinaryMember = { setNickname: async () => {}, roles: { add: async () => {}, remove: async () => {} } };
    const botId = 'bot';
    const channel = { id: configured.TRAINING_CHANNEL_ID };
    const threads = new Collection();
    const received = [];
    const sentMessages = new Collection();
    let serial = 0;
    let sends = 0;
    let created = 0;
    let fail = false;
    const createThread = ({ name, type }) => {
      const id = '1400000000000000' + (++created).toString().padStart(2,'0');
      const thread = { id, name, type, parentId: channel.id, archived: false,
        members: { fetch: async () => true, add: async () => {} },
        messages: { fetch: async () => sentMessages.filter(message => message.channelId === id) },
        setArchived: async value => { thread.archived = value; },
        async send(payload) {
          received.push(payload);
          sends++;
          const message = { id: '150000000000000' + String(sends).padStart(3,'0'), author: { id: botId }, channelId: id,
            embeds: (payload.embeds || []).map(embed => embed.toJSON()) };
          sentMessages.set(message.id, message);
          if (fail) { fail = false; throw new Error('Discord response lost after commit'); }
          return message;
        },
      };
      threads.set(id, thread);
      return thread;
    };
    channel.threads = {
      fetchActive: async () => ({ threads: threads.filter(thread => !thread.archived) }),
      fetchArchived: async () => ({ threads: threads.filter(thread => thread.archived), hasMore: false }),
      create: async value => createThread(value),
    };
    const guild = { id: configured.GUILD_ID, client: { user: { id: botId } },
      members: { fetch: async ({ user }) => user === reviewer ? memberRole : ordinaryMember },
      channels: { fetch: async id => id === channel.id ? channel : null } };
    const next = () => '79000000000000' + String(++serial).padStart(4, '0');
    function context(action, values, role = 'command') {
      const user = { id: role === 'command' ? reviewer : actor.discordId };
      const log = [];
      const interaction = {
        id: next(), user, guildId: guild.id, guild: {
          ...guild, members: { fetch: async input => input.user === user.id
            ? { roles: { cache: new Set([role]) } } : ordinaryMember },
        }, inGuild: () => true,
        options: {
          getSubcommand: () => action, getString: key => values[key] ?? null,
          getBoolean: key => values[key] ?? null, getInteger: key => values[key] ?? null, getUser: key => values[key],
        },
        deferReply: async ({ flags }) => { assert.equal(flags, MessageFlags.Ephemeral); interaction.deferred = true; },
        reply: async payload => { log.push(payload); },
        editReply: async payload => {
          log.push(payload);
          return { awaitMessageComponent: async ({ filter }) => {
            const button = { customId: payload.components[0].components[0].data.custom_id, guildId: guild.id, user,
              isButton: () => true, deferUpdate: async () => {} };
            assert.ok(filter(button));
            return button;
          } };
        },
      };
      return { interaction, db, log, roles: { COMMAND_STAFF_ROLE_ID: 'command', INSTRUCTOR_PILOT_ROLE_ID: 'instructor' },
        hasRole: id => id === role };
    }
    const resource = async (category, title, i) => {
      const request = context('add-link', { category, title, url: 'https://drive.google.com/open?id=' + i, order: i });
      await trainingConfig.execute(request);
      assert.match(request.log.at(-1).content, /Saved training configuration/);
      return (await listResources(db, category)).find(row => row.title === title);
    };
    const rotor = await resource('rw', 'Rotary guide', 2);
    await resource('rw', 'Rotary checklist', 3);
    await resource('hitron', 'HITRON instructions', 8);
    await resource('mq9', 'MQ9 guide', 4);
    await assert.rejects(changeResource(db, { action: 'add_link', prepared: prepareResource('add_link', {
      categoryId: 'unknown', title: 'Unknown', url: 'https://example.test/',
    }), actor: staff, interactionId: next() }), /category is unavailable/);

    const rw = context('enroll', { pilot_id: publicId, track: 'rw', note: 'Start from Stage 1.' }, 'instructor');
    await trainingCommand.execute(rw);
    assert.match(rw.log.at(-1).content, /Enrollment active.*private training thread is missing/);
    const [[saved]] = await db.execute('SELECT event_id, note, resources FROM vuscg_training_instruction_events WHERE interaction_id=?', [rw.interaction.id]);
    assert.equal(saved.note, 'Start from Stage 1.');
    assert.deepEqual(saved.resources.map(item => item.title), ['Rotary guide', 'Rotary checklist']);
    assert.equal((await instruction(db, saved.event_id)).rating_state, 'pending');

    const edit = context('edit-link', { resource_id: rotor.resource_id, order: 4, title: 'Latest rotary guide' });
    await trainingConfig.execute(edit);
    assert.match(edit.log.at(-1).content, /Saved training configuration/);
    const remove = context('remove-link', { resource_id: rotor.resource_id });
    await trainingConfig.execute(remove);
    assert.match(remove.log.at(-1).content, /Saved training configuration/);
    const [[audit]] = await db.execute('SELECT before_snapshot, after_snapshot FROM vuscg_training_resource_audit WHERE interaction_id=?', [remove.interaction.id]);
    assert.equal(audit.before_snapshot.title, 'Latest rotary guide');
    assert.equal(audit.after_snapshot.active, false);
    assert.equal((await listResources(db, 'rw')).length, 1);
    const staffList = context('links', { category: 'rw' }, 'instructor');
    await trainingConfig.execute(staffList);
    assert.match(staffList.log.at(-1).embeds[0].toJSON().fields[0].name, /Rotary checklist/);
    assert.doesNotMatch(JSON.stringify(staffList.log.at(-1).embeds[0].toJSON()), /Latest rotary guide/);

    const privateThread = createThread({ name: 'Training Case for C3387', type: ChannelType.PrivateThread });
    privateThread.archived = true;
    assert.equal((await tryInstructionDelivery(db, guild, saved.event_id, staff)).state, 'complete');
    assert.equal(privateThread.archived, false);
    assert.match(received.at(-1).embeds[0].toJSON().description, /Rotary guide/);
    assert.match(received.at(-1).embeds[0].toJSON().description, /Start from Stage 1/);
    assert.equal((await tryInstructionDelivery(db, guild, saved.event_id, staff)).state, 'complete');
    assert.equal(sends, 1);

    const repeat = context('enroll', { pilot_id: publicId, track: 'rw' }, 'instructor');
    await trainingCommand.execute(repeat);
    assert.match(repeat.log.at(-1).content, /already in the requested state/);
    assert.equal(sends, 1);
    const fw = context('enroll', { pilot_id: publicId, track: 'fw' }, 'instructor');
    await trainingCommand.execute(fw);
    assert.match(fw.log.at(-1).content, /No active materials/);
    assert.deepEqual((await db.execute('SELECT program_id FROM vuscg_training_enrollments WHERE user_id=87 AND active ORDER BY program_id'))[0]
      .map(row => row.program_id), ['fw','rw']);

    const pause = context('enroll', { pilot_id: publicId, track: 'rw', active: false });
    await trainingCommand.execute(pause);
    assert.match(pause.log.at(-1).content, /paused/);
    const [[paused]] = await db.execute('SELECT event_id FROM vuscg_training_instruction_events WHERE interaction_id=?', [pause.interaction.id]);
    assert.equal((await instruction(db, paused.event_id)).rating_state, null);
    const resume = context('enroll', { pilot_id: publicId, track: 'rw', note: 'Updated instructions.' }, 'instructor');
    await trainingCommand.execute(resume);
    const [[resumed]] = await db.execute('SELECT event_id FROM vuscg_training_instruction_events WHERE interaction_id=?', [resume.interaction.id]);
    assert.equal((await instruction(db, resumed.event_id)).rating_state, 'pending');

    fail = true;
    const share = context('materials', { pilot_id: publicId, category: 'mq9', note: 'Read before meeting.' }, 'instructor');
    await trainingCommand.execute(share);
    assert.match(share.log.at(-1).content, /delivery is uncertain/);
    const [[shared]] = await db.execute('SELECT event_id FROM vuscg_training_instruction_events WHERE interaction_id=?', [share.interaction.id]);
    const before = sends;
    assert.equal((await tryInstructionDelivery(db, guild, shared.event_id, staff)).result, 'reconciled');
    assert.equal(sends, before);
    assert.equal((await instruction(db, shared.event_id)).rating_state, null);
    const hitron = context('materials', { pilot_id: publicId, category: 'hitron' }, 'instructor');
    await trainingCommand.execute(hitron);
    assert.match(hitron.log.at(-1).content, /Delivered to the private/);
    assert.equal((await qualifications.activeAwards(db, '87')).length, 0);

    const launchStageZero = () => context('activate', { pilot_id: 3388, user: { id: '130000000000003388', username: 'fixture' }, low_hours: 'yes' });
    const staged = launchStageZero();
    await activate.execute(staged);
    assert.match(staged.log.at(-1).content, /Stage Zero has no configured links/);
    assert.doesNotMatch(received.at(-1).embeds[0].toJSON().description, /drive.google.com/);
    const stageCount = sends;
    const activationRetry = launchStageZero();
    await activate.execute(activationRetry);
    assert.equal(created, 2);
    assert.equal(sends, stageCount);
    await resource('stage0', 'Stage Zero folder', 5);
    const stageShare = context('materials', { pilot_id: 3388, category: 'stage0' }, 'instructor');
    await trainingCommand.execute(stageShare);
    assert.match(stageShare.log.at(-1).content, /Delivered to the private/);
    const [[stage]] = await db.execute("SELECT event_id FROM vuscg_training_instruction_events WHERE kind='stage0' AND user_id=88");
    assert.equal((await instruction(db, stage.event_id)).rating_state, null);
    assert.deepEqual((await db.execute('SELECT * FROM vuscg_training_enrollments WHERE user_id=88'))[0], []);

    // Registration and the independent training worker must agree after a definite rejection,
    // including a lost acknowledgement of the subsequent successful delivery.
    const { processJob } = require('../utils/registration/worker');
    const recipient = '130000000000003389';
    const lead = '396783529327067136';
    const instructorRole = '140000000000000980';
    const staffRole = '140000000000000981';
    const registrationEnv = { INSTRUCTOR_PILOT_ROLE_ID: instructorRole, COMMAND_STAFF_ROLE_ID: staffRole,
      OC_REGISTRATION_ENABLED: 'true' };
    const priorEnv = Object.fromEntries(Object.keys(registrationEnv).map(key => [key, process.env[key]]));
    Object.assign(process.env, registrationEnv);
    subtest.after(() => {
      for (const [key, value] of Object.entries(priorEnv)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    await db.query("INSERT INTO users (id,pilot_id,name,flight_time) VALUES (89,3389,'Late Instruction',0)");
    await db.execute('UPDATE users SET email_verified_at=UTC_TIMESTAMP() WHERE id IN (50,89)');
    await db.execute('INSERT INTO discord_links (discord_id,pilot_id) VALUES (?,3389)', [recipient]);
    const target = createThread({ name: 'Training Case for C3389', type: ChannelType.PrivateThread });
    const participants = new Collection([recipient, reviewer, lead].map(id => [id, { id }]));
    target.members.fetch = async opts => opts.member ? participants.get(opts.member) : participants;
    target.permissionsFor = () => ({ has: () => true });
    const staffGuild = { ...guild, roles: { fetch: async id => ({ id }) },
      channels: { fetch: async () => ({ ...channel, type: ChannelType.GuildText, guildId: guild.id, permissionsFor: target.permissionsFor }) },
      members: { fetchMe: async () => guild.client.user, fetch: async ({ user: id }) =>
        ({ id, guild, user: { bot: false }, roles: { cache: new Set([reviewer, lead].includes(id) ? [staffRole] : []) } }) } };
    const request = { id: '20', lease: 'a'.repeat(32), step: 'stageZero', stageZero: true, name: 'Late Instruction',
      requestId: next(), userId: '89', pilotId: '3389', discordId: recipient, threadId: target.id, status: 'incomplete',
      activatedAt: '2026-12-01T01:00:00Z', actorPilotId: '55', actorDiscordId: reviewer };
    const claim = () => processJob({ db, guild: staffGuild, bridge: { guildId: guild.id, commandRole: staffRole } }, request);
    const beforeRetry = sends;
    const send = target.send;
    target.send = async () => { throw Object.assign(new Error('Synthetic rejection'), { status: 403 }); };
    assert.deepEqual(await claim(), { outcome: 'queued' });
    target.send = send;
    const [[event]] = await db.execute("SELECT event_id FROM vuscg_training_instruction_events WHERE activation_key='89'");
    assert.equal((await instruction(db, event.event_id)).discord_state, 'retry');
    for (let i = 0; i < 4; ++i) assert.deepEqual(await claim(), { outcome: 'queued' });
    assert.equal(sends, beforeRetry);
    const tick = async () => {
      await db.execute("UPDATE vuscg_training_instruction_delivery SET next_attempt_at=UTC_TIMESTAMP(6) WHERE event_id=?", [event.event_id]);
      return tryInstructionDelivery(db, staffGuild, event.event_id);
    };
    threads.delete(target.id);
    const replacement = createThread({ name: target.name, type: ChannelType.PrivateThread });
    assert.equal((await tick()).result, 'original_thread_unavailable');
    threads.delete(replacement.id);
    threads.set(target.id, target);
    const outsider = '130000000000002000';
    participants.set(outsider, { id: outsider });
    assert.equal((await tick()).state, 'retry');
    participants.delete(outsider);
    // Discord membership and links survive both changes. The training worker retries independently.
    await db.execute('UPDATE users SET email_verified_at=NULL WHERE id=89');
    assert.equal((await tick()).state, 'retry');
    await db.execute('UPDATE users SET email_verified_at=UTC_TIMESTAMP() WHERE id=89');
    await db.execute('UPDATE users SET state=0 WHERE id=50');
    assert.equal((await tick()).state, 'retry');
    await db.execute('UPDATE users SET state=1 WHERE id=50');
    assert.equal(sends, beforeRetry);
    assert.equal((await tick()).state, 'complete');
    assert.deepEqual(await claim(), { outcome: 'sent' });
    assert.deepEqual(await claim(), { outcome: 'sent' });
    assert.equal(sends, beforeRetry + 1);
    assert.equal((await db.execute("SELECT event_id FROM vuscg_training_instruction_events WHERE user_id=89"))[0].length, 1);
    assert.equal((await db.execute('SELECT * FROM vuscg_training_enrollments WHERE user_id=89'))[0].length, 0);

    const input = { source: 'materials', pilot: await training.findPilot(db, publicId), actor: staff,
      categoryId: 'mq9', interactionId: next(), guildId: guild.id, traineeDiscordId: trainee,
    };
    const delivered = await Promise.all([saveInstruction(db, input), saveInstruction(db, input)]);
    assert.equal(delivered[0].event_id, delivered[1].event_id);
    await Promise.all(delivered.map(event => tryInstructionDelivery(db, guild, event.event_id)));
    assert.equal((await instruction(db, delivered[0].event_id)).discord_state, 'complete');

    const queued = await saveInstruction(db, { ...input, interactionId: next() });
    await db.execute("UPDATE discord_links SET discord_id='130000000000003999' WHERE pilot_id=?", [publicId]);
    const sentBeforeRemap = sends;
    assert.equal((await tryInstructionDelivery(db, guild, queued.event_id)).result, 'discord_link_changed');
    assert.equal(sends, sentBeforeRemap);
  });

  await t.test('migration 009 preserves audit history and enforces VIP authorization and scope', async tt => {
    const previousGuild = process.env.GUILD_ID;
    const previousVip = process.env.VUSCG_VIP_AWARD_OUTBOX_ENABLED;
    process.env.GUILD_ID = '123456789012348888';
    delete process.env.VUSCG_VIP_AWARD_OUTBOX_ENABLED;
    tt.after(() => {
      if (previousGuild === undefined) delete process.env.GUILD_ID;
      else process.env.GUILD_ID = previousGuild;
      if (previousVip === undefined) delete process.env.VUSCG_VIP_AWARD_OUTBOX_ENABLED;
      else process.env.VUSCG_VIP_AWARD_OUTBOX_ENABLED = previousVip;
    });
    const [[before]] = await db.query('SELECT COUNT(*) AS count FROM vuscg_training_qualification_events');
    await assert.rejects(requireTrainingIntegrity(db, { qualifications: true, vip: true }), /require|migration/);
    const migration = await phaseSql('009_training_vip.sql');
    await db.query(migration);
    await db.query(migration);
    await requireTrainingIntegrity(db, { qualifications: true, vip: true });
    const [[after]] = await db.query('SELECT COUNT(*) AS count FROM vuscg_training_qualification_events');
    assert.equal(after.count, before.count);
    assert.ok((await operations.resourceCategories(db)).some(row => row.id === 'vip'));
    const instructor = { id: '30', role: 'instructor_pilot', discordId: '123456789012345678', pilotId: '11' };
    const command = { ...instructor, role: 'command_staff' };
    const request = (role, suffix) => ({ requestId: `2300000000000000${suffix}`, authorizeActor: async () => role,
      verifyIdentity: async () => true });
    const target = await training.findPilot(db, 3250);
    const change = (action, overrides) => qualifications.preview(db, { pilotId: target.pilot_id,
      action, qualification: 'vip', reason: 'Reviewed evidence', ...overrides });
    await assert.rejects(change('grant', { program: 'rw' }), /organization-wide/);
    const grant = { ...(await change('grant')), expectedEventId: null };
    const receipt = await qualifications.commitChange(db, grant, instructor, request(instructor, '01'));
    const replay = await qualifications.commitChange(db, grant, instructor, request(instructor, '01'));
    assert.deepEqual(replay, { id: receipt.id, created: false });
    assert.ok((await qualifications.activeAwards(db, target.id)).some(row => row.qualification_id === 'vip' && row.program_id === ''));
    const [[outbox]] = await db.execute('SELECT COUNT(*) AS count FROM vuscg_training_qualification_sync WHERE event_id=?', [receipt.id]);
    assert.equal(outbox.count, 0);
    const revoked = { ...(await change('revoke')), expectedEventId: receipt.id };
    await assert.rejects(qualifications.commitChange(db, revoked, instructor, request(instructor, '02')), /require Command Staff/);
    const revokeReceipt = await qualifications.commitChange(db, revoked, command, request(command, '03'));
    await assert.rejects(qualifications.commitChange(db, grant, instructor, request(instructor, '04')), /changed after/);
    process.env.VUSCG_VIP_AWARD_OUTBOX_ENABLED = 'true';
    assert.deepEqual(await qualifications.commitChange(db, grant, instructor, request(instructor, '01')), replay);
    const [[historicalOutbox]] = await db.execute('SELECT COUNT(*) AS count FROM vuscg_training_qualification_sync WHERE event_id IN (?, ?)',
      [receipt.id, revokeReceipt.id]);
    assert.equal(historicalOutbox.count, 0, 'Enabling the queue does not backfill previously recorded decisions');
    assert.ok((await qualifications.history(db, target.id, 50, 0)).some(row => row.name === 'VIP' && row.action === 'revoke'));

    const insert = (action, role, program, code, number, reason = 'Reviewed') => db.execute(`INSERT INTO vuscg_training_qualification_events
      (event_id,user_id,public_pilot_id,qualification_id,program_id,action,effective_date,reviewer_user_id,reviewer_pilot_id,
       reviewer_discord_id,reviewer_role,reason,created_at,interaction_id)
      VALUES(UUID(),?,?,?,?,?,UTC_DATE(),30,11,'123456789012345678',?,?,UTC_TIMESTAMP(6),?)`,
    [target.id, target.pilot_id, code, program, action, role, reason, `2300000000000000${number}`]);
    const denied = mysql57 ? 'ER_NO_REFERENCED_ROW_2' : 'ER_CHECK_CONSTRAINT_VIOLATED';
    await assert.rejects(insert('revoke', 'instructor_pilot', '', 'vip', '05'), { code: denied });
    await assert.rejects(insert('grant', 'command_staff', 'rw', 'vip', '06'), { code: denied });
    await assert.rejects(insert('grant', 'instructor_pilot', '', 'ip', '07'), { code: denied });
    await assert.rejects(insert('revoke', 'command_staff', '', 'vip', '08', ''), { code: denied });
  });

  await t.test('enabled VIP outbox queues one award per authorized new decision and rolls back atomically', async tt => {
    const previousVip = process.env.VUSCG_VIP_AWARD_OUTBOX_ENABLED;
    process.env.VUSCG_VIP_AWARD_OUTBOX_ENABLED = 'true';
    tt.after(() => {
      if (previousVip === undefined) delete process.env.VUSCG_VIP_AWARD_OUTBOX_ENABLED;
      else process.env.VUSCG_VIP_AWARD_OUTBOX_ENABLED = previousVip;
    });
    const instructor = { id: '30', role: 'instructor_pilot', discordId: '123456789012345678', pilotId: '11' };
    const command = { ...instructor, role: 'command_staff' };
    const request = (reviewer, suffix) => ({ requestId: `2751000000000000${suffix}`, authorizeActor: async () => reviewer,
      verifyIdentity: async () => true });
    await db.query(`INSERT INTO users (id,pilot_id,name) VALUES
      (5620,5620,'Live VIP fixture'), (5621,5621,'Rollback VIP fixture'), (5622,5622,'Historical VIP fixture')`);
    const preview = (pilotId, action) => qualifications.preview(db, {
      pilotId, action, qualification: 'vip', reason: 'Verified fixture decision',
    });
    const targets = async id => (await db.execute('SELECT target FROM vuscg_training_qualification_sync WHERE event_id=?', [id]))[0]
      .map(job => job.target);

    const grant = await preview(5620, 'grant');
    const grantRequests = [request(instructor, '01'), request(instructor, '02')];
    const competing = await Promise.allSettled(grantRequests.map(input => qualifications.commitChange(db, grant, instructor, input)));
    const won = competing.findIndex(outcome => outcome.status === 'fulfilled');
    assert.ok(won >= 0);
    const grantId = competing[won].value.id;
    assert.equal(competing[won].value.created, true);
    assert.equal(competing[1 - won].status, 'rejected');
    assert.match(competing[1 - won].reason.message, /already active|changed after/);
    assert.deepEqual(await targets(grantId), ['award']);
    assert.deepEqual(await qualifications.commitChange(db, grant, instructor, grantRequests[won]), { id: grantId, created: false });
    assert.deepEqual(await targets(grantId), ['award']);
    const revoked = await preview(5620, 'revoke');
    await assert.rejects(qualifications.commitChange(db, revoked, instructor, request(instructor, '03')), /require Command Staff/);
    const { id: revokeId } = await qualifications.commitChange(db, revoked, command, request(command, '04'));
    assert.deepEqual(await targets(revokeId), ['award']);
    assert.deepEqual((await qualifications.history(db, '5620', 10, 0)).map(event => event.action).sort(), ['grant', 'revoke']);

    await db.execute('UPDATE users SET rank_id=13 WHERE id=5621');
    await db.execute('INSERT INTO typerating_user (user_id,typerating_id) VALUES (5621,100)');
    await training.setEnrollment(db, { userId: '5621', programId: 'vip', active: true, actor: instructor });
    const failedGrant = await preview(5621, 'grant');
    const interruptedRequest = request(instructor, '05');
    let failedEventId;
    const interrupt = { execute: db.execute.bind(db), async getConnection() {
      const real = await db.getConnection();
      return new Proxy(real, { get(resource, key) {
        if (key === 'execute') return async (query, params) => {
          const result = await resource.execute(query, params);
          if (query.startsWith('INSERT INTO vuscg_training_qualification_sync')) {
            failedEventId = params[0];
            throw new Error('fixture failure after award queue insertion');
          }
          return result;
        };
        const value = resource[key];
        return typeof value === 'function' ? value.bind(resource) : value;
      } });
    } };
    await assert.rejects(qualifications.commitChange(interrupt, failedGrant, instructor, interruptedRequest),
      /fixture failure after award queue insertion/);
    assert.ok(failedEventId);
    assert.deepEqual(await targets(failedEventId), []);
    assert.equal(await qualifications.state(db, '5621', 'vip', ''), undefined);
    assert.deepEqual(await qualifications.history(db, '5621', 10, 0), []);
    const vipEnrollment = (await operations.enrollments(db, '5621')).find(entry => entry.id === 'vip');
    assert.equal(vipEnrollment.status, 'active');
    assert.equal(vipEnrollment.completion_qualification_event_id, null);

    const [staged] = await importQualifications(db, [{ source_id: 'historical-vip', pilot_id: 5622,
      qualification_id: 'vip', tracker_label: 'VIP', flag: 'YES', date: '2025-11-20', review: 'Reviewed fixture evidence',
    }], { dataset: 'i02-fixture', stage: true });
    assert.equal(staged.status, 'staged');
    const historical = await qualifications.preview(db, { candidateId: staged.candidateId, reason: 'Verified staff review' });
    const { id: historicalId } = await qualifications.commitChange(db, historical, command, request(command, '06'));
    assert.deepEqual(await targets(historicalId), []);
    const [audit] = await qualifications.history(db, '5622', 10, 0);
    assert.equal(audit.candidate_id, staged.candidateId);
    assert.equal(audit.delivery, null);
  });

  await t.test('roster and operations use bounded SQL pages and reject stale enrollment changes', async () => {
    const staff = { ...actor, id: '30', role: 'instructor_pilot' };
    const command = { ...staff, role: 'command_staff' };
    const fixtures = Array.from({ length: 30 }, (_, i) => [2100 + i, 6200 + i, `Roster staff fixture ${i}`]);
    for (const values of fixtures) {
      await db.execute('INSERT INTO users (id,pilot_id,name) VALUES (?,?,?)', values);
      await training.setEnrollment(db, { userId: values[0], programId: 'rw', active: true, actor: staff });
    }
    const rosterInput = { program: 'rw', status: 'active', days: 30, limit: 26, offset: 0, filter: 'followup' };
    const firstPage = await dashboard.roster(db, rosterInput);
    const nextPage = await dashboard.roster(db, { ...rosterInput, offset: 26 });
    assert.equal(firstPage.length, 26);
    assert.ok(nextPage.length >= 4);
    assert.equal(new Set([...firstPage, ...nextPage].map(row => row.pilot_id)).size, firstPage.length + nextPage.length);
    assert.ok(firstPage.every(row => ['no_record', 'follow_up'].includes(row.followup)));
    const target = await training.findPilot(db, 6200);
    assert.equal((await operations.searchPilots(db, 'C6200', 7, 0))[0].id, target.id);
    assert.equal((await operations.searchPilots(db, 'Roster staff fixture', 7, 0)).length, 7);
    assert.equal((await operations.searchPilots(db, 'Roster%', 7, 0)).length, 0);
    const rw = (await operations.enrollments(db, target.id)).find(it => it.id === 'rw');
    const input = { source: 'enrollment', pilot: target, expectedVersion: rw.version, active: false,
      interactionId: '230000000000000018', guildId: '123456789012348888', programId: 'rw' };
    await assert.rejects(operations.commitInstruction(db, staff, input), /Only Command Staff/);
    const pausedEvent = await operations.commitInstruction(db, command, input);
    assert.equal((await operations.commitInstruction(db, command, input)).event_id, pausedEvent.event_id);
    const paused = await dashboard.roster(db, { ...rosterInput, status: 'paused', filter: null });
    assert.ok(paused.some(row => row.pilot_id === 6200 && row.followup === 'paused'));
    await training.setEnrollment(db, { userId: target.id, programId: 'rw', active: true, actor: staff });
    await assert.rejects(operations.commitInstruction(db, command, { ...input, interactionId: '230000000000000019' }), /changed after/);
    assert.ok((await training.progress(db, target.id)).find(track => track.id === 'rw').active);

    const pending = await training.findPilot(db, 6201);
    const progress = (await training.progress(db, pending.id)).find(track => track.id === 'rw');
    for (const [index, lesson] of progress.remaining.entries()) {
      await training.createRecord(db, training.prepareRecord(pending, { programId: 'rw', lessonId: lesson.id, outcome: 'passed' }, {
        source: 'manual', actor: staff, interactionId: `2300000000000001${String(index).padStart(2, '0')}`,
      }));
    }
    const review = await dashboard.roster(db, { ...rosterInput, filter: 'review' });
    assert.ok(review.some(row => row.pilot_id === 6201 && row.review_pending));
    assert.deepEqual(await qualifications.activeAwards(db, pending.id), []);
    const [latest] = (await training.progress(db, pending.id, { includeLessonActivity: true })).find(row => row.id === 'rw').completed;
    assert.deepEqual([latest.latest.outcome, latest.latest.instructor], ['passed', staff.pilotId]);
  });
  await t.test('completion is track-scoped, transactional, and preserves grant and reopening history', async () => {
    const staff = { ...actor, id: '30', pilotId: '11', role: 'instructor_pilot' };
    const command = { ...staff, role: 'command_staff' };
    let sequence = 0;
    const requestId = () => '26000000000000' + String(++sequence).padStart(4, '0');
    const auth = (who, id = requestId()) => ({ requestId: id, authorizeActor: async () => who, verifyIdentity: async () => true });
    const newPilot = async (id, publicId, link) => {
      await db.execute('INSERT INTO users (id,pilot_id,name) VALUES (?,?,?)', [id, publicId, 'Completion fixture']);
      await db.execute('INSERT INTO discord_links (discord_id,pilot_id) VALUES (?,?)', [link, publicId]);
      return training.findPilot(db, publicId);
    };
    const target = await newPilot(5101, 5301, '234567890123455301');
    const second = await newPilot(5102, 5302, '234567890123455302');
    for (const pilot of [target, second]) {
      for (const programId of ['rw', 'fw']) await training.setEnrollment(db, { userId: pilot.id, programId, active: true, actor: staff });
    }
    const slots = async pilot => Object.fromEntries((await operations.enrollments(db, pilot.id)).map(row => [row.id, row]));
    const preview = (pilot, qualification, program = '', action = 'grant') =>
      qualifications.preview(db, { pilotId: pilot.pilot_id, qualification, program, action, reason: 'Reviewed' });
    const apply = async (pilot, qualification, program, action = 'grant', who = staff) =>
      qualifications.commitChange(db, await preview(pilot, qualification, program, action), who, auth(who));
    const initialStats = await dashboard.enrollmentStats(db, 30);
    const change = await preview(target, 'mr', 'rw');
    const sharedRequest = auth(staff);
    const duplicate = await Promise.all([0, 1].map(() => qualifications.commitChange(db, change, staff, sharedRequest)));
    assert.equal(duplicate[0].id, duplicate[1].id);
    assert.deepEqual(duplicate.map(row => row.created).sort(), [false, true]);
    const afterRw = await slots(target);
    assert.equal(afterRw.rw.status, 'completed');
    assert.equal(afterRw.fw.status, 'active');
    assert.equal(afterRw.rw.completion_qualification_event_id, duplicate[0].id);
    await assert.rejects(db.execute('UPDATE vuscg_training_enrollments SET active=TRUE WHERE user_id=? AND program_id=?',
      [target.id, 'rw']), { code: 'ER_NO_REFERENCED_ROW_2' });
    await assert.rejects(training.setEnrollment(db, { userId: target.id, programId: 'rw', active: true, actor: staff }), /Reopen Training/);
    await assert.rejects(training.previewEvaluation(db, target.pilot_id, { programId: 'rw', lessonId: 'flight-1', outcome: 'passed' }),
      /enrollment is completed/);
    const stats = await dashboard.enrollmentStats(db, 30);
    assert.equal(Number(stats.completed_enrollments), Number(initialStats.completed_enrollments) + 1);
    assert.equal(Number(stats.rw), Number(initialStats.rw) - 1);
    assert.equal(Number(stats.fw), Number(initialStats.fw));
    assert.equal(Number(stats.active_pilots), Number(initialStats.active_pilots));
    assert.equal(Number(stats.no_record), Number(initialStats.no_record) - 1);
    const roster = { status: 'completed', program: 'rw', days: 30, limit: 100, offset: 0 };
    assert.ok((await dashboard.roster(db, roster)).some(row => row.pilot_id === target.pilot_id));
    assert.ok(!(await dashboard.roster(db, { ...roster, status: 'active', filter: 'followup' })).some(row => row.pilot_id === target.pilot_id));
    assert.ok(!(await dashboard.roster(db, { ...roster, status: 'paused' })).some(row => row.pilot_id === target.pilot_id));
    await apply(second, 'mr', 'fw');
    const afterFw = await slots(second);
    assert.equal(afterFw.fw.status, 'completed');
    assert.equal(afterFw.rw.status, 'active');

    for (const program of ['dlq', 'hitron', 'blackjack', 'mq9', 'vip']) {
      const enrollment = await operations.commitInstruction(db, staff, {
        source: 'enrollment', pilot: target, programId: program, interactionId: requestId(), guildId: '123456789012348888',
        traineeDiscordId: '234567890123455301', active: true,
      });
      assert.equal(enrollment.rating_state, null);
      const [track] = (await training.progress(db, target.id)).filter(row => row.id === program);
      assert.equal(track.completed.length + track.remaining.length, 0);
      assert.equal(track.status, 'active');
      if (program === 'dlq') await training.setEnrollment(db, { userId: target.id, programId: program, active: false, actor: command });
      const receipt = await apply(target, program, '');
      const status = (await slots(target))[program];
      assert.equal(status.status, 'completed');
      assert.equal(status.completion_qualification_event_id, receipt.id);
    }
    await apply(second, 'vip', '');
    assert.equal((await slots(second)).vip.status, 'not_enrolled');

    const failed = await preview(second, 'mr', 'rw');
    const failedRequest = auth(staff);
    const interrupt = { execute: db.execute.bind(db), getConnection: async () => {
      const real = await db.getConnection();
      return new Proxy(real, { get(resource, key) {
        if (key === 'execute') return async (query, ...args) => {
          if (query.startsWith('INSERT INTO vuscg_training_qualification_sync')) throw new Error('fixture failure after completion');
          return resource.execute(query, ...args);
        };
        const value = resource[key];
        return typeof value === 'function' ? value.bind(resource) : value;
      } });
    } };
    await assert.rejects(qualifications.commitChange(interrupt, failed, staff, failedRequest), /fixture failure after completion/);
    assert.equal((await slots(second)).rw.status, 'active');
    assert.equal((await qualifications.activeAwards(db, second.id)).filter(row => row.program_id === 'rw').length, 0);
    assert.equal((await lifecycle.history(db, second.id, 20, 0)).filter(row => row.program_id === 'rw').length, 0);

    await apply(target, 'mr', 'rw', 'revoke', command);
    assert.equal((await slots(target)).rw.status, 'completed');
    assert.ok(!(await qualifications.activeAwards(db, target.id)).some(row => row.program_id === 'rw'));
    const before = (await slots(target)).dlq;
    const reopen = { pilot: target, programId: 'dlq', qualificationEvent: before.completion_qualification_event_id,
      expectedVersion: before.version, actor: staff, reason: 'Recurrent training', requestId: requestId() };
    await assert.rejects(lifecycle.reopenEnrollment(db, { ...reopen, actor: { ...staff, role: 'member' } }), /permission/);
    const reopening = await Promise.all([lifecycle.reopenEnrollment(db, reopen), lifecycle.reopenEnrollment(db, reopen)]);
    assert.equal(reopening[0], reopening[1]);
    const after = await slots(target);
    assert.equal(after.dlq.status, 'active');
    assert.ok((await qualifications.activeAwards(db, target.id)).some(row => row.qualification_id === 'dlq'));
    const history = (await lifecycle.history(db, target.id, 20, 0)).filter(row => row.program_id === 'dlq');
    assert.deepEqual(history.map(row => row.action), ['reopen', 'complete']);
    assert.ok(history.every(row => row.qualification_event_id === before.completion_qualification_event_id));
    assert.ok(!(await reconciliation.candidates(db, target.pilot_id)).some(row => row.program_id === 'dlq'));
  });

  await t.test('VIP starts, resumes and reopenings require current scoped Mission Ready evidence', async tt => {
    const staff = { ...actor, id: '30', pilotId: '11', role: 'instructor_pilot' };
    const command = { ...staff, role: 'command_staff' };
    const trainee = '260000000000005702';
    let sequence = 0;
    const request = () => '2600000000000058' + String(++sequence).padStart(2, '0');
    const auth = reviewer => ({ requestId: request(), authorizeActor: async () => reviewer,
      verifyIdentity: async () => true });
    const enroll = userId => training.setEnrollment(db, { userId, programId: 'vip', active: true, actor: staff });
    const held = /VIP training requires a current Rotary Wing or Fixed Wing Mission Ready qualification/;
    const priorGuild = process.env.GUILD_ID;
    process.env.GUILD_ID = '123456789012348888';
    tt.after(() => {
      if (priorGuild === undefined) delete process.env.GUILD_ID;
      else process.env.GUILD_ID = priorGuild;
    });
    await db.query(`INSERT INTO users (id,pilot_id,name,rank_id) VALUES
      (5701,5701,'Stage Zero only',12), (5702,5702,'Legacy track evidence',13), (5703,5703,'Historical MR only',12),
      (5704,5704,'Current Fixed Wing MR',12), (5705,5705,'Rank without rating',13), (5706,5706,'Rating without rank',12)`);
    await db.execute('INSERT INTO discord_links (discord_id,pilot_id) VALUES (?,5702)', [trainee]);
    await db.execute(`INSERT INTO vuscg_training_enrollments
      (user_id,program_id,active,created_at,updated_at,created_by_discord_id,created_by_pilot_id,updated_by_discord_id,updated_by_pilot_id)
      VALUES (5701,'stage-zero',FALSE,UTC_TIMESTAMP(6),UTC_TIMESTAMP(6),?,11,?,11)`, [staff.discordId, staff.discordId]);
    await db.execute('INSERT INTO typerating_user (user_id,typerating_id) VALUES (5702,100), (5706,100)');

    for (const id of ['5701', '5705', '5706']) await assert.rejects(enroll(id), held);
    for (const programId of ['dlq', 'hitron', 'blackjack', 'mq9']) {
      assert.equal((await training.setEnrollment(db, { userId: '5701', programId, active: true, actor: staff })).kind, 'start');
    }

    const [candidate] = await importQualifications(db, [{ source_id: 'historical-mr-vip-admission', pilot_id: 5703,
      qualification_id: 'mr', program: 'fw', tracker_label: 'MR', flag: 'YES', date: '2025-11-20', review: 'Historical evidence',
    }], { dataset: 'i02-vip-admission', stage: true });
    assert.equal(candidate.status, 'staged');
    const historical = await qualifications.preview(db, { candidateId: candidate.candidateId, reason: 'Verified historical record' });
    await qualifications.commitChange(db, historical, staff, auth(staff));
    await assert.rejects(enroll('5703'), held);

    async function scopedDecision(userId, track, action, offset) {
      await db.execute(`INSERT INTO vuscg_training_qualification_events
        (event_id,user_id,public_pilot_id,qualification_id,program_id,action,effective_date,reviewer_user_id,reviewer_pilot_id,
         reviewer_discord_id,reviewer_role,reason,created_at,interaction_id)
        VALUES (UUID(),?,?,'mr',?,?,UTC_DATE(),30,11,?,'command_staff','Reviewed fixture',DATE_ADD(UTC_TIMESTAMP(6), INTERVAL ? SECOND),?)`,
      [userId, userId, track, action, command.discordId, offset, request()]);
      const [[event]] = await db.execute(`SELECT event_id FROM vuscg_training_qualification_events
        WHERE user_id=? AND qualification_id='mr' AND program_id=? ORDER BY created_at DESC, event_id DESC LIMIT 1`, [userId, track]);
      await db.execute(`INSERT INTO vuscg_training_qualification_status (user_id,qualification_id,program_id,active,last_event_id)
        VALUES (?,'mr',?,?,?) ON DUPLICATE KEY UPDATE active=VALUES(active),last_event_id=VALUES(last_event_id)`,
      [userId, track, action === 'grant', event.event_id]);
    }

    await scopedDecision(5704, 'fw', 'grant', -10);
    assert.equal((await enroll('5704')).kind, 'start');

    const pilot = await training.findPilot(db, '5702');
    const input = { source: 'enrollment', pilot, programId: 'vip', interactionId: request(),
      guildId: process.env.GUILD_ID, traineeDiscordId: trainee, active: true };
    const initial = await operations.commitInstruction(db, staff, input);
    assert.equal(initial.kind, 'start');
    assert.equal(initial.rating_state, null);
    await scopedDecision(5702, 'rw', 'revoke', -5);
    assert.equal((await operations.commitInstruction(db, staff, input)).event_id, initial.event_id,
      'The exact previous receipt survives a later loss of eligibility');
    assert.equal((await enroll('5702')).kind, 'unchanged', 'An active historical enrollment remains visible and unchanged');
    await assert.rejects(operations.commitInstruction(db, staff, { ...input, interactionId: request(), repeat: true }), held);
    await training.setEnrollment(db, { userId: pilot.id, programId: 'vip', active: false, actor: command });
    await assert.rejects(enroll(pilot.id), held);

    await db.execute("INSERT INTO typerating_user (user_id,typerating_id) VALUES (5702,101)");
    assert.equal((await enroll(pilot.id)).kind, 'resume', 'The other independently verified track may satisfy the gate');
    const grant = await qualifications.preview(db, { pilotId: pilot.pilot_id, qualification: 'vip',
      action: 'grant', reason: 'Reviewed successful training fixture' });
    const receipt = await qualifications.commitChange(db, grant, staff, auth(staff));
    const completed = await training.enrollment(db, pilot.id, 'vip');
    assert.equal(completed.completion_qualification_event_id, receipt.id);
    await db.execute('DELETE FROM typerating_user WHERE user_id=5702 AND typerating_id=101');
    const reopen = { pilot, programId: 'vip', qualificationEvent: receipt.id, expectedVersion: completed.version,
      actor: staff, reason: 'Recurrent training fixture', requestId: request() };
    await assert.rejects(lifecycle.reopenEnrollment(db, reopen), held);
    assert.equal((await training.enrollment(db, pilot.id, 'vip')).completion_qualification_event_id, receipt.id);
    await scopedDecision(5702, 'fw', 'grant', -1);
    const reopened = await lifecycle.reopenEnrollment(db, reopen);
    assert.equal(await lifecycle.reopenEnrollment(db, reopen), reopened);
    assert.equal((await training.enrollment(db, pilot.id, 'vip')).active, 1);
  });

  await t.test('reviewed historical reconciliation leaves paused, unrelated and changed enrollment rows alone', async () => {
    const staff = { ...actor, id: '30', pilotId: '11', role: 'instructor_pilot' };
    const target = { id: '5110', pilot_id: 5310 };
    await db.execute("INSERT INTO users (id,pilot_id,name) VALUES (5110,5310,'Historical completion fixture')");
    const eventIds = {
      fw: '057afddd-4c6f-4a84-9e71-a16125195ab1',
      vip: '057afddd-4c6f-4a84-9e71-a16125195ab2',
      hitron: '057afddd-4c6f-4a84-9e71-a16125195ab3',
    };
    for (const programId of ['fw', 'rw', 'hitron']) {
      await training.setEnrollment(db, { userId: target.id, programId, active: true, actor: staff });
    }
    await training.setEnrollment(db, { userId: target.id, programId: 'hitron', active: false, actor: staff });
    // This row predates the VIP admissions requirement. No fixture approval should be inferred.
    await db.execute(`INSERT INTO vuscg_training_enrollments
      (user_id,program_id,active,created_at,updated_at,created_by_discord_id,created_by_pilot_id,updated_by_discord_id,updated_by_pilot_id)
      VALUES (5110,'vip',TRUE,UTC_TIMESTAMP(6),UTC_TIMESTAMP(6),?,11,?,11)`, [staff.discordId, staff.discordId]);
    for (const [i, [program, event]] of Object.entries(eventIds).entries()) {
      const [qualification, scope] = program === 'fw' ? ['mr', 'fw'] : [program, ''];
      // Historical grants predate this service and lack a lifecycle record.
      await db.execute(`INSERT INTO vuscg_training_qualification_events
        (event_id,user_id,public_pilot_id,qualification_id,program_id,action,effective_date,reviewer_user_id,
         reviewer_pilot_id,reviewer_discord_id,reviewer_role,reason,created_at,interaction_id)
        VALUES (?,5110,5310,?,?,'grant','2025-10-01',30,11,?,'instructor_pilot','Legacy decision',UTC_TIMESTAMP(6),?)`,
      [event, qualification, scope, staff.discordId, '26000000000000100' + i]);
      await db.execute(`INSERT INTO vuscg_training_qualification_status (user_id,qualification_id,program_id,active,last_event_id)
        VALUES (5110,?,?,TRUE,?)`, [qualification, scope, event]);
    }
    const plan = await reconciliation.candidates(db, 'C5310');
    assert.deepEqual(plan.map(row => row.program_id), ['fw', 'vip']);
    const dryRun = JSON.parse(execFileSync(process.execPath, ['scripts/reconcile-training-enrollments.js', '--pilot-id', 'C5310'], {
      encoding: 'utf8', env: { ...process.env, DB_HOST: options.host, DB_PORT: String(options.port), DB_NAME: options.database,
        DB_USER: options.user, DB_PASSWORD: options.password },
    }));
    assert.equal(dryRun.mode, 'dry-run');
    assert.equal(dryRun.counts.eligible, 2);
    assert.deepEqual(dryRun.rows, plan);
    assert.deepEqual(await lifecycle.history(db, target.id, 10, 0), []);
    await training.setEnrollment(db, { userId: target.id, programId: 'vip', active: false, actor: staff });
    const applied = await reconciliation.reconcile(db, plan, 'Approved release 010 fixture');
    assert.deepEqual(applied.map(row => row.status), ['completed', 'changed']);
    assert.deepEqual((await reconciliation.reconcile(db, plan, 'Approved release 010 fixture')).map(row => row.status),
      ['already_recorded', 'changed']);
    assert.deepEqual(await reconciliation.candidates(db, 5310), []);
    const set = Object.fromEntries((await operations.enrollments(db, target.id)).map(row => [row.id, row.status]));
    assert.deepEqual([set.fw, set.rw, set.hitron, set.vip], ['completed', 'active', 'paused', 'paused']);
    const [audited] = await lifecycle.history(db, target.id, 10, 0);
    assert.equal(audited.origin, 'reconciliation');
    assert.equal(audited.qualification_event_id, eventIds.fw);
    assert.equal(audited.reason, 'Approved release 010 fixture');
    assert.equal((await qualifications.activeAwards(db, target.id)).length, 3);
  });

  await t.test('011 archives reviewed tracker rows, preserves completed training and exports authoritative annual evidence', async () => {
    const { parseSnapshot } = require('../utils/training/trackerSnapshot');
    const { buildPlan, applyPlan } = require('../utils/training/trackerImport');
    const { auditScope, readAudit, assemble, exportAudit } = require('../utils/training/auditExport');
    const { correctDuration, durationRecord } = require('../utils/training/duration');
    const { unzipSync } = require('fflate');
    const { csvRows } = require('../utils/training/import');
    const migration = await sql('migrations/011_training_audit_and_import.sql');
    const [[before]] = await db.query('SELECT COUNT(*) AS c FROM vuscg_training_records');
    await db.query(migration);
    await db.query(migration);
    assert.deepEqual((await db.query('SELECT COUNT(*) AS c FROM vuscg_training_records'))[0][0], before);
    await db.query(`INSERT INTO users (id,pilot_id,name) VALUES (7410,7400,'=Fixture Pilot'),(7411,7421,'Fixture Instructor');
      INSERT INTO discord_links (discord_id,pilot_id) VALUES ('123456789012307400',7400),('123456789012307421',7421);
      INSERT INTO pireps (id,user_id,state,flight_time) VALUES ('AUDIT-7400',7410,2,121);`);
    const actor = { id: '7411', pilotId: '7421', discordId: '123456789012307421', role: 'command_staff' };
    const pilot = await training.findPilot(db, 7400);
    for (const programId of ['rw', 'fw']) await training.setEnrollment(db, { userId: pilot.id, programId, active: true, actor });
    const make = (sequence, programId, lessonId, date, duration, pirepId = null) =>
      training.prepareRecord(pilot, { programId, lessonId, date, duration, pirepId, outcome: 'passed' }, {
        source: pirepId ? 'pirep' : 'manual', interactionId: '280000000000000' + sequence, actor,
      });
    await training.createRecord(db, make('001','fw','flight-1','2026-01-01',90,'AUDIT-7400'));
    const voidable = await training.createRecord(db, make('002','fw','flight-3','2026-02-01',120));
    await training.voidRecord(db, { id: voidable.recordId, reason: 'Fixture correction', interactionId: '280000000000000003', actor });
    const mutable = await training.createRecord(db, make('004','rw','flight-1','2026-06-30',null));
    const target = await durationRecord(db, mutable.recordId);
    const correction = { target, duration: 45, reason: 'Verified training log', requestId: '280000000000000005' };
    await assert.rejects(correctDuration(db, { ...actor, role: 'instructor_pilot' }, correction), /Only Command Staff/);
    assert.equal(await correctDuration(db, actor, correction), true);
    assert.equal(await correctDuration(db, actor, correction), false);
    await assert.rejects(correctDuration(db, actor, { ...correction, requestId: '280000000000000098' }), /record changed/);
    await training.createRecord(db, make('006','rw','flight-2','2026-07-01',200));
    await training.createRecord(db, make('007','rw','flight-3','2026-06-30',null));
    const grant = await qualifications.preview(db, { pilotId: 7400, qualification: 'mr', program: 'fw', action: 'grant', date: '2026-03-01' });
    const completion = await qualifications.commitChange(db, grant, actor, {
      requestId: '280000000000000009', authorizeActor: async () => actor, verifyIdentity: async () => true,
    });

    const headers = ['PILOT ID','PILOT','TRACK','ACTIVE', ...Array.from({ length: 9 }, (_, i) => ['FLIGHT ' + (i + 1), '']).flat(),
      'MR','IP','DLQ','HITRON','BLACKJACK','MQ9'];
    const primary = Array(28).fill('');
    ['7400','Synthetic','FW','YES','2026-01-01','C7421','2025-12-31','C03','2026-02-01','C7421','2026-01-12','','bad date','C7421','2025-12-30','C7421'].forEach((v, i) => { primary[i] = v; });
    primary[22] = 'YES';
    primary[24] = 'YES';
    const csv = Buffer.from([headers.join(','), primary.join(','), '7400,Synthetic,RW/FW,YES,2026-02-01,C03',
      '9997,Unresolved,RW,YES,2026-02-01,C9992', '7400,Synthetic,FW,YES,,,,,,,,,,,,,,,2025-12-31,C7421',
      '7400,Synthetic,RW,YES,2026-03-01,C03', '7400,Synthetic,RW,YES,,C7421',
      'invalid,Synthetic trainee without a resolved pilot or program'].join('\n'));
    const snapshot = await parseSnapshot(csv, 'csv');
    const mappings = {
      'LOG:2:flight-2': { instructor: 'C7421', evidence: 'Verified roster archive' },
      'LOG:2:mr': { program: 'fw', date: '2026-03-01', evidence: 'Verified review' },
      'LOG:2:dlq': { date: '2026-02-01', evidence: 'Evidence for a staff qualification review' },
    };
    const plan = await buildPlan(db, snapshot, 'fixture-tracker-2026', mappings);
    const lookup = Object.fromEntries(plan.rows.map(item => [item.sourceId, item]));
    assert.equal(lookup['LOG:2:flight-1'].status, 'duplicate');
    assert.equal(lookup['LOG:2:flight-2'].status, 'ready');
    assert.equal(lookup['LOG:2:flight-3'].status, 'conflict');
    assert.equal(lookup['LOG:2:flight-4'].status, 'missing_instructor');
    assert.equal(lookup['LOG:2:flight-5'].status, 'invalid_date');
    assert.equal(lookup['LOG:3:flight-1'].status, 'ambiguous_track');
    assert.equal(lookup['LOG:4:flight-1'].status, 'unresolved_pilot');
    assert.equal(lookup['LOG:6:flight-1'].status, 'unresolved_instructor');
    assert.equal(lookup['LOG:7:flight-1'].status, 'missing_date');
    assert.equal(lookup['LOG:8'].status, 'invalid_pilot_id');
    assert.equal(lookup['LOG:8'].program, undefined);
    assert.equal(lookup['LOG:2:mr'].status, 'already_qualified');
    assert.equal(lookup['LOG:2:dlq'].status, 'claim_ready');
    const selected = Object.fromEntries(['LOG:2:flight-2','LOG:2:dlq'].map(id => [id, lookup[id].approval]));
    const approval = { dataset: plan.dataset, snapshot_sha256: snapshot.sha256, review_ref: 'Approved fixture migration', selected };
    await assert.rejects(applyPlan(db, plan, csv, { ...approval, snapshot_sha256: 'wrong' }), /exact frozen/);
    const dbInterrupted = { getConnection: async () => {
      const connection = await db.getConnection();
      return new Proxy(connection, { get(target, name) {
        if (name === 'execute') return async (query, values) => {
          if (query.startsWith('INSERT INTO vuscg_training_tracker_review') && values[1] === 'LOG:2:flight-2') {
            throw new Error('Simulated write failure after the signoff insert');
          }
          return target.execute(query, values);
        };
        const value = target[name];
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    } };
    const stopped = await applyPlan(dbInterrupted, plan, csv, approval);
    assert.equal(stopped.stopped.sourceId, 'LOG:2:flight-2');
    const restart = await buildPlan(db, snapshot, 'fixture-tracker-2026', mappings);
    assert.equal(restart.rows.find(row => row.sourceId === 'LOG:2:flight-2').status, 'ready');
    const applied = await applyPlan(db, restart, csv, approval);
    assert.equal(applied.stopped, undefined);
    assert.deepEqual([applied.counts.imported, applied.counts.staged, applied.counts.awaiting_explicit_approval], [1,1,2]);
    const [unresolved] = await db.query(`SELECT status,public_pilot_id,program_id FROM vuscg_training_tracker_review
      WHERE dataset=? AND source_id IN ('LOG:3:flight-1','LOG:8') ORDER BY source_id`, [plan.dataset]);
    assert.deepEqual(unresolved, [
      { status: 'ambiguous_track', public_pilot_id: 7400, program_id: null },
      { status: 'invalid_pilot_id', public_pilot_id: null, program_id: null },
    ]);
    const repeated = await applyPlan(db, await buildPlan(db, snapshot, 'fixture-tracker-2026', mappings), csv, approval);
    assert.equal(repeated.counts.imported ?? 0, 0);
    const [[archive]] = await db.query('SELECT source_bytes FROM vuscg_training_tracker_snapshots');
    assert.deepEqual(archive.source_bytes, csv);
    const active = (await qualifications.activeAwards(db, pilot.id)).map(row => row.qualification_id);
    assert.deepEqual(active, ['mr']);
    const fw = (await operations.enrollments(db, pilot.id)).find(row => row.id === 'fw');
    assert.equal(fw.status, 'completed');
    assert.equal(fw.completion_qualification_event_id, completion.id);
    const imported = await training.history(db, pilot.id, 30, 0);
    assert.equal(imported.filter(row => row.source === 'import').length, 1);
    assert.equal(imported.find(row => row.source === 'import').duration_minutes, null);

    const scope = auditScope({ pilot: 'C7400', period: '2026-01-01..2026-06-30' });
    const data = await readAudit(db, scope);
    const files = assemble(data, scope, actor, 'audit-fixture', 'Fixture Instructor');
    assert.deepEqual(files.counts.recorded_minutes, 135);
    assert.equal(files.counts.period_signoffs, 4);
    assert.equal(files.counts.signoffs, 5);
    assert.equal(files.counts.summary, 2);
    assert.ok(data.signoffs.some(row => row.pirep_minutes === 121 && row.duration_minutes === 90 && row.accepted_pirep === 'AUDIT-7400'));
    assert.ok(data.signoffs.some(row => row.voided_at && row.duration_minutes === 120));
    assert.ok(data.signoffs.some(row => row.training_date === '2025-12-31' && row.source === 'import' && row.instructor_name === 'Fixture Instructor'));
    assert.ok(data.archived.some(row => row.status === 'missing_instructor'));
    let sent;
    const id = await exportAudit(db, actor, '280000000000000010', scope, async result => { sent = result; });
    assert.equal(sent.id, id);
    const zip = unzipSync(sent.zip);
    assert.equal(Object.keys(zip).length, 5);
    const signoffRows = csvRows(Buffer.from(zip['02-Detailed Training Signoffs.csv']).toString().replace(/^\uFEFF/, ''));
    assert.equal(signoffRows.length, sent.counts.signoffs + 1);
    assert.equal(signoffRows[1][0], "'=Fixture Pilot");
    assert.ok(signoffRows.some(row => row.includes('Prior qualification evidence')));
    assert.ok(signoffRows.some(row => row.includes('2 h 01 min') && row.includes('1 h 30 min')));
    const [[auditEntry]] = await db.execute('SELECT status, counts FROM vuscg_training_audit_exports WHERE export_id=?', [id]);
    assert.equal(auditEntry.status, 'delivered');
    assert.equal(auditEntry.counts.recorded_minutes, 135);
    await assert.rejects(exportAudit(db, actor, '280000000000000010', scope, async () => assert.fail('Duplicate export')), /already processed/);
    const completed = await readAudit(db, auditScope({ pilot: '7400', period: '2026', program: 'fw', status: 'completed' }));
    assert.deepEqual(completed.enrollments.map(row => row.program_id), ['fw']);
    await assert.rejects(db.execute('UPDATE vuscg_training_records SET duration_minutes=2000 WHERE record_id=?',
      [mutable.recordId]), { code: 'ER_NO_REFERENCED_ROW_2' });
    const latest = await durationRecord(db, mutable.recordId);
    await correctDuration(db, actor, { target: latest, duration: null, reason: 'No supporting duration evidence', requestId: '280000000000000011' });
    const [[{ corrections }]] = await db.execute('SELECT COUNT(*) AS corrections FROM vuscg_training_duration_changes WHERE record_id=?', [mutable.recordId]);
    assert.equal(corrections, 2);
    assert.equal((await durationRecord(db, mutable.recordId)).duration_minutes, null);
  });

  await t.test('a covered linked write locks report then pilot then enrollment and presents an exact handoff', async () => {
    const report = 'P27-Witness';
    const userId = 7445;
    await db.execute('INSERT INTO users (id, pilot_id, name, flight_time) VALUES (?,?,?,105)', [userId, userId, 'Protected review fixture']);
    const trainee = await training.findPilot(db, userId);
    await training.setEnrollment(db, { userId: trainee.id, programId: 'fw', active: true, actor });
    const linked = (interactionId, outcome) => training.prepareRecord(trainee, {
      ...input, programId: 'fw', lessonId: 'flight-8', pirepId: report, outcome,
    }, { source: 'pirep', actor, interactionId });
    const refusal = /\/operations-center\/training-center\/review\?report=P27-Witness/;
    const sqlOrder = [];
    const traced = {
      execute() { assert.fail('A definite managed refusal must not try to recover a legacy receipt'); },
      async getConnection() {
        const connection = await db.getConnection();
        return {
          query: connection.query.bind(connection),
          async execute(sql, params) {
            if (sql.includes('FROM pireps WHERE id = ? LOCK IN SHARE MODE')) sqlOrder.push('report');
            if (sql.includes('FROM users WHERE id = ? LOCK IN SHARE MODE')) sqlOrder.push('pilot');
            if (sql.includes('FROM vuscg_training_enrollments e') && sql.includes('FOR UPDATE')) sqlOrder.push('enrollment');
            return connection.execute(sql, params);
          },
          beginTransaction: connection.beginTransaction.bind(connection),
          commit: connection.commit.bind(connection),
          rollback: connection.rollback.bind(connection),
          release: connection.release.bind(connection),
        };
      },
    };
    await db.execute('INSERT INTO pireps (id, user_id, state) VALUES (?, ?, 1)', [report, userId]);
    try {
      const legacy = await training.createRecord(db, linked('550000000000000079', 'needs_training'));
      // The app qualifies the real native/extension fence. These stand-ins verify the bot's mysql2 rejection handling.
      await db.query(`CREATE TRIGGER training_p27_fixture_insert BEFORE INSERT ON vuscg_training_records FOR EACH ROW
        BEGIN
          IF NEW.pirep_id = 'P27-Witness' AND NEW.source_key NOT LIKE 'p27:%' THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Managed training evaluation requires Crew Center';
          END IF;
        END`);
      await db.query(`CREATE TRIGGER training_p27_fixture_update BEFORE UPDATE ON vuscg_training_records FOR EACH ROW
        BEGIN
          IF OLD.pirep_id = 'P27-Witness' THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Managed training evaluation requires Crew Center';
          END IF;
        END`);
      await assert.rejects(training.createRecord(traced, linked('550000000000000080', 'in_progress')), refusal);
      assert.deepEqual(sqlOrder, ['report', 'pilot', 'enrollment']);
      const [[recordCount]] = await db.execute('SELECT COUNT(*) AS total FROM vuscg_training_records WHERE pirep_id=?', [report]);
      assert.equal(recordCount.total, 1);

      const { durationRecord, correctDuration } = require('../utils/training/duration');
      const commander = { ...actor, role: 'command_staff', id: 30 };
      const requestId = '550000000000000078';
      await assert.rejects(training.voidRecord(db, { id: legacy.recordId, reason: 'Read in Training Center',
        actor, interactionId: '550000000000000077' }), refusal);
      await assert.rejects(correctDuration(db, commander,
        { target: await durationRecord(db, legacy.recordId), duration: 23, reason: 'Read in Training Center', requestId }), refusal);
      const [durationChanges] = await db.execute('SELECT request_id FROM vuscg_training_duration_changes WHERE request_id=?', [requestId]);
      assert.equal(durationChanges.length, 0);
      assert.equal((await training.getRecord(db, legacy.recordId)).voided_at, null);

      const protectedRecord = {
        ...linked('550000000000000081', 'passed'),
        sourceKey: 'p27:10000000-0000-4000-8000-000000000001',
      };
      const saved = await training.createRecord(db, protectedRecord);
      assert.equal(saved.created, true);
      const fw = (await training.progress(db, trainee.id)).find(track => track.id === 'fw');
      assert.ok(fw.remaining.some(item => item.id === 'flight-8'));
      const history = (await training.history(db, trainee.id, 20, 0)).find(row => row.record_id === saved.recordId);
      assert.equal(history.outcome, 'passed');
      assert.equal(history.pirep_id, report);
      await assert.rejects(training.voidRecord(db, { id: saved.recordId, reason: 'Read in Training Center',
        actor, interactionId: '550000000000000082' }), refusal);
      await assert.rejects(correctDuration(db, commander,
        { target: await durationRecord(db, saved.recordId), duration: 23, reason: 'Read in Training Center',
          requestId: '550000000000000083' }), refusal);
      const [[native]] = await db.execute('SELECT p.state, u.flight_time FROM pireps p JOIN users u ON u.id=p.user_id WHERE p.id=?', [report]);
      assert.deepEqual(native, { state: 1, flight_time: 105 });
    } finally {
      await db.query('DROP TRIGGER IF EXISTS training_p27_fixture_update');
      await db.query('DROP TRIGGER IF EXISTS training_p27_fixture_insert');
      await db.execute('DELETE FROM vuscg_training_records WHERE pirep_id=?', [report]);
      await db.execute('DELETE FROM pireps WHERE id=?', [report]);
      await db.execute('DELETE FROM vuscg_training_enrollments WHERE user_id=?', [userId]);
      await db.execute('DELETE FROM users WHERE id=?', [userId]);
    }
  });

  await t.test('three pending reports can receive out-of-order and repeated lesson evaluations', async () => {
    await db.execute("INSERT INTO users (id, pilot_id, name, flight_time) VALUES (7450, 7450, 'Self-paced fixture', 0)");
    const trainee = await training.findPilot(db, '7450');
    await training.setEnrollment(db, { userId: trainee.id, programId: 'rw', active: true, actor });
    await db.execute("INSERT INTO pireps (id, user_id, state) VALUES ('TRAIN-A',7450,1), ('TRAIN-B',7450,1), ('TRAIN-C',7450,1)");
    for (const [index, pirepId, outcome] of [[1, 'TRAIN-C', 'passed'], [2, 'TRAIN-A', 'needs_training'], [3, 'TRAIN-B', 'passed']]) {
      const preview = await training.previewEvaluation(db, 7450, { ...input, programId: 'rw', lessonId: 'flight-1', pirepId, outcome });
      const prepared = training.prepareRecord(trainee, { ...preview.data, pirepId }, {
        source: 'pirep', interactionId: `28000000000000002${index}`, actor,
      });
      assert.equal((await training.createRecord(db, prepared)).created, true);
      assert.equal((await training.createRecord(db, prepared)).created, false);
    }
    const [[result]] = await db.execute("SELECT COUNT(*) AS reports FROM pireps WHERE user_id = 7450 AND state = 1");
    assert.equal(result.reports, 3);
    const [[qualification]] = await db.execute('SELECT COUNT(*) AS grants FROM vuscg_training_qualification_status WHERE user_id = 7450');
    assert.equal(qualification.grants, 0);
  });

  await t.test('reviewed managed MR and specialty decisions complete only the matching enrollment once', async subtest => {
    const { runManagedAward } = require('../utils/training/managedAwards');
    const guildId = '110000000000000008';
    const instructor = '110000000000000009';
    const settings = { OC_TRAINING_MANAGED_BRIDGE_ENABLED: 'true', OC_TRAINING_INSTRUCTOR_ACTIONS: 'true',
      OC_TRAINING_MANAGED_AWARDS: 'true', COMMAND_STAFF_ROLE_ID: '110000000000000010',
      INSTRUCTOR_PILOT_ROLE_ID: instructor, GUILD_ID: guildId, VUSCG_VIP_AWARD_OUTBOX_ENABLED: 'false' };
    for (const [key, value] of Object.entries(settings)) {
      const old = process.env[key];
      subtest.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
      process.env[key] = value;
    }
    const identity = { userId: '7451', programId: 'rw', actor };
    const pilotDiscord = '230000000000007451';
    await db.execute("INSERT INTO users (id,pilot_id,name) VALUES (7451,8451,'Managed graduate')");
    await db.execute('INSERT INTO discord_links (discord_id,pilot_id) VALUES (?,8451)', [pilotDiscord]);
    const guild = { id: guildId, members: { fetch: async ({ user, force }) => {
      assert.equal(force, true);
      return { id: user, guild: { id: guildId }, roles: { cache: new Set([instructor]) } };
    } } };
    const client = { guilds: { fetch: async () => guild } };
    const job = { requestId: 'oc0123456789abcdef01', actorId: 30, actorPilot: 11, actorDiscord: actor.discordId,
      pilotId: 7451, pilotNumber: 8451, pilotDiscord, program: 'rw', qualification: 'mr', prior: null,
      date: new Date().toISOString().slice(0, 10), digest: 'e'.repeat(64), expires: Math.floor(Date.now() / 1000) + 240,
      version: '2026-01-01 00:00:00.000000' };
    const read = () => training.enrollment(db, job.pilotId, job.program);
    let verifies = 0;
    const run = (proof = job) => runManagedAward(client, db, guildId, async (operation, body) => {
      assert.equal(operation, 'award');
      if (body.action === 'poll') return { job: { ...job } };
      assert.deepEqual(body, { guildId, action: 'verify', requestId: job.requestId, digest: job.digest });
      verifies++;
      return { job: proof };
    });
    // A legacy specialty enrollment can predate the MR requirement. It must never substitute for MR.
    const graduate = { ...job };
    await training.setEnrollment(db, { ...identity, programId: 'dlq', active: true });
    Object.assign(job, { program: 'dlq', qualification: 'dlq', requestId: 'oc000000000000000010' });
    job.version = (await read()).version;
    await assert.rejects(run(), /Mission Ready/);
    assert.equal(await qualifications.state(db, job.pilotId, 'dlq', ''), undefined);
    assert.equal((await read()).active, 1);
    Object.assign(job, graduate);
    await assert.rejects(run(), /no longer verifiable/);
    await training.setEnrollment(db, { ...identity, active: true });
    await assert.rejects(run(), /no longer verifiable/);
    await training.setEnrollment(db, { ...identity, active: false });
    job.version = (await read()).version;
    await assert.rejects(run(), /no longer verifiable/);
    assert.equal(verifies, 0);
    await training.setEnrollment(db, { ...identity, active: true });
    job.version = (await read()).version;
    await assert.rejects(run({ ...job, digest: 'f'.repeat(64) }), /no longer verifiable/);
    assert.equal(await qualifications.state(db, job.pilotId, 'mr', 'rw'), undefined);
    assert.equal((await read()).active, 1);
    const results = await Promise.all([run(), run()]);
    assert.equal(results[0].id, results[1].id);
    assert.deepEqual(results.map(result => result.created).sort(), [false, true]);
    assert.equal((await run()).created, false);
    assert.equal(verifies, 2);
    const completed = await read();
    assert.equal(completed.active, 0);
    assert.equal(completed.completion_qualification_event_id, results[0].id);
    const [events] = await db.execute('SELECT interaction_id, reviewer_role FROM vuscg_training_qualification_events WHERE user_id=7451');
    assert.deepEqual(events, [{ interaction_id: job.requestId, reviewer_role: 'instructor_pilot' }]);
    const [delivery] = await db.execute('SELECT target FROM vuscg_training_qualification_sync WHERE event_id=?', [results[0].id]);
    assert.deepEqual(delivery.map(row => row.target).sort(), ['award', 'graduation', 'type_rating']);

    for (const [index, program] of ['dlq', 'hitron', 'blackjack', 'mq9', 'vip'].entries()) {
      if (program !== 'dlq') await training.setEnrollment(db, { ...identity, programId: program, active: true });
      Object.assign(job, { program, qualification: program, requestId: 'oc00000000000000002' + index });
      job.version = (await read()).version;
      await assert.rejects(run({ ...job, program: 'fw' }), /no longer verifiable/);
      assert.equal(await qualifications.state(db, job.pilotId, program, ''), undefined);
      assert.equal((await read()).active, 1);
      const pair = await Promise.all([run(), run()]);
      assert.equal(pair[0].id, pair[1].id);
      assert.deepEqual(pair.map(result => result.created).sort(), [false, true]);
      const eventId = pair[0].id;
      const enrollment = await read();
      assert.equal(enrollment.active, 0);
      assert.equal(enrollment.completion_qualification_event_id, eventId);
      assert.equal((await qualifications.state(db, job.pilotId, program, '')).last_event_id, eventId);
      assert.equal(await qualifications.state(db, job.pilotId, program, program), undefined);
      const [events] = await db.execute('SELECT qualification_id, program_id, graduate_discord_id FROM vuscg_training_qualification_events WHERE interaction_id=?', [job.requestId]);
      assert.deepEqual(events, [{ qualification_id: program, program_id: '', graduate_discord_id: null }]);
      const [targets] = await db.execute('SELECT target FROM vuscg_training_qualification_sync WHERE event_id=?', [eventId]);
      const expected = program === 'vip' ? [] : ['blackjack', 'mq9'].includes(program) ? ['award', 'type_rating'] : ['award'];
      assert.deepEqual(targets.map(row => row.target).sort(), expected);
    }
    // Reusing a valid specialty receipt for a different specialty is never an acknowledgement.
    Object.assign(job, { program: 'dlq', qualification: 'dlq' });
    await assert.rejects(run(), /different qualification change/);
    assert.equal((await qualifications.state(db, job.pilotId, 'mr', 'rw')).last_event_id, results[0].id);
  });

});
