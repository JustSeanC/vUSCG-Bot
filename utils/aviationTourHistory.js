const { createHash } = require('node:crypto');
const { completionFromVisits } = require('./cgas');
const { fetchPilotVisits, withTourLock, findPhpVmsAwardPivot,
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
  if (!matches || row.tour_version !== rule.version || Number(row.state) !== 1
    || !row.final_pirep_id || !row.pilot_id || !Number.isSafeInteger(Number(row.id))) return null;
  const earned = completionFromVisits(rule, visits);
  if (!earned.complete || +earned.completedAt !== +new Date(row.completed_at)
    || earned.finalStation.id !== row.final_station_id
    || earned.finalPirepId !== row.final_pirep_id) return null;
  return digestOf([rule.requirementHash, row.final_station_name, row.pilot_id,
    earned.results.map(s => [s.id, s.firstVisit, s.firstPirepId])]);
}

async function inspect(db, context, { tourId, action, after = 0 }, ids) {
  const { legacy, tours, delivery } = context;
  const index = tours.findIndex(item => item.id === tourId);
  if (index < 0 || !['award', 'announcement'].includes(action)
      || !Number.isSafeInteger(after) || after < 0) throw new Error('Choose one tour, one delivery type and a valid cursor.');
  const tour = tours[index];
  const settings = delivery[index];
  await context.verifyLegacyLedger(db);
  if (!await context.readVersion(db, tour)) throw new Error('A reviewed dual-tour baseline is required.');
  const pivot = await findPhpVmsAwardPivot(db);
  const [[award]] = settings.awardId ? await db.query('SELECT name FROM awards WHERE id=?', [settings.awardId]) : [[]];
  const verified = Boolean(pivot && award?.name === tour.name);
  const destination = settings.guildId && settings.channelId ? [settings.guildId, settings.channelId] : null;
  const [rows] = await db.query(`SELECT c.*, u.state, u.pilot_id FROM bot_aviation_tour_completions c
    LEFT JOIN users u ON u.id=c.user_id WHERE c.tour_id=? AND c.baselined=1
    AND ${ids ? `c.id IN (${placeholders(ids)})` : 'c.id>?'} ORDER BY c.id LIMIT 10`, [tourId, ...(ids || [after])]);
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
      const status = projectionState(row, prior, native.some(samePilot), verified, destination, evidence);
      results.push({
        id: Number(row.id), pilot: String(row.user_id), version: row.tour_version,
        completed: new Date(row.completed_at).toISOString(), evidence,
        recognition: prior.length || native.some(samePilot) || status.announcement === 'confirmed'
          ? 'previously recognized' : (evidence ? 'newly eligible' : 'review: historical evidence'),
        ...status, attempts: Number(row[action + '_attempts']),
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
      return { ...batch, results: page.results, digest: batch.jobs.length ? digestOf(batch) : null,
        next: page.results.length === limit ? page.results.at(-1).id : null };
    } catch (error) { await db.rollback(); throw error; }
  } finally { if (db !== pool) db.release(); }
}

async function approveHistory(pool, context, request, { digest, operator, reason }) {
  if (!/^[a-f0-9]{64}$/.test(digest || '') || !operator?.trim() || operator.length > 80
      || !reason?.trim() || reason.length > 255) throw new Error('Provide the exact preview digest, operator and approval reason.');
  return withTourLock(pool, async db => {
    await db.beginTransaction();
    try {
      const [[existing]] = await db.query('SELECT digest FROM bot_aviation_tour_approvals WHERE digest=?', [digest]);
      if (existing) {
        await db.rollback();
        return { digest, replay: true, queued: 0 };
      }
      const page = await inspect(db, context, request);
      const batch = selection(page, request);
      if (!batch.jobs.length || digest !== digestOf(batch)) throw new Error('Selection changed. Preview again.');
      await db.query(`INSERT INTO bot_aviation_tour_approvals
        (digest, batch_json, operator_name, database_actor, reason) VALUES (?, ?, ?, CURRENT_USER(), ?)`,
      [digest, JSON.stringify(batch), operator.trim(), reason.trim()]);
      const award = request.action === 'award';
      const [update] = await db.query(`UPDATE bot_aviation_tour_completions
        SET ${award ? "award_id=?, award_status='pending'" : "announcement_target_id=?, announcement_status='pending'"}
        WHERE baselined=1 AND tour_id=? AND id IN (${placeholders(batch.jobs)})
          AND ${award ? "award_status='disabled' AND award_id IS NULL" : "announcement_status='none' AND announcement_target_id IS NULL"}`,
      [award ? batch.target : page.settings.channelId, batch.tourId, ...batch.jobs.map(job => job[0])]);
      if (update.affectedRows !== batch.jobs.length) throw new Error('Delivery changed. Preview again.');
      await db.commit();
      return { digest, queued: update.affectedRows };
    } catch (error) { await db.rollback(); throw error; }
  });
}

// Called only by the dual worker holding the checker lock. A paused, stale,
// missing or renamed mapping must never redirect the approved projection.
async function dispatchHistoricalBatch(db, client, context, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('A historical batch requires a reviewed SHA-256 digest.');
  const [[saved]] = await db.query('SELECT batch_json FROM bot_aviation_tour_approvals WHERE digest=?', [digest]);
  if (!saved) throw new Error('Unknown historical batch. Pause and review.');
  const { tourId, action, target, jobs } = typeof saved.batch_json === 'string'
    ? JSON.parse(saved.batch_json) : saved.batch_json;
  if (digest !== digestOf({ tourId, action, target, jobs }) || !jobs.length || jobs.length > limit) {
    throw new Error('Historical approval failed its integrity check.');
  }
  const { results, settings, tour, target: current } = await inspect(db, context, { tourId, action }, jobs.map(job => job[0]));
  if (digestOf(target) !== digestOf(current)) throw new Error('Historical destination changed. Pause and review.');
  const ids = results.filter(row => {
    const state = action === 'award' ? ['pending', 'failed', 'present'] : ['pending', 'sending'];
    return state.includes(row[action]) && String(row.pinnedTarget) === String(action === 'award' ? target : target[1])
      && jobs.some(job => digestOf(job) === digestOf([row.id, row.pilot, row.version, row.completed, row.evidence]));
  }).map(r => r.id);
  if (ids.length && action === 'award') await awardPhpVmsAwards(db, settings, tour, ids);
  if (ids.length && action === 'announcement') await deliverAnnouncements(db, client,
    { ...settings, originalStationCount: context.legacy.stations.length }, tour.stations.length, tour, ids);
}

module.exports = { previewHistory, approveHistory, dispatchHistoricalBatch, inspectAchievement, projectionState };
