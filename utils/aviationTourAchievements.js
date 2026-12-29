const { catalog, legacyCgas: legacyConfig, cgasGrandTour, grandBaseTour } = require('../config/aviationTours');
const { loadTour, completionFromVisits } = require('./cgas');
const { scanPilotVisits, withTourLock, deliverAnnouncements, awardRoles,
  awardPhpVmsAwards, findPhpVmsAwardPivot } = require('./cgasTourChecker');
const { dispatchHistory, reserveRetrospective } = require('./aviationTourHistory');

const legacy = loadTour(legacyConfig);
const tours = [loadTour(cgasGrandTour), loadTour(grandBaseTour)];
const [cgas, base] = tours;
const CGAS_AWARD_ID = 16;
const BASE_AWARD_ID = 22;
const missionNotices = /^(?:\p{Extended_Pictographic}\uFE0F?[│┃|・-]?)?mission-notices$/u;
const sqlDate = value => new Date(value).toISOString().slice(0, 19).replace('T', ' ');
const slots = values => values.map(() => '?').join(',');

async function readNewReceipts(db, tour, userIds) {
  try {
    const [receipts] = await db.query(`
      SELECT user_id, completed_at FROM bot_aviation_tour_completions
      WHERE tour_id=? AND user_id IN (${slots(userIds)})`, [tour.id, ...userIds]);
    return receipts;
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE' && error.code !== 'ER_TABLEACCESS_DENIED_ERROR') throw error;
    return [];
  }
}

async function readTourAchievements(db, tour, userIds) {
  if (!userIds.length) return [];
  const receipts = await readNewReceipts(db, tour, userIds);
  if (tour.id !== cgas.id) return receipts;
  // A rollout may be paused before the proposal is applied. The old receipt is
  // still a CGAS achievement and keeps its original date in personal and staff views.
  const recorded = new Set(receipts.map(row => String(row.user_id)));
  const absent = userIds.filter(id => !recorded.has(String(id)));
  if (!absent.length) return receipts;
  try {
    const [historical] = await db.query(`
      SELECT user_id, MIN(completed_at) AS completed_at FROM bot_cgas_completions
      WHERE user_id IN (${slots(absent)}) GROUP BY user_id`, absent);
    return [...receipts, ...historical];
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
    return receipts;
  }
}

async function verifyLegacyLedger(db) {
  const [[version]] = await db.query(`
    SELECT requirement_hash FROM bot_cgas_tour_versions WHERE version=?`, [legacy.version]);
  if (version && version.requirement_hash !== legacy.requirementHash) {
    throw new Error('The installed CGAS 2026.1 roster differs from the retained legacy definition. Review it before transition.');
  }
  const [[{ orphans }]] = await db.query(`
    SELECT COUNT(*) AS orphans FROM bot_cgas_completions c
    LEFT JOIN bot_cgas_tour_versions v ON v.version=c.tour_version
    WHERE v.version IS NULL`);
  if (Number(orphans)) throw new Error('Legacy CGAS completions are missing their version receipt. Review before transition.');
}

async function readVersion(db, tour) {
  if (!tour.valid) throw new Error(`Invalid ${tour.name} definition: ${tour.errors.join('; ')}`);
  const [[version]] = await db.query(`
    SELECT tour_id, requirement_hash, baseline_completed_at
    FROM bot_aviation_tour_versions WHERE version=?`, [tour.version]);
  if (version && (version.tour_id !== tour.id || version.requirement_hash !== tour.requirementHash)) {
    throw new Error(`${tour.name} requirements changed without a new version. Review the recorded definition.`);
  }
  return version;
}

async function saveCompletion(db, tour, pilot, completion, options = {}) {
  const { historical = false } = options;
  const channel = historical ? null : options.channelId || null;
  const role = historical ? null : options.roleId || null;
  const award = historical ? null : options.awardId || null;
  const [result] = await db.query(`
    INSERT INTO bot_aviation_tour_completions
      (tour_id, tour_version, user_id, completed_at, final_station_id, final_station_name, final_pirep_id,
       baselined, announcement_target_id, announcement_status, role_id, role_status, award_id, award_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE id=id`, [tour.id, tour.version, pilot.id, sqlDate(completion.completedAt),
    completion.finalStation.id, completion.finalStation.name, completion.finalPirepId, historical ? 1 : 0,
    channel, channel ? 'pending' : 'none', role, role ? 'pending' : 'disabled', award, award ? 'pending' : 'disabled']);
  return result.affectedRows === 1 && result.insertId !== 0;
}

