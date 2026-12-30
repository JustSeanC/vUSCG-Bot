const { ChannelType, MessageFlags, PermissionFlagsBits: P } = require('discord.js');
const { safe, noMentions } = require('../training/discord');
const { findPrivateTrainingThreads, instructorCanRead } = require('../training/threads');
const { linkedDiscordForPilot } = require('../training/service');
const { pilotNumber, snowflake } = require('../training/validation');
const instructions = require('../training/instructions');
const delivery = require('../training/instructionDelivery');
const { memberFor } = require('./review');
const { registrationRoom } = require('./card');

// The same reviewed destinations and roles as /activate. No role creation or permission changes.
const cadet = '1174513529253007370';
const guest = '1174513627273887895';
const trainingLead = '396783529327067136';
const guide = '1350568038612865154';

async function applicant(db, guild, job) {
  const [rows] = await db.execute('SELECT CAST(id AS CHAR) AS id, state, rank_id FROM users WHERE pilot_id=? AND deleted_at IS NULL LIMIT 2',
    [job.pilotId]);
  const [row] = rows;
  if (rows.length !== 1 || row.id !== job.userId || Number(row.state) !== 1 || Number(row.rank_id) !== 12 ||
      !job.discordId || !job.activatedAt || await linkedDiscordForPilot(db, job.pilotId) !== job.discordId) throw new Error();
  return memberFor(guild, job.discordId);
}

async function reviewer(db, guild, bridge, job) {
  const staff = await memberFor(guild, job.actorDiscordId);
  if (staff.id === job.discordId || !staff.roles.cache.has(bridge.commandRole) ||
      await linkedDiscordForPilot(db, pilotNumber(job.actorPilotId)) !== staff.id) throw new Error();
  return staff;
}

// A staff-entered ID is only a candidate. Prove membership without sending anything
// or creating a link. Crew Center still binds staff confirmation to the exact review.
async function verifyMember(db, guild, bridge, job) {
  const actor = await reviewer(db, guild, bridge, job);
  const [pending] = await db.execute('SELECT CAST(id AS CHAR) AS id FROM users WHERE pilot_id=? AND deleted_at IS NULL AND state=0 AND email_verified_at IS NOT NULL LIMIT 2',
    [job.pilotId]);
  if (pending.length !== 1 || pending[0].id !== job.userId) throw new Error();
  const [links] = await db.execute('SELECT CAST(discord_id AS CHAR) AS member, CAST(pilot_id AS CHAR) AS pilot FROM discord_links WHERE discord_id=? OR pilot_id=? LIMIT 2',
    [job.discordId, job.pilotId]);
  if (links.length && (links.length !== 1 || links[0].member !== job.discordId || links[0].pilot !== job.pilotId)) throw new Error();
  const room = await registrationRoom(guild, bridge);
  if (!room.permissionsFor(actor)?.has(P.ViewChannel)) throw new Error();
  const { user } = await memberFor(guild, job.discordId);
  if (typeof user.username !== 'string' || !/^[a-z0-9._]{2,32}$/.test(user.username)) throw new Error();
  return { memberName: user.username };
}

