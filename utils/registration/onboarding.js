const { ChannelType, MessageFlags, PermissionFlagsBits: P } = require('discord.js');
const { firstSyncedPilotId, formatRankNickname } = require('../../rankSync');
const { safe, noMentions } = require('../training/discord');
const { findPrivateTrainingThreads } = require('../training/threads');
const { snowflake } = require('../training/validation');
const instructions = require('../training/instructions');
const delivery = require('../training/instructionDelivery');
const { entryRank, memberFor, reviewer, applicant, trainingAccess } = require('./access');
const { registrationRoom } = require('./card');

// The same reviewed destinations and roles as /activate. No role creation or permission changes.
const cadet = '1174513529253007370';
const guest = '1174513627273887895';
const guide = '1350568038612865154';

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
  if (!job.activatedAt) throw new Error();
  const actor = await reviewer(db, guild, bridge, job);
  const member = await applicant(db, guild, job);
  if (job.step === 'nickname') {
    // Keep the existing untitled nickname outside the hourly rank sync population.
    const nickname = formatRankNickname({ pilot_id: job.pilotId, name: job.name,
      rank_id: Number(job.pilotId) >= firstSyncedPilotId ? entryRank : null });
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
  // A unique activation_key binds all attempts to one Stage Zero event. P06 owns retries.
  let event = await instructions.saveInstruction(db, {
    source: 'stage0', pilot: { id: job.userId, pilot_id: job.pilotId }, traineeDiscordId: job.discordId,
    registrationThread: thread.id,
    actor: { pilotId: job.actorPilotId, discordId: actor.id }, interactionId: job.requestId, guildId: guild.id,
  });
  const matches = e => e?.kind === 'stage0' && e.activation_key === job.userId && String(e.user_id) === job.userId &&
    String(e.public_pilot_id) === job.pilotId && e.guild_id === guild.id && e.trainee_discord_id === job.discordId;
  if (!matches(event) || event.discord_channel_id !== thread.id) throw new Error();
  if (event.discord_state === 'pending') {
    const id = event.event_id;
    await delivery.tryInstructionDelivery(db, guild, id);
    event = await instructions.instruction(db, id);
    if (!matches(event) || event.event_id !== id) throw new Error();
  }
  if (event.discord_state === 'uncertain') return { outcome: 'uncertain' };
  if (['pending', 'retry', 'sending'].includes(event.discord_state)) return { outcome: 'queued' };
  if (event.discord_state !== 'complete' || event.discord_channel_id !== thread.id ||
      typeof event.discord_message_id !== 'string' || !/^\d{17,20}$/.test(event.discord_message_id)) throw new Error();
  return {};
}

module.exports = { onboard, welcome, cadet, guest, guide };
