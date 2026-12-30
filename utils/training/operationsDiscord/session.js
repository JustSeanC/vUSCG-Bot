const { acknowledge, logFailure, privateReply } = require('../../interactionResponses');
const { randomUUID } = require('node:crypto');
const { MessageFlags,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, ModalBuilder,
  StringSelectMenuBuilder, UserSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const { noMentions } = require('../discord');
const { staffActor } = require('../signoff');
const { assertStaff, samePilot } = require('../operations');
const { TrainingError } = require('../validation');

const prefix = 'pilot-ops:';
const TTL = 10 * 60_000;
const sessionLimit = 256;
const sessions = new Map();

function clip(value, limit) {
  const string = String(value ?? '');
  return string.length > limit ? string.slice(0, limit - 1) + '…' : string;
}

const card = title => new EmbedBuilder().setColor(0x00548d).setTitle(clip(title, 256));
const currentGuild = interaction => interaction.inGuild() && process.env.GUILD_ID && interaction.guildId === process.env.GUILD_ID;

function session(ctx, actor, recover, mode) {
  const now = Date.now();
  for (const [key, entry] of sessions) {
    if (entry.expires <= now) sessions.delete(key);
  }
  if (sessions.size >= sessionLimit) throw new TrainingError('Training Operations is busy. Try opening the dashboard again shortly.');
  const key = randomUUID();
  const state = {
    ...ctx, key, actor, owner: ctx.interaction.user.id, guildId: ctx.interaction.guildId,
    expires: now + TTL, number: 0, mode, recover, busy: true, routes: new Map(),
  };
  sessions.set(key, state);
  return state;
}

function close(state, content = 'Training Operations closed.') {
  sessions.delete(state.key);
  return state.interaction.editReply({ content, embeds: [], components: [], allowedMentions: noMentions });
}

function controlId(state) {
  // Keep the recovery hint after session cleanup. Enrollment uses its own training screen.
  return prefix + state.key + (state.registration ? ':registration:' : ':') + (++state.number);
}

function screen(state, embed, { back, refresh, notice } = {}) {
  const routes = new Map();
  const components = [];
  const register = route => {
    const id = controlId(state);
    routes.set(id, route);
    return id;
  };

  return {
    buttons(...items) {
      const row = items.filter(Boolean).map(([label, run, style = ButtonStyle.Secondary]) =>
        new ButtonBuilder().setLabel(label).setStyle(style).setCustomId(register(
          typeof run === 'function' ? { kind: 'button', run } : { kind: 'button', form: run },
        )));
      if (row.length) components.push(new ActionRowBuilder().addComponents(row));
    },
    select(placeholder, options, run) {
      if (!options.length) return;
      const menu = new StringSelectMenuBuilder().setPlaceholder(clip(placeholder, 150))
        .setCustomId(register({ kind: 'select', options, run }));
      menu.addOptions(options.map(({ label, description }, index) => ({
        label: clip(label, 100), value: String(index), ...(description ? { description: clip(description, 100) } : {}),
      })));
      components.push(new ActionRowBuilder().addComponents(menu));
    },
    selectMember(placeholder, run) {
      const menu = new UserSelectMenuBuilder().setPlaceholder(clip(placeholder, 150))
        .setCustomId(register({ kind: 'member', run }));
      components.push(new ActionRowBuilder().addComponents(menu));
    },
    async show() {
      if (back || refresh) this.buttons(back && ['Back', back], refresh && ['Refresh', refresh], ['Close', () => close(state)]);
      state.routes.clear();
      const message = await state.interaction.editReply({
        content: notice || null, embeds: [embed], components, allowedMentions: noMentions,
      });
      state.messageId = message.id;
      state.routes = routes;
    },
  };
}

function showForm(state, interaction, form) {
  if (state.formId) state.routes.delete(state.formId);
  const id = controlId(state);
  state.formId = id;
  state.routes.set(id, { kind: 'modal', run: form.submit, fields: form.fields });
  const modal = new ModalBuilder().setCustomId(id).setTitle(form.title)
    .addComponents(form.fields.map(({ id: name, label, max, required = false, paragraph = false, value }) =>
      new ActionRowBuilder().addComponents(new TextInputBuilder(value ? { value } : {}).setCustomId(name).setLabel(label)
        .setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short).setRequired(required).setMaxLength(max))));
  return acknowledge(interaction, 'showModal', modal);
}

