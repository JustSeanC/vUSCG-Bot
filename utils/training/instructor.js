const { randomUUID } = require('node:crypto');
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, ModalBuilder,
  StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const { acknowledge } = require('../interactionResponses');
const { deliverReceipt, noMentions, safe } = require('./discord');
const { TrainingError, TEXT_LIMIT, pilotNumber, text } = require('./validation');
const { programNames, isTrack } = require('./programPolicy');
const managed = require('./managed');

// A menu of known program names only. Crew Center authorizes the specific program and trainee.
const programs = Object.entries(programNames).map(([value, name]) => ({ value, name }));

const opaque = () => 'instructor:' + randomUUID();
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const usable = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit;
const displayName = name => usable(name, 510) && Array.from(name).length <= 255;
const invalid = 'The training details could not be verified. Run /training manage again for the current record.';
const uncertain = 'Confirmation is uncertain. Check the current training record before starting another change.';
const row = (...controls) => new ActionRowBuilder().addComponents(controls);
const button = (id, label, style = ButtonStyle.Secondary) =>
  new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);

function target(options, entry) {
  const pilot = 'C' + pilotNumber(options.getInteger('pilot_id'));
  const program = entry ? entry.program : options.getString('program')?.trim().toLowerCase();
  const report = entry ? null : options.getString('pirep_id')?.trim();
  if (pilot.length > 11 || !programs.some(entry => entry.value === program) ||
      (report != null && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(report))) {
    throw new TrainingError('Enter a public pilot number and choose a program. For a flight, enter only its original report ID.');
  }
  return { pilot, program, ...(report && { report }) };
}

function verify(response, record, choice) {
  if (response?.pilot !== record.pilot || response.program !== record.program || !usable(response.summary, 1800)) {
    throw new TrainingError(invalid);
  }
  if (choice) {
    if (response.label !== choice.label || !digest(response.review)) throw new TrainingError(invalid);
    return;
  }
  const choices = response.choices;
  if ((response.canEnroll !== undefined && typeof response.canEnroll !== 'boolean') ||
      (response.canEnroll && record.report) || !digest(response.stamp) || !displayName(response.name) ||
      !Array.isArray(choices) || choices.length > 20 ||
      choices.some(item => !usable(item?.id, 96) || !/^[a-z][a-z0-9-]*$/.test(item.id) ||
        !usable(item.label, 100) || typeof item.reason !== 'boolean' || typeof item.comments !== 'boolean') ||
      new Set(choices.map(item => item.id)).size !== choices.length ||
      new Set(choices.map(item => item.label)).size !== choices.length) throw new TrainingError(invalid);
}

// Actor, guild, ephemeral message and a one-screen random ID are all required.
// Never put a report, pilot, decision, stamp or review secret in a component ID.
function own(root, message, event) {
  return event.guildId === root.guildId && event.user.id === root.user.id && event.message?.id === message.id;
}

function remaining(deadline) {
  const time = deadline - Date.now();
  if (time <= 0) throw new TrainingError('Review expired. Run /training manage again for the current record.');
  return time;
}

async function collect(root, message, deadline, buttons, select) {
  return message.awaitMessageComponent({
    time: remaining(deadline),
    filter: event => own(root, message, event) && (event.isButton() ? buttons.includes(event.customId)
      : select && event.isStringSelectMenu() && event.customId === select),
  });
}

