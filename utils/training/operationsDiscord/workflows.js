const training = require('../service');
const ops = require('../operations');
const quals = require('../qualifications');
const { isTrack, instructorProgram, enrollmentStatus, statusLabels, programForQualification } = require('../programPolicy');
const lifecycle = require('../enrollmentLifecycle');
const managed = require('../managed');
const { requireSpecialty } = require('../legacyScope');
const { deliverySummary, tryInstructionDelivery } = require('../instructionDelivery');
const { prepareSignoff, signoffSummary, persistSignoff } = require('../signoff');
const { safe, pilotLabel, pirepReference, progressLabel } = require('../discord');
const { TrainingError, OUTCOMES, TEXT_LIMIT, text } = require('../validation');
const { card, clip, screen, close, ButtonStyle } = require('./session');

const home = state => () => state.navigation.manage(state);
const primary = (label, run) => [label, run, ButtonStyle.Primary];
const danger = (label, run) => [label, run, ButtonStyle.Danger];
const plain = (id, label, max, required = false) => ({ id, label, max, required });
const noteField = (label, required = false) => ({ ...plain('note', label, TEXT_LIMIT, required), paragraph: true });

function choose(state, { title, prompt, options, back }, run, page = 0) {
  const size = 20;
  const choices = options.slice(page * size, (page + 1) * size);
  const embed = card(title).setDescription(choices.length ? prompt : 'No choices are available.');
  if (options.length > size) embed.setFooter({ text: `Page ${page + 1}` });
  const view = screen(state, embed, { back });
  view.select(prompt, choices, (_event, value) => run(value));
  const go = next => choose(state, { title, prompt, options, back }, run, next);
  view.buttons(page > 0 && ['Previous', () => go(page - 1)], (page + 1) * size < options.length && ['Next', () => go(page + 1)]);
  return view.show();
}

async function evaluate(state, pirepId) {
  if (pirepId) await training.reviewablePilot(state.db, pirepId, state.pilot);
  const tracks = (await training.progress(state.db, state.pilot.id, { standaloneMenu: true }))
    .filter(track => track.active && (track.completed.length || track.remaining.length));
  const title = `${managed.enabled() ? 'Standalone evaluation' : 'Record evaluation'} · ${pilotLabel(state.pilot)}`;
  if (!tracks.length) {
    return screen(state, card(title).setDescription('The pilot needs an active enrollment with a configured lesson.'), { back: home(state) }).show();
  }
  const programOptions = tracks.map(track => ({
    label: track.name, description: managed.enabled() ? 'Native lesson list · Review managed flights in Crew Center'
      : `${track.completed.length} passed · ${track.remaining.length} incomplete`, value: track,
  }));
  return choose(state, { title, prompt: 'Choose a training program', options: programOptions, back: home(state) }, track =>
    choose(state, {
      title: `${title} · ${safe(track.name)}`, prompt: 'Choose a configured lesson', back: () => evaluate(state, pirepId),
      options: [...track.remaining.map(lesson => ({ lesson, done: false })), ...track.completed.map(lesson => ({ lesson, done: true }))]
        .map(({ lesson, done }) => ({ label: lesson.name, description: managed.enabled() ? lesson.id
          : `${lesson.id} · ${done ? 'Already passed' : 'Incomplete'}`, value: lesson })),
    }, lesson => outcome(state, track, lesson, pirepId)));
}

function outcome(state, track, lesson, pirepId) {
  return choose(state, {
    title: `Evaluation outcome · ${safe(lesson.name)} (${safe(lesson.id)})`, prompt: 'Choose an evaluation outcome',
    back: () => evaluate(state, pirepId), options: Object.entries(OUTCOMES).map(([value, label]) => ({ label, value })),
  }, result => evaluationDetails(state, track, lesson, result, pirepId));
}

