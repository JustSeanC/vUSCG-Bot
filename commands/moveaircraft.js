const { escapeMarkdown } = require('discord.js');
const { createFlightCommandBridge, commandFailure, sendCommandNotice } = require('../utils/flightCommandBridge');

module.exports = {
  name: 'moveaircraft',

  async execute({ interaction, roles, client, flightBridge = createFlightCommandBridge() }) {
    if (!roles.COMMAND_STAFF_ROLE_ID || !roles.INSTRUCTOR_PILOT_ROLE_ID) {
      return interaction.reply({ content: '❌ The staff roles are not configured.', ephemeral: true });
    }

    await interaction.deferReply({ ephemeral: true });
    const member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true }).catch(() => null);
    if (!member || ![roles.COMMAND_STAFF_ROLE_ID, roles.INSTRUCTOR_PILOT_ROLE_ID].some(id => member.roles.cache.has(id))) {
      return interaction.editReply({ content: '❌ You do not have permission to use this command.' });
    }
    const registration = interaction.options.getString('registration', true).trim().toUpperCase();
    const airport = interaction.options.getString('airport', true).trim().toUpperCase();
    const reason = interaction.options.getString('reason')?.trim() || 'No reason provided';
    const status = interaction.options.getString('status')?.trim().toUpperCase() || null;
    if (!/^[A-Z0-9-]{1,16}$/.test(registration) || !/^[A-Z0-9]{2,5}$/.test(airport) || reason.length > 250 ||
        (status !== null && !['A', 'M', 'S', 'R', 'C'].includes(status))) {
      return interaction.editReply({ content: '❌ Check the aircraft, airport, status and reason (250 characters maximum).' });
    }

    const result = await flightBridge('move', {
      request_id: interaction.id, discord_id: interaction.user.id, registration, airport, status, reason,
    });
    if (result.code !== 'committed') return interaction.editReply({ content: commandFailure(result) });
    const { from, to, status_before, status_after } = result.outcome;
    const displayReason = escapeMarkdown(reason);
    await sendCommandNotice(client, '1397078967244161224', interaction.id,
      `<@${interaction.user.id}> moved **${registration}** from **${from ?? 'UNKNOWN'}** to **${to}** for **${displayReason}**`);
    return interaction.editReply({
      content: `✅ Updated **${registration}**: **${from ?? 'UNKNOWN'}** → **${to}**` +
        (status ? `\n✅ Status: **${status_before}** → **${status_after}**` : '') + `\n📝 Reason: ${displayReason}`,
      allowedMentions: { parse: [] },
    });
  },
};
