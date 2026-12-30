const { createHash } = require('node:crypto');
const { ChannelType, PermissionFlagsBits: P, ButtonStyle, escapeMarkdown } = require('discord.js');
const { trainingReviewUrl } = require('./coveredReview');
const { findTrainingThread, instructorCanRead } = require('./threads');
const { instructorProgram } = require('./programPolicy');
const { revisionOf } = require('../pirepReview');
const { validPirepId } = require('../pirepBridge');
const { PIREP_STATE } = require('../pirepEvidence');

const snowflake = id => typeof id === 'string' && /^[1-9]\d{15,19}$/.test(id);
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const recording = { not_required: 'Not required', required: 'Required · not yet available',
  available: 'Available in Training Center', unavailable: 'Unavailable · check Training Center' };
const states = { [PIREP_STATE.PENDING]: 'Pending', [PIREP_STATE.ACCEPTED]: 'Approved', [PIREP_STATE.REJECTED]: 'Rejected' };
const marker = id => 'Training review · PIREP ' + id;
const clean = value => escapeMarkdown(String(value ?? '').replace(/[\p{C}<>@]/gu, ' ').trim().slice(0, 320)) || 'Unavailable';
const label = value => typeof value === 'string' && value.trim() && value.length <= 320 && !/\p{C}/u.test(value);

function eligible(rec, status) {
  const training = status?.training;
  return validPirepId(rec.pirep_id) && status?.revision === revisionOf(rec) && Object.hasOwn(states, status.state) &&
    status.state === rec.state && (status.state !== PIREP_STATE.PENDING || status.reason === 'managed_review') &&
    training?.user_id === String(rec.user_id) && /^[1-9]\d{0,19}$/.test(training.user_id) &&
    /^\d{1,15}$/.test(rec.pilot_id) && label(training.program) && label(training.lesson) &&
    Object.hasOwn(recording, training.recording) && ['pending', 'recorded'].includes(training.evaluation);
}

function trainingCard(rec, status, url, ping) {
  const { training, state } = status;
  const duration = Number(rec.flight_time);
  const pending = state === PIREP_STATE.PENDING && training.evaluation === 'pending';
  return {
    content: ping && pending ? '<@&' + ping + '> Instructor review requested.' : null,
    allowedMentions: { parse: [], roles: ping && pending ? [ping] : [], users: [], repliedUser: false },
    embeds: [{
      title: pending ? 'Training flight · Review pending' : 'Training flight · ' + states[state] + ' PIREP',
      description: pending ? 'Instructors can review this flight in Crew Center. The pilot can check Training Center for the next available lesson.'
        : state === PIREP_STATE.ACCEPTED && training.evaluation === 'pending'
          ? 'Flight credit approved. Your instructor still needs to evaluate the lesson.'
          : 'Evaluation and PIREP approval are separate. Open Training Center for the current record.',
      fields: [
        { name: 'Pilot', value: 'C' + rec.pilot_id, inline: true },
        { name: 'Program', value: clean(training.program), inline: true },
        { name: 'Lesson', value: clean(training.lesson) },
        { name: 'Aircraft', value: clean(rec.registration) + (rec.aircraft_icao ? ' · ' + clean(rec.aircraft_icao) : ''), inline: true },
        { name: 'Route', value: clean(rec.dpt_airport_id) + ' → ' + clean(rec.arr_airport_id), inline: true },
        { name: 'Flight time', value: Number.isSafeInteger(duration) && duration >= 0 ? duration + ' min' : 'Unavailable', inline: true },
        { name: 'Submitted', value: '<t:' + Math.floor(Number(rec.submitted_ts)) + ':F>' },
        { name: 'Recording', value: recording[training.recording], inline: true },
        { name: 'Evaluation', value: training.evaluation === 'recorded' ? 'Recorded' : 'Pending', inline: true },
        { name: 'PIREP', value: states[state], inline: true },
      ],
      footer: { text: marker(rec.pirep_id) },
    }],
    components: [{ type: 1, components: [{ type: 2, style: ButtonStyle.Link, label: 'Review Flight', url }] }],
  };
}