function evaluationDetails(state, track, lesson, result, pirepId) {
  const fields = [plain('date', 'Training date YYYY-MM-DD', 10), noteField('Private instructor comments'),
    plain('duration', 'Recorded training minutes', 4)];
  if (!pirepId) fields.push(plain('pirep', 'Optional submitted PIREP ID', 64));
  const review = details => reviewEvaluation(state, track, lesson, result, pirepId, details);
  const embed = card('Evaluation details').setDescription([
    pilotLabel(state.pilot), `${safe(track.name)} · ${safe(lesson.name)} · ${OUTCOMES[result]}`,
    pirepId && `Submitted PIREP: ${pirepReference(pirepId)}`,
    'Add optional details or continue with today’s UTC date.',
  ].filter(Boolean).join('\n'));
  const view = screen(state, embed, { back: () => outcome(state, track, lesson, pirepId) });
  view.buttons(['Add Details', { title: 'Training evaluation details', fields, submit: (_event, _value, data) => review(data) }],
    primary('Review Evaluation', () => review({})));
  return view.show();
}

async function reviewEvaluation(state, track, lesson, result, pinnedPirep, details, repeat = false) {
  const preview = await training.previewEvaluation(state.db, state.pilot.pilot_id, {
    programId: track.id, lessonId: lesson.id, outcome: result, date: details.date || null,
    comments: details.note, pirepId: pinnedPirep || details.pirep || null,
    ...(details.duration ? { duration: details.duration } : {}),
  });
  if (preview.pilot.id !== state.pilot.id) throw new TrainingError('The evaluation is for a different pilot.');
  const input = await prepareSignoff(state, { ...preview, repeat }, pinnedPirep ? state.review : null);
  const embed = signoffSummary(state.actor, input).setColor(0x00548d);
  const view = screen(state, embed, { back: () => evaluationDetails(state, track, lesson, result, pinnedPirep) });
  view.buttons(primary('Save Evaluation', async event => {
    const message = await persistSignoff({ db: state.db, interaction: event, bridge: state.bridge, roles: state.roles }, state.actor, input);
    const saved = screen(state, card('Training evaluation recorded').setDescription(message), { back: home(state) });
    saved.buttons(primary('View Training Progress', () => state.navigation.progress(state)));
    return saved.show();
  }), !preview.data.pirepId && !repeat && ['Mark Intentional Repeat', () => reviewEvaluation(state, track, lesson, result, pinnedPirep, details, true)]);
  return view.show();
}

async function award(state, action, back) {
  const { db, pilot, actor } = state;
  ops.assertStaff(actor, action === 'revoke');
  const active = await quals.activeAwards(db, pilot.id);
  const options = action === 'revoke' ? active.map(row => ({
    label: row.name + (row.program_id ? ` · ${row.program_id.toUpperCase()}` : ''),
    value: { id: row.qualification_id, program: row.program_id, name: row.name, expected: row.last_event_id },
  })) : (await quals.catalog(db))
    .filter(row => quals.canChange(actor.role, action, row.qualification_id) &&
      (row.scope === 'program' || !active.some(item => item.qualification_id === row.qualification_id)))
    .map(row => ({ label: row.name, value: { id: row.qualification_id, name: row.name, scope: row.scope } }));
  const title = action === 'grant' ? 'Grant qualification' : 'Revoke qualification';
  const pick = async (item, program = item.program || '') => {
    const prior = await quals.state(db, pilot.id, item.id, program);
    if (action === 'grant' && prior?.active) throw new TrainingError('This qualification is already active in the selected scope.');
    if (action === 'revoke' && (!prior?.active || prior.last_event_id !== item.expected)) {
      throw new TrainingError('The qualification changed. Review its current status.');
    }
    return awardDetails(state, { ...item, program, action, expected: prior?.last_event_id ?? null }, back);
  };
  return choose(state, { title, prompt: 'Choose a qualification', options, back }, async item => {
    if (action !== 'grant' || item.scope !== 'program') return pick(item);
    const tracks = (await ops.enrollments(db, pilot.id)).filter(track => track.enabled && (item.id !== 'mr' || isTrack(track.id)));
    return choose(state, {
      title, prompt: 'Choose a qualification program', back: () => award(state, action, back),
      options: tracks.filter(track => !active.some(row => row.qualification_id === item.id && row.program_id === track.id))
        .map(track => ({ label: track.name, value: track.id })),
    }, program => pick(item, program));
  });
}

