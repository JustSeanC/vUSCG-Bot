const { instructorCanRead } = require('../training/threads');
const { linkedDiscordForPilot } = require('../training/service');
const { TrainingError, pilotNumber, snowflake } = require('../training/validation');

const trainingLead = '396783529327067136';
const entryRank = 12;

async function memberFor(guild, discordId) {
  const member = await guild.members.fetch({ user: snowflake(discordId), force: true }).catch(() => null);
  if (!member || member.id !== discordId || member.guild?.id !== guild.id || !member.user || member.user.bot || member.pending) {
    throw new TrainingError('Select a current server member who has completed Discord screening.');
  }
  return member;
}

async function activeAccount(db, pilotId) {
  const [rows] = await db.execute(`SELECT CAST(id AS CHAR) AS id, state, rank_id, email_verified_at IS NOT NULL AS verified
    FROM users WHERE pilot_id=? AND deleted_at IS NULL LIMIT 2`, [pilotId]);
  if (rows.length !== 1 || Number(rows[0].state) !== 1 || Number(rows[0].verified) !== 1) throw new Error();
  return rows[0];
}

async function applicant(db, guild, job) {
  const row = await activeAccount(db, job.pilotId);
  if (row.id !== job.userId || Number(row.rank_id) !== entryRank ||
      !job.discordId || await linkedDiscordForPilot(db, job.pilotId) !== job.discordId) throw new Error();
  return memberFor(guild, job.discordId);
}

async function reviewer(db, guild, bridge, job) {
  const staff = await memberFor(guild, job.actorDiscordId);
  if (staff.id === job.discordId || !staff.roles.cache.has(bridge.commandRole) ||
      await linkedDiscordForPilot(db, pilotNumber(job.actorPilotId)) !== staff.id) throw new Error();
  return staff;
}

async function trainingAccess(guild, bridge, job, thread, actor) {
  const roleId = snowflake(process.env.INSTRUCTOR_PILOT_ROLE_ID);
  const instructors = await guild.roles.fetch(roleId, { force: true });
  const lead = await memberFor(guild, trainingLead);
  const isStaff = m => m.roles.cache.has(roleId) || m.roles.cache.has(bridge.commandRole);
  if (!isStaff(lead) || lead.id === job.discordId) throw new Error();
  const members = await thread.members.fetch({ withMember: true, limit: 100 });
  if (members.size >= 100) throw new Error();
  for (const m of members.values()) {
    if (m.id !== guild.client.user.id && m.id !== job.discordId && !isStaff(await memberFor(guild, m.id))) throw new Error();
  }
  const expected = new Set([job.discordId, actor.id, lead.id]);
  if (job.step === 'members') {
    if (thread.archived) await thread.setArchived(false, 'Resume private onboarding');
    for (const id of expected) if (!members.has(id)) await thread.members.add(id);
  }
  const verified = job.step === 'members' ? await thread.members.fetch({ withMember: true, limit: 100 }) : members;
  if (![...expected].every(id => verified.has(id)) ||
      !await instructorCanRead(guild, thread, instructors, roleId, verified, job.discordId)) throw new Error();
}

// P06 may retry after the registration worker has exited. Recheck the original audience on every send.
async function stageZeroAccess(db, guild, event, thread) {
  if (process.env.OC_REGISTRATION_ENABLED !== 'true' || event.guild_id !== guild.id ||
      thread.id !== event.channel_id || thread.parentId !== snowflake(process.env.TRAINING_CHANNEL_ID)) throw new Error();
  const bridge = { commandRole: snowflake(process.env.COMMAND_STAFF_ROLE_ID) };
  const job = { step: 'stageZero', userId: event.owner_id, pilotId: String(event.public_pilot_id),
    discordId: event.trainee_discord_id, actorPilotId: String(event.actor_pilot_id), actorDiscordId: event.actor_discord_id };
  const actor = await reviewer(db, guild, bridge, job);
  // A training retry can run without a fresh registration lease from Crew Center.
  await activeAccount(db, job.actorPilotId);
  await applicant(db, guild, job);
  await trainingAccess(guild, bridge, job, thread, actor);
}

module.exports = { entryRank, trainingLead, memberFor, reviewer, applicant, trainingAccess, stageZeroAccess };
