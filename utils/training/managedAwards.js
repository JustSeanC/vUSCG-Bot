const { isDeepStrictEqual } = require('node:util');
const { logFailure } = require('../interactionResponses');
const { managedAwardsEnabled, configuredBridge } = require('./managed');
const { TrainingError, snowflake, recordId } = require('./validation');
const { getProgram, enrollment } = require('./service');
const { preview, commitChange } = require('./qualifications');
const { qualificationForProgram } = require('./programPolicy');

const fields = ['requestId', 'actorId', 'actorPilot', 'actorDiscord', 'pilotId', 'pilotNumber', 'pilotDiscord',
  'program', 'qualification', 'date', 'version', 'prior', 'digest', 'expires'];

function requireReview(valid) {
  if (!valid) throw new TrainingError('The qualification review is no longer verifiable. Check the current training record.');
}

function checkJob(job) {
  const now = Math.floor(Date.now() / 1000);
  const award = qualificationForProgram(job?.program);
  requireReview(job && Object.keys(job).length === fields.length && fields.every(key => Object.hasOwn(job, key)) &&
    typeof job.requestId === 'string' && /^oc[a-f0-9]{18}$/.test(job.requestId) &&
    typeof job.digest === 'string' && /^[a-f0-9]{64}$/.test(job.digest) &&
    Number.isSafeInteger(job.expires) && job.expires > now && job.expires <= now + 300 &&
    job.date === new Date().toISOString().slice(0, 10) && award && job.qualification === award.id &&
    typeof job.version === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{6}$/.test(job.version) &&
    [job.actorId, job.actorPilot, job.pilotId, job.pilotNumber].every(id => Number.isSafeInteger(id) && id > 0) &&
    job.actorId !== job.pilotId && job.actorPilot !== job.pilotNumber &&
    snowflake(job.actorDiscord) !== snowflake(job.pilotDiscord));
  if (job.prior !== null) recordId(job.prior);
  return award;
}

async function reviewer(client, guildId, job) {
  const command = snowflake(process.env.COMMAND_STAFF_ROLE_ID);
  const instructor = snowflake(process.env.INSTRUCTOR_PILOT_ROLE_ID);
  requireReview(new Set([guildId, command, instructor]).size === 3);
  const guild = await client.guilds.fetch(guildId);
  const member = await guild.members.fetch({ user: job.actorDiscord, force: true });
  requireReview(guild.id === guildId && member?.guild?.id === guildId && member.id === job.actorDiscord);
  const roles = member.roles.cache;
  const role = roles.has(command) ? 'command_staff' : roles.has(instructor) ? 'instructor_pilot' : null;
  requireReview(role);
  return { id: String(job.actorId), pilotId: String(job.actorPilot), discordId: job.actorDiscord, role };
}

async function linked(db, id, pilot, discord) {
  const [users] = await db.execute('SELECT id, deleted_at FROM users WHERE pilot_id=? LIMIT 2 LOCK IN SHARE MODE', [pilot]);
  if (users.length !== 1 || users[0].deleted_at !== null || String(users[0].id) !== String(id)) return false;
  const [links] = await db.execute(`SELECT pilot_id, CAST(discord_id AS CHAR) AS discord_id FROM discord_links
    WHERE pilot_id=? OR discord_id=? LIMIT 2 LOCK IN SHARE MODE`, [pilot, discord]);
  return links.length === 1 && String(links[0].pilot_id) === String(pilot) && links[0].discord_id === discord;
}

// A poll leases one already-confirmed human decision. It never discovers graduates from lesson results.
async function runManagedAward(client, db, guildId, bridge) {
  if (!managedAwardsEnabled()) return;
  requireReview(snowflake(guildId) === process.env.GUILD_ID);
  bridge ??= configuredBridge();
  const { job } = await bridge('award', { guildId, action: 'poll' });
  if (job === null) return;
  const award = checkJob(job);
  const actor = { id: String(job.actorId), pilotId: String(job.actorPilot), discordId: job.actorDiscord };
  // The enrollment always has a program. Only MR graduation has a track scope and graduation DM.
  const change = await preview(db, { pilotId: job.pilotNumber, action: 'grant', program: award.scope,
    qualification: award.id, date: job.date });
  requireReview(change.pilot.id === String(job.pilotId) &&
    change.graduateDiscordId === (award.id === 'mr' ? job.pilotDiscord : null));
  // Keep the human-reviewed predecessor. The transaction checks this after looking for an exact replay.
  change.expectedEventId = job.prior;
  return commitChange(db, change, actor, {
    managedAward: true, requestId: job.requestId, authorizeActor: () => reviewer(client, guildId, job),
    verifyIdentity: async connection =>
      await linked(connection, job.actorId, job.actorPilot, job.actorDiscord) &&
      await linked(connection, job.pilotId, job.pilotNumber, job.pilotDiscord),
    policy: async connection => {
      await getProgram(connection, job.program, true);
      const current = await enrollment(connection, job.pilotId, job.program, true);
      requireReview(Number(current?.active) === 1 && current.completion_qualification_event_id === null &&
        current.version === job.version && managedAwardsEnabled());
      checkJob(job);
      // The writer holds the native pilot, status and enrollment locks. The matching PHP endpoint
      // must use committed, non-locking reads for this bounded final evidence and authority check.
      const proof = await bridge('award', { guildId, action: 'verify', requestId: job.requestId, digest: job.digest });
      requireReview(isDeepStrictEqual(proof?.job, job) && managedAwardsEnabled());
      checkJob(job);
    },
  });
}

function startManagedAwards(client, db, guildId) {
  if (!managedAwardsEnabled()) return;
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await runManagedAward(client, db, guildId);
    } catch (error) {
      // No local retries or acknowledgement. Crew Center reconciles the exact native receipt.
      logFailure('Reviewed qualification decision could not be confirmed.', error);
    } finally {
      running = false;
    }
  }
  void tick();
  return setInterval(tick, 15_000);
}

module.exports = { runManagedAward, startManagedAwards };