async function awardDetails(state, item, back) {
  if (!quals.canChange(state.actor.role, item.action, item.id)) throw new TrainingError('That qualification change requires Command Staff.');
  const track = item.program && (await training.progress(state.db, state.pilot.id)).find(entry => entry.id === item.program);
  const summary = [
    pilotLabel(state.pilot),
    `${safe(item.name)}${item.program ? ` · ${safe(item.program.toUpperCase())}` : ''}`,
    track && progressLabel(track),
    item.program && !track && 'No training enrollment is recorded for this program.',
    'Review the current record before confirming this decision.',
  ].filter(Boolean).join('\n');
  const view = screen(state, card('Qualification details').setDescription(summary), { back: () => award(state, item.action, back) });
  const review = reason => reviewAward(state, item, reason, back);
  view.buttons(['Add Audit Reason', { title: 'Qualification audit reason', fields: [noteField('Audit reason', item.action === 'revoke')],
    submit: (_event, _value, data) => review(data.note) }],
  item.action === 'grant' && primary('Review Grant', () => review('')));
  return view.show();
}

async function reviewAward(state, item, reason, back) {
  if (!quals.canChange(state.actor.role, item.action, item.id)) throw new TrainingError('That qualification change requires Command Staff.');
  const change = await quals.preview(state.db, {
    action: item.action, qualification: item.id, program: item.program, pilotId: state.pilot.pilot_id, reason,
  });
  if (change.pilot.id !== state.pilot.id) throw new TrainingError('The target pilot changed.');
  if (change.qualification === 'mr' && change.action === 'grant' && change.graduateDiscordId !== state.discordId) {
    throw new TrainingError('The verified Discord link changed. Open the dashboard to review it again.');
  }
  if (change.expectedEventId !== item.expected) throw new TrainingError('The qualification changed. Review its current status.');
  const embed = card(`Confirm qualification ${change.action}`).setDescription([
    pilotLabel(change.pilot), `${safe(change.name)}${change.program ? ` · ${safe(change.program.toUpperCase())}` : ''} · Effective ${change.date}`,
    `Reviewer: C${state.actor.pilotId}`,
    change.reason && `Reason: ${safe(change.reason)}`,
    change.action === 'grant' && programForQualification(change.qualification, change.program) &&
      'The matching enrollment will be completed if one exists.',
    change.qualification === 'vip' ? quals.vipAwardDeliveryDescription(change) :
      'Native awards, ratings, roles, and graduation are subject to their separate delivery controls.',
  ].filter(Boolean).join('\n'));
  const view = screen(state, embed, { back: () => awardDetails(state, item, back) });
  const save = async interaction => {
    const result = await quals.commitConfirmedChange({ db: state.db, roles: state.roles, interaction }, change, state.actor);
    return state.navigation.manage(state, `Qualification ${change.action === 'grant' ? 'granted' : 'revoked'}. Audit event: \`${result.id}\`.`);
  };
  view.buttons(change.action === 'revoke' ? danger('Revoke Qualification', save) : primary('Grant Qualification', save));
  return view.show();
}

async function materials(state) {
  const categories = await ops.resourceCategories(state.db);
  return choose(state, {
    title: `Send materials · ${pilotLabel(state.pilot)}`, prompt: 'Choose an active resource category', back: home(state),
    options: categories.map(row => ({ label: row.name, description: row.has_links ? 'Active links available' : 'No active links configured', value: row })),
  }, row => {
    if (!row.has_links) throw new TrainingError('That category has no active resources. Ask Command Staff to add links in /training-config.');
    return instructionDetails(state, { source: 'materials', categoryId: row.id }, 'Send materials', () => materials(state));
  });
}

const enrollmentName = program => statusLabels[program.status ?? enrollmentStatus(program)];