async function carryLegacyCgasReceipts(db) {
  // Choose the earliest original achievement deterministically. Existing rows,
  // all original announcements, award/role outcomes and dates stay in legacy.
  await db.query(`
    INSERT INTO bot_aviation_tour_completions
      (tour_id, tour_version, user_id, completed_at, final_station_id, final_station_name, final_pirep_id,
       baselined, legacy_completion_id)
    SELECT ?, c.tour_version, c.user_id, c.completed_at, c.final_station_id, c.final_station_name, c.final_pirep_id, 1, c.id
    FROM bot_cgas_completions c
    LEFT JOIN bot_cgas_completions earlier ON earlier.user_id=c.user_id
      AND (earlier.completed_at < c.completed_at OR (earlier.completed_at=c.completed_at AND earlier.id < c.id))
    WHERE earlier.id IS NULL ORDER BY c.id
    ON DUPLICATE KEY UPDATE id=bot_aviation_tour_completions.id`, [cgas.id]);
}

// The migration principal freezes both rosters and silent receipts together.
// Recognition starts automatically on the first enabled dual-worker tick.
async function initializeAviationTours(pool) {
  return withTourLock(pool, async db => {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await db.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');
    try {
      await verifyLegacyLedger(db);
      const missing = [];
      for (const tour of tours) if (!await readVersion(db, tour)) missing.push(tour);
      if (missing.length) {
        const [[{ cutoff }]] = await db.query('SELECT UTC_TIMESTAMP() AS cutoff');
        for (const tour of missing) {
          await db.query(`
            INSERT INTO bot_aviation_tour_versions (tour_id, version, requirement_hash, roster_json, baseline_completed_at)
            VALUES (?, ?, ?, ?, ?)`, [tour.id, tour.version, tour.requirementHash, JSON.stringify(tour.requirements), sqlDate(cutoff)]);
        }
        if (missing.includes(cgas)) await carryLegacyCgasReceipts(db);
        await scanPilotVisits(db, catalog, async (pilot, visits) => {
          for (const tour of missing) {
            const outcome = completionFromVisits(tour, visits);
            if (outcome.complete) await saveCompletion(db, tour, pilot, outcome, { historical: true });
          }
        }, { includeInactive: true });
      }
      await db.commit();
      return { initialized: missing.length };
    } catch (error) {
      await db.rollback();
      throw error;
    }
  });
}

function awardNumber(value) {
  if (value === null || value === '' || value === undefined) return null;
  const awardId = Number(value);
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(awardId) || awardId < 1) {
    throw new Error('Tour award mappings must use positive numeric phpVMS award IDs.');
  }
  return awardId;
}

function normalizeSettings(settings = {}) {
  const config = [settings.cgas || {}, settings.base || {}].map(tour => ({
    ...tour, guildId: settings.guildId, awardId: awardNumber(tour.awardId),
    channelName: missionNotices, reserveRetrospective,
  }));
  if ((config[0].awardId && config[0].awardId !== CGAS_AWARD_ID)
      || (config[1].awardId && config[1].awardId !== BASE_AWARD_ID)) {
    throw new Error('Use award 16 for the CGAS Grand Tour and 22 for the Grand Base Tour.');
  }
  if (config[0].roleId && config[0].roleId === config[1].roleId) {
    throw new Error('The two tours cannot share a completion role.');
  }
  if (config.some(tour => (tour.channelId || tour.roleId) && !tour.guildId)) {
    throw new Error('Configure the Discord guild before enabling a tour destination or role.');
  }
  return config;
}

// Run under a read-only repeatable snapshot. This is an aggregate planning view
// and never returns Discord IDs, pilot names, or raw PIREP records.
async function previewAviationTourTransition(pool, { baseAwardId } = {}) {
  const [, baseSettings] = normalizeSettings({ base: { awardId: baseAwardId } });
  const db = pool.getConnection ? await pool.getConnection() : pool;
  try {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await db.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    try {
      await verifyLegacyLedger(db);
      const [legacyByVersion] = await db.query(`
        SELECT tour_version, COUNT(*) AS completions, SUM(announcement_status='sent') AS announced,
          SUM(announcement_status IN ('pending','sending','uncertain')) AS unfinished_announcements,
          SUM(award_status='awarded') AS awarded, SUM(role_status='awarded') AS roles_awarded
        FROM bot_cgas_completions GROUP BY tour_version ORDER BY tour_version`);
      const [[{ legacyPilots }]] = await db.query('SELECT COUNT(DISTINCT user_id) AS legacyPilots FROM bot_cgas_completions');
      const qualifying = { cgasOnly: 0, both: 0, cgasWithLegacyReceipt: 0, baseWithLegacyReceipt: 0,
        cgasWithNewReceipt: 0, baseWithNewReceipt: 0 };
      const ids = [CGAS_AWARD_ID, baseSettings.awardId].filter(Boolean);
      const pivot = await findPhpVmsAwardPivot(db);
      const [nativeAwards] = pivot ? await db.query(`
        SELECT award_id, COUNT(DISTINCT user_id) AS pilots FROM ${pivot}
        WHERE award_id IN (${slots(ids)}) GROUP BY award_id ORDER BY award_id`, ids) : [[]];
      await scanPilotVisits(db, catalog, async (pilot, visits) => {
        if (!completionFromVisits(cgas, visits).complete) return;
        const baseComplete = completionFromVisits(base, visits).complete;
        if (baseComplete) qualifying.both++;
        else qualifying.cgasOnly++;
        const [[receipt]] = await db.query('SELECT 1 FROM bot_cgas_completions WHERE user_id=? LIMIT 1', [pilot.id]);
        if (receipt) {
          qualifying.cgasWithLegacyReceipt++;
          if (baseComplete) qualifying.baseWithLegacyReceipt++;
        }
        if ((await readNewReceipts(db, cgas, [pilot.id])).length) qualifying.cgasWithNewReceipt++;
        if (baseComplete && (await readNewReceipts(db, base, [pilot.id])).length) qualifying.baseWithNewReceipt++;
      }, { includeInactive: true });
      await db.commit();
      return { qualifying, legacyPilots: Number(legacyPilots), legacyByVersion, nativeAwards, nativeAwardInventoryAvailable: Boolean(pivot) };
    } catch (error) {
      await db.rollback();
      throw error;
    }
  } finally {
    if (db !== pool) db.release();
  }
}

