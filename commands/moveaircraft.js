const { escapeMarkdown, MessageFlags } = require('discord.js');
const { createFlightCommandBridge, commandFailure, sendCommandNotice } = require('../utils/flightCommandBridge');
const { acknowledge, privateReply, verifyStaff } = require('../utils/interactionResponses');

module.exports = {
  name: 'moveaircraft',

  async execute({ interaction, roles, client, flightBridge = createFlightCommandBridge() }) {
    if (!roles.COMMAND_STAFF_ROLE_ID || !roles.INSTRUCTOR_PILOT_ROLE_ID) {
      return privateReply(interaction, '❌ The staff roles are not configured.');
    }

    await acknowledge(interaction, 'deferReply', { flags: MessageFlags.Ephemeral });
    if (!await verifyStaff(interaction, [roles.COMMAND_STAFF_ROLE_ID, roles.INSTRUCTOR_PILOT_ROLE_ID])) return;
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
    const { from, to, status_before, status_after, registration: tail = registration } = result.outcome;
    const displayReason = escapeMarkdown(reason);
    try {
      return await interaction.editReply({
        content: `✅ Updated **${tail}**: **${from ?? 'UNKNOWN'}** → **${to}**` +
          (status ? `\n✅ Status: **${status_before}** → **${status_after}**` : '') + `\n📝 Reason: ${displayReason}`,
        allowedMentions: { parse: [] },
      });
    } finally {
      await sendCommandNotice(client, '1397078967244161224', interaction.id,
        `<@${interaction.user.id}> moved **${tail}** from **${from ?? 'UNKNOWN'}** to **${to}** for **${displayReason}**`);
    }
  },
};
