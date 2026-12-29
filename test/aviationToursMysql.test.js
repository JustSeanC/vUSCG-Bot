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

const { previewHistory } = require('../utils/aviationTourHistory');
const { deliverAnnouncements } = require('../utils/cgasTourChecker');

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
const priorCgas = [2011, 2012, 2013, 2014];
const settings = {
  guildId: '190000000000000001',
  cgas: { channelId: '190000000000000011', roleId: '190000000000000012', awardId: 16 },
  base: { channelId: '190000000000000011', roleId: '190000000000000022', awardId: 22 },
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
          name: 'mission-notices',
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
    await db.query('INSERT INTO users VALUES ?', [[...Object.values(user), ...priorCgas].map(id =>
      [id, 6500000 + id, `FixturePilot${id} PrivateSurname`, id === user.inactive ? 2 : 1])]);
    await db.query('INSERT INTO discord_links VALUES ?', [Object.values(user).map(id =>
      [String(190000000000000000n + BigInt(id)), 6500000 + id])]);
    await db.query('INSERT INTO awards (id, name) VALUES ?', [[[16, 'CGAS GRAND TOUR'], [22, 'Grand Base Tour']]]);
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
    for (const [index, id] of priorCgas.entries()) {
      await db.execute(`INSERT INTO bot_cgas_completions (user_id, tour_version, completed_at, final_station_id,
        final_station_name, final_pirep_id, announcement_status, announcement_token, announcement_channel_id,
        announcement_message_id, role_status, award_status) VALUES
        (?, ?, '2025-10-02 12:00:00', 'san-diego', 'CGAS San Diego', ?, 'sent', ?, ?, ?, 'awarded', 'awarded')`, [
        id, legacy.version, `private-fixture-${id}-san-diego`, String(index + 1).repeat(64),
        settings.cgas.channelId, String(190000000000099002n + BigInt(index)),
      ]);
      await db.execute('INSERT INTO user_awards (award_id, user_id, created_at, updated_at) VALUES (16, ?, ?, ?)',
        [id, historicalDate, historicalDate]);
    }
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
    for (const id of priorCgas) await arrivals(id, base.stations);
    await db.query("UPDATE pireps SET submitted_at='2025-10-02 12:00:00' WHERE user_id IN (?) AND arr_airport_id=?",
      [priorCgas, codeOf(retiredLastStop)]);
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
      assert.equal(preview.qualifying.both, 6);
      assert.equal(preview.qualifying.cgasWithLegacyReceipt, 4);
      assert.equal(preview.qualifying.baseWithLegacyReceipt, 4);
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
        [user.legacy, cgas.id], [user.historical, cgas.id], [user.historical, base.id],
        [user.inactive, cgas.id], [user.inactive, base.id], [user.cgasOnly, cgas.id],
        [user.nativeAward, cgas.id],
        ...priorCgas.flatMap(id => [[id, cgas.id], [id, base.id]]),
      ]);
      assert.equal(Number(seeded[0].legacy_completion_id), 228);
      assert.equal(new Date(seeded[0].completed_at).toISOString(), '2025-08-01T09:45:00.000Z');
      assert.equal(new Date(seeded[1].completed_at).toISOString(), '2025-10-01T12:00:00.000Z');
      seeded.forEach(assertSilent);
      assert.deepEqual(seeded.slice(1).map(row => row.tour_version),
        [cgas.version, base.version, cgas.version, base.version, cgas.version, cgas.version,
          ...priorCgas.flatMap(() => [legacy.version, base.version])]);
      await initializeAviationTours(db);
      assert.deepEqual(await completions(), seeded);
      assert.deepEqual(mock.announcements, []);
      assert.deepEqual(mock.roles, []);
      await assertLegacyUnchanged();
    });

    const preview = (tour, action = 'award') => previewHistory(db, historyContext(settings), { tourId: tour.id, action });
    const countFor = async id => (await db.query('SELECT user_id FROM user_awards WHERE award_id=?', [id]))[0].length;
    // Only the disposable fixture administrator advances the pacing clock.
    const advance = async () => db.query(`UPDATE bot_aviation_tour_approvals
      SET approved_at=DATE_SUB(approved_at, INTERVAL 6 MINUTE) WHERE operator_name='FB-057 retrospective'`);

    await t.test('read-only inventory retains prior receipts and wrong award or channel mappings stop before effects', async () => {
      const page = await preview(cgas);
      const old = page.results.find(row => row.pilot === String(user.legacy));
      assert.equal(old.announcement, 'confirmed');
      assert.equal(old.evidence, null);
      assert.equal(old.award, 'review: receipt without native award');
      assert.equal(page.jobs.length, 4);
      assert.doesNotMatch(JSON.stringify(page), /FixturePilot|PrivateSurname|private-fixture|private-legacy-report|6501001/);
      await db.query('UPDATE awards SET name=? WHERE id=22', ['Incorrect award']);
      await assert.rejects(run(), /must match/);
      assert.deepEqual((await preview(base)).jobs, []);
      await db.query('UPDATE awards SET name=? WHERE id=22', [base.name]);
      await assert.rejects(runAviationTours({ db, client: mock.client, settings: {
        ...settings, base: { ...settings.base, channelId: 'another-channel' },
      } }), /same mission-notices/);
      assert.equal((await db.query('SELECT * FROM bot_aviation_tour_approvals'))[0].length, 0);
      assert.equal(await countFor(16), 4);
      assert.equal(mock.announcements.length, 0);
    });

    await t.test('automatic history preserves inactive completions, recovers after interruption and limits both tours together', async () => {
      await Promise.all([run(), run()]);
      await run();
      assert.equal(await countFor(16), 8);
      assert.equal(await countFor(22), 7);
      assert.equal(mock.announcements.length, 1);
      const inactive = rows => rows.find(row => Number(row.user_id) === user.inactive && row.tour_id === cgas.id);
      assert.equal(inactive(await completions()).announcement_status, 'pending');
      await db.query('UPDATE pireps SET state=1 WHERE user_id=?', [user.inactive]);
      await advance();
      await run();
      assert.equal(inactive(await completions()).announcement_status, 'pending');
      assert.equal(mock.announcements.length, 2, 'a held receipt must not block other pilots');
      await db.query('UPDATE pireps SET state=2 WHERE user_id=?', [user.inactive]);
      await advance();
      await run();
      assert.equal(inactive(await completions()).announcement_status, 'sent');
      await advance();
      await run();
      mock.failNext();
      await advance();
      await run();
      await advance();
      await run();
      await advance();
      await run();
      for (let i = 0; i < 4; i++) {
        await advance();
        await run();
      }
      const history = await preview(base, 'announcement');
      assert.deepEqual(history.results.map(row => row.announcement).sort(), [...Array(5).fill('confirmed'), 'uncertain']);
      assert.equal(mock.announcements.length, 10);
      for (const { payload } of mock.announcements) {
        const embed = payload.embeds[0].toJSON();
        assert.match(embed.description, /Retrospective recognition/);
        assert.doesNotMatch(embed.description, /PrivateSurname/);
        const earned = priorCgas.some(id => embed.description.includes(`(C${6500000 + id})`))
          ? '2025-10-02T12:00:00Z' : '2025-10-01T12:00:00Z';
        assert.equal(embed.fields[2].value, '<t:' + Date.parse(earned) / 1000 + ':d>');
        assert.deepEqual(payload.allowedMentions, { parse: [], users: [] });
      }
      assert.equal(mock.roles.length, 0);
      const [audit] = await db.query(`SELECT operator_name, COUNT(*) AS n FROM bot_aviation_tour_approvals
        GROUP BY operator_name ORDER BY operator_name`);
      assert.deepEqual(audit.map(row => [row.operator_name, Number(row.n)]),
        [['FB-057 automatic', 20], ['FB-057 retrospective', 10]]);
      await assertLegacyUnchanged();
    });

    await t.test('four prior CGAS completers earn only Base while the fifth earns only current CGAS', async () => {
      for (const id of [...priorCgas, user.cgasOnly]) {
        const [awards] = await db.execute('SELECT award_id FROM user_awards WHERE user_id=? ORDER BY award_id', [id]);
        assert.deepEqual(awards.map(row => row.award_id), id === user.cgasOnly ? [16] : [16, 22]);
        const titles = mock.announcements.map(item => item.payload.embeds[0].toJSON())
          .filter(embed => embed.description.includes(`(C${6500000 + id})`)).map(embed => embed.title);
        assert.deepEqual(titles, [id === user.cgasOnly ? '🏆 CGAS Grand Tour Complete!' : '🏆 Grand Base Tour Complete!']);
      }
      await assertLegacyUnchanged();
    });

    await t.test('ongoing scans deliver both milestones and recognize late history without replacing native awards', async () => {
      await arrivals(user.delayed, base.stations);
      await addNewLastStop(user.future);
      await addNewLastStop(user.nativeAward, codeOf(retiredLastStop));
      await Promise.all([run(), run()]);
      await advance();
      await run();
      await advance();
      await run();
      await run();
      const rows = await completions();
      const newTours = rows.filter(row => Number(row.user_id) === user.future);
      assert.deepEqual(keysOf(newTours), [[user.future, cgas.id], [user.future, base.id]]);
      assert.deepEqual(newTours.map(row => [Number(row.baselined), row.announcement_status, row.role_status, row.award_status]),
        [[0, 'sent', 'awarded', 'awarded'], [0, 'sent', 'awarded', 'awarded']]);
      const delayed = rows.filter(row => Number(row.user_id) === user.delayed);
      assert.deepEqual(keysOf(delayed), [[user.delayed, cgas.id], [user.delayed, base.id]]);
      assert.ok(delayed.every(row => Number(row.baselined) === 1 && row.announcement_status === 'sent'
        && row.award_status === 'awarded' && row.role_status === 'disabled'));
      const native = rows.find(row => Number(row.user_id) === user.nativeAward && row.tour_id === base.id);
      assert.equal(native.announcement_status, 'sent');
      assert.equal(native.award_status, 'disabled');
      const [original] = await db.query('SELECT created_at FROM user_awards WHERE award_id=22 AND user_id=?', [user.nativeAward]);
      assert.equal(original.length, 1);
      assert.equal(new Date(original[0].created_at).toISOString(), '2025-08-01T09:45:00.000Z');
      const achievementsFor = async tour => (await readTourAchievements(db, tour, [user.legacy, user.future]))
        .map(row => Number(row.user_id)).sort();
      assert.deepEqual(await achievementsFor(cgas), [user.legacy, user.future]);
      assert.deepEqual(await achievementsFor(base), [user.future]);
      assert.equal(await countFor(16), 10);
      assert.equal(await countFor(22), 9);
      assert.equal(mock.announcements.length, 15);
      assert.deepEqual(mock.roles.map(item => item.roleId).sort(), [settings.cgas.roleId, settings.base.roleId]);
      await assertLegacyUnchanged();
    });

    await t.test('ambiguous ongoing delivery is retained and never retried automatically', async () => {
      mock.failNext();
      await addNewLastStop(user.uncertain);
      await run();
      await run();
      const outcome = (await completions()).filter(row => Number(row.user_id) === user.uncertain);
      assert.deepEqual(keysOf(outcome), [[user.uncertain, cgas.id]]);
      assert.equal(outcome[0].announcement_status, 'uncertain');
      assert.equal(mock.announcements.length, 16);
      await assertLegacyUnchanged();
    });

    await t.test('more than ten late historical awards drain automatically across ticks and replay once', async () => {
      for (let id = 3000; id < 3011; id++) {
        await db.execute("INSERT INTO users VALUES (?, ?, 'Fixture Pilot', 1)", [id, 6500000 + id]);
        await arrivals(id, cgas.stations);
      }
      const before = await countFor(16);
      await run();
      assert.equal(await countFor(16), before + 10);
      await run();
      await run();
      assert.equal(await countFor(16), before + 11);
      await assertLegacyUnchanged();
    });

    await t.test('conflicting legacy notices stay pending without blocking other pilots or Base', async () => {
      const connection = await db.getConnection();
      const discord = mockDiscord();
      try {
        await connection.beginTransaction();
        const add = (pilot, version, status, message = null, channel = null) => connection.execute(`
          INSERT INTO bot_cgas_completions (user_id, tour_version, completed_at, final_station_id, final_station_name,
            announcement_status, announcement_token, announcement_message_id, announcement_channel_id)
          VALUES (?, ?, ?, 'astoria', 'Astoria', ?, ?, ?, ?)`,
        [pilot, version, historicalDate, status, pilot + '-' + version, message, channel]);
        await add(user.legacy, 'another', 'pending'); // Already sent in the original version.
        await add(user.invalid, 'a', 'pending', 'original-message');
        await add(user.inactive, 'a', 'pending', null, 'original-channel');
        for (const [pilot, status] of [[user.future, 'uncertain'], [user.historical, 'sending'], [user.cgasOnly, 'pending']]) {
          await add(pilot, 'a', 'pending');
          await add(pilot, 'b', status);
        }
        await add(user.uncertain, 'a', 'pending');
        await add(user.uncertain, 'b', 'none', 'saved-receipt');
        await add(user.nativeAward, 'a', 'pending');
        await add(user.delayed, 'a', 'pending');
        await add(user.delayed, 'b', 'none');

        // A conflicting receipt can appear after selection while the recipient is being resolved.
        let injected = false;
        const worker = { async query(sql, params) {
          if (!injected && sql.startsWith('SELECT pilot_id') && Number(params[0]) === user.nativeAward) {
            injected = true;
            await add(user.nativeAward, 'b', 'sent', 'late-receipt');
          }
          return connection.query(sql, params);
        } };
        for (let i = 0; i < 2; i++) await deliverAnnouncements(worker, discord.client, settings.cgas, legacy.stations.length);
        assert.ok(injected);
        assert.equal(discord.announcements.length, 1);
        assert.ok(discord.announcements[0].payload.embeds[0].toJSON().description.includes(`(C${6500000 + user.delayed})`));
        const [held] = await connection.query(`SELECT announcement_attempts, announcement_message_id, announcement_channel_id
          FROM bot_cgas_completions WHERE announcement_status='pending' ORDER BY id`);
        assert.equal(held.length, 9);
        assert.ok(held.every(row => Number(row.announcement_attempts) === 0));
        assert.equal(held[1].announcement_message_id, 'original-message');
        assert.equal(held[2].announcement_channel_id, 'original-channel');

        await connection.execute(`INSERT INTO bot_aviation_tour_completions (user_id, tour_id, tour_version,
          completed_at, final_station_id, final_station_name, announcement_status, announcement_target_id)
          VALUES (?, ?, ?, ?, 'astoria', 'Astoria', 'pending', ?)`,
        [user.invalid, base.id, base.version, historicalDate, settings.base.channelId]);
        const destination = { guildId: settings.guildId, ...settings.base };
        for (let i = 0; i < 2; i++) await deliverAnnouncements(connection, discord.client, destination, base.stations.length, base);
        assert.equal(discord.announcements.length, 2);
        assert.equal(discord.announcements[1].payload.embeds[0].toJSON().title, '🏆 Grand Base Tour Complete!');
      } finally {
        await connection.rollback();
        connection.release();
      }
      await assertLegacyUnchanged();
    });
  });