async function promptDetails(root, click, choice, deadline, existing) {
  const id = opaque();
  const modal = new ModalBuilder().setCustomId(id).setTitle('Review training details');
  const fields = [];
  function add(name, label, required) {
    fields.push({ name, label, required });
    const input = new TextInputBuilder().setCustomId(name).setLabel(label)
      .setStyle(TextInputStyle.Paragraph).setRequired(required).setMaxLength(TEXT_LIMIT);
    if (existing[name]) input.setValue(existing[name]);
    modal.addComponents(row(input));
  }
  if (choice.reason) add('reason', choice.id.startsWith('ground-') ? 'Evidence for this assessment' : 'Reason for this decision', true);
  if (choice.comments || choice.id.startsWith('evaluate-')) add('comments', 'Instructor comments', choice.comments);
  await acknowledge(click, 'showModal', modal);
  // Remove the previous confirmation while editing. Discord does not send a modal-dismiss event.
  const [submit] = await Promise.all([
    click.awaitModalSubmit({ time: remaining(deadline),
      filter: event => event.customId === id && own(root, click.message, event) }),
    root.editReply({ content: 'Submit the form to review. If you closed it, run /training manage again. Nothing was confirmed.',
      components: [], allowedMentions: noMentions }),
  ]);
  await acknowledge(submit, 'deferUpdate');
  const values = {};
  let problem;
  for (const { name, label, required } of fields) {
    try {
      const value = text(submit.fields.getTextInputValue(name), label, required);
      if (!value) continue;
      values[name] = value;
      // Crew Center also rejects invisible formatting in ground evidence. Keep the original for editing.
      const line = value.replace(/[\r\n]/g, ' ');
      if (/\p{Cc}/u.test(line)) problem ??= label + ' contains a tab or control character. Remove it and try again.';
      else if (name === 'reason' && choice.id.startsWith('ground-') && /\p{C}/u.test(line)) {
        problem ??= label + ' contains an unsupported character. Retype the pasted text and try again.';
      }
    } catch (error) {
      if (!(error instanceof TrainingError)) throw error;
      problem ??= error.message;
    }
  }
  return { event: submit, values, problem };
}

async function details(root, click, choice, deadline, existing = {}) {
  while (true) {
    const input = await promptDetails(root, click, choice, deadline, existing);
    if (!input.problem) return input;
    const edit = opaque(), cancel = opaque();
    const message = await editor(root)(input.problem, null,
      [row(button(edit, 'Edit details', ButtonStyle.Primary), button(cancel, 'Cancel'))]);
    click = await collect(root, message, deadline, [edit, cancel]).catch(() => {
      throw new TrainingError(input.problem + ' Review closed without changes.');
    });
    if (click.customId === cancel) {
      await acknowledge(click, 'deferUpdate');
      throw new TrainingError('Cancelled without changes.');
    }
    existing = input.values;
  }
}

function card(record, name, summary, choice, values = {}) {
  const embed = new EmbedBuilder().setColor(0x00548d)
    .setTitle(choice ? safe(choice.label) : 'Manage training')
    .setDescription(safe(summary))
    .addFields({ name: 'Pilot', value: record.pilot + ' · ' + safe(name), inline: true },
      { name: 'Program', value: record.program.toUpperCase(), inline: true });
  if (record.report) embed.addFields({ name: 'Report', value: record.report, inline: true });
  if (values.reason) embed.addFields({ name: 'Reason', value: safe(values.reason) });
  if (values.comments) embed.addFields({ name: 'Instructor comments', value: safe(values.comments) });
  return embed;
}

async function decision(event, fields, record) {
  try {
    const result = await managed.instructorRequest(event, fields);
    if (usable(result?.message, 1800) && Object.keys(result).length === 1) return new EmbedBuilder()
      .setTitle('Training update · ' + record.pilot).setDescription(safe(result.message));
  } catch (error) {
    // A confirmation transmits only an opaque key. Match its denial to the private
    // selection here, without adding any new fields to the signed request.
    if (error instanceof managed.SpecialtyDenied && error.program !== record.program) {
      throw new TrainingError('Crew Center did not authorize this decision. Reopen /training manage to check the rating.');
    }
    if (!(error instanceof managed.UncertainReview)) throw error;
  }
  return null;
}