// The private thread must still contain this pilot and no unrelated members.
// Check the configured instructor role, never a role supplied by a report.
async function caseRoom(guild, rec, opts) {
  const recipient = rec.discord_id;
  if (!snowflake(recipient) || !snowflake(opts.trainingChannelId)) return null;
  const parent = await guild.channels.fetch(opts.trainingChannelId, { force: true });
  if (parent?.id !== opts.trainingChannelId || parent.guildId !== guild.id || parent.type !== ChannelType.GuildText) return null;
  const room = await findTrainingThread(parent, { pilotId: rec.pilot_id, discordId: recipient }, 5);
  if (!snowflake(room?.id) || room.guildId !== guild.id || room.archived !== false || room.locked !== false) return null;
  const member = await guild.members.fetch({ user: recipient, force: true });
  if (member?.id !== recipient || member.user?.bot || member.partial || member.pending ||
      !room.permissionsFor(member)?.has([P.ViewChannel, P.ReadMessageHistory])) return null;
  return room;
}

async function privateAudience(guild, room, recipient, bot, roles) {
  const audience = await room.members.fetch({ withMember: true, limit: 100 });
  if (!audience.has(recipient) || audience.size >= 100) return null;
  for (const participant of audience.values()) {
    if ([recipient, bot].includes(participant.id)) continue;
    // ThreadMember.guildMember can retain an earlier instructor after a list
    // response omits member data. Verify each observer independently.
    if (!snowflake(participant.id) || participant.partial) return null;
    const observer = await guild.members.fetch({ user: participant.id, force: true, cache: false });
    if (observer?.id !== participant.id || observer.guild.id !== guild.id || observer.user.id !== participant.id ||
        observer.user.bot !== false || observer.partial || observer.pending ||
        !roles.some(role => observer.roles.cache.has(role))) return null;
  }
  return audience;
}

async function route(guild, rec, opts, staffChannel, kind) {
  const roles = opts.reviewerRoles ?? [process.env.INSTRUCTOR_PILOT_ROLE_ID, process.env.COMMAND_STAFF_ROLE_ID];
  const instructor = opts.instructorRoleId ?? process.env.INSTRUCTOR_PILOT_ROLE_ID;
  if (guild.id !== opts.guildId || !snowflake(opts.client.user?.id)) return null;
  const own = await guild.members.fetchMe({ force: true });
  if (own?.id !== opts.client.user.id || own.partial || own.pending || own.isCommunicationDisabled?.()) return null;
  // Refresh all role permissions used by permissionsFor, including the bot's.
  const available = await guild.roles.fetch();
  const reviewers = roles.filter(id => snowflake(id) && id !== guild.id && available.has(id));
  const role = reviewers.includes(instructor) ? available.get(instructor) : null;
  if (kind !== 'staff') {
    const room = await caseRoom(guild, rec, opts).catch(() => null);
    if (room) {
      const rights = room.permissionsFor(own);
      if (rights?.has([P.ViewChannel, P.ReadMessageHistory, P.SendMessagesInThreads, P.EmbedLinks])) {
        const audience = await privateAudience(guild, room, rec.discord_id, own.id, reviewers).catch(() => null);
        if (audience && (audience.has(own.id) || rights.has(P.ManageThreads)) &&
            await instructorCanRead(guild, room, role, instructor, audience, rec.discord_id).catch(() => false)) {
          const canMention = rights.has(P.MentionEveryone);
          return { room, kind: 'thread', canMention, ping: role.mentionable || canMention ? instructor : null };
        }
      }
    }
  }
  if (kind === 'thread') return null;
  const room = await staffChannel();
  if (!room || room.id !== opts.fallbackChannelId || room.guildId !== guild.id) return null;
  const rights = room.permissionsFor(own);
  if (!rights?.has([P.ViewChannel, P.ReadMessageHistory, P.SendMessages, P.EmbedLinks])) return null;
  const mention = role && role.id === instructor && !role.managed && room.permissionsFor(role)?.has(P.ViewChannel) &&
    (role.mentionable || rights.has(P.MentionEveryone));
  return { room, kind: 'staff', canMention: rights.has(P.MentionEveryone), ping: mention ? instructor : null };
}

