const { acknowledge } = require('../utils/interactionResponses');
const { MessageFlags, SlashCommandBuilder } = require('discord.js');
const { openPilotOps } = require('../utils/training/operationsDiscord');
const { TrainingError } = require('../utils/training/validation');
const { noMentions } = require('../utils/training/discord');

const definition = new SlashCommandBuilder().setName('pilot')
  .setDescription('Open the private vUSCG Training Operations Center')
  .addSubcommand(sub => sub.setName('manage').setDescription('Manage training for a vUSCG pilot')
    .addIntegerOption(option => option.setName('pilot_id').setDescription('Public vUSCG pilot number')
      .setMinValue(1).setMaxValue(999999999999999).setRequired(true)))
  .addSubcommand(sub => sub.setName('roster').setDescription('Browse the staff training roster and reports'));

async function execute(ctx) {
  try {
    return await openPilotOps(ctx);
  } catch (error) {
    if (!(error instanceof TrainingError)) throw error;
    return acknowledge(ctx.interaction, 'reply', { content: error.message, flags: MessageFlags.Ephemeral, allowedMentions: noMentions });
  }
}

module.exports = { name: 'pilot', definition, execute };
