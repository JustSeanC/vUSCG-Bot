// Discord-side registration preflight. No gateway login, member search, messages,
// worker, command changes or Crew Center calls. Never print configuration or errors.
const { readFileSync } = require('node:fs');
const { Client, ClientUser, Routes, ChannelType, PermissionsBitField, PermissionFlagsBits: P } = require('discord.js');
const { createRegistrationBridge } = require('../utils/registration/bridge');
const { registrationRoom } = require('../utils/registration/card');
const { trainingLead, memberFor } = require('../utils/registration/access');
const { cadet, guest, guide } = require('../utils/registration/onboarding');
const { snowflake } = require('../utils/training/validation');

// Check a member with the single designated role plus @everyone, including
// channel overrides. Never assume that the pilot also holds unrelated roles.
function canRead(room, role, ...extra) {
  if (!role) return false;
  const permissions = new PermissionsBitField([room.guild.roles.everyone.permissions, role.permissions]);
  return room.rolePermissions({ id: role.id, permissions }, true).has([P.ViewChannel, P.ReadMessageHistory, ...extra]);
}

function checkApproval(approved, bridge, env) {
  // Requiring a separate approved set catches a room AND config widened together.
  if (approved.guildId !== bridge.guildId || approved.botId !== snowflake(env.CLIENT_ID) ||
      approved.crewOrigin !== new URL(env.OC_TRAINING_MANAGED_BRIDGE_ORIGIN).origin ||
      approved.registrationChannelId !== bridge.channelId || approved.commandRoleId !== bridge.commandRole ||
      !Array.isArray(approved.readerRoleIds) || approved.readerRoleIds.length !== bridge.access.length ||
      !bridge.access.every(id => approved.readerRoleIds.includes(id)) ||
      bridge.access.includes(cadet) || bridge.access.includes(guest) ||
      (approved.dynoAccess ?? '') !== (bridge.dynoAccess ?? '')) throw Error();
  if (bridge.dynoAccess) {
    const [guild, channel, role, bot, ...extra] = bridge.dynoAccess.split(':');
    if (extra.length || guild !== bridge.guildId || channel !== bridge.channelId ||
        !snowflake(role) || !snowflake(bot) || bridge.access.includes(role)) throw Error();
  }
}

async function checkRegistrationAccess(client, env, approved) {
  const result = { registrationEnabled: env.OC_REGISTRATION_ENABLED === 'true', audienceVerified: false };
  let step = 'approved settings file';
  try {
    if (!approved || typeof approved !== 'object') throw Error();
    step = 'registration and managed bridge settings';
    if (![undefined, '', 'true', 'false'].includes(env.OC_REGISTRATION_ENABLED) || !env.DISCORD_TOKEN) throw Error();
    // Validate the proposed registration switch in a copy. No requests use this bridge.
    const bridge = createRegistrationBridge({ ...env, OC_REGISTRATION_ENABLED: 'true' });
    if (!bridge) throw Error();
    step = 'approved server, bot, Crew Center, registration channel and staff readers';
    checkApproval(approved, bridge, env);
    step = 'approved training channel and instructor role';
    const parentId = snowflake(env.TRAINING_CHANNEL_ID);
    const instructorId = snowflake(env.INSTRUCTOR_PILOT_ROLE_ID);
    if (parentId !== approved.trainingChannelId || parentId === bridge.channelId ||
        instructorId !== approved.instructorRoleId || [cadet, guest, bridge.guildId].includes(instructorId)) throw Error();

    step = 'bot identity and server';
    client.rest.setToken(env.DISCORD_TOKEN);
    const bot = await client.rest.get(Routes.user());
    if (bot.id !== approved.botId || bot.bot !== true) throw Error();
    client.user = new ClientUser(client, bot);
    const guild = await client.guilds.fetch({ guild: bridge.guildId, withCounts: false, force: true });
    if (guild.id !== bridge.guildId) throw Error();

    step = 'private registration channel, staff readers and bot permissions';
    // The same fresh channel, owner, managed exception and exact role proof as every card.
    const room = await registrationRoom(guild, bridge);
    const roles = guild.roles.cache;
    const me = guild.members.me;
    if (!me || me.isCommunicationDisabled() || !canRead(room, roles.get(bridge.commandRole))) throw Error();
    if (bridge.dynoAccess) {
      const [, , role, allowedBot] = bridge.dynoAccess.split(':');
      const exception = roles.get(role);
      if (!exception?.managed || exception.tags?.botId !== allowedBot || !exception.permissions.has(P.Administrator)) throw Error();
    }
    result.audienceVerified = true;

    step = 'nickname permissions and Cadet and Guest role order';
    if (!me.permissions.has([P.ManageNicknames, P.ManageRoles]) ||
        !roles.get(cadet)?.editable || !roles.get(guest)?.editable) throw Error();

    step = 'training lead and instructor access';
    const lead = await memberFor(guild, trainingLead);
    const instructor = roles.get(instructorId);
    if (!instructor || instructor.managed || !(lead.roles.cache.has(instructorId) || lead.roles.cache.has(bridge.commandRole))) throw Error();
    const parent = await guild.channels.fetch(parentId, { force: true });
    if (parent?.id !== parentId || parent.guildId !== guild.id || parent.type !== ChannelType.GuildText ||
        !parent.permissionsFor(lead)?.has([P.ViewChannel, P.ReadMessageHistory]) ||
        ![instructor, roles.get(cadet), roles.get(bridge.commandRole)].every(reader => canRead(parent, reader)) ||
        !parent.permissionsFor(instructor)?.has(P.ViewChannel) ||
        !(parent.permissionsFor(instructor).has(P.ManageThreads) || lead.roles.cache.has(instructorId))) throw Error();

    step = 'Cadet replies in the private training thread';
    if (!canRead(parent, roles.get(cadet), P.SendMessagesInThreads)) throw Error();
    step = 'private thread creation and Stage Zero delivery';
    if (env.TRAINING_INSTRUCTION_DELIVERY_ENABLED === 'false' ||
        !parent.permissionsFor(me)?.has([P.ViewChannel, P.CreatePrivateThreads, P.ManageThreads, P.ReadMessageHistory,
          P.SendMessagesInThreads, P.EmbedLinks, P.AttachFiles])) throw Error();
    step = 'Cadet access to the welcome guide';
    const guideRoom = await guild.channels.fetch(guide, { force: true });
    if (guideRoom?.id !== guide || guideRoom.guildId !== guild.id || !canRead(guideRoom, roles.get(cadet))) throw Error();
    return result;
  } catch {
    return { ...result, unverified: step };
  }
}

if (require.main === module) {
  require('dotenv').config({ quiet: true });
  const client = new Client({ intents: [], rest: { retries: 0, timeout: 8000, rejectOnRateLimit: () => true } });
  let approved;
  try {
    if (process.argv.length === 3) approved = JSON.parse(readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, ''));
  } catch { /* Report only the failed check. */ }
  checkRegistrationAccess(client, process.env, approved).then(result => {
    console.log(JSON.stringify(result));
    if (result.unverified) process.exitCode = 1;
  });
}

module.exports = { checkRegistrationAccess };