async function enrollment(state, activation = false, notice) {
  const trackList = (await ops.enrollments(state.db, state.pilot.id)).filter(row => !activation || isTrack(row.id));
  const title = activation ? 'Optional training enrollment' : 'Manage training enrollment';
  const view = screen(state, card(`${title} · ${pilotLabel(state.pilot)}`).setDescription(
    activation ? 'Select Fixed Wing or Rotary Wing and confirm it. To enroll in both, select and confirm each track separately.' :
      'Choose a program to start or resume training, review enrollment status, or send updated instructions.'),
  { notice, back: activation ? undefined : home(state), refresh: () => enrollment(state, activation) });
  // Program selection fits on one screen for activation. The general list uses paged menus.
  if (!activation) return choose(state, {
    title: `${title} · ${pilotLabel(state.pilot)}`, prompt: 'Choose a training program', back: home(state),
    options: trackList.map(program => ({ label: program.name, description: enrollmentName(program), value: program })),
  }, program => enrollmentActions(state, program, false));
  view.select('Choose a training track', trackList.map(program =>
    ({ label: program.name, description: enrollmentName(program), value: program })),
  (_event, program) => enrollmentActions(state, program, true));
  view.buttons(['No Training Yet', () => close(state, state.activationMessage + '\n\nNo additional enrollment was submitted.')]);
  return view.show();
}

function enrollmentActions(state, program, activation) {
  const back = () => enrollment(state, activation);
  const completion = program.completion_qualification_event_id;
  const embed = card(safe(program.name)).setDescription([
    pilotLabel(state.pilot), `Enrollment: **${enrollmentName(program)}**`,
    !program.enabled && 'This program is currently disabled.',
    completion && `Completion qualification event: \`${completion}\``,
  ].filter(Boolean).join('\n'));
  const view = screen(state, embed, { back });
  const allowed = state.actor.role === 'command_staff' || instructorProgram(program.id);
  const details = (label, options) => instructionDetails(state, {
    source: 'enrollment', programId: program.id, expectedVersion: program.version ?? null, ...options,
  }, label, () => enrollmentActions(state, program, activation), activation);
  if (completion && !activation && program.enabled && allowed) {
    view.buttons(primary('Reopen Training', {
      title: 'Reopen completed training', fields: [noteField('Reopening reason', true)],
      submit: (_event, _value, data) => reviewReopening(state, program, data.note, () => enrollmentActions(state, program, false)),
    }));
  }
  if (!completion && program.enabled && allowed) {
    view.buttons(!program.active && primary(program.active === null ? 'Enroll' : 'Resume', () =>
      details(program.active === null ? 'Start enrollment' : 'Resume enrollment', { active: true })),
    program.active && !activation && ['Send Updated Instructions', () => details('Send updated instructions', { active: true, repeat: true })],
    program.active && !activation && state.actor.role === 'command_staff' &&
      danger('Pause Enrollment', () => details('Pause enrollment', { active: false })));
  }
  return view.show();
}

function reviewReopening(state, program, rawReason, back) {
  const reason = text(rawReason, 'Reopening reason', true);
  const view = screen(state, card('Confirm recurrent training').setDescription([
    `${pilotLabel(state.pilot)} · ${safe(program.name)}`,
    `Original qualification event: \`${program.completion_qualification_event_id}\``,
    `Reason: ${safe(reason)}`,
    'Reopening restores active training and retains the prior completion and qualification history.',
  ].join('\n')), { back });
  view.buttons(primary('Confirm Reopening', async interaction => {
    const route = managed.enabled() ? await managed.enrollmentRoute(interaction, program.id) : 'legacy';
    if (route !== 'legacy') {
      managed.requireEntryReview(route, 'reopen', true);
      await managed.changeEnrollment(interaction, { action: 'reopen', pilot: state.pilot, program: program.id,
        expected: program.version, completionEvent: program.completion_qualification_event_id, reason });
      return state.navigation.manage(state, 'Training reopened. Review the managed enrollment in Crew Center.');
    }
    await requireSpecialty({ interaction, roles: state.roles }, 'enroll', program.id, state.actor.role);
    const id = await lifecycle.reopenEnrollment(state.db, { pilot: state.pilot, programId: program.id,
      qualificationEvent: program.completion_qualification_event_id, expectedVersion: program.version,
      actor: state.actor, requestId: interaction.id, reason });
    return state.navigation.manage(state, `Training reopened. Audit event: \`${id}\`.`);
  }));
  return view.show();
}