async function enroll(root, edit, record, lookup, deadline, note) {
  let stageZero;
  let retry;
  try {
    while (true) {
      const select = opaque(), confirm = opaque(), cancel = opaque();
      const needsAnswer = isTrack(record.program);
      const allowed = [cancel];
      const controls = [];
      if (needsAnswer && !retry) {
        controls.push(row(new StringSelectMenuBuilder().setCustomId(select).setPlaceholder('Stage Zero required?')
          .addOptions({ label: 'Yes', value: '0', default: stageZero === 'yes' },
            { label: 'No', value: '1', default: stageZero === 'no' })));
      }
      if (!needsAnswer || stageZero) allowed.push(confirm);
      controls.push(row(button(confirm, retry ? 'Retry same decision' : 'Confirm enrollment', ButtonStyle.Primary)
        .setDisabled(!allowed.includes(confirm)), button(cancel, retry ? 'Close' : 'Cancel')));
      const stage = needsAnswer ? 'Stage Zero required?' + (stageZero ? (stageZero === 'yes' ? ' Yes' : ' No') : '') : '';
      // The shared lookup describes the ordinary first lesson only.
      let summary = lookup.summary;
      if (needsAnswer && !stageZero) summary = 'Does this trainee need Stage Zero before starting the program?';
      if (stageZero === 'yes') {
        summary = 'Confirm to enroll and queue private instructions. If completion is not already verified, a Stage Zero CFI must arrange the first lesson.';
      }
      const preview = card(record, lookup.name, summary);
      if (note) preview.addFields({ name: 'Private instructor note', value: safe(note) });
      const message = await edit([retry && uncertain, stage || 'Review this enrollment.'].filter(Boolean).join('\n'),
        preview, controls);
      const click = await collect(root, message, deadline, allowed, needsAnswer && !retry ? select : null);
      await acknowledge(click, 'deferUpdate');
      if (click.customId === cancel) return await edit(retry ? uncertain : 'Cancelled without changes.');
      if (click.customId === select) {
        if (click.values?.length !== 1 || !['0', '1'].includes(click.values[0])) throw new TrainingError(invalid);
        stageZero = click.values[0] === '0' ? 'yes' : 'no';
        continue;
      }
      remaining(deadline);
      const fields = retry || { action: 'enrollment', ...record, stamp: lookup.stamp,
        ...(needsAnswer && { stageZero }), ...(note && { note }) };
      const receipt = await decision(click, fields, record);
      retry = fields;
      if (receipt) return deliverReceipt(root, null, receipt);
    }
  } catch (error) {
    if (!retry) throw error;
    return edit(uncertain);
  }
}

function editor(root) {
  return (content, embed, components = []) => root.editReply({
    content, embeds: embed ? [embed] : [], components, allowedMentions: noMentions,
  });
}

const requestStatus = { awaiting: 'Awaiting review', discussion: 'In discussion', deferred: 'Deferred' };
const refreshRequests = 'Reopen /training requests to check current requests and your access. No enrollment was submitted.';

function pendingList(result) {
  const rows = result?.pending;
  if (!Array.isArray(rows) || rows.length > 50 || rows.some(r =>
    !displayName(r?.name) || typeof r.pilot !== 'string' || !/^C[1-9][0-9]{0,9}$/.test(r.pilot) ||
    !programs.some(p => p.value === r.program) || typeof r.status !== 'string' ||
    !Object.hasOwn(requestStatus, r.status) || typeof r.id !== 'string' ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(r.id) ||
    !Number.isSafeInteger(r.revision) || r.revision < 1) ||
    new Set(rows.map(r => r.id)).size !== rows.length ||
    new Set(rows.map(r => r.pilot + '/' + r.program)).size !== rows.length) throw new TrainingError(refreshRequests);
  return rows;
}

