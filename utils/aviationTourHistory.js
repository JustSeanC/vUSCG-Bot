const { createHash, randomUUID } = require('node:crypto');
const { completionFromVisits } = require('./cgas');
const { fetchPilotVisits, MAX_ATTEMPTS, findPhpVmsAwardPivot,
  awardPhpVmsAwards, deliverAnnouncements } = require('./cgasTourChecker');

const limit = 10;
const digestOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const placeholders = values => values.map(() => '?').join(',');

function projectionState(row, prior, present, configured, destination, evidence) {
  const all = [row, ...prior];
  const messages = all.map(item => item.announcement_status);
  const awards = all.map(item => item.award_status);
  let award = 'missing';
  if (present) award = 'present';
  else if (awards.includes('awarded')) award = 'review: receipt without native award';
  else if (prior.some(item => ['pending', 'failed'].includes(item.award_status))) award = 'legacy job';
  else if (row.award_status !== 'disabled') award = row.award_status;
  else if (!configured) award = 'review: verify award name, ID and pivot';
  else if (!evidence) award = 'review: arrival evidence';

  let announcement = 'missing';
  if (messages.includes('sent')) announcement = 'confirmed';
  else if (all.some(item => item.announcement_message_id)) announcement = 'review: conflicting message receipt';
  else if (prior.some(item => item.announcement_status !== 'none')) {
    announcement = 'legacy: ' + [...new Set(prior.map(item => item.announcement_status))].sort().join('/');
  } else if (row.announcement_status !== 'none') announcement = row.announcement_status;
  else if (!destination) announcement = 'review: verify guild and destination';
  else if (!evidence) announcement = 'review: arrival evidence';
  return { award, announcement };
}

// A prior CGAS receipt pins its own rule set and completion date. Recomputing
// the shorter tour must never overwrite it or silently transfer it to Base.
function inspectAchievement(row, prior, visits, tour, legacy) {
  const origin = row.legacy_completion_id && prior.find(r => String(r.id) === String(row.legacy_completion_id));
  const rule = origin ? legacy : tour;
  const matches = Boolean(origin) === Boolean(row.legacy_completion_id)
    && (!origin || (origin.tour_version === row.tour_version
      && String(origin.final_pirep_id) === String(row.final_pirep_id)
      && origin.final_station_id === row.final_station_id
      && +new Date(origin.completed_at) === +new Date(row.completed_at)));
  if (!matches || row.tour_version !== rule.version
    || !row.final_pirep_id || !row.pilot_id || !Number.isSafeInteger(Number(row.id))) return null;
  const earned = completionFromVisits(rule, visits);
  if (!earned.complete || +earned.completedAt !== +new Date(row.completed_at)
    || earned.finalStation.id !== row.final_station_id
    || earned.finalPirepId !== row.final_pirep_id) return null;
  return digestOf([rule.requirementHash, row.final_station_name, row.pilot_id,
    earned.results.map(s => [s.id, s.firstVisit, s.firstPirepId])]);
}

async function inspect(db, context, { tourId, action, after = 0 }, automatic = false) {
  const { legacy, tours, delivery } = context;
  const index = tours.findIndex(item => item.id === tourId);
  if (index < 0 || !['award', 'announcement'].includes(action)
      || !Number.isSafeInteger(after) || after < 0) throw new Error('Choose one tour, one delivery type and a valid cursor.');
  const tour = tours[index];
  const settings = delivery[index];
  await context.verifyLegacyLedger(db);
  if (!await context.readVersion(db, tour)) throw new Error('A dual-tour baseline is required.');
  const pivot = await findPhpVmsAwardPivot(db);
  const [[award]] = settings.awardId ? await db.query('SELECT name FROM awards WHERE id=?', [settings.awardId]) : [[]];
  const verified = Boolean(pivot && award?.name?.toUpperCase() === tour.name.toUpperCase());
  const destination = settings.guildId && settings.channelId ? [settings.guildId, settings.channelId] : null;
  const due = `c.${action}_attempts < ${MAX_ATTEMPTS}
    AND (c.${action}_next_attempt_at IS NULL OR c.${action}_next_attempt_at <= UTC_TIMESTAMP())`;
  const work = action === 'award'
    ? `c.award_status IN ('disabled','pending','failed') AND ${due}`
    : `c.announcement_status='sending' OR (c.announcement_status IN ('none','pending') AND ${due})`;
  const [rows] = await db.query(`SELECT c.*, u.pilot_id FROM bot_aviation_tour_completions c
    LEFT JOIN users u ON u.id=c.user_id WHERE c.tour_id=? AND c.baselined=1
    AND c.id>? ${automatic ? `AND (${work})` : ''} ORDER BY c.id LIMIT 10`, [tourId, after]);
  const results = [];
  if (rows.length) {
    const users = rows.map(r => r.user_id);
    const visits = await fetchPilotVisits(db, users, (index ? tour : legacy).stations.flatMap(s => s.airportCodes));
    const [old] = index === 0 ? await db.query(`SELECT id, user_id, completed_at, tour_version, final_station_id,
      final_pirep_id, announcement_status, announcement_message_id, award_status FROM bot_cgas_completions
      WHERE user_id IN (${placeholders(users)}) ORDER BY id`, users) : [[]];
    const [native] = verified ? await db.query(`SELECT user_id FROM ${pivot} WHERE award_id=?
      AND user_id IN (${placeholders(users)})`, [settings.awardId, ...users]) : [[]];
    for (const row of rows) {
      const samePilot = other => String(other.user_id) === String(row.user_id);
      const prior = old.filter(samePilot);
      const evidence = inspectAchievement(row, prior, visits.filter(samePilot), tour, legacy);
      const nativeCount = native.filter(samePilot).length;
      const status = projectionState(row, prior, nativeCount > 0, verified, destination, evidence);
      if (nativeCount > 1) status.award = 'review: duplicate native awards';
      results.push({
        id: Number(row.id), pilot: String(row.user_id), version: row.tour_version,
        completed: new Date(row.completed_at).toISOString(), evidence,
        recognition: prior.length || nativeCount || status.announcement === 'confirmed'
          ? 'previously recognized' : (evidence ? 'newly eligible' : 'review: historical evidence'),
        ...status, stored: row[action + '_status'], attempts: Number(row[action + '_attempts']),
        pinnedTarget: action === 'award' ? row.award_id : row.announcement_target_id,
      });
    }
  }
  const target = action === 'award' ? (verified ? settings.awardId : null) : destination;
  return { results, target, tour, settings };
}

