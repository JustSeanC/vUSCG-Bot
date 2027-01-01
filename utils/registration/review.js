const { privateReply } = require('../interactionResponses');
const { safe } = require('../training/discord');
const { freshRoleProof } = require('../training/managed');
const { TrainingError, pilotNumber, snowflake } = require('../training/validation');
const { open, screen, close, card, ButtonStyle } = require('../training/operationsDiscord/session');
const { activationEnrollment } = require('../training/operationsDiscord');
const registration = require('./bridge');
const { currentCard, vatsimFields } = require('./card');

const { memberFor } = require('./access');

async function staffProof(interaction, bridge, pilotId, original) {
  const { guildId, discordUserId, roleIds } = await freshRoleProof(interaction);
  if (guildId !== bridge.guildId || !roleIds.includes(bridge.commandRole)) {
    throw new TrainingError('Only current Command Staff can activate a pilot.');
  }
  const proof = { pilotId, actorDiscordId: discordUserId, guildId, roleIds };
  if (original) {
    if (!currentCard(original, bridge.channelId, interaction.client.user.id, pilotId)) {
      throw new TrainingError('Use the original registration card or open Pending Pilots in Crew Center.');
    }
    proof.messageId = snowflake(original.id);
  }
  return proof;
}

function summary(result) {
  return 'C' + result.pilotId + ' is active. ' +
    (result.status === 'incomplete' ? 'Follow [onboarding progress](<' + result.url + '>) in Crew Center. Do not activate again.' :
      'See [onboarding](<' + result.url + '>) for the current status.');
}

async function confirm(state, interaction, stageZero) {
  const { registration: r } = state;
  const bridge = registration.createRegistrationBridge();
  if (!bridge || bridge.pilotUrl(r.data.pilotId) !== r.data.url) return close(state, registration.unavailable);
  await memberFor(interaction.guild, r.discordId);
  const proof = await staffProof(interaction, bridge, r.data.pilotId, r.original);
  // Retire the controls before submitting. Never retry a potentially committed activation.
  state.submitted = true;
  const result = await bridge.call('confirm', { ...proof, source: r.original ? 'button' : 'slash',
    revision: r.data.revision, interactionId: snowflake(interaction.id), discordId: r.discordId,
    verified: !r.data.discordId, notes: r.notes, stageZero });
  const content = summary(result);
  await close(state, content);
  await activationEnrollment({ db: state.db, interaction: state.interaction, roles: state.roles },
    { pilot_id: result.pilotId, discordId: result.discordId }, content);
}

async function refreshReview(state, interaction, notice) {
  const r = state.registration;
  const bridge = registration.createRegistrationBridge();
  if (!bridge || bridge.pilotUrl(r.data.pilotId) !== r.data.url) return close(state, registration.unavailable);
  let result;
  try {
    result = await bridge.call('preview', await staffProof(interaction, bridge, r.data.pilotId, r.original));
  } catch (error) {
    if (state.submitted) throw error; // Keep the read-only receipt check available.
    return close(state, error instanceof TrainingError ? error.message : registration.unavailable);
  }
  if (result.pilotId !== r.data.pilotId || result.url !== r.data.url) return close(state, registration.unavailable);
  if (result.status !== 'pending') return close(state, summary(result));
  if (result.revision !== r.data.revision || result.discordId !== r.data.discordId) {
    return close(state, 'The application changed. Open Pending Pilots in Crew Center to check the current account.');
  }
  r.data = result;
  state.submitted = false;
  return review(state, notice);
}

// Withdrawal and cache expiry do not change the application revision. Recheck before redisplaying a reading.
function redraw(state, notice) {
  const { data } = state.registration;
  if (state.submitted || (data.cid == null && data.profile == null)) return review(state, notice);
  return refreshReview(state, state.interaction, notice);
}

async function review(state, notice) {
  const r = state.registration;
  if (state.submitted) {
    const status = screen(state, card('Check C' + r.data.pilotId + ' in Crew Center').setDescription(
      'Keep this review open to check the account. Checking never submits an activation.'), { notice });
    status.buttons(['Check status', interaction => refreshReview(state, interaction,
      'Still pending. Check the details before confirming.'), ButtonStyle.Primary],
      ['Close', () => close(state, 'Check Pending Pilots in Crew Center before trying again.')]);
    return status.show();
  }
  const member = r.discordId && await memberFor(state.interaction.guild, r.discordId);
  const title = 'Activate C' + r.data.pilotId + ' · ' + safe(r.data.name).slice(0, 140);
  const embed = card(title).setDescription([
    member ? 'Discord • <@' + r.discordId + '> (' + safe(member.user.username) + ')' : 'Select the applicant’s Discord account below.',
    !r.data.discordId && 'Verify identity independently before linking. A similar name is not proof.',
    member && 'Activate as Ensign, assign the Cadet role in Discord and open a private training thread. Send Stage Zero instructions?',
    r.notes && '**Welcome note visible to the trainee**\n' + safe(r.notes),
  ].filter(Boolean).join('\n\n'));
  if (r.data.cid != null || r.data.profile != null) embed.addFields(vatsimFields(r.data));
  const view = screen(state, embed, { notice });
  if (!r.data.discordId) {
    view.selectMember('Choose a verified member', async (interaction, id) => {
      await memberFor(interaction.guild, id);
      r.discordId = id;
      return redraw(state);
    });
  }
  if (member) {
    const label = r.data.discordId ? 'Activate' : 'Link & activate';
    view.buttons([label + ' · Send Stage Zero', i => confirm(state, i, true), ButtonStyle.Primary],
      !r.sendRequested && [label + ' · Skip Stage Zero', i => confirm(state, i, false), ButtonStyle.Primary]);
  }
  view.buttons([r.notes ? 'Edit welcome note' : 'Add welcome note', {
    title: 'Welcome note', fields: [{ id: 'note', label: 'Visible to the pilot in the training thread', max: 500,
      paragraph: true, value: r.notes }],
    submit: async (_, __, fields) => { r.notes = fields.note; await redraw(state); },
  }], ['Cancel', () => close(state, 'Review cancelled. No activation requested.')]);
  await view.show();
}

async function reviewRegistration(ctx) {
  const { interaction } = ctx;
  const bridge = registration.createRegistrationBridge();
  if (!bridge || bridge.guildId !== interaction.guildId) return privateReply(interaction, registration.unavailable);
  return open(ctx, async state => {
    const original = interaction.isButton() ? interaction.message : null;
    const pilotId = pilotNumber(original ? /^reg:([1-9]\d{0,14})$/.exec(interaction.customId)?.[1] :
      interaction.options.getInteger('pilot_id'));
    const proof = await staffProof(interaction, bridge, pilotId, original);
    const data = await bridge.call('preview', proof);
    if (data.status !== 'pending') return close(state, summary(data));
    const supplied = original ? null : interaction.options.getUser('user')?.id;
    if (supplied && data.discordId && supplied !== data.discordId) {
      return close(state, 'The selected member differs from the verified link. Review the account in Crew Center.');
    }
    const notes = original ? '' : interaction.options.getString('notes')?.trim() || '';
    if (notes.length > 500) return close(state, 'Shorten the welcome note to 500 characters.');
    state.registration = { data, original, discordId: data.discordId || supplied, notes,
      sendRequested: !original && interaction.options.getString('low_hours') === 'yes' };
    await review(state);
  }, redraw, { mode: 'activation' });
}

module.exports = { reviewRegistration, memberFor, currentCard };
