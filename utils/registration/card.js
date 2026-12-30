const { PermissionsBitField: { Flags: P } } = require('discord.js');
const { staffAccessProof, staffProofAllows } = require('../operationsNotices');
const { noMentions, safe } = require('../training/discord');
const { snowflake } = require('../training/validation');
const { currentCard } = require('./review');

const steps = {
  member: 'member verification',
  registration: 'registration card', nickname: 'nickname', cadet: 'Cadet role', guest: 'Guest removal',
  thread: 'private training thread', members: 'thread access', welcome: 'welcome message',
  stageZero: 'Stage Zero instructions', status: 'registration status',
};

function date(value) {
  if (typeof value !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(value) ||
      !Number.isFinite(Date.parse(value))) throw new Error();
  return '<t:' + Math.floor(Date.parse(value) / 1000) + ':f>';
}

function registrationCard(job, bridge) {
  const { pilotId, name, status, cid, profile, pilotHours, discordId, incompleteStep } = job;
  const active = status !== 'pending';
  const link = /^[1-9][0-9]{5,7}$/.test(cid) && profile === 'https://stats.vatsim.net/stats/' + cid;
  const hours = link && /^(?:<1m|\d{1,6}h [0-5]\dm)$/.test(pilotHours) ? pilotHours : 'Unavailable';
  const staffEmail = !active && typeof job.staffEmail === 'string' && job.staffEmail.length <= 254 &&
    /^[^@\s<>]+@[^@\s<>]+$/.test(job.staffEmail) && safe(job.staffEmail);
  const display = !active ? 'Pending staff review' : 'Activated by ' + safe(job.actor || 'Crew Center').slice(0, 120) +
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
        { name: 'VATSIM CID', value: link ? '[' + cid + '](' + profile + ')' : 'Unavailable', inline: true },
        { name: 'VATSIM pilot hours', value: hours, inline: true },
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

async function deliverCard(guild, job, bridge, post) {
  const room = await registrationRoom(guild, bridge);
  const payload = registrationCard(job, bridge);
  if (job.step === 'registration') {
    if (job.messageId) throw new Error();
    return post(async () => {
      const message = await room.send({ ...payload, nonce: 'reg' + job.requestId, enforceNonce: true });
      if (!currentCard(message, room.id, guild.client.user.id, job.pilotId)) throw new Error();
      return { messageId: snowflake(message.id) };
    });
  }
  const message = await room.messages.fetch({ message: snowflake(job.messageId), force: true });
  if (message.id !== job.messageId || !currentCard(message, room.id, guild.client.user.id, job.pilotId)) throw new Error();
  const edited = await message.edit(payload);
  if (edited.id !== job.messageId || !currentCard(edited, room.id, guild.client.user.id, job.pilotId)) throw new Error();
  return { messageId: job.messageId };
}

module.exports = { deliverCard, registrationCard, registrationRoom, steps };