function selection({ results, target }, { tourId, action }) {
  const jobs = results.filter(r => r[action] === 'missing' && !r.pinnedTarget && !r.attempts && r.evidence)
    .map(r => [r.id, r.pilot, r.version, r.completed, r.evidence]);
  return { tourId, action, target, jobs };
}

async function previewHistory(pool, context, request) {
  const db = pool.getConnection ? await pool.getConnection() : pool;
  try {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await db.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    try {
      const page = await inspect(db, context, request);
      const batch = selection(page, request);
      await db.commit();
      return { ...batch, results: page.results,
        next: page.results.length === limit ? page.results.at(-1).id : null };
    } catch (error) { await db.rollback(); throw error; }
  } finally { if (db !== pool) db.release(); }
}

// The existing append-only ledger records what this activation recognized.
// The worker can insert and read receipts, never amend them.
async function record(db, digest, event, actor, reason) {
  await db.query(`INSERT INTO bot_aviation_tour_approvals
    (digest, batch_json, operator_name, database_actor, reason, approved_at)
    VALUES (?, ?, ?, CURRENT_USER(), ?, UTC_TIMESTAMP())`, [digest, JSON.stringify(event), actor, reason]);
}

// All checkers hold the same MySQL lock. Reserve before the Discord call so a
// process restart cannot refill the shared five-minute window. A crash before
// the claim costs at most one window, leaving the original pending job intact.
async function reserveRetrospective(db, job, tour) {
  const [[recent]] = await db.query(`SELECT 1 FROM bot_aviation_tour_approvals
    WHERE operator_name='FB-057 retrospective'
      AND approved_at > DATE_SUB(UTC_TIMESTAMP(), INTERVAL 5 MINUTE) LIMIT 1`);
  if (recent) return false;
  const event = [tour?.id || 'legacy-cgas', String(job.id), Number(job.announcement_attempts) + 1, randomUUID()];
  await record(db, digestOf(event), event, 'FB-057 retrospective', 'Reserve one retrospective announcement attempt');
  return true;
}

// A retry must still match the exact recipient, roster, accepted arrivals,
// original completion and destination recorded with the initial claim.
async function prepare(db, page, action, row) {
  const { tour, target } = page;
  if (!target || !row.evidence) return false;
  const award = action === 'award';
  const pinned = award ? target : target[1];
  const fresh = row[action] === 'missing' && !row.pinnedTarget && !row.attempts;
  const retry = award ? ['pending', 'failed'].includes(row.stored) && ['pending', 'failed', 'present'].includes(row.award)
    : ['pending', 'sending'].includes(row.announcement);
  if (!fresh && !(retry && String(row.pinnedTarget) === String(pinned))) return false;
  const event = [tour.id, action, target, row.id, row.pilot, row.version, row.completed, row.evidence];
  const digest = digestOf(event);
  const [[saved]] = await db.query('SELECT digest FROM bot_aviation_tour_approvals WHERE digest=?', [digest]);
  if (!fresh || saved) return !fresh && Boolean(saved);

  await db.beginTransaction();
  try {
    await record(db, digest, event, 'FB-057 automatic', 'Verified historical ' + action);
    const [update] = await db.query(`UPDATE bot_aviation_tour_completions
      SET ${award ? "award_id=?, award_status='pending'" : "announcement_target_id=?, announcement_status='pending'"}
      WHERE baselined=1 AND tour_id=? AND id=? AND ${action}_attempts=0
      AND ${award ? "award_status='disabled' AND award_id IS NULL" : "announcement_status='none' AND announcement_target_id IS NULL"}`,
    [pinned, tour.id, row.id]);
    if (update.affectedRows !== 1) {
      await db.rollback();
      return false;
    }
    await db.commit();
    return true;
  } catch (error) { await db.rollback(); throw error; }
}

// Page past every retained receipt and exception. Only eligible work consumes
// the budget. The next tick resumes directly from the durable delivery states.
async function dispatchHistory(db, client, context) {
  const selected = { award: 0, announcement: 0 };
  for (const action of ['award', 'announcement']) {
    const budget = action === 'award' ? limit : 1;
    for (const tour of context.tours) {
      let after = 0;
      while (selected[action] < budget) {
        const page = await inspect(db, context, { tourId: tour.id, action, after }, true);
        const ids = [];
        for (const row of page.results) {
          if (!await prepare(db, page, action, row)) continue;
          ids.push(row.id);
          if (++selected[action] === budget) break;
        }
        if (ids.length && action === 'award') await awardPhpVmsAwards(db, page.settings, tour, ids);
        if (ids.length && action === 'announcement') await deliverAnnouncements(db, client,
          { ...page.settings, originalStationCount: context.legacy.stations.length }, tour.stations.length, tour, ids);
        if (page.results.length < limit) break;
        after = page.results.at(-1).id;
      }
    }
  }
  return selected;
}

module.exports = { previewHistory, dispatchHistory, reserveRetrospective, inspectAchievement, projectionState };