async function trainingThread(guild, job, post) {
  const parentId = snowflake(process.env.TRAINING_CHANNEL_ID);
  const parent = await guild.channels.fetch(parentId, { force: true });
  const me = await guild.members.fetchMe({ force: true });
  if (parent?.guildId !== guild.id || parent.id !== parentId || parent.type !== ChannelType.GuildText ||
      !parent.permissionsFor(me)?.has([P.ViewChannel, P.ManageThreads, P.SendMessagesInThreads, P.ReadMessageHistory])) throw new Error();
  const matches = await findPrivateTrainingThreads(parent, job.pilotId, 10);
  if (matches.length > 1 || matches[0]?.locked) throw new Error();
  const [thread] = matches;
  if (job.step === 'thread') {
    if (job.threadId) throw new Error();
    if (thread) {
      // A matching name alone is never sufficient evidence of a thread's owner.
      const participant = await thread.members.fetch({ member: job.discordId, force: true });
      if (participant?.id !== job.discordId) throw new Error();
      return { threadId: snowflake(thread.id), existingThread: true };
    }
    if (!parent.permissionsFor(me).has(P.CreatePrivateThreads)) throw new Error();
    return post(async () => {
      const created = await parent.threads.create({ name: 'Training Case for C' + job.pilotId, autoArchiveDuration: 1440,
        type: ChannelType.PrivateThread, invitable: false, reason: 'Private pilot onboarding' });
      if (created.parentId !== parentId || created.type !== ChannelType.PrivateThread) throw new Error();
      return { threadId: snowflake(created.id), existingThread: false };
    });
  }
  if (!thread || thread.id !== snowflake(job.threadId)) throw new Error();
  return thread;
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

function welcome(job) {
  return 'Welcome <@' + job.discordId + '>! Your account is active. See <#' + guide +
    '> for ACARS setup and tell us which training path you want to start here — **Fixed Wing** or **Rotary Wing**.' +
    (job.notes ? '\n\n**Welcome note**\n' + safe(job.notes) : '');
}

async function deliverWelcome(guild, job, thread, post) {
  if (typeof job.notes !== 'string' || job.notes.length > 500) throw new Error();
  const content = welcome(job);
  const history = await thread.messages.fetch({ limit: 100 });
  const sent = history.filter(msg => msg.author?.id === guild.client.user.id && !msg.webhookId && msg.content === content);
  if (sent.size === 1) return { messageId: snowflake(sent.first().id) };
  if (sent.size || job.existingThread !== false || history.size === 100 ||
      history.some(msg => msg.author?.id === guild.client.user.id && !msg.system)) return { outcome: 'uncertain' };
  if (thread.archived) throw new Error();
  return post(async () => {
    const message = await thread.send({ content, allowedMentions: noMentions, nonce: 'wel' + job.requestId,
      enforceNonce: true, flags: MessageFlags.SuppressEmbeds });
    return { messageId: snowflake(message.id) };
  });
}

async function onboard({ db, guild, bridge }, job, post) {
  if (job.step === 'member') return verifyMember(db, guild, bridge, job);
  const actor = await reviewer(db, guild, bridge, job);
  const member = await applicant(db, guild, job);
  if (job.step === 'nickname') {
    const [first, ...last] = job.name.trim().split(/\s+/);
    const nickname = ('C' + job.pilotId + ' ' + first + ' ' + (last[0]?.[0].toUpperCase() ?? '')).trim().slice(0, 32);
    if (member.nickname !== nickname) await member.setNickname(nickname);
    return {};
  }
  if (job.step === 'cadet') {
    if (!member.roles.cache.has(cadet)) await member.roles.add(cadet);
    return {};
  }
  if (job.step === 'guest') {
    if (!member.roles.cache.has(cadet)) throw new Error();
    if (member.roles.cache.has(guest)) await member.roles.remove(guest);
    return {};
  }

  const thread = await trainingThread(guild, job, post);
  if (job.step === 'thread') return thread;
  await trainingAccess(guild, bridge, job, thread, actor);
  if (job.step === 'members') return {};
  if (job.step === 'welcome') return deliverWelcome(guild, job, thread, post);
  if (job.step !== 'stageZero' || job.stageZero !== true) throw new Error();
  const event = await instructions.saveInstruction(db, {
    source: 'stage0', pilot: { id: job.userId, pilot_id: job.pilotId }, traineeDiscordId: job.discordId,
    actor: { pilotId: job.actorPilotId, discordId: actor.id }, interactionId: job.requestId, guildId: guild.id,
  });
  const receipt = await delivery.tryInstructionDelivery(db, guild, event.event_id);
  if (receipt.state === 'uncertain') return { outcome: 'uncertain' };
  if (receipt.state !== 'complete') throw new Error();
  return {};
}

module.exports = { onboard, welcome };
