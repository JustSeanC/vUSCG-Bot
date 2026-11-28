const { validPirepId } = require('../pirepBridge');
const { openPirepEvaluation } = require('./operationsDiscord');
const { currentGuild, privateReply } = require('./operationsDiscord/session');

function handlePirepTraining(ctx) {
  const { interaction } = ctx;
  if (!currentGuild(interaction)) return privateReply(interaction, 'Training is available only in the configured vUSCG server.');
  const id = interaction.customId.slice('pirep-training:'.length);
  const footer = interaction.message.embeds?.[0]?.footer?.text;
  if (!validPirepId(id) || interaction.message.author?.id !== interaction.client.user?.id ||
      !(footer === `PIREP: ${id}` || footer?.startsWith(`PIREP: ${id} • Reviewed by `))) {
    return privateReply(interaction, 'This training button is not attached to the matching PIREP review.');
  }
  return openPirepEvaluation(ctx, id);
}

module.exports = { handlePirepTraining };
