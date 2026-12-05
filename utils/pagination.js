const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { acknowledge, privateReply, runInteraction } = require('./interactionResponses');

async function sendEphemeralPages(interaction, { pageCount, render, id, timeout = 5 * 60 * 1000 }) {
  let page = 0;
  let rendering = false;
  let closed = false;
  const controls = current => pageCount <= 1 ? [] : [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${id}:prev`).setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(current === 0),
    new ButtonBuilder().setCustomId(`${id}:next`).setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(current === pageCount - 1)
  )];
  const message = await interaction.editReply({ ...(await render(page)), components: controls(page) });
  if (pageCount <= 1 || !message?.createMessageComponentCollector) return;
  const collector = message.createMessageComponentCollector({ time: timeout });
  collector.on('collect', button => runInteraction(button, 'Results pagination failed', async () => {
    if (button.user.id !== interaction.user.id) return privateReply(button, 'Only the requester can use these buttons.');
    if (closed || rendering) return privateReply(button, 'Wait for the current page or open the command again.');
    rendering = true;
    try {
      await acknowledge(button, 'deferUpdate');
      const next = Math.max(0, Math.min(pageCount - 1, page + (button.customId.endsWith(':next') ? 1 : -1)));
      const content = await render(next);
      if (closed) return;
      await button.editReply({ ...content, components: controls(next) });
      page = next;
    } finally {
      rendering = false;
    }
  }));
  collector.on('end', async () => {
    closed = true;
    try { await interaction.editReply({ components: [] }); } catch {}
  });
}

module.exports = { sendEphemeralPages };