async function hasBaseline(db) {
  const [tables] = await db.query('SHOW TABLES LIKE ?', ['bot_aviation_tour_versions']);
  if (!tables.some(row => Object.values(row).includes('bot_aviation_tour_versions'))) return false;
  const [versions] = await db.query('SELECT 1 FROM bot_aviation_tour_versions LIMIT 1');
  return versions.length > 0;
}

async function existingNativeAward(db, pivot, userId, awardId) {
  if (!awardId) return false;
  const [matches] = await db.query(`SELECT 1 FROM ${pivot} WHERE user_id=? AND award_id=? LIMIT 1`, [userId, awardId]);
  return matches.length > 0;
}

function historyContext(settings) {
  return { legacy, tours, delivery: normalizeSettings(settings), verifyLegacyLedger, readVersion };
}

async function runAviationTours({ db: pool, client, settings }) {
  const context = historyContext(settings);
  const { delivery } = context;
  if (delivery.some(item => !item.awardId || !item.channelId) || delivery[0].channelId !== delivery[1].channelId) {
    throw new Error('Configure both native awards and the same mission-notices channel for both tours.');
  }
  return withTourLock(pool, async db => {
    await verifyLegacyLedger(db);
    const versions = [];
    for (const tour of tours) {
      const version = await readVersion(db, tour);
      if (!version) throw new Error(`${tour.name} needs a reviewed baseline before the worker can start.`);
      versions.push(version);
    }
    const pivot = await findPhpVmsAwardPivot(db);
    if (!pivot) throw new Error('Verify the phpVMS award table before starting dual-tour delivery.');
    for (const [index, { awardId }] of delivery.entries()) {
      const [[award]] = await db.query('SELECT id, name FROM awards WHERE id=? LIMIT 1', [awardId]);
      if (award?.name?.toUpperCase() !== tours[index].name.toUpperCase()) {
        throw new Error(`Configured phpVMS award ${awardId} must match ${tours[index].name}.`);
      }
    }
    const added = { [cgas.id]: 0, [base.id]: 0 };
    await scanPilotVisits(db, catalog, async (pilot, visits) => {
      for (const [index, tour] of tours.entries()) {
        const outcome = completionFromVisits(tour, visits);
        if (!outcome.complete) continue;
        const [[recorded]] = await db.query('SELECT 1 FROM bot_aviation_tour_completions WHERE tour_id=? AND user_id=? LIMIT 1',
          [tour.id, pilot.id]);
        if (recorded) continue;
        // A late report about a pre-transition arrival belongs to history even
        // if it was only accepted after the cutoff.
        const historical = outcome.completedAt <= new Date(versions[index].baseline_completed_at)
          || await existingNativeAward(db, pivot, pilot.id, tour === cgas ? CGAS_AWARD_ID : delivery[index].awardId);
        if (!historical && Number(pilot.state) !== 1) continue;
        if (await saveCompletion(db, tour, pilot, outcome, { ...delivery[index], historical })) added[tour.id]++;
      }
    }, { includeInactive: true });

    // Finish only explicitly queued old jobs. A dual-tour scan never creates an
    // additional achievement under the legacy rules.
    await deliverAnnouncements(db, client, delivery[0], legacy.stations.length);
    await awardRoles(db, client, delivery[0]);
    await awardPhpVmsAwards(db, delivery[0]);
    for (const [index, tour] of tours.entries()) {
      await deliverAnnouncements(db, client, delivery[index], tour.stations.length, tour);
      await awardRoles(db, client, delivery[index], tour);
      await awardPhpVmsAwards(db, delivery[index], tour);
    }
    const history = await dispatchHistory(db, client, context);
    return { added, history };
  });
}

module.exports = { historyContext, initializeAviationTours, previewAviationTourTransition, readTourAchievements, runAviationTours, hasBaseline };