async function verifiedRecipient(state, input) {
  if (input.active === false) return null;
  const id = await training.linkedDiscordForPilot(state.db, state.pilot.pilot_id);
  if (!id || id !== state.discordId || !await state.interaction.guild.members.fetch({ user: id, force: true }).catch(() => null)) {
    throw new TrainingError('The pilot needs an unchanged, verified Discord account in this server. Refresh the dashboard and review the link.');
  }
  return id;
}

async function instructionDetails(state, input, label, back, activation = false) {
  const group = await ops.instructionGroup(state.db, state.actor, input);
  const recipient = await verifiedRecipient(state, input);
  const review = note => reviewInstruction(state, input, group, recipient, label, back, activation, note);
  if (input.active === false) return review('');
  const view = screen(state, card(label).setDescription(`${pilotLabel(state.pilot)} · ${safe(group.name)}\nAdd an optional note for the private training thread.`), { back });
  view.buttons(['Add Note', { title: 'Private training instructions', fields: [noteField('Instructional note')],
    submit: (_event, _value, data) => review(data.note) }], primary('Review Request', () => review('')));
  return view.show();
}

function reviewInstruction(state, input, group, recipient, label, back, activation, rawNote) {
  const note = text(rawNote, 'Instructional note');
  const embed = card(`Confirm · ${label}`).setDescription([
    `${pilotLabel(state.pilot)} · ${safe(group.name)}`,
    recipient && 'Destination: verified private training thread.',
    note && `Note: ${safe(note)}`,
  ].filter(Boolean).join('\n'));
  const view = screen(state, embed, { back });
  view.buttons((input.active === false ? danger : primary)('Confirm', async interaction => {
    if (await verifiedRecipient(state, input) !== recipient) throw new TrainingError('The verified account changed. Review the pilot before sending.');
    const route = input.source === 'enrollment' && managed.enabled()
      ? await managed.enrollmentRoute(interaction, input.programId) : 'legacy';
    if (route !== 'legacy') {
      const action = input.active === false ? 'pause' : (input.expectedVersion && !input.repeat ? 'resume' : 'enroll');
      managed.requireEntryReview(route, action, input.expectedVersion);
      const result = await managed.changeEnrollment(interaction, {
        action, pilot: state.pilot, program: input.programId,
        expected: input.expectedVersion, traineeDiscordId: recipient, note, repeat: input.repeat,
      });
      const delivered = result.eventId && input.active !== false
        ? await tryInstructionDelivery(state.db, interaction.guild, result.eventId).catch(() => ({ state: 'pending' }))
        : { state: 'none' };
      const message = (label + (result.status === 'unchanged' ? ' was unchanged. ' : ' recorded in Crew Center. ') +
        deliverySummary(delivered)).trim();
      return activation ? enrollment(state, true, message) : state.navigation.manage(state, message);
    }
    await requireSpecialty({ interaction, roles: state.roles }, 'enroll', input.programId, state.actor.role);
    const event = await ops.commitInstruction(state.db, state.actor, {
      ...input, pilot: state.pilot, traineeDiscordId: recipient, note, interactionId: interaction.id, guildId: state.guildId,
    });
    const delivered = event.discord_state ? await tryInstructionDelivery(state.db, interaction.guild, event.event_id).catch(() => ({ state: 'pending' }))
      : { state: 'none' };
    const result = event.kind === 'unchanged' ? 'Enrollment was unchanged.' : `${label} recorded.`;
    const warning = event.discord_state && event.resources.length === 0 ? ' No active resources were configured.' : '';
    const message = `${result} ${deliverySummary(delivered)}${warning} Event: \`${event.event_id}\`.`;
    return activation ? enrollment(state, true, message) : state.navigation.manage(state, message);
  }));
  return view.show();
}

