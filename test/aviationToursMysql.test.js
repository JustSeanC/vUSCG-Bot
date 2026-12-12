const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { createStrictPool } = require('../utils/databasePool');
const { loadTour } = require('../utils/cgas');
const { cgasGrandTour, grandBaseTour, legacyCgas } = require('../config/aviationTours');
const {
  historyContext, initializeAviationTours, previewAviationTourTransition, readTourAchievements, runAviationTours,
} = require('../utils/aviationTourAchievements');

const { previewHistory, approveHistory } = require('../utils/aviationTourHistory');

const port = process.env.AVIATION_TOUR_TEST_MYSQL_PORT;
const version = process.env.AVIATION_TOUR_TEST_MYSQL_VERSION;
const cgas = loadTour(cgasGrandTour);
const base = loadTour(grandBaseTour);
const legacy = loadTour(legacyCgas);
const historicalDate = '2025-10-01 12:00:00';
const legacyDate = '2025-08-01 09:45:00';
const user = {
  legacy: 1001, historical: 1002, invalid: 1003, inactive: 1004,
  future: 1005, cgasOnly: 1006, delayed: 1007, uncertain: 1008, nativeAward: 1009,
};
const settings = {
  guildId: '190000000000000001',
  cgas: { channelId: '190000000000000011', roleId: '190000000000000012', awardId: 16 },
  base: { channelId: '190000000000000021', roleId: '190000000000000022', awardId: 22 },
};

function mockDiscord() {
  const announcements = [];
  const roles = [];
  let failNextAnnouncement = false;
  const client = {
    channels: {
      async fetch(channelId) {
        assert.ok([settings.cgas.channelId, settings.base.channelId].includes(channelId));
        return {
          id: channelId,
          guildId: settings.guildId,
          isTextBased: () => true,
          messages: { fetch: async () => [] },
          async send(payload) {
            announcements.push({ channelId, payload });
            if (failNextAnnouncement) {
              failNextAnnouncement = false;
              throw new Error('Fixture delivery acknowledgement lost');
            }
            return { channelId, id: String(190000000000000100n + BigInt(announcements.length)) };
          },
        };
      },
    },
    guilds: {
      async fetch(guildId) {
        assert.equal(guildId, settings.guildId);
        return {
          members: {
            async fetch(discordId) {
              return { roles: { add: async roleId => roles.push({ discordId, roleId }) } };
            },
          },
        };
      },
    },
  };
  return { client, announcements, roles, failNext() { failNextAnnouncement = true; } };
}