// A choice carries only its page index. Resolve it against the page actually shown, then
// check the exact request again under the instructor's current role and native authority.
async function requests(root) {
  const edit = editor(root);
  const deadline = Date.now() + 10 * 60_000;
  let page = 0;
  let interaction = root;
  try {
    while (true) {
      const pending = pendingList(await managed.instructorRequest(interaction, { action: 'requests' }));
      if (!pending.length) return await edit('No enrollment requests are waiting for you.');
      if (pending.length <= 25) page = 0;
      const visible = pending.slice(page * 25, page * 25 + 25);
      const select = opaque(), close = opaque(), flip = opaque();
      const menu = new StringSelectMenuBuilder().setCustomId(select).setPlaceholder('Choose a request to review')
        .addOptions(visible.map((item, index) => ({
          label: (item.pilot + ' · ' + programs.find(p => p.value === item.program).name + ' · ' +
            safe(item.name).replace(/\s+/g, ' ')).slice(0, 99).toWellFormed(),
          description: requestStatus[item.status], value: String(index),
        })));
      const actions = pending.length > 25 ? [button(flip, page ? 'Previous' : 'Next')] : [];
      const message = await edit('Enrollment requests' + (pending.length > 25 ? ' · Page ' + (page + 1) + ' of 2' : '') +
        (pending.length === 50 ? ' · Showing the first 50' : ''), null, [row(menu), row(...actions, button(close, 'Close'))]);
      const click = await collect(root, message, deadline, actions.length ? [close, flip] : [close], select);
      await acknowledge(click, 'deferUpdate');
      if (click.customId === close) return await edit('Closed without changes.');
      remaining(deadline);
      if (click.customId === flip) {
        page = 1 - page;
        interaction = click;
        continue;
      }
      const value = click.values?.[0];
      if (click.values?.length !== 1 || typeof value !== 'string' || !/^(?:0|[1-9][0-9]?)$/.test(value) ||
          !visible[value]) throw new TrainingError(refreshRequests);
      const { pilot, program, id, revision } = visible[value];
      const record = { pilot, program };
      const lookup = await managed.instructorRequest(click, { action: 'lookup', ...record,
        requestId: id, requestRevision: String(revision) });
      verify(lookup, record);
      const [choice] = lookup.choices;
      if (!lookup.canEnroll && lookup.choices.length === 1 && choice.id === 'resume' &&
          !choice.reason && !choice.comments) {
        return await reviewDecision(root, edit, record, lookup, choice, { event: click, values: {} }, deadline);
      }
      if (!lookup.canEnroll) return await edit('Enrollment unavailable. Check the training record in /training manage.',
        card(record, lookup.name, lookup.summary));
      return await enroll(root, edit, record, lookup, deadline);
    }
  } catch (error) {
    return edit(error instanceof TrainingError ? error.message : refreshRequests);
  }
}

async function manage(root, entry = null) {
  const deadline = Date.now() + 10 * 60_000;
  const edit = editor(root);
  try {
    const record = target(root.options, entry);
    const lookup = await managed.instructorRequest(root, { action: 'lookup', ...record });
    verify(lookup, record);
    if (lookup.canEnroll) return await enroll(root, edit, record, lookup, deadline, entry?.note);
    const first = card(record, lookup.name, lookup.summary);
    if (entry) return await edit('No enrollment made. Check the current record in /training manage.', first);
    const link = managed.recordingReviewLink(lookup);
    const reviewLink = link ? row(new ButtonBuilder().setStyle(ButtonStyle.Link)
      .setLabel(lookup.choices.length ? 'Review recording in Crew Center' : 'Open Crew Center review').setURL(link)) : null;
    if (!lookup.choices.length) return await edit(null, first, reviewLink ? [reviewLink] : []);
    const select = opaque();
    const close = opaque();
    const options = lookup.choices;
    const direct = options.length === 1 && options[0].label.length <= 80 ||
      options.length <= 3 && options.every(option => option.id.startsWith('evaluate-') && option.label.length <= 32);
    const ids = direct ? options.map(opaque) : [];
    const actions = direct ? [row(...options.map(({ label }, index) =>
      button(ids[index], label, options.length === 1 ? ButtonStyle.Primary : ButtonStyle.Secondary)), button(close, 'Close'))] :
      [row(new StringSelectMenuBuilder().setCustomId(select).setPlaceholder('Choose an action to review')
        .addOptions(lookup.choices.map(({ label }, index) => ({ label, value: String(index) })))), row(button(close, 'Close'))];
    if (reviewLink) actions.push(reviewLink);
    const initial = await edit('Only you can see this review. Nothing changes until you confirm.', first, actions);
    const click = await collect(root, initial, deadline, [...ids, close], direct ? null : select);
    if (click.customId === close) {
      await acknowledge(click, 'deferUpdate');
      return await edit('Closed without changes.');
    }
    const choice = direct ? options[ids.indexOf(click.customId)] :
      click.values?.length === 1 && /^(?:[0-9]|1[0-9])$/.test(click.values[0]) && lookup.choices[click.values[0]];
    if (!choice) throw new TrainingError(invalid);
    let input = { event: click, values: {} };
    if (choice.reason || choice.comments) input = await details(root, click, choice, deadline);
    else await acknowledge(click, 'deferUpdate');

    return await reviewDecision(root, edit, record, lookup, choice, input, deadline);
  } catch (error) {
    return edit(error instanceof TrainingError ? error.message :
      'Review closed before confirmation. Run /training manage again to review the current record.');
  }
}

