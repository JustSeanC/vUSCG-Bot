const { MessageFlags } = require('discord.js');

const attempts = new WeakMap();
const recent = new Map();
const interactionLifetime = 15 * 60_000;
const networkCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
  'PROTOCOL_CONNECTION_LOST', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT',
  'ER_DUP_ENTRY', 'ER_ACCESS_DENIED_ERROR', 'UND_ERR_CONNECT_TIMEOUT', 'InteractionAlreadyReplied']);

function failureCategory(error) {
  const code = error?.code;
  const status = error?.status;
  return {
    ...(Number.isInteger(code) && code >= 0 && code <= 999999 ? { code } : networkCodes.has(code) ? { code } : {}),
    ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
  };
}

function logFailure(context, error, { interaction, logger = console } = {}) {
  const details = failureCategory(error);
  if (/^\d{17,20}$/.test(interaction?.id ?? '')) details.interactionId = interaction.id;
  const attempt = interaction && attempts.get(interaction);
  if (attempt) {
    details.response = attempt.method;
    details.acknowledged = attempt.confirmed;
  }
  logger.warn(context, details);
}

async function acknowledge(interaction, method, body) {
  if (attempts.has(interaction) || interaction.deferred || interaction.replied) {
    throw Object.assign(new Error('Interaction response already attempted.'), { code: 'InteractionAlreadyReplied' });
  }
  const attempt = { method, confirmed: false };
  attempts.set(interaction, attempt);
  const result = body === undefined ? await interaction[method]() : await interaction[method](body);
  attempt.confirmed = true;
  return result;
}

function privateReply(interaction, content) {
  return acknowledge(interaction, 'reply', { content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

async function reportInteractionFailure(interaction, context, error, logger = console) {
  logFailure(context, error, { interaction, logger });
  const attempt = attempts.get(interaction);
  if ([10008, 10015, 10062, 40060, 'InteractionAlreadyReplied'].includes(error?.code)
    || (attempt && !attempt.confirmed)) return;

  const content = 'Discord could not complete this response. Check the current record before retrying.';
  try {
    if (attempt?.method === 'deferUpdate') {
      await interaction.followUp({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    } else if (attempt?.method === 'deferReply' && !interaction.replied) {
      await interaction.editReply({ content, allowedMentions: { parse: [] } });
    } else if (!attempt && !interaction.deferred && !interaction.replied) {
      await privateReply(interaction, content);
    }
  } catch (failure) {
    logFailure('Could not deliver an interaction error', failure, { interaction, logger });
  }
}

async function runInteraction(interaction, context, work, logger = console) {
  if (typeof interaction.id === 'string') {
    const now = Date.now();
    for (const [id, expires] of recent) {
      if (expires > now) break;
      recent.delete(id);
    }
    if (recent.has(interaction.id)) return;
    if (recent.size >= 4096) recent.delete(recent.keys().next().value);
    recent.set(interaction.id, now + interactionLifetime);
  }
  try {
    return await work();
  } catch (error) {
    await reportInteractionFailure(interaction, context, error, logger);
  }
}

function hasMemberRole(member, role) {
  if (!role) return false;
  return Array.isArray(member?.roles) ? member.roles.includes(role) : member?.roles?.cache?.has(role) === true;
}

async function verifyStaff(interaction, allowedRoles) {
  try {
    const member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
    if (allowedRoles.some(role => hasMemberRole(member, role))) return true;
  } catch (error) {
    logFailure('Could not confirm Discord staff roles', error, { interaction });
    await interaction.editReply({ content: 'Discord could not verify your staff role. Try again when Discord is available.' });
    return false;
  }
  await interaction.editReply({ content: 'You do not have permission to use this option.' });
  return false;
}

module.exports = { acknowledge, privateReply, runInteraction, logFailure, failureCategory, hasMemberRole, verifyStaff };
