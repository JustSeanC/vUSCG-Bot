const { validPirepId } = require('../pirepBridge');
const { parseRevision } = require('../pirepReview');
const { openPirepEvaluation } = require('./operationsDiscord');
const { currentGuild, privateReply } = require('./operationsDiscord/session');

function handlePirepTraining(ctx) {
  const { interaction } = ctx;
  if (!currentGuild(interaction)) return privateReply(interaction, 'Training is available only in the configured vUSCG server.');
  const [, id, token] = /^pirep:t:([^:]+):([^:]+)$/.exec(interaction.customId) ?? [];
  const revision = parseRevision(token);
  const footer = interaction.message.embeds?.[0]?.footer?.text;
  if (!revision || !validPirepId(id) || !interaction.client.user?.id || interaction.message.author?.id !== interaction.client.user?.id ||
      !(footer === `PIREP: ${id}` || footer?.startsWith(`PIREP: ${id} • Reviewed by `))) {
    return privateReply(interaction, 'This training button is out of date or missing its matching PIREP review. Open the latest report in Crew Center.');
  }
  return openPirepEvaluation(ctx, id, revision);
}

module.exports = { handlePirepTraining };
