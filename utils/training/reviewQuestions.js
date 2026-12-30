const { ChannelType, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder } = require('discord.js');
const { acknowledge, privateReply } = require('../interactionResponses');
const { configuredBridge, freshMember, enabled } = require('./managed');

const prefix = 'tcq:';
const replyPrefix = prefix + 'reply:';
const id = value => typeof value === 'string' && /^[1-9]\d{16,19}$/.test(value);
const unavailable = 'This question is unavailable here. Open your own Training Center in Crew Center to check the review.';

// The private thread is shared with authorized instructors. Only Crew Center
// can identify the linked trainee and validate the exact delivered question.
async function handleQuestion({ interaction }, bridge) {
  const room = interaction.channel;
  const message = interaction.message;
  const actor = interaction.user?.id;
  const match = /^tcq:(reply|submit):([a-f0-9]{32})(?::([1-9]\d{16,19}))?$/.exec(interaction.customId);
  if (!match || !questionsEnabled() ||
      !interaction.inGuild() || interaction.guildId !== process.env.GUILD_ID || !id(actor) ||
      !id(room?.id) || room.guildId !== interaction.guildId || room.id !== interaction.channelId ||
      room.type !== ChannelType.PrivateThread || !id(room.parentId) || room.parentId !== process.env.TRAINING_CHANNEL_ID ||
      room.archived !== false || room.locked !== false || !id(message?.id) ||
      message.author?.id !== interaction.client?.user?.id || !id(message.author?.id) ||
      message.channelId !== room.id || message.webhookId || !message.components?.some(row =>
        row.components?.some(button => button.customId === replyPrefix + match[2]))) {
    return privateReply(interaction, unavailable);
  }
  if (interaction.isButton() && match[1] === 'reply' && !match[3]) {
    const input = new TextInputBuilder().setCustomId('answer').setLabel('Your reply to Training Staff')
      .setStyle(TextInputStyle.Paragraph).setMaxLength(400).setRequired(true);
    const modal = new ModalBuilder().setTitle('Reply to your instructor')
      .setCustomId(prefix + 'submit:' + match[2] + ':' + message.id)
      .addComponents(new ActionRowBuilder().addComponents(input));
    return acknowledge(interaction, 'showModal', modal);
  }
  if (!interaction.isModalSubmit?.() || match[1] !== 'submit' || match[3] !== message.id ||
      interaction.isFromMessage?.() !== true) return privateReply(interaction, unavailable);
  const answer = interaction.fields.getTextInputValue('answer').trim();
  if (!answer || answer.length > 400) return privateReply(interaction, 'Enter a reply of 1–400 characters.');
  await acknowledge(interaction, 'deferReply', { flags: MessageFlags.Ephemeral });
  const respond = content => interaction.editReply({ content, allowedMentions: { parse: [] } });
  try {
    const { guildId, discordUserId, member } = await freshMember(interaction);
    if (member.partial || member.pending || member.user?.bot !== false) return respond(unavailable);
    if ((await room.members.fetch({ member: discordUserId, force: true }))?.id !== discordUserId) {
      return respond(unavailable);
    }
    const result = await (bridge ?? configuredBridge())('question', { guildId, discordUserId,
      questionId: match[2], answer, thread: room.id, message: message.id });
    if (result?.id !== match[2] || typeof result.replayed !== 'boolean') throw new Error();
    return respond(result.replayed ? 'Your reply was already saved in Training Center.' :
      'Reply saved. Your instructor can read it in Training Center. Your lesson and flight credit are unchanged.');
  } catch {
    return respond('I couldn’t confirm your reply. Check the question in Training Center before trying again.');
  }
}

// Do not lease questions on a worker that cannot accept the pilot's reply.
function questionsEnabled() {
  if (!enabled() || process.env.OC_NOTICE_TRAINING_QUESTIONS_ENABLED !== 'true' ||
      !id(process.env.TRAINING_CHANNEL_ID)) return false;
  try {
    return !!configuredBridge() &&
      new URL(process.env.OC_TRAINING_MANAGED_BRIDGE_ORIGIN).origin === new URL(process.env.OC_NOTICE_ORIGIN).origin;
  } catch { return false; }
}

module.exports = { prefix, replyPrefix, handleQuestion, questionsEnabled };
