const { logFailure, failureCategory } = require('./interactionResponses');
const crypto = require('crypto');
const { EmbedBuilder } = require('discord.js');
const { completionFromVisits } = require('./cgas');
const { ACCEPTED_PIREP_STATE } = require('./pilotStats');

const BATCH_SIZE = 250;
const LOCK_NAME = 'vuscg:cgas-tour-checker';
const MAX_ATTEMPTS = 6;

const tokenFor = (version, userId) => crypto.createHash('sha256').update(`${version}:${userId}`).digest('hex');
const sqlDate = value => new Date(value).toISOString().slice(0, 19).replace('T', ' ');
const waitMinutes = attempts => Math.min(60, 2 ** Math.max(0, attempts));

function abbreviatedPilotName(name) {
  const safe = String(name || 'Pilot').replace(/[@`*_~|>]/g, '').trim().replace(/\s+/g, ' ');
  const parts = safe.split(' ').filter(Boolean);
  if (parts.length < 2) return (parts[0] || 'Pilot').slice(0, 80);
  return `${parts[0]} ${parts.at(-1).charAt(0).toUpperCase()}.`.slice(0, 80);
}

async function fetchPilotVisits(db, userIds, codes) {
  if (!userIds.length || !codes.length) return [];
  const userSlots = userIds.map(() => '?').join(',');
  const codeSlots = codes.map(() => '?').join(',');
  const [rows] = await db.query(`
    SELECT p.user_id, p.arr_airport_id AS code, COUNT(*) AS arrivals,
           MIN(p.submitted_at) AS first_visit, MAX(p.submitted_at) AS last_visit,
           SUBSTRING_INDEX(GROUP_CONCAT(p.id ORDER BY p.submitted_at, p.id SEPARATOR ','), ',', 1) AS first_pirep_id
      FROM pireps p
     WHERE p.user_id IN (${userSlots}) AND p.state = ? AND p.deleted_at IS NULL AND p.submitted_at IS NOT NULL
       AND p.arr_airport_id IN (${codeSlots})
     GROUP BY p.user_id, p.arr_airport_id`, [...userIds, ACCEPTED_PIREP_STATE, ...codes]);
  return rows;
}

async function scanPilotVisits(db, stations, onPilot, { includeInactive = false } = {}) {
  const codes = [...new Set(stations.flatMap(s => s.airportCodes))];
  let after = 0;
  while (true) {
    const [pilots] = await db.query(
      `SELECT id, pilot_id, name, state FROM users WHERE ${includeInactive ? '' : 'state = 1 AND '}id > ? ORDER BY id LIMIT ?`,
      [after, BATCH_SIZE]
    );
    if (!pilots.length) break;
    const visits = await fetchPilotVisits(db, pilots.map(p => p.id), codes);
    const byUser = new Map();
    for (const row of visits) (byUser.get(String(row.user_id)) || byUser.set(String(row.user_id), []).get(String(row.user_id))).push(row);
    for (const pilot of pilots) {
      await onPilot(pilot, byUser.get(String(pilot.id)) || []);
    }
    after = pilots[pilots.length - 1].id;
    if (pilots.length < BATCH_SIZE) break;
  }
}

async function scanEligiblePilots(db, tour, onCompletion) {
  return scanPilotVisits(db, tour.stations, async (pilot, visits) => {
    const completion = completionFromVisits(tour, visits);
    if (completion.complete) await onCompletion(pilot, completion);
  });
}

async function ensureVersion(db, tour) {
  const [rows] = await db.query('SELECT requirement_hash, baseline_status FROM bot_cgas_tour_versions WHERE version = ? FOR UPDATE', [tour.version]);
  if (rows.length && rows[0].requirement_hash !== tour.requirementHash) {
    throw new Error(`CGAS tour ${tour.version} requirements changed without a version change. Restore the saved roster or increment config/cgasStations.js version.`);
  }
  return rows[0] || null;
}

async function baseline(db, tour, roleEnabled) {
  await db.beginTransaction();
  try {
    const existing = await ensureVersion(db, tour);
    if (existing?.baseline_status === 'complete') { await db.commit(); return false; }
    if (!existing) {
      const [orphaned] = await db.query('SELECT COUNT(*) AS total FROM bot_cgas_completions WHERE tour_version = ?', [tour.version]);
      if (Number(orphaned[0]?.total || 0) > 0) throw new Error(`CGAS tour ${tour.version} has completion rows but no version record; restore the missing durable version record before scanning.`);
      await db.query(`INSERT INTO bot_cgas_tour_versions
        (version, requirement_hash, roster_json, baseline_status) VALUES (?, ?, ?, 'initializing')`,
        [tour.version, tour.requirementHash, JSON.stringify(tour.requirements)]);
    }
    await scanEligiblePilots(db, tour, async (pilot, completion) => {
      await insertCompletion(db, tour, pilot, completion, true, roleEnabled);
    });
    await db.query(`UPDATE bot_cgas_tour_versions SET baseline_status = 'complete', baseline_completed_at = UTC_TIMESTAMP()
      WHERE version = ?`, [tour.version]);
    await db.commit();
    return true;
  } catch (error) { await db.rollback(); throw error; }
}

async function insertCompletion(db, tour, pilot, completion, baselined, roleEnabled) {
  const token = tokenFor(tour.version, pilot.id);
  const status = baselined ? 'none' : 'pending';
  const roleStatus = !roleEnabled || baselined ? 'disabled' : 'pending';
  const [result] = await db.query(`INSERT IGNORE INTO bot_cgas_completions
    (user_id, tour_version, completed_at, final_station_id, final_station_name, final_pirep_id,
     baselined, announcement_status, announcement_token, role_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [pilot.id, tour.version, sqlDate(completion.completedAt),
    completion.finalStation.id, completion.finalStation.name, completion.finalPirepId, baselined ? 1 : 0,
    status, token, roleStatus]);
  return result.affectedRows === 1;
}

async function detectNew(db, tour, roleEnabled) {
  const version = await ensureVersion(db, tour);
  if (!version || version.baseline_status !== 'complete') throw new Error(`CGAS tour ${tour.version} baseline is not complete`);
  let added = 0;
  await scanEligiblePilots(db, tour, async (pilot, completion) => {
    if (await insertCompletion(db, tour, pilot, completion, false, roleEnabled)) added++;
  });
  return added;
}

// Deliberately converts the silent baseline into durable announcement jobs once.
// The version row is locked and the marker is committed with the jobs, so a
// failed or concurrent invocation cannot partially queue (or queue twice).
async function queueHistoricalAnnouncements(db, tour) {
  await db.beginTransaction();
  try {
    const [rows] = await db.query(`SELECT requirement_hash, baseline_status,
      historical_announcement_queued_at FROM bot_cgas_tour_versions WHERE version = ? FOR UPDATE`, [tour.version]);
    const version = rows[0];
    if (!version) throw new Error(`CGAS tour ${tour.version} has not been baselined yet.`);
    if (version.requirement_hash !== tour.requirementHash) {
      throw new Error(`CGAS tour ${tour.version} requirements do not match the saved roster.`);
    }
    if (version.baseline_status !== 'complete') throw new Error(`CGAS tour ${tour.version} baseline is not complete.`);
    if (version.historical_announcement_queued_at) {
      await db.rollback();
      return { alreadyQueued: true, queued: 0 };
    }
    const [result] = await db.query(`UPDATE bot_cgas_completions
      SET announcement_status='pending', announcement_next_attempt_at=NULL, announcement_last_error=NULL
      WHERE tour_version=? AND baselined=1 AND announcement_status='none'`, [tour.version]);
    const queued = Number(result.affectedRows || 0);
    await db.query(`UPDATE bot_cgas_tour_versions
      SET historical_announcement_queued_at=UTC_TIMESTAMP(), historical_announcement_count=?
      WHERE version=?`, [queued, tour.version]);
    await db.commit();
    return { alreadyQueued: false, queued };
  } catch (error) {
    await db.rollback();
    throw error;
  }
}

async function resolveRecipient(db, client, guildId, userId) {
  const [[pilot], [links]] = await Promise.all([
    db.query('SELECT pilot_id, name FROM users WHERE id = ? LIMIT 1', [userId]),
    db.query(`SELECT dl.discord_id FROM discord_links dl JOIN users u ON u.pilot_id = dl.pilot_id
      WHERE u.id = ? LIMIT 1`, [userId]),
  ]);
  const user = pilot[0];
  const discordId = links[0]?.discord_id ? String(links[0].discord_id) : null;
  let member = null;
  if (discordId && guildId) {
    try { member = await (await client.guilds.fetch(guildId)).members.fetch(discordId); } catch { /* display fallback */ }
  }
  return { user, discordId, member };
}

function completionEmbed(job, recipient, stationCount, tour) {
  const safeName = abbreviatedPilotName(recipient.user?.name);
  // A Discord mention is rendered with the member's full server display name,
  // so it cannot enforce the tour announcement's first-name/last-initial
  // privacy format. Use the authoritative phpVMS identity consistently.
  const identity = `**${safeName} (C${recipient.user?.pilot_id ?? 'unknown'})**`;
  const timestamp = Math.floor(new Date(job.completed_at).getTime() / 1000);
  const title = tour ? `${tour.name} Complete!` : 'CGAS Tour Complete!';
  const tourName = tour?.name || 'CGAS Tour';
  const recognition = Number(job.baselined) ? '**Retrospective recognition**\n' : '';
  return new EmbedBuilder().setColor(0xf1c40f).setTitle(`🏆 ${title}`)
    .setDescription(`${recognition}Congratulations to ${identity} for visiting every required destination on the vUSCG ${tourName}!`)
    .addFields(
      { name: '📍 Final stop', value: String(job.final_station_name).slice(0, 1024), inline: true },
      { name: '🚁 Stations visited', value: `${stationCount}/${stationCount}`, inline: true },
      { name: '📅 Completed', value: `<t:${timestamp}:d>`, inline: true },
    ).setFooter({ text: `Think you're getting close? Check your progress with /${tour?.progressCommand || 'mycgas'}!` });
}

function announcementMatches(message, job, tour) {
  const embed = message.embeds?.[0];
  const titles = tour ? [`🏆 ${tour.name} Complete!`] : ['🏆 CGAS Tour Complete!'];
  // PR #30 used a second heading for the old 26-stop CGAS achievement.
  if (!tour && job.tour_version === '2026.1') titles.push('🏆 Base Tour Complete!');
  if (!titles.includes(embed?.title)) return false;
  const completed = Math.floor(new Date(job.completed_at).getTime() / 1000);
  return embed.fields?.some(field => field.name === '📍 Final stop' && field.value === String(job.final_station_name).slice(0, 1024))
    && embed.fields?.some(field => field.name === '📅 Completed' && field.value === `<t:${completed}:d>`)
    && embed.description?.includes(`(C${job.pilot_id})`);
}

function deliveryScope(tour, field, value, reviewedIds, alias = '') {
  if (!tour) return { table: 'bot_cgas_completions', where: '', params: [] };
  // Only the historical scan under the tour lock supplies revalidated IDs.
  const history = reviewedIds?.length
    ? `baselined=1 AND ${alias}id IN (${reviewedIds.map(() => '?').join(',')})`
    : 'baselined=0';
  return {
    table: 'bot_aviation_tour_completions',
    where: ` AND tour_id=? AND ${field}=? AND ${history}`,
    params: [tour.id, value, ...(reviewedIds || [])],
  };
}

async function reconcileSending(db, channel, tour, botId, reviewedIds) {
  const { table, where, params } = deliveryScope(tour, 'announcement_target_id', channel.id, reviewedIds, 'c.');
  const [jobs] = await db.query(`SELECT c.id, c.tour_version, c.completed_at, c.final_station_name, u.pilot_id
    FROM ${table} c JOIN users u ON u.id=c.user_id
    WHERE c.announcement_status = 'sending'${where} ORDER BY c.id LIMIT 25`, params);
  if (!jobs.length) return;
  let messages;
  let reason = 'A prior send may have succeeded but was not found in the latest 100 channel messages; manual reconciliation required.';
  try { messages = await channel.messages.fetch({ limit: 100 }); }
  catch (error) {
    reason = 'Could not reconcile Discord history: ' + JSON.stringify(failureCategory(error));
  }
  for (const job of jobs) {
    const found = messages?.find(message => (!botId || message.author?.id === botId) && announcementMatches(message, job, tour));
    if (found) await db.query(`UPDATE ${table} SET announcement_status='sent', announcement_message_id=?,
      announcement_channel_id=?, announcement_last_error=NULL WHERE id=? AND announcement_status='sending'`,
      [found.id, found.channelId, job.id]);
    else await db.query(`UPDATE ${table} SET announcement_status='uncertain', announcement_last_error=?
      WHERE id=? AND announcement_status='sending'`, [reason, job.id]);
  }
}

function definiteSendRejection(error) {
  return (Number(error.status) >= 400 && Number(error.status) < 500 && Number(error.status) !== 408)
    || [50013, 10003].includes(Number(error.code));
}

async function deliverAnnouncements(db, client, settings, stationCount, tour, reviewedIds) {
  if (!settings.channelId) return;
  let channel;
  try { channel = await client.channels.fetch(settings.channelId); }
  catch (error) { logFailure('Cannot access tour channel; announcements remain pending', error); return; }
  if (!channel?.isTextBased() || ((tour || settings.channelName)
    && (channel.id !== settings.channelId || channel.guildId !== settings.guildId))
    || (settings.channelName && !settings.channelName.test(channel.name))) {
    console.error('Tour announcement channel unavailable or outside the configured guild; announcements remain pending.');
    return;
  }
  await reconcileSending(db, channel, tour, client.user?.id, reviewedIds);
  const { table, where, params } = deliveryScope(tour, 'announcement_target_id', settings.channelId, reviewedIds, 'c.');
  // Legacy versions share a single CGAS notice. Exclude conflicts before paging and again at claim time.
  // The dual ledger already has one row per pilot and tour, so Base remains independent.
  const peer = tour ? '' : `LEFT JOIN bot_cgas_completions other ON other.user_id=c.user_id AND other.id<>c.id
    AND (other.announcement_status<>'none' OR other.announcement_message_id IS NOT NULL
      OR other.announcement_channel_id IS NOT NULL)`;
  const pending = `c.announcement_status='pending' AND c.announcement_message_id IS NULL
    AND c.announcement_channel_id IS NULL${tour ? '' : ' AND other.id IS NULL'}`;
  const [jobs] = await db.query(`SELECT c.* FROM ${table} c ${peer} WHERE ${pending}${where}
    AND c.announcement_attempts < ? AND (c.announcement_next_attempt_at IS NULL OR c.announcement_next_attempt_at <= UTC_TIMESTAMP())
    ORDER BY c.id LIMIT 10`, [...params, MAX_ATTEMPTS]);
  for (const job of jobs) {
    // Fetch content before claiming so a read error does not make delivery ambiguous.
    const recipient = await resolveRecipient(db, client, settings.guildId, job.user_id);
    if (!recipient.user?.pilot_id) continue;
    const originalCount = job.legacy_completion_id ? settings.originalStationCount : null;
    const embed = completionEmbed(job, recipient, originalCount || stationCount, tour);
    if (Number(job.baselined) && settings.reserveRetrospective
        && !await settings.reserveRetrospective(db, job, tour)) break;
    const [claim] = await db.query(`UPDATE ${table} c ${peer}
      SET c.announcement_status='sending', c.announcement_attempts=c.announcement_attempts+1
      WHERE c.id=? AND ${pending}${where}`, [job.id, ...params]);
    if (claim.affectedRows !== 1) continue;
    let sent;
    try {
      sent = await channel.send({ embeds: [embed], allowedMentions: { parse: [], users: [] } });
    } catch (error) {
      if (definiteSendRejection(error)) await db.query(`UPDATE ${table} SET announcement_status='pending', announcement_last_error=?,
        announcement_next_attempt_at=DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? MINUTE) WHERE id=? AND announcement_status='sending'`,
      [JSON.stringify(failureCategory(error)), waitMinutes(job.announcement_attempts), job.id]);
      else await db.query(`UPDATE ${table} SET announcement_status='uncertain', announcement_last_error=?
        WHERE id=? AND announcement_status='sending'`, ['Ambiguous Discord send: ' + JSON.stringify(failureCategory(error)), job.id]);
      continue;
    }
    // A database failure after a Discord acknowledgement leaves 'sending' for
    // reconciliation. It cannot change the outcome into a retryable send.
    await db.query(`UPDATE ${table} SET announcement_status='sent', announcement_channel_id=?,
      announcement_message_id=?, announcement_last_error=NULL WHERE id=? AND announcement_status='sending'`,
    [sent.channelId, sent.id, job.id]);
  }
}

async function awardRoles(db, client, settings, tour) {
  if (!settings.roleId || !settings.guildId) return;
  const { table, where, params } = deliveryScope(tour, 'role_id', settings.roleId);
  const [jobs] = await db.query(`SELECT * FROM ${table} WHERE role_status IN ('pending','failed')${where}
    AND role_attempts < ? AND (role_next_attempt_at IS NULL OR role_next_attempt_at <= UTC_TIMESTAMP()) ORDER BY id LIMIT 10`,
  [...params, MAX_ATTEMPTS]);
  for (const job of jobs) {
    const recipient = await resolveRecipient(db, client, settings.guildId, job.user_id);
    if (!recipient.member) {
      await db.query(`UPDATE ${table} SET role_status='not_linked', role_last_error=? WHERE id=?`, ['No linked guild member', job.id]);
      continue;
    }
    try {
      await recipient.member.roles.add(settings.roleId, `${tour?.name || 'CGAS tour'} ${job.tour_version} completion`);
      await db.query(`UPDATE ${table} SET role_status='awarded', role_attempts=role_attempts+1, role_last_error=NULL WHERE id=?`, [job.id]);
    } catch (error) {
      await db.query(`UPDATE ${table} SET role_status='failed', role_attempts=role_attempts+1, role_last_error=?,
        role_next_attempt_at=DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? MINUTE) WHERE id=?`,
      [JSON.stringify(failureCategory(error)), waitMinutes(job.role_attempts), job.id]);
    }
  }
}

async function findPhpVmsAwardPivot(db) {
  // Two visible mappings leave the authoritative destination uncertain.
  let pivot = null;
  for (const candidate of ['user_awards', 'award_user']) {
    const [tables] = await db.query('SHOW TABLES LIKE ?', [candidate]);
    if (!tables.some(row => Object.values(row).includes(candidate))) continue;
    if (pivot) return null;
    pivot = candidate;
  }
  return pivot;
}

async function awardPhpVmsAwards(db, settings, tour, reviewedIds) {
  if (!settings.awardId) return;
  const awardId = Number(settings.awardId);
  if (!Number.isSafeInteger(awardId) || awardId < 1) {
    console.error('Tour award ID must be a positive numeric phpVMS award ID.');
    return;
  }
  const pivotTable = await findPhpVmsAwardPivot(db);
  if (!pivotTable) {
    console.error('Tour award delivery paused. Verify that exactly one phpVMS table is visible (user_awards or award_user).');
    return;
  }
  const { table, where, params } = deliveryScope(tour, 'award_id', awardId, reviewedIds);
  const [jobs] = await db.query(`SELECT id, user_id, award_attempts FROM ${table}
    WHERE award_status IN ('pending','failed')${where} AND award_attempts < ?
      AND (award_next_attempt_at IS NULL OR award_next_attempt_at <= UTC_TIMESTAMP())
    ORDER BY id LIMIT 10`, [...params, MAX_ATTEMPTS]);
  for (const job of jobs) {
    let receiptIssue;
    try {
      const [award] = await db.query('SELECT id FROM awards WHERE id=? LIMIT 1', [awardId]);
      if (!award.length) throw new Error(`phpVMS award ${awardId} does not exist`);
      await db.query(`INSERT IGNORE INTO ${pivotTable} (award_id, user_id, created_at, updated_at)
        SELECT ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP()
        WHERE NOT EXISTS (SELECT 1 FROM ${pivotTable} WHERE award_id=? AND user_id=?)`,
      [awardId, job.user_id, awardId, job.user_id]);
      // An ignored insert can mean an existing award or a failed write. Reconcile the exact pair.
      const [matches] = await db.query(`SELECT 1 FROM ${pivotTable} WHERE award_id=? AND user_id=? LIMIT 2`, [awardId, job.user_id]);
      if (matches.length !== 1) {
        receiptIssue = matches.length ? 'Multiple native awards found. Review the original records.'
          : 'No native award confirmed. Check the phpVMS award mapping and write access.';
        throw new Error(receiptIssue);
      }
      await db.query(`UPDATE ${table} SET award_status='awarded', award_attempts=award_attempts+1,
        award_last_error=NULL WHERE id=?`, [job.id]);
    } catch (error) {
      await db.query(`UPDATE ${table} SET award_status='failed', award_attempts=award_attempts+1,
        award_last_error=?, award_next_attempt_at=DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? MINUTE) WHERE id=?`,
      [receiptIssue || JSON.stringify(failureCategory(error)), waitMinutes(job.award_attempts), job.id]);
    }
  }
}

async function withTourLock(pool, work) {
  const db = pool.getConnection ? await pool.getConnection() : pool;
  let locked = false;
  try {
    const [lockRows] = await db.query('SELECT GET_LOCK(?, 0) AS acquired', [LOCK_NAME]);
    locked = Number(lockRows[0]?.acquired) === 1;
    return locked ? await work(db) : { skipped: 'overlap' };
  } finally {
    if (locked) try { await db.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]); } catch {}
    if (db !== pool) db.release();
  }
}