// A notification role never authorizes access. The private destination must
// already be verified independently, even when the role lookup is unavailable.
async function programMention(guild, room, opts, program, trainee) {
  if (!instructorProgram(program)) return null;
  try {
    const proof = await opts.programReviews?.roleFor(guild, room, program, trainee);
    const role = proof?.role;
    if (!snowflake(role) || BigInt(role) > 0xffffffffffffffffn ||
        [guild.id, opts.instructorRoleId, opts.commandRoleId, process.env.INSTRUCTOR_PILOT_ROLE_ID,
          process.env.COMMAND_STAFF_ROLE_ID, ...(opts.reviewerRoles ?? [])].includes(role)) return null;
    return typeof proof.canReadIn === 'function' ? proof : null;
  } catch {
    return null;
  }
}

function ownMessage(message, room, bot, id) {
  return snowflake(message?.id) && (!id || message.id === id) && message.channelId === room.id &&
    message.author?.id === bot && !message.webhookId && !message.attachments?.size && message.embeds?.length === 1;
}

function exactCard(message, room, bot, report, url, id) {
  const row = message?.components?.[0];
  return ownMessage(message, room, bot, id) && message.embeds[0].footer?.text === marker(report) &&
    message.components?.length === 1 && row?.components?.length === 1 &&
    row.components[0].style === ButtonStyle.Link && row.components[0].label === 'Review Flight' &&
    !row.components[0].disabled && row.components[0].url === url;
}

function showsCard(message, expected) {
  const [embed] = message.embeds;
  const [card] = expected.embeds;
  return embed.title === card.title && embed.description === card.description && embed.fields?.length === card.fields.length &&
    card.fields.every((field, i) => field.name === embed.fields[i].name && field.value === embed.fields[i].value);
}

async function fetchMessage(room, id) {
  return room.messages.fetch({ message: id, force: true, cache: false });
}

function validTrainingReceipt(entry) {
  const t = entry.training;
  return t && ['staff', 'thread'].includes(t.kind) && /^[a-f0-9]{64}$/.test(t.binding) && /^[a-f0-9]{64}$/.test(entry.fingerprint) &&
    Object.hasOwn(states, t.state) && snowflake(entry.channelId) && (entry.reserved || snowflake(entry.messageId)) &&
    (!t.previousStaff || (snowflake(t.previousStaff.channelId) && snowflake(t.previousStaff.messageId)));
}

