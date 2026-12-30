const { SlashCommandBuilder } = require('discord.js');

// The full command list and the scoped /activate update use the same definition.
function activationCommand(sharedRegistration) {
  return new SlashCommandBuilder()
    .setName('activate')
    .setDescription('Activate a user and open a training thread')
    .addIntegerOption(option => option.setName('pilot_id')
      .setDescription('Pilot ID (e.g., 1234)')
      .setRequired(true))
    .addUserOption(option => option.setName('user')
      .setDescription(sharedRegistration ? 'Only needed when the pilot has no verified Discord link' : 'Discord user to activate')
      .setRequired(!sharedRegistration))
    .addStringOption(option => {
      if (sharedRegistration) option.setMaxLength(500);
      return option.setName('notes')
        .setDescription('Optional welcome note. Visible to the pilot and staff in a new training thread.')
        .setRequired(false);
    })
    .addStringOption(option => option.setName('low_hours')
      .setDescription(sharedRegistration ? 'Send Stage Zero instructions? Leave blank to choose during review.' :
        'Send Stage Zero instructions? Leave blank to skip. Staff decide for each pilot.')
      .setRequired(false)
      .addChoices({ name: 'Yes, send Stage Zero instructions', value: 'yes' }))
    .toJSON();
}

module.exports = { activationCommand };