async function runChecker({ db: pool, client, tour, settings, pauseIntake }) {
  if (!tour.valid) throw new Error(`Invalid CGAS tour configuration: ${tour.errors.join('; ')}`);
  return withTourLock(pool, async db => {
    const intakePaused = pauseIntake && await pauseIntake(db);
    const wasBaseline = intakePaused ? false : await baseline(db, tour, Boolean(settings.roleId));
    if (!intakePaused && !wasBaseline) await detectNew(db, tour, Boolean(settings.roleId));
    await deliverAnnouncements(db, client, settings, tour.stations.length);
    await awardRoles(db, client, settings);
    await awardPhpVmsAwards(db, settings);
    return { baselined: wasBaseline };
  });
}

function startCgasTourChecker(options, check = runChecker) {
  const seconds = Math.max(60, Number(options.settings.intervalSeconds) || 300);
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await check(options); } catch (error) { logFailure('CGAS tour checker failed:', error); }
    finally { running = false; }
  };
  void tick();
  const timer = setInterval(tick, seconds * 1000);
  timer.unref?.();
  return { tick, stop: () => clearInterval(timer) };
}

module.exports = {
  BATCH_SIZE,
  MAX_ATTEMPTS,
  tokenFor,
  abbreviatedPilotName,
  announcementMatches,
  fetchPilotVisits,
  scanPilotVisits,
  scanEligiblePilots,
  ensureVersion,
  insertCompletion,
  baseline,
  detectNew,
  queueHistoricalAnnouncements,
  completionEmbed,
  reconcileSending,
  deliverAnnouncements,
  awardRoles,
  awardPhpVmsAwards,
  findPhpVmsAwardPivot,
  withTourLock,
  runChecker,
  startCgasTourChecker,
};