async function reviewDecision(root, edit, record, lookup, choice, input, deadline) {
  let pending = false;
  try {
    let review, until;
    while (true) {
      if (!pending) {
        remaining(deadline);
        until = Math.min(deadline, Date.now() + 5 * 60_000);
        try {
          review = await managed.instructorRequest(input.event, {
            action: 'review', ...record, stamp: lookup.stamp, choice: choice.id, ...input.values,
          });
        } catch (error) {
          if (!(error instanceof managed.PreviewUnavailable)) throw error;
          // An interrupted preview cannot authorize a decision. Keep the input only
          // in this interaction and recheck both authority and the original stamp.
          const retry = opaque(), cancel = opaque();
          const message = await edit('Crew Center could not load the preview. Nothing was confirmed. Retry to check the same details.',
            null, [row(button(retry, 'Retry preview', ButtonStyle.Primary), button(cancel, 'Cancel'))]);
          const next = await collect(root, message, deadline, [retry, cancel]);
          await acknowledge(next, 'deferUpdate');
          if (next.customId === cancel) return await edit('Cancelled without changes.');
          input = { event: next, values: input.values };
          continue;
        }
        verify(review, record, choice);
      }
      const confirm = opaque();
      const amend = opaque();
      const cancel = opaque();
      const confirmText = choice.id === 'resume' ? 'Confirm resume' : 'Confirm';
      const controls = [button(confirm, pending ? 'Retry same decision' : confirmText, ButtonStyle.Primary)];
      const adjustable = !pending && (choice.reason || choice.comments || choice.id.startsWith('evaluate-'));
      if (adjustable) controls.push(button(amend, choice.reason || input.values.comments ? 'Edit details' : 'Add comments'));
      controls.push(button(cancel, pending ? 'Close' : 'Cancel'));
      const preview = await edit(pending ? uncertain : 'Check the pilot and decision before confirming.',
        card(record, lookup.name, review.summary, choice, input.values), [row(...controls)]);
      const next = await collect(root, preview, until, adjustable ? [confirm, amend, cancel] : [confirm, cancel]);
      if (next.customId === amend) {
        input = await details(root, next, choice, deadline, input.values);
        continue;
      }
      await acknowledge(next, 'deferUpdate');
      if (next.customId === cancel) return await edit(pending ? uncertain : 'Cancelled without changes.');
      remaining(until);
      // Retries carry the exact same server-issued review. Never recreate a review after an ambiguous write.
      const receipt = await decision(next, { action: 'confirm', review: review.review }, record);
      pending = true;
      if (receipt) return deliverReceipt(root, null, receipt);
    }
  } catch (error) {
    const detail = error instanceof TrainingError ? error.message :
      'Review closed before confirmation. Run /training manage again to review the current record.';
    return edit(pending ? uncertain : detail);
  }
}

module.exports = { manage, programs, requests };
