const { acknowledge } = require('../utils/interactionResponses');
const { MessageFlags, EmbedBuilder } = require('discord.js');
const metadata = require('./metadata');
const { isTourCommandAvailable } = require('./aviationTours');
const { instructorEnabled } = require('../utils/training/managed');
const { canView, accessLabel } = metadata;

module.exports = { name: 'help', async execute({ interaction, hasRole, roles }) {
  await acknowledge(interaction, 'deferReply', { flags: MessageFlags.Ephemeral });
  const groups = {};
  for (const [name, item] of Object.entries(metadata)) {
    if (typeof item !== 'object' || !item.category || !isTourCommandAvailable(name) || !canView(item.access, hasRole, roles)) continue;
    let examples = `Example: \`${item.usage}\``;
    const staff = hasRole(roles.COMMAND_STAFF_ROLE_ID) || hasRole(roles.INSTRUCTOR_PILOT_ROLE_ID);
    if (name === 'training' && instructorEnabled()) {
      examples += '\nUse `/training request` to ask an instructor to review your own training request privately.';
      if (staff) examples += '\nUse `/training manage` with a pilot number and program. Add `pirep_id` for a specific flight.';
    }
    if (staff && ['myactivity', 'myairports', 'mycgas', 'mybases'].includes(name)) {
      const example = name === 'myairports' ? '/myairports pilot_id:3015' : `/${name} user:@Pilot`;
      examples += `\nStaff lookup: \`${example}\``;
    }
    (groups[item.category] ||= []).push(`**/${name}**${accessLabel(item.access)}\n${item.description}\n${examples}`);
  }
  const embed = new EmbedBuilder().setTitle('vUSCG Bot Help').setColor(0x3498db)
    .setDescription('Commands shown below match your current roles. Permission checks are still enforced when commands run.');
  for (const [category, entries] of Object.entries(groups)) {
    let field = '';
    let title = category;
    for (const entry of entries) {
      if (field && field.length + 2 + entry.length > 1024) {
        embed.addFields({ name: title, value: field });
        title = `${category} (continued)`;
        field = '';
      }
      field += (field ? '\n\n' : '') + entry;
    }
    embed.addFields({ name: title, value: field });
  }
  return interaction.editReply({ embeds: [embed] });
}};