function voidForm(state, id, back) {
  ops.assertStaff(state.actor, true);
  const view = screen(state, card('Void a training evaluation').setDescription(
    'The evaluation stays in history with the correction reason. Its outcome will be excluded from progress.'), { back });
  view.buttons(['Enter Correction Reason', { title: 'Void training evaluation', fields: [noteField('Correction reason', true)],
    submit: async (_event, _value, data) => {
      const prepared = await ops.correction(state.db, state.actor, state.pilot, id, data.note);
      const { target, reason } = prepared;
      const confirm = screen(state, card('Confirm evaluation correction').setDescription([
        pilotLabel(state.pilot), `${safe(target.program_name)} · ${safe(target.lesson_name)} · ${target.training_date}`,
        `${OUTCOMES[target.outcome]} · \`${target.record_id}\``, `Reason: ${safe(reason)}`,
      ].join('\n')), { back: () => voidForm(state, id, back) });
      confirm.buttons(danger('Void Evaluation', async event => {
        const changed = await ops.commitCorrection(state.db, state.actor, state.pilot, event.id, prepared);
        return state.navigation.manage(state, changed ? 'Evaluation voided and retained in history.' : 'Evaluation was already voided.');
      }));
      return confirm.show();
    },
  }]);
  return view.show();
}

async function deliveries(state, back, page = 0) {
  const rows = await ops.recentInstructions(state.db, state.actor, state.pilot, state.guildId, 9, page * 8);
  const view = screen(state, card(`Instruction deliveries · ${pilotLabel(state.pilot)}`)
    .setDescription(rows.length ? 'Choose an audited delivery to inspect or reconcile it.' : 'No instruction deliveries on this page.')
    .setFooter({ text: `Page ${page + 1}` }), { back, refresh: () => deliveries(state, back, page) });
  view.select('Choose an instruction event', rows.slice(0, 8).map(row =>
    ({ label: row.label, description: `${row.date} · ${row.kind} · ${row.event_id}`, value: row.event_id })),
  (_event, id) => inspectDelivery(state, id, () => deliveries(state, back, page)));
  view.buttons(page > 0 && ['Previous', () => deliveries(state, back, page - 1)], rows.length > 8 && ['Next', () => deliveries(state, back, page + 1)]);
  return view.show();
}

async function inspectDelivery(state, id, back, result) {
  const event = await ops.pilotInstruction(state.db, state.actor, state.pilot, state.guildId, id);
  const embed = card('Instruction delivery').setDescription(clip([
    `${pilotLabel(state.pilot)} · ${safe(event.label)} · \`${id}\``,
    deliverySummary(result ?? { state: event.discord_state || 'none', result: event.discord_result }),
    event.rating_state && `Trainee rating delivery: ${safe(event.rating_state)}${event.rating_result ? ` · ${safe(event.rating_result)}` : ''}`,
  ].filter(Boolean).join('\n'), 3800));
  const view = screen(state, embed, { back, refresh: () => inspectDelivery(state, id, back) });
  if (['pending', 'retry', 'sending', 'uncertain'].includes(event.discord_state)) {
    view.buttons(['Review Recovery', () => {
      const confirm = screen(state, card('Confirm delivery recovery').setDescription(
        'The worker checks the existing private thread for a sent message first. If delivery cannot be verified, it uses the saved request and its existing recovery safeguards.'),
      { back: () => inspectDelivery(state, id, back) });
      confirm.buttons(primary('Reconcile or Retry', async interaction => {
        await ops.pilotInstruction(state.db, state.actor, state.pilot, state.guildId, id);
        const result = await tryInstructionDelivery(state.db, interaction.guild, id, state.actor);
        return inspectDelivery(state, id, back, result);
      }));
      return confirm.show();
    }]);
  }
  return view.show();
}

module.exports = { evaluate, award, materials, enrollment, voidForm, deliveries };