test(`Aviation tour transition on disposable MySQL ${version ?? ''}`.trim(),
  { skip: !port && 'Set AVIATION_TOUR_TEST_MYSQL_PORT and AVIATION_TOUR_TEST_MYSQL_VERSION for a disposable instance' }, async t => {
    assert.match(port, /^[0-9]+$/);
    assert.ok(['5.7.44', '8.4'].includes(version));
    // These fixed credentials and the empty-schema guard are shared with the local
    // training harness. Give this test and Training separate disposable instances.
    const db = createStrictPool({
      host: '127.0.0.1', port: Number(port), database: 'vuscg_training_test',
      user: 'training_test', password: 'training_test_local_only', timezone: 'Z',
      connectionLimit: 6, multipleStatements: true,
    });
    t.after(() => db.end());
    const [[{ detected }]] = await db.query('SELECT VERSION() AS detected');
    assert.match(detected, version === '5.7.44' ? /^5[.]7[.]44(?:-|$)/ : /^8[.]4[.]/);
    assert.doesNotMatch(detected, /MariaDB/);
    const [[{ tables }]] = await db.query('SELECT COUNT(*) AS tables FROM information_schema.tables WHERE table_schema = DATABASE()');
    assert.equal(Number(tables), 0, 'Start with a new empty disposable fixture database');
    t.diagnostic(`Verified fresh MySQL ${detected}`);

    const sql = file => readFile(path.join(__dirname, '..', 'migrations', file), 'utf8');
    await db.query(`
      CREATE TABLE users (
        id BIGINT UNSIGNED PRIMARY KEY, pilot_id INT NOT NULL UNIQUE, name VARCHAR(80), state INT NOT NULL
      ) ENGINE=InnoDB;
      CREATE TABLE pireps (
        id VARCHAR(64) PRIMARY KEY, user_id BIGINT UNSIGNED NOT NULL, state INT NOT NULL,
        dpt_airport_id VARCHAR(8), arr_airport_id VARCHAR(8), submitted_at DATETIME, deleted_at DATETIME
      ) ENGINE=InnoDB;
      CREATE TABLE discord_links (discord_id VARCHAR(32) PRIMARY KEY, pilot_id INT NOT NULL) ENGINE=InnoDB;
      CREATE TABLE awards (id INT PRIMARY KEY, name VARCHAR(100), active TINYINT NOT NULL DEFAULT 1) ENGINE=InnoDB;
      CREATE TABLE user_awards (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, award_id INT NOT NULL, user_id BIGINT UNSIGNED NOT NULL,
        created_at TIMESTAMP NULL, updated_at TIMESTAMP NULL, KEY ix_awards_user (user_id, award_id)
      ) ENGINE=InnoDB;
    `);
    for (const file of ['001_cgas_tour.sql', '002_cgas_historical_announcements.sql', '003_cgas_phpvms_awards.sql']) {
      await db.query(await sql(file));
    }
    await db.query('INSERT INTO users VALUES ?', [Object.values(user).map(id =>
      [id, 6500000 + id, `FixturePilot${id} PrivateSurname`, id === user.inactive ? 2 : 1])]);
    await db.query('INSERT INTO discord_links VALUES ?', [Object.values(user).map(id =>
      [String(190000000000000000n + BigInt(id)), 6500000 + id])]);
    await db.query('INSERT INTO awards (id, name) VALUES ?', [[[16, 'CGAS Grand Tour'], [22, 'Grand Base Tour']]]);
    await db.execute('INSERT INTO user_awards (award_id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?)',
      [settings.base.awardId, user.nativeAward, legacyDate, legacyDate]);
    await db.execute(`INSERT INTO bot_cgas_tour_versions (version, requirement_hash, roster_json, baseline_status,
      baseline_completed_at, historical_announcement_queued_at, historical_announcement_count)
      VALUES (?, ?, ?, 'complete', ?, ?, 1)`, [
      legacy.version, legacy.requirementHash, JSON.stringify(legacy.requirements), legacyDate, legacyDate,
    ]);
    await db.execute(`INSERT INTO bot_cgas_completions (id, user_id, tour_version, completed_at, final_station_id,
      final_station_name, final_pirep_id, announcement_status, announcement_token, announcement_channel_id,
      announcement_message_id, role_status, award_status) VALUES
      (228, ?, ?, ?, 'san-diego', 'CGAS San Diego', 'private-legacy-report', 'sent', ?,
       '190000000000090001', '190000000000099001', 'awarded', 'awarded')`, [
      user.legacy, legacy.version, legacyDate, 'b'.repeat(64),
    ]);
    const [legacyVersion] = await db.query('SELECT * FROM bot_cgas_tour_versions');
    const [legacyReceipt] = await db.query('SELECT * FROM bot_cgas_completions');
    const codeOf = station => station.airportCodes.find(code => code.length === 3) ?? station.airportCodes[0];
    const sharedLastStop = cgas.stations.find(station => station.id === 'astoria');
    const retiredLastStop = base.stations.find(station => station.id === 'san-diego');
    assert.ok(base.stations.some(station => station.id === sharedLastStop.id));
    assert.ok(!cgas.stations.some(station => station.id === retiredLastStop.id));
    const omitLast = stations => stations.filter(station => station.id !== sharedLastStop.id);
    const arrivals = (id, stations) => db.query('INSERT INTO pireps VALUES ?', [stations.map(station => [
      `private-fixture-${id}-${station.id}`, id, 2, 'NONE', codeOf(station), historicalDate, null,
    ])]);
    await arrivals(user.historical, base.stations);
    await arrivals(user.cgasOnly, cgas.stations);
    await arrivals(user.invalid, omitLast(cgas.stations));
    await arrivals(user.inactive, base.stations);
    await arrivals(user.future, omitLast(base.stations));
    await arrivals(user.uncertain, omitLast(cgas.stations));
    await arrivals(user.nativeAward, base.stations.filter(station => station.id !== retiredLastStop.id));
    const lastCode = codeOf(sharedLastStop);
    await db.query('INSERT INTO pireps VALUES ?', [[
      ['pending-last', user.invalid, 1, 'NONE', lastCode, historicalDate, null],
      ['rejected-last', user.invalid, 6, 'NONE', lastCode, historicalDate, null],
      ['deleted-last', user.invalid, 2, 'NONE', lastCode, historicalDate, historicalDate],
      ['departed-last', user.invalid, 2, lastCode, 'NONE', historicalDate, null],
      ['duplicate-visit', user.historical, 2, 'NONE',
        sharedLastStop.airportCodes.find(code => code !== lastCode), '2025-10-02 12:00:00', null],
    ]]);

    const mock = mockDiscord();
    const run = () => runAviationTours({ db, client: mock.client, settings });
    const completions = async () => (await db.query(`SELECT user_id, tour_id, tour_version, completed_at,
      legacy_completion_id, baselined, announcement_status, role_status, award_status
      FROM bot_aviation_tour_completions ORDER BY user_id, tour_id`))[0];
    const keysOf = rows => rows.map(row => [Number(row.user_id), row.tour_id]);
    const assertSilent = row => {
      assert.equal(Number(row.baselined), 1);
      assert.equal(row.announcement_status, 'none');
      assert.equal(row.role_status, 'disabled');
      assert.equal(row.award_status, 'disabled');
    };
    const assertLegacyUnchanged = async () => {
      assert.deepEqual((await db.query('SELECT * FROM bot_cgas_tour_versions'))[0], legacyVersion);
      assert.deepEqual((await db.query('SELECT * FROM bot_cgas_completions'))[0], legacyReceipt);
    };
    const addNewLastStop = (id, code = lastCode) => db.execute(`INSERT INTO pireps
      VALUES (?, ?, 2, 'NONE', ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 2 SECOND), NULL)`, [`last-stop-${id}`, id, code]);

    await t.test('legacy read fallback works before the additive tables; preview is aggregate and read-only', async () => {
      const old = await readTourAchievements(db, cgas, [user.legacy]);
      assert.equal(old.length, 1);
      assert.equal(Number(old[0].user_id), user.legacy);
      assert.equal(new Date(old[0].completed_at).toISOString(), '2025-08-01T09:45:00.000Z');
      assert.deepEqual(await readTourAchievements(db, base, [user.legacy]), []);
      const migration = await sql('proposals/fb057-aviation-tours.sql');
      await db.query(migration);
      await db.query(migration);
      const preview = await previewAviationTourTransition(db, { baseAwardId: settings.base.awardId });
      assert.ok(preview && typeof preview === 'object');
      assert.equal(preview.qualifying.cgasOnly, 2);
      assert.equal(preview.qualifying.both, 1);
      assert.doesNotMatch(JSON.stringify(preview), /FixturePilot|PrivateSurname|private-fixture|private-legacy-report|6501001/);
      assert.deepEqual(await completions(), []);
      assert.deepEqual((await db.query('SELECT * FROM bot_aviation_tour_versions'))[0], []);
      await assertLegacyUnchanged();
    });

    await t.test('failed initialization rolls back both histories, then initialization is silent and replay-safe', async () => {
      await db.query(`
        CREATE TABLE fixture_allowed_tours (id VARCHAR(64) PRIMARY KEY) ENGINE=InnoDB;
        INSERT INTO fixture_allowed_tours VALUES ('cgas-grand-tour');
        ALTER TABLE bot_aviation_tour_completions ADD CONSTRAINT fk_fixture_tour_rollback
          FOREIGN KEY (tour_id) REFERENCES fixture_allowed_tours (id);
      `);
      try {
        await assert.rejects(initializeAviationTours(db), { code: 'ER_NO_REFERENCED_ROW_2' });
        assert.deepEqual(await completions(), []);
        assert.deepEqual((await db.query('SELECT * FROM bot_aviation_tour_versions'))[0], []);
      } finally {
        await db.query(`
          ALTER TABLE bot_aviation_tour_completions DROP FOREIGN KEY fk_fixture_tour_rollback;
          DROP TABLE fixture_allowed_tours;
        `);
      }
      await Promise.all([initializeAviationTours(db), initializeAviationTours(db)]);
      const seeded = await completions();
      assert.deepEqual(keysOf(seeded), [
        [user.legacy, cgas.id], [user.historical, cgas.id], [user.historical, base.id], [user.cgasOnly, cgas.id],
        [user.nativeAward, cgas.id],
      ]);
      assert.equal(Number(seeded[0].legacy_completion_id), 228);
      assert.equal(new Date(seeded[0].completed_at).toISOString(), '2025-08-01T09:45:00.000Z');
      assert.equal(new Date(seeded[1].completed_at).toISOString(), '2025-10-01T12:00:00.000Z');
      seeded.forEach(assertSilent);
      assert.deepEqual(seeded.slice(1).map(row => row.tour_version), [cgas.version, base.version, cgas.version, cgas.version]);
      await initializeAviationTours(db);
      await run();
      assert.deepEqual(await completions(), seeded);
      assert.deepEqual(mock.announcements, []);
      assert.deepEqual(mock.roles, []);
      await assertLegacyUnchanged();
    });

    await t.test('concurrent scans deliver both new milestones independently and preserve an existing native award', async () => {
      await arrivals(user.delayed, base.stations);
      await addNewLastStop(user.future);
      await addNewLastStop(user.nativeAward, codeOf(retiredLastStop));
      await Promise.all([run(), run()]);
      await run();
      const rows = await completions();
      const newTours = rows.filter(row => Number(row.user_id) === user.future);
      assert.deepEqual(keysOf(newTours), [[user.future, cgas.id], [user.future, base.id]]);
      assert.deepEqual(newTours.map(row => [Number(row.baselined), row.announcement_status, row.role_status, row.award_status]),
        [[0, 'sent', 'awarded', 'awarded'], [0, 'sent', 'awarded', 'awarded']]);
      const delayed = rows.filter(row => Number(row.user_id) === user.delayed);
      assert.deepEqual(keysOf(delayed), [[user.delayed, cgas.id], [user.delayed, base.id]]);
      delayed.forEach(assertSilent);
      const preexisting = rows.filter(row => Number(row.user_id) === user.nativeAward);
      assert.deepEqual(keysOf(preexisting), [[user.nativeAward, cgas.id], [user.nativeAward, base.id]]);
      preexisting.forEach(assertSilent);
      const achievementsFor = async tour => (await readTourAchievements(db, tour, [user.legacy, user.future]))
        .map(row => Number(row.user_id)).sort();
      assert.deepEqual(await achievementsFor(cgas), [user.legacy, user.future]);
      assert.deepEqual(await achievementsFor(base), [user.future]);
      assert.deepEqual(mock.announcements.map(item => item.channelId).sort(), [settings.cgas.channelId, settings.base.channelId]);
      for (const { payload } of mock.announcements) assert.deepEqual(payload.allowedMentions.parse, []);
      assert.deepEqual(mock.roles.map(item => item.roleId).sort(), [settings.cgas.roleId, settings.base.roleId]);
      const [awards] = await db.query('SELECT award_id, user_id, created_at FROM user_awards ORDER BY award_id, user_id');
      assert.deepEqual(awards.map(row => [Number(row.user_id), row.award_id]),
        [[user.future, 16], [user.future, 22], [user.nativeAward, 22]]);
      assert.equal(new Date(awards[2].created_at).toISOString(), '2025-08-01T09:45:00.000Z');
      await assertLegacyUnchanged();
    });

    await t.test('ambiguous delivery is retained and is never retried automatically', async () => {
      mock.failNext();
      await addNewLastStop(user.uncertain);
      await run();
      await run();
      const outcome = (await completions()).filter(row => Number(row.user_id) === user.uncertain);
      assert.deepEqual(keysOf(outcome), [[user.uncertain, cgas.id]]);
      assert.equal(outcome[0].announcement_status, 'uncertain');
      assert.equal(mock.announcements.length, 3);
      await assertLegacyUnchanged();
    });

    await t.test('historical recognition requires a current bounded approval, then a separate worker release', async () => {
      const context = historyContext(settings);
      const preview = (tour, action = 'award') => previewHistory(db, context, { tourId: tour.id, action });
      const approve = page => approveHistory(db, context, page, {
        digest: page.digest, operator: 'Fixture', reason: 'Review isolated tour records',
      });
      const execute = page => runAviationTours({ db, client: mock.client, settings: { ...settings, historyBatch: page.digest } });
      const cgasPage = await preview(cgas);
      const old = cgasPage.results.find(row => row.pilot === String(user.legacy));
      assert.equal(old.announcement, 'confirmed');
      assert.equal(old.evidence, null);
      assert.equal(old.award, 'review: receipt without native award');
      assert.doesNotMatch(JSON.stringify(cgasPage), /FixturePilot|PrivateSurname|private-fixture|private-legacy-report|6501001/);
      const page = await preview(base);
      assert.deepEqual(page.jobs.map(job => job[1]).sort(), [user.historical, user.delayed].map(String));
      assert.equal(page.results.find(row => row.pilot === String(user.nativeAward)).award, 'present');
      assert.equal((await db.query('SELECT * FROM bot_aviation_tour_approvals'))[0].length, 0);
      await db.query('UPDATE awards SET name=? WHERE id=22', ['Incorrect award']);
      await assert.rejects(approve(page), /Selection changed/);
      assert.equal((await preview(base)).digest, null);
      await db.query('UPDATE awards SET name=? WHERE id=22', [base.name]);
      assert.equal((await approve(page)).queued, 2);
      assert.equal((await approve(page)).replay, true);
      const countFor = async id => (await db.query('SELECT user_id FROM user_awards WHERE award_id=?', [id]))[0].length;
      await run();
      assert.equal(await countFor(22), 2);
      // Changing a report after approval must put the original affected row on hold.
      await db.query('UPDATE pireps SET state=1 WHERE user_id=?', [user.delayed]);
      await execute(page);
      assert.equal(await countFor(22), 3);
      await db.query('UPDATE pireps SET state=2 WHERE user_id=?', [user.delayed]);
      await execute(page);
      await execute(page);
      assert.equal(await countFor(22), 4);
      assert.equal((await preview(base)).digest, null);
      assert.equal((await approve(page)).replay, true);
      assert.equal((await approve(cgasPage)).queued, 4);
      await execute(cgasPage);
      assert.equal(await countFor(16), 6);
      assert.equal(mock.announcements.length, 3);
      const notices = await preview(base, 'announcement');
      assert.equal((await approve(notices)).queued, 3);
      await run();
      assert.equal(mock.announcements.length, 3);
      mock.failNext();
      await execute(notices);
      await execute(notices);
      assert.equal(mock.announcements.length, 6);
      const history = await preview(base, 'announcement');
      assert.equal(history.digest, null);
      assert.deepEqual(history.results.map(row => row.announcement).sort(), ['confirmed', 'confirmed', 'uncertain']);
      for (const { payload } of mock.announcements.slice(3)) {
        const embed = payload.embeds[0].toJSON();
        assert.match(embed.description, /Retrospective recognition/);
        assert.doesNotMatch(embed.description, /PrivateSurname/);
        assert.deepEqual(payload.allowedMentions.parse, []);
      }
      assert.equal(mock.roles.length, 3);
      await assertLegacyUnchanged();
    });
  });