// Only the single-report operator action may create a missing historical thread
// card. A prior staff card remains separately identifiable for its resolution.
async function syncTrainingCard({ opts, guild, rec, status, existing, staffChannel, refresh, persist, mode }) {
  const id = rec.pirep_id;
  const repair = mode === 'check' || mode === 'deliver';
  const url = trainingReviewUrl(id, opts.reviewOrigin || process.env.OC_TRAINING_MANAGED_BRIDGE_ORIGIN || opts.pirepBaseUrl);
  if (!url || !eligible(rec, status) || !Number.isFinite(Number(rec.submitted_ts)) || Number(rec.submitted_ts) <= 0) return 'unverified';
  if (repair && (status.state !== PIREP_STATE.PENDING || status.training.evaluation !== 'pending')) return 'not-outstanding';
  if (!repair && !existing?.training && (status.state !== PIREP_STATE.PENDING ||
      !Number.isSafeInteger(opts.trainingSince) || Number(rec.submitted_ts) <= opts.trainingSince)) return 'historical';
  const bot = opts.client.user.id;
  const expected = trainingCard(rec, status, url);
  const fingerprint = digest([status.revision, expected]);
  const binding = kind => digest([opts.guildId, bot, id, rec.user_id, rec.pilot_id, kind === 'thread' ? rec.discord_id : null]);
  if (existing?.training && existing.training.binding !== binding(existing.training.kind)) return 'identity-changed';
  if (!repair && existing?.training && !existing.reserved && existing.fingerprint === fingerprint) return 'unchanged';
  if (existing?.reserved && !existing.training) return 'uncertain';

  const priorStaff = repair && existing && !existing.training && existing.channelId === opts.fallbackChannelId;
  const target = await route(guild, rec, opts, staffChannel, repair ? 'thread' : existing?.training?.kind);
  if (!target) return 'no-private-destination';
  const { room, kind } = target;
  let previousStaff = existing?.training?.previousStaff;
  if (priorStaff) {
    if (existing.reserved) return 'uncertain';
    const staff = await staffChannel();
    if (!staff || staff.id !== existing.channelId) return 'unverified';
    const prior = await fetchMessage(staff, existing.messageId);
    if (!ownMessage(prior, staff, bot, existing.messageId) || prior.embeds[0].footer?.text !== 'PIREP: ' + id) return 'unverified';
    previousStaff = { channelId: existing.channelId, messageId: existing.messageId };
  } else if (existing && room.id !== existing.channelId) return 'destination-changed';

  const receipt = { kind, binding: binding(kind), state: status.state, ...(previousStaff && { previousStaff }) };
  let message;
  if (existing && !priorStaff && !existing.reserved) {
    message = await fetchMessage(room, existing.messageId);
    if (!exactCard(message, room, bot, id, url, existing.messageId)) return 'unverified';
    if (existing.fingerprint === fingerprint) return showsCard(message, expected) ? 'verified' : 'unverified';
  } else if (existing?.reserved || repair) {
    const history = await room.messages.fetch({ limit: 100, cache: false });
    const matches = history.filter(item => exactCard(item, room, bot, id, url));
    const candidates = history.filter(item => item.author?.id === bot &&
      item.embeds?.some(embed => [marker(id), 'PIREP: ' + id].includes(embed.footer?.text)));
    if (matches.size > 1 || candidates.size !== matches.size) return 'uncertain';
    message = matches.first();
    const coversFiling = history.some(item => item.createdTimestamp < Number(rec.submitted_ts) * 1000);
    if (!message && (existing?.reserved || (history.size >= 100 && !coversFiling))) return 'uncertain';
    if (message && !existing?.reserved && !showsCard(message, expected)) return 'unverified';
  }
  // Keep the pre-cutover instructor mention only for an unconfigured watcher.
  // A configured watcher never falls back to a broader role, including on repair.
  const legacy = opts.programReviews === undefined && process.env.OC_TRAINING_REVIEW_ROLES_ENABLED === undefined;
  const program = status.training.program_id;
  const mention = !legacy && mode === 'watch' && !existing && status.state === PIREP_STATE.PENDING &&
    status.training.evaluation === 'pending' ? await programMention(guild, room, opts, program, rec.discord_id) : null;
  // This final native read binds the current pilot, Discord link, state and
  // revision after the network lookups, then rechecks signed evidence.
  if (!await refresh() || status.training.program_id !== program) return 'changed';
  // Thread membership and staff access can change during the network reads.
  // Check only the chosen audience, without redirecting a pending write.
  const needsWrite = !message || !showsCard(message, expected);
  const current = needsWrite ? await route(guild, rec, opts, staffChannel, kind).catch(() => null) : target;
  if (current?.kind !== kind || current.room.id !== room.id) return 'no-private-destination';
  if (mode === 'check') return message ? 'found' : 'ready';
  if (message) {
    if (needsWrite) {
      const edited = await message.edit(expected);
      if (!exactCard(edited, room, bot, id, url, message.id) || !showsCard(edited, expected)) return 'uncertain';
    }
  } else {
    let ping = legacy ? current.ping : null;
    if (mention && current.canMention) {
      try {
        if (await mention.canReadIn(current.room) === true) ping = mention.role;
      } catch { /* Deliver the verified private card silently. */ }
    }
    persist({ channelId: room.id, reserved: true, training: receipt, fingerprint });
    const nonce = digest(['training-review', id, room.id]).slice(0, 25);
    message = await current.room.send({ ...trainingCard(rec, status, url, ping), nonce, enforceNonce: true });
    if (!exactCard(message, room, bot, id, url) || !showsCard(message, expected)) return 'uncertain';
  }
  persist({ channelId: room.id, messageId: message.id, training: receipt, fingerprint });
  return 'confirmed';
}

module.exports = { syncTrainingCard, validTrainingReceipt, privateAudience };
