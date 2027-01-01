const { PermissionsBitField: { Flags: P } } = require('discord.js');
const { staffAccessProof, staffProofAllows } = require('../operationsNotices');
const { noMentions, safe } = require('../training/discord');
const { snowflake } = require('../training/validation');

const pending = 'Pending staff review';
const steps = {
  member: 'member verification', hours: 'VATSIM pilot hours',
  registration: 'registration card', nickname: 'nickname', cadet: 'Cadet role', guest: 'Guest removal',
  thread: 'private training thread', members: 'thread access', welcome: 'welcome message',
  stageZero: 'Stage Zero instructions', status: 'registration status',
};

function currentCard(message, channelId, botId, pilotId) {
  return message?.channelId === channelId && message.author?.id === botId && !message.webhookId &&
    message.embeds?.length === 1 && message.embeds[0].footer?.text === 'Pilot registration · C' + pilotId;
}

function date(value) {
  if (typeof value !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(value) ||
      !Number.isFinite(Date.parse(value))) throw new Error();
  return '<t:' + Math.floor(Date.parse(value) / 1000) + ':f>';
}

function validObservation(utc) {
  return typeof utc === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(utc) &&
    Number.isFinite(Date.parse(utc)) && new Date(utc).toISOString().slice(0, 19) === utc.slice(0, 19);
}

function vatsimFields({ cid, profile, pilotHours, pilotHoursAt, status }) {
  const link = typeof cid === 'string' && /^[1-9][0-9]{5,7}$/.test(cid) &&
    profile === 'https://stats.vatsim.net/stats/' + cid;
  let hours = 'Unavailable';
  if (link && status === 'pending' && typeof pilotHours === 'string' &&
      /^(?:<1m|\d{1,6}h [0-5]\dm|1000000h 00m)$/.test(pilotHours)) {
    if (pilotHoursAt == null) hours = pilotHours;
    else if (validObservation(pilotHoursAt)) hours = pilotHours + ' · Checked ' + date(pilotHoursAt);
  }
  return [
    { name: 'VATSIM CID', value: link ? '[' + cid + '](' + profile + ')' : 'Unavailable', inline: true },
    { name: 'VATSIM pilot hours', value: hours, inline: true },
  ];
}

function registrationCard(job, bridge) {
  const { pilotId, name, status, discordId, incompleteStep } = job;
  const active = status !== 'pending';
  const staffEmail = !active && typeof job.staffEmail === 'string' && job.staffEmail.length <= 254 &&
    /^[^@\s<>]+@[^@\s<>]+$/.test(job.staffEmail) && safe(job.staffEmail);
  const display = !active ? pending : 'Activated by ' + safe(job.actor || 'Crew Center').slice(0, 120) +
    ' · ' + date(job.activatedAt) + '\n' + (status === 'active' ? 'Onboarding complete' :
      'Onboarding pending • ' + (Object.hasOwn(steps, incompleteStep) ? steps[incompleteStep] : 'check Crew Center'));
  if (job.url !== bridge.pilotUrl(pilotId)) throw new Error();
  return {
    embeds: [{
      title: 'C' + pilotId + ' · ' + safe(name).slice(0, 150), color: active ? 0x00548d : 0xdb5700,
      description: display,
      fields: [
        { name: 'Registered', value: date(job.registeredAt), inline: true },
        { name: 'Discord', value: discordId ? '<@' + snowflake(discordId) + '>' : 'Choose during review', inline: true },
        ...vatsimFields(job),
        ...(staffEmail ? [{ name: 'Applicant email', value: staffEmail }] : []),
      ],
      footer: { text: 'Pilot registration · C' + pilotId },
    }],
    components: [{ type: 1, components: [
      { type: 2, style: 1, custom_id: 'reg:' + pilotId, label: active ? 'Activated' : 'Activate Pilot', disabled: active },
      { type: 2, style: 5, url: job.url, label: 'View in Crew Center' },
    ] }],
    allowedMentions: noMentions,
  };
}

async function registrationRoom(guild, bridge) {
  const fresh = await guild.fetch();
  const [room, roles, me, owner] = await Promise.all([
    guild.channels.fetch(bridge.channelId, { force: true }), guild.roles.fetch(), guild.members.fetchMe({ force: true }),
    guild.members.fetch({ user: fresh.ownerId, force: true }),
  ]);
  if (room?.id !== bridge.channelId || room.guildId !== bridge.guildId || owner?.id !== fresh.ownerId ||
      me?.id !== guild.client.user.id ||
      !room.permissionsFor(me)?.has([P.ViewChannel, P.ReadMessageHistory, P.SendMessages, P.EmbedLinks]) ||
      !staffProofAllows(staffAccessProof(room, roles, me.id, owner, bridge.dynoAccess), bridge.access)) throw new Error();
  return room;
}

// A previously posted card can outlive verification. Remove the old value in place without
// rebuilding the applicant, changing the controls or sending a new message.
function hoursField(embed) {
  if (embed.description !== pending || !Array.isArray(embed.fields)) throw new Error();
  const readings = embed.fields.filter(field => field.name === 'VATSIM pilot hours');
  if (readings.length !== 1) throw new Error();
  return readings[0];
}

async function clearReading(message) {
  const embed = message.embeds[0];
  if (hoursField(embed).value === 'Unavailable') return message;
  const original = embed.toJSON ? embed.toJSON() : embed;
  const fields = original.fields.map(field => field.name === 'VATSIM pilot hours'
    ? { ...field, value: 'Unavailable' } : field);
  const edited = await message.edit({ embeds: [{ ...original, fields }], allowedMentions: noMentions });
  if (hoursField(edited.embeds[0]).value !== 'Unavailable') throw new Error();
  return edited;
}

async function deliverCard(guild, job, bridge, post) {
  const room = await registrationRoom(guild, bridge);
  if (job.step === 'registration') {
    if (job.messageId) throw new Error();
    const payload = registrationCard(job, bridge);
    return post(async () => {
      const message = await room.send({ ...payload, nonce: 'reg' + job.requestId, enforceNonce: true });
      if (!currentCard(message, room.id, guild.client.user.id, job.pilotId)) throw new Error();
      return { messageId: snowflake(message.id) };
    });
  }
  const message = await room.messages.fetch({ message: snowflake(job.messageId), force: true });
  if (message.id !== job.messageId || !currentCard(message, room.id, guild.client.user.id, job.pilotId)) throw new Error();
  // A delayed reading must never turn a completed registration back into a pending one.
  const clearOnly = job.step === 'hours' && job.clearOnly === true;
  if (job.step === 'hours' && (message.embeds[0].description !== pending ||
      (!clearOnly && job.status !== 'pending'))) throw new Error();
  const edited = clearOnly
    ? await clearReading(message) : await message.edit(registrationCard(job, bridge));
  if (edited.id !== job.messageId || !currentCard(edited, room.id, guild.client.user.id, job.pilotId)) throw new Error();
  return { messageId: job.messageId };
}

module.exports = { deliverCard, registrationCard, registrationRoom, currentCard, vatsimFields, steps };
