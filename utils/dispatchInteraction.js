const { privateReply, runInteraction, hasMemberRole } = require('./interactionResponses');

function dispatcher({ commands, roles, guildId, context, pilotOpsPrefix, handlePilotOps,
  handleQuestion, handlePirepTraining, handlePirepButton, logger = console }) {
  return async interaction => {
    const component = typeof interaction.customId === 'string' ? interaction.customId : '';
    const question = component.startsWith('tcq:');
    const training = component.startsWith(pilotOpsPrefix);
    const registration = interaction.isButton() && component.startsWith('reg:');
    const evaluation = interaction.isButton() && (component.startsWith('pirep-training:') || component.startsWith('pirep:t:'));
    const review = interaction.isButton() && component.startsWith('pirep:');
    if (!question && !training && !registration && !evaluation && !review && !interaction.isChatInputCommand()) return;

    const name = registration ? 'activate' : interaction.commandName;
    const operation = question ? 'Training question' : training ? 'Training Operations' : evaluation ? 'PIREP training' : review ? 'PIREP review'
      : Object.hasOwn(commands, name) ? '/' + name : 'Unknown slash command';
    await runInteraction(interaction, operation + ' interaction failed', async () => {
      const ctx = { ...context, interaction, roles, hasRole: role => hasMemberRole(interaction.member, role) };
      if (question) return handleQuestion(ctx);
      if (training) return handlePilotOps(ctx);
      if (evaluation) return handlePirepTraining(ctx);
      if (review) {
        if (!interaction.inGuild() || !guildId || interaction.guildId !== guildId) {
          return privateReply(interaction, 'PIREP review is available only in the configured vUSCG server.');
        }
        return handlePirepButton(ctx);
      }
      if (!interaction.inGuild()) return privateReply(interaction, 'Use this command inside the Discord server.');
      if (['manualpirep', 'moveaircraft'].includes(name) && (!guildId || interaction.guildId !== guildId)) {
        return privateReply(interaction, 'Use this command in the configured vUSCG server.');
      }
      const handler = Object.hasOwn(commands, name) ? commands[name] : null;
      if (typeof handler?.execute !== 'function') return privateReply(interaction, 'This command is unavailable.');
      return handler.execute(ctx);
    }, logger);
  };
}

module.exports = { dispatcher };