function matches(interaction, kind) {
  if (kind === 'button') return interaction.isButton();
  if (kind === 'member') return interaction.isUserSelectMenu();
  if (kind === 'select') return interaction.isStringSelectMenu();
  return interaction.isModalSubmit();
}

function report(error) {
  if (error instanceof TrainingError) return error.message;
  logFailure('Training Operations failed:', error);
  return 'Training Operations could not finish that request. Check the current record or delivery status before retrying.';
}

async function open(ctx, entry, recover, { mode, content } = {}) {
  const { interaction } = ctx;
  if (!currentGuild(interaction)) {
    if (!interaction.deferred && !interaction.replied) await privateReply(interaction, 'Training is available only in the configured vUSCG server.');
    return;
  }
  if (!interaction.deferred && !interaction.replied) await acknowledge(interaction, 'deferReply', { flags: MessageFlags.Ephemeral });
  let state;
  try {
    const actor = await staffActor(ctx, 'pilot');
    if (mode === 'activation') assertStaff(actor, true);
    state = session(ctx, actor, recover, mode);
    state.activationMessage = content;
    await entry(state);
    state.busy = false;
  } catch (error) {
    if (state) sessions.delete(state.key);
    const detail = report(error);
    await interaction.editReply({ content: content ? content + '\n\nTraining enrollment option: ' + detail : detail,
      embeds: [], components: [], allowedMentions: noMentions });
  }
}

async function handle(ctx) {
  const { interaction } = ctx;
  const [key, screenType] = interaction.customId.slice(prefix.length).split(':', 2);
  const state = sessions.get(key);
  if (!currentGuild(interaction) || !state || state.expires <= Date.now() ||
      state.owner !== interaction.user.id || state.guildId !== interaction.guildId || state.messageId !== interaction.message?.id) {
    if (screenType === 'registration') {
      return privateReply(interaction, 'This activation review has expired or belongs to another session. ' +
        'Check Pending Pilots in Crew Center. Reopen the original card or use /activate only if the pilot is still pending.');
    }
    return privateReply(interaction, 'This training screen has expired or belongs to another session. Open /pilot again.');
  }
  const route = state.routes.get(interaction.customId);
  if (!route || !matches(interaction, route.kind)) return privateReply(interaction, 'This training control is out of date. Use the current screen.');
  const choice = route.kind === 'select' && interaction.values.length === 1
    ? route.options.find((_, index) => String(index) === interaction.values[0]) : undefined;
  if (route.kind === 'select' && !choice) return privateReply(interaction, 'Choose one of the options from this screen.');
  if (state.busy) return privateReply(interaction, 'A training request is already running.');
  state.busy = true;
  try {
    if (route.form) {
      // A modal opener only presents generic inputs. Its submit revalidates actor and target before use.
      await showForm(state, interaction, route.form);
      return;
    }
    await acknowledge(interaction, 'deferUpdate');
    let actor;
    try {
      actor = await staffActor(ctx, 'pilot', state.actor);
      if (state.mode === 'activation') assertStaff(actor, true);
      if (state.pilot) state.pilot = await samePilot(state.db, state.pilot);
    } catch (error) {
      await close(state, report(error));
      return;
    }
    state.actor = actor;
    state.routes.clear();
    const fields = route.fields && Object.fromEntries(route.fields.map(({ id }) => [id, interaction.fields.getTextInputValue(id).trim()]));
    const value = route.kind === 'member' && interaction.values.length === 1 ? interaction.values[0] : choice?.value;
    await route.run(interaction, value, fields);
  } catch (error) {
    if (!interaction.deferred && !interaction.replied) throw error;
    const notice = report(error);
    try {
      await state.recover(state, notice);
    } catch {
      await close(state, notice);
    }
  } finally {
    state.busy = false;
  }
}

module.exports = { prefix, open, handle, currentGuild, privateReply, card, clip, screen, close, ButtonStyle };
