const { requireSpecialty } = require('../utils/training/legacyScope');
const { acknowledge, logFailure } = require('../utils/interactionResponses');
const { MessageFlags, EmbedBuilder, SlashCommandBuilder } = require('discord.js');
const service = require('../utils/training/service');
const { instruction } = require('../utils/training/instructions');
const managed = require('../utils/training/managed');
const instructor = require('../utils/training/instructor');
const { instructorProgram } = require('../utils/training/programPolicy');
const { instructionGroup, commitInstruction } = require('../utils/training/operations');
const { tryInstructionDelivery, deliverySummary } = require('../utils/training/instructionDelivery');
const qualifications = require('../utils/training/qualifications');
const { showDashboard } = require('../utils/training/dashboardDiscord');
const { durationRecord, correctDuration } = require('../utils/training/duration');
const { canUse, confirmedActor, saveSignoff } = require('../utils/training/signoff');
const {
  TrainingError, OUTCOMES, TEXT_LIMIT, code, text, recordId, durationLabel,
} = require('../utils/training/validation');
const {
  noMentions, safe, pilotLabel, checkRate, progressEmbed, progressLabel, historyEmbed, HISTORY_PAGE_SIZE, confirm, deliverReceipt,
} = require('../utils/training/discord');

const pilotOption = (option, required = true) => option.setName('pilot_id').setDescription('Public pilot number, for example 3250')
  .setMinValue(1).setMaxValue(999999999999999).setRequired(required);
const trackOption = option => option.setName('track').setDescription('Training program ID, such as rw or fw')
  .setMaxLength(32).setRequired(true);
const pageOption = option => option.setName('page').setDescription('Page to display (default 1)')
  .setMinValue(1).setMaxValue(100000);

const dateOptions = sub => sub
  .addStringOption(o => o.setName('start').setDescription('Start date YYYY-MM-DD, inclusive').setMaxLength(10))
  .addStringOption(o => o.setName('end').setDescription('End date YYYY-MM-DD, inclusive').setMaxLength(10));

const noteOption = o => o.setName('note').setDescription('Optional instructions posted in the private trainee thread').setMaxLength(TEXT_LIMIT);

const definition = new SlashCommandBuilder()
  .setName('training').setDescription('Record and view vUSCG training')
  .addSubcommand(sub => sub.setName('record').setDescription('Instructor or Command Staff: record a training attempt')
    .addIntegerOption(o => pilotOption(o))
    .addStringOption(trackOption)
    .addStringOption(o => o.setName('lesson').setDescription('Lesson ID, such as flight-4').setMaxLength(32).setRequired(true))
    .addStringOption(o => o.setName('result').setDescription('Evaluation outcome').setRequired(true)
      .addChoices(...Object.entries(OUTCOMES).map(([value, name]) => ({ name, value }))))
    .addStringOption(o => o.setName('comments').setDescription('Private instructor comments').setMaxLength(TEXT_LIMIT))
    .addStringOption(o => o.setName('date').setDescription('Training date YYYY-MM-DD (default today UTC)').setMaxLength(10))
    .addStringOption(o => o.setName('pirep_id').setDescription('Optional submitted PIREP ID for this pilot').setMaxLength(64))
    .addIntegerOption(o => o.setName('minutes').setDescription('Known training duration in whole minutes').setMinValue(1).setMaxValue(1440))
    .addBooleanOption(o => o.setName('repeat').setDescription('Allow an intentional repeat of an otherwise identical attempt')))
  .addSubcommand(sub => sub.setName('progress').setDescription('View your own training progress').addIntegerOption(pageOption))
  .addSubcommand(sub => sub.setName('pilot').setDescription('Instructor or Command Staff: view a pilot’s progress')
    .addIntegerOption(o => pilotOption(o)).addIntegerOption(pageOption))
  .addSubcommand(sub => sub.setName('history').setDescription('View training attempts, including voided records')
    .addIntegerOption(o => pilotOption(o, false)).addIntegerOption(pageOption))
  .addSubcommand(sub => sub.setName('enroll').setDescription('Start or resume an enrollment. Command Staff can pause')
    .addIntegerOption(o => pilotOption(o))
    .addStringOption(trackOption)
    .addBooleanOption(o => o.setName('active').setDescription('True to start or resume (default), false to pause'))
    .addStringOption(noteOption)
    .addBooleanOption(o => o.setName('repeat').setDescription('Explicitly send new instructions to an already active trainee')))
  .addSubcommand(sub => sub.setName('confirm').setDescription('Confirm a private Crew Center training action')
    .addStringOption(o => o.setName('code').setDescription('12-character confirmation code in Training Center')
      .setMinLength(12).setMaxLength(12).setRequired(true)))
  .addSubcommand(sub => sub.setName('reopen').setDescription('Reopen completed training in a managed program')
    .addIntegerOption(o => pilotOption(o))
    .addStringOption(trackOption)
    .addStringOption(o => o.setName('reason').setDescription('Reason for reopening the completed enrollment').setMaxLength(TEXT_LIMIT).setRequired(true)))
  .addSubcommand(sub => sub.setName('materials').setDescription('Share configured resources in a private training thread')
    .addIntegerOption(o => pilotOption(o))
    .addStringOption(o => o.setName('category').setDescription('Resource category code').setMaxLength(32).setRequired(true))
    .addStringOption(noteOption))
  .addSubcommand(sub => sub.setName('delivery').setDescription('Inspect or recover a training instruction delivery')
    .addStringOption(o => o.setName('event_id').setDescription('Instruction event UUID').setMinLength(36).setMaxLength(36).setRequired(true))
    .addBooleanOption(o => o.setName('retry').setDescription('Command Staff: retry after verifying the thread')))
  .addSubcommand(sub => sub.setName('void').setDescription('Command Staff: void a training record and retain its audit history')
    .addStringOption(o => o.setName('record_id').setDescription('Training record UUID').setMinLength(36).setMaxLength(36).setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason for voiding the record').setMaxLength(TEXT_LIMIT).setRequired(true)))
  .addSubcommand(sub => sub.setName('duration').setDescription('Command Staff: correct an evaluation’s recorded duration')
    .addStringOption(o => o.setName('record_id').setDescription('Training record UUID').setMinLength(36).setMaxLength(36).setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Verified evidence or correction reason').setMaxLength(TEXT_LIMIT).setRequired(true))
    .addIntegerOption(o => o.setName('minutes').setDescription('New training minutes. Omit to mark duration unknown').setMinValue(1).setMaxValue(1440)))
  .addSubcommand(sub => sub.setName('roster').setDescription('Staff: browse enrolled pilots and follow-up indicators')
    .addStringOption(o => o.setName('track').setDescription('Optional training program code').setMaxLength(32))
    .addStringOption(o => o.setName('status').setDescription('Filter enrollment status')
      .addChoices({ name: 'Active', value: 'active' }, { name: 'Paused or unavailable', value: 'paused' },
        { name: 'Completed', value: 'completed' }))
    .addIntegerOption(pageOption))
  .addSubcommand(sub => dateOptions(sub.setName('stats').setDescription('Staff: view training and qualification statistics')))
  .addSubcommand(sub => dateOptions(sub.setName('instructors').setDescription('Staff: view verified instructor activity'))
    .addIntegerOption(pageOption));

if (managed.instructorEnabled()) {
  definition.addSubcommand(sub => sub.setName('request').setDescription('Privately request instructor review for your own training')
    .addStringOption(o => o.setName('program').setDescription('Program to request. An instructor decides enrollment.')
      .setRequired(true).addChoices(...instructor.programs.filter(p => instructorProgram(p.value)))));
  definition.addSubcommand(sub => sub.setName('requests').setDescription('Staff: review pending enrollment requests privately'));
  definition.addSubcommand(sub => sub.setName('manage').setDescription('Staff: enroll a trainee, review a flight or confirm a qualification privately')
    .addIntegerOption(o => pilotOption(o).setMaxValue(9999999999))
    .addStringOption(o => o.setName('program').setDescription('Training program').setRequired(true)
      .addChoices(...instructor.programs))
    .addStringOption(o => o.setName('pirep_id').setDescription('Original report to evaluate, if applicable').setMaxLength(64)));
}

async function record(ctx, staffPilot, pilotId) {
  const { db, interaction } = ctx;
  const options = interaction.options;
  const duration = options.getInteger('minutes');
  const preview = await service.previewEvaluation(db, pilotId, {
    programId: options.getString('track'),
    lessonId: options.getString('lesson'),
    outcome: options.getString('result'),
    date: options.getString('date'),
    comments: options.getString('comments'),
    pirepId: options.getString('pirep_id'),
    ...(duration == null ? {} : { duration }),
  });
  return saveSignoff(ctx, staffPilot, { ...preview, repeat: options.getBoolean('repeat') === true });
}

async function sendInstruction(ctx, staffPilot, pilotId, action) {
  const { db, interaction } = ctx;
  const options = interaction.options;
  const isEnrollment = action !== 'materials';
  const active = action !== 'pause';
  const programId = isEnrollment ? code(options.getString('track'), 'program') : null;
  if (action === 'enroll' && !instructorProgram(programId) && !canUse('configure', true, ctx.hasRole, ctx.roles)) {
    throw new TrainingError('Instructors may enroll pilots in Fixed Wing, Rotary Wing and approved specialty programs.');
  }
  const repeat = isEnrollment && options.getBoolean('repeat') === true;
  const note = text(options.getString('note'), 'Instructor note');
  if (!active && (repeat || note)) throw new TrainingError('Pause requests cannot send instructional notes.');
  const pilot = await service.findPilot(db, pilotId);
  const source = isEnrollment ? 'enrollment' : 'materials';
  const categoryId = isEnrollment ? null : options.getString('category');
  // The command gate protects the preview; the service checks fresh authorization again at commit.
  const previewActor = { role: canUse('configure', true, ctx.hasRole, ctx.roles) ? 'command_staff' : 'instructor_pilot' };
  const group = await instructionGroup(db, previewActor, { source, programId, categoryId, active });
  const currentEnrollment = isEnrollment ? await service.enrollment(db, pilot.id, programId) : null;
  const traineeDiscordId = active ? await service.linkedDiscordForPilot(db, pilot.pilot_id) : null;
  if (active && (!traineeDiscordId || !(await interaction.guild.members.fetch({user: traineeDiscordId, force: true}).catch(() => null)))) {
    throw new TrainingError('This pilot needs one verified Discord account in this server.');
  }

  const reason = isEnrollment ? (active ? (repeat ? 'Start, resume, or explicitly send updated instructions' : 'Start or resume') : 'Pause') : 'Share resources';
  const summary = new EmbedBuilder().setTitle('Confirm training instruction').setDescription([
    `${pilotLabel(pilot)} · ${safe(group.name)} · ${reason}`,
    note && `Instructor note for the private thread: ${safe(note)}`,
  ].filter(Boolean).join('\n'));
  const reviewAction = action === 'enroll' && !instructorProgram(programId) ? 'configure' : action;
  const actor = await confirmedActor(ctx, reviewAction, summary, staffPilot);
  if (!actor) return;

  await requireSpecialty(ctx, isEnrollment ? 'enroll' : 'teach', programId, actor.role);
  const event = await commitInstruction(db, actor, {
    source, pilot, traineeDiscordId,
    programId, categoryId: group.category_id, active, repeat, note, interactionId: interaction.id, guildId: interaction.guildId,
    ...(isEnrollment ? { expectedVersion: currentEnrollment?.version ?? null } : {}),
  });
  const result = event.discord_state
    ? await tryInstructionDelivery(db, interaction.guild, event.event_id).catch(() => ({ state: 'pending' })) : { state: 'none' };
  const status = event.kind === 'unchanged' ? 'The enrollment was already in the requested state. No new delivery was queued.'
    : isEnrollment ? `Enrollment ${event.kind === 'pause' ? 'paused' : 'active'}.` : 'Materials sharing saved.';
  const warning = event.discord_state && event.resources.length === 0
    ? ' No active materials are configured. Ask Command Staff to add links.' : '';
  await interaction.editReply({
    content: `${status} ${deliverySummary(result)}${warning} Event: \`${event.event_id}\`.`,
    allowedMentions: noMentions,
  });
}

async function managedEnrollment(ctx, pilotId, action, program, route) {
  const { db, interaction } = ctx;
  const options = interaction.options;
  const pilot = await managed.findManagedPilot(db, pilotId);
  const track = await service.getProgram(db, program);
  const enrollment = await service.enrollment(db, pilot.id, program);
  const completionEvent = enrollment?.completion_qualification_event_id ?? null;
  const repeat = action === 'enroll' && options.getBoolean('repeat') === true;
  const note = action === 'enroll' ? text(options.getString('note'), 'Instructor note') : null;
  const reason = action === 'reopen' ? text(options.getString('reason'), 'Reopening reason', true) : null;
  if (action === 'reopen' && !completionEvent) throw new TrainingError('This enrollment has no recorded completion to reopen.');
  if (action === 'enroll' && completionEvent) throw new TrainingError('This enrollment is completed. Use /training reopen if the trainee needs to return to training.');
  if (action === 'enroll' && !enrollment && managed.instructorEnabled() &&
      instructor.programs.some(entry => entry.value === program)) {
    if (repeat) throw new TrainingError('Repeat applies only to an active enrollment. Start this enrollment without repeat.');
    // Use the same private Stage Zero choice, admission checks and signed receipt
    // as /training manage. Never fall back to a legacy write after a failed review.
    return instructor.manage(interaction, { program, note });
  }
  managed.requireEntryReview(route, action, enrollment);
  if (action === 'pause' && (options.getBoolean('repeat') || options.getString('note'))) {
    throw new TrainingError('Pause requests cannot send instructional notes.');
  }

  const descriptions = {
    enroll: enrollment?.active ? 'Review the existing active enrollment.' : 'Start or resume training under the published program.',
    pause: 'Pause this enrollment. Existing training history remains available.',
    reopen: 'Return this completed enrollment to active training. The previous completion stays in history.',
  };
  const summary = new EmbedBuilder().setTitle('Confirm managed training change').setDescription([
    pilotLabel(pilot), safe(track.name), descriptions[action],
    repeat && 'Send updated instructions for this active enrollment.',
    note && 'Private instructor note: ' + safe(note),
    reason && 'Reopening reason: ' + safe(reason),
  ].filter(Boolean).join('\n'));
  if (!await confirm(interaction, summary)) return;
  const target = await managed.findManagedPilot(db, pilotId);
  if (target.id !== pilot.id) throw new TrainingError('The pilot mapping changed. Review the pilot before confirming.');
  const recipient = action !== 'enroll' ? null : await service.linkedDiscordForPilot(db, target.pilot_id);
  const member = recipient ? await interaction.guild.members.fetch({ user: recipient, force: true }).catch(() => null) : null;
  const transition = action === 'enroll' && enrollment && !enrollment.active ? 'resume' : action;
  const result = await managed.changeEnrollment(interaction, {
    action: transition, pilot: target, program, expected: enrollment?.version ?? null, traineeDiscordId: member ? recipient : null,
    completionEvent: action === 'reopen' ? completionEvent : null, reason, note, repeat,
  });
  const delivered = result.eventId && action === 'enroll'
    ? await tryInstructionDelivery(db, interaction.guild, result.eventId).catch(() => ({ state: 'pending' })) : { state: 'none' };
  const outcome = result.status === 'unchanged' ? 'The enrollment already had the requested state.'
    : { enroll: 'Enrollment saved.', resume: 'Training resumed.', pause: 'Training paused.',
        reopen: 'Training reopened. An instructor confirms the first assignment.' }[transition];
  await deliverReceipt(interaction, (outcome + ' ' + deliverySummary(delivered)).trim());
}

async function inspectDelivery(ctx) {
  const { interaction, db } = ctx;
  const id = recordId(interaction.options.getString('event_id')?.toLowerCase());
  const event = await instruction(db, id);
  if (!event || event.guild_id !== interaction.guildId) throw new TrainingError('Training instruction not found in this server.');
  let result = { state: event.discord_state || 'none', result: event.discord_result };
  if (interaction.options.getBoolean('retry')) {
    if (!canUse('configure', true, ctx.hasRole, ctx.roles)) throw new TrainingError('Only Command Staff may reconcile or retry delivery.');
    const staff = await service.linkedPilot(db, interaction);
    const summary = new EmbedBuilder().setTitle('Confirm delivery recovery').setDescription([
      `Event \`${id}\` for C${event.public_pilot_id}`,
      'Check the existing private thread first. If no sent message can be verified, this retries the saved message.',
    ].join('\n'));
    const actor = await confirmedActor(ctx, 'configure', summary, staff, 'Reconcile or retry');
    if (!actor) return;
    result = await tryInstructionDelivery(db, interaction.guild, id, actor);
  }

  const rating = event.rating_state ? ` Native trainee rating: ${safe(event.rating_state)}${event.rating_result ? ` (${safe(event.rating_result)})` : ''}.` : '';
  await interaction.editReply({
    content: `Event \`${id}\` · C${event.public_pilot_id} · ${safe(event.label)}. ${deliverySummary(result)}${rating}`,
    allowedMentions: noMentions,
  });
}

async function correct(ctx, staffPilot) {
  const { db, interaction } = ctx;
  const id = interaction.options.getString('record_id')?.toLowerCase();
  const reason = text(interaction.options.getString('reason'), 'Correction reason', true);
  const target = await service.getRecord(db, id);
  if (target.voided_at) throw new TrainingError('That training record is already voided.');
  const summary = new EmbedBuilder().setTitle('Confirm voiding training record').setDescription([
    `C${target.public_pilot_id} · ${safe(target.program_name)} · ${safe(target.lesson_name)}`,
    `${target.training_date} · ${OUTCOMES[target.outcome]} · \`${id}\``,
    `Reason: ${safe(reason)}`,
    'The original entry stays in history and is excluded from progress.',
  ].join('\n'));
  const actor = await confirmedActor(ctx, 'void', summary, staffPilot, 'Void record');
  if (!actor) return;
  const changed = await service.voidRecord(db, { id, reason, actor, interactionId: interaction.id });
  let detail = '';
  if (changed) {
    try {
      const items = await service.progress(db, target.user_id);
      const track = items.find(item => item.id === target.program_id);
      if (track) detail = ` ${progressLabel(track)}`;
    } catch {
      detail = ' Use /training pilot to refresh progress.';
    }
  }
  await interaction.editReply({
    content: `Record \`${id}\` ${changed ? 'voided' : 'was already voided'}.${detail}`, allowedMentions: noMentions,
  });
}

async function changeDuration(ctx, staffPilot) {
  const { db, interaction } = ctx;
  const target = await durationRecord(db, interaction.options.getString('record_id')?.toLowerCase());
  const duration = interaction.options.getInteger('minutes');
  const reason = text(interaction.options.getString('reason'), 'Correction reason', true);
  const summary = new EmbedBuilder().setTitle('Confirm training duration correction').setDescription([
    `C${target.public_pilot_id} · Record \`${target.record_id}\``,
    `From ${durationLabel(target.duration_minutes)} to ${durationLabel(duration)}`, `Reason: ${safe(reason)}`,
  ].join('\n'));
  const actor = await confirmedActor(ctx, 'duration', summary, staffPilot);
  if (!actor) return;
  const changed = await correctDuration(db, actor, { target, duration, reason, requestId: interaction.id });
  await interaction.editReply({ content: changed ? 'Duration correction recorded in the audit history.' : 'The recorded duration is unchanged.',
    embeds: [], components: [], allowedMentions: noMentions });
}

async function execute(ctx) {
  const { interaction, db, roles, hasRole } = ctx;
  const reply = content => acknowledge(interaction, 'reply', { content, flags: MessageFlags.Ephemeral, allowedMentions: noMentions });
  if (!interaction.inGuild() || !process.env.GUILD_ID || interaction.guildId !== process.env.GUILD_ID) {
    return reply('Training commands are available only inside the configured vUSCG server.');
  }
  const subcommand = interaction.options.getSubcommand();
  const action = subcommand === 'enroll' && interaction.options.getBoolean('active') === false ? 'pause' : subcommand;
  const pilotId = interaction.options.getInteger('pilot_id');
  const managedAction = ['enroll', 'pause', 'reopen'].includes(action) && managed.enabled();
  if (action === 'request' && (!managed.instructorEnabled() || pilotId != null)) {
    return reply('Use Training Center to request a program for yourself. No request was sent.');
  }
  if (['manage', 'requests'].includes(action) && !managed.instructorEnabled()) return reply('Private instructor actions are unavailable. No change was submitted.');
  if (action === 'confirm' && !managed.enabled()) return reply('Crew Center training confirmation is unavailable.');
  if (!managedAction && !['confirm', 'manage', 'request', 'requests'].includes(action) && !canUse(action, pilotId != null, hasRole, roles)) {
    return reply('You do not have permission to use that training command.');
  }

  try {
    checkRate(interaction.user.id);
    await acknowledge(interaction, 'deferReply', { flags: MessageFlags.Ephemeral });
    if (action === 'request') {
      const message = await managed.pilotRequest(interaction, interaction.options.getString('program'));
      return deliverReceipt(interaction, safe(message));
    }
    if (action === 'requests') return await instructor.requests(interaction);
    if (action === 'manage') return await instructor.manage(interaction);
    if (action === 'confirm') {
      const result = await managed.confirmChallenge(interaction, interaction.options.getString('code'));
      const content = result.receipt === 'evaluation_saved'
        ? `Evaluation saved as **${OUTCOMES[result.outcome]}**. PIREP approval is separate.`
        : result.receipt === 'association_saved' ? 'Training report linked. Evaluation and PIREP approval are separate.'
        : result.status === 'held' ? 'Confirmed. Training Center explains what still needs review before an assignment can be created.'
        : 'Confirmed. Return to Training Center to review the current result.';
      return deliverReceipt(interaction, content);
    }
    if (managedAction) {
      const program = code(interaction.options.getString('track'), 'program');
      const route = await managed.enrollmentRoute(interaction, program);
      if (route !== 'legacy') return await managedEnrollment(ctx, pilotId, action, program, route);
      if (action === 'reopen') throw new TrainingError('Use Reopen Training in /pilot manage for this unmanaged program.');
      if (!canUse(action, pilotId != null, hasRole, roles)) throw new TrainingError('You do not have permission to use that training command.');
    }
    if (['pause', 'void', 'duration'].includes(action)) {
      await requireSpecialty(ctx, 'review', null, 'command_staff');
    } else if (['record', 'enroll'].includes(action)) {
      await requireSpecialty(ctx, action === 'record' ? 'evaluate' : 'enroll', code(interaction.options.getString('track'), 'program'));
    } else if (['roster', 'stats', 'instructors', 'delivery', 'materials', 'pilot'].includes(action)
        || (action === 'history' && pilotId != null)) {
      await requireSpecialty(ctx, 'review');
    }
    if (['roster', 'stats', 'instructors'].includes(action)) return await showDashboard(ctx, action);
    if (action === 'delivery') {
      const member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
      if (!canUse(action, true, id => member.roles.cache.has(id), roles)) throw new TrainingError('Staff permissions could not be verified.');
      return await inspectDelivery(ctx);
    }
    if (['record', 'enroll', 'pause', 'materials', 'void', 'duration'].includes(action)) {
      const staffPilot = await service.linkedPilot(db, interaction);
      if (action === 'record') return await record(ctx, staffPilot, pilotId);
      if (action === 'duration') return await changeDuration(ctx, staffPilot);
      if (action !== 'void') return await sendInstruction(ctx, staffPilot, pilotId, action);
      return await correct(ctx, staffPilot);
    }
    const pilot = action === 'progress' || pilotId == null
      ? await service.linkedPilot(db, interaction)
      : await service.findPilot(db, pilotId);
    const page = interaction.options.getInteger('page') ?? 1;
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw new TrainingError('Enter a valid page number.');
    const embed = action === 'history'
      ? historyEmbed(pilot, await service.history(db, pilot.id, HISTORY_PAGE_SIZE + 1, (page - 1) * HISTORY_PAGE_SIZE), page)
      : progressEmbed(pilot, await service.progress(db, pilot.id), page, await qualifications.activeAwards(db, pilot.id));
    await interaction.editReply({ embeds: [embed], allowedMentions: noMentions });
  } catch (error) {
    const content = error instanceof TrainingError ? error.message
      : error.code === 'ER_NO_SUCH_TABLE' ? 'Training storage is unavailable. Ask Command Staff to check the database migration.'
      : 'Training could not complete. Check training history or enrollment status before retrying a change.';
    if (!(error instanceof TrainingError)) logFailure('Training command failed:', error);
    if (!interaction.deferred && !interaction.replied) return reply(content);
    await interaction.editReply({ content, embeds: [], components: [], allowedMentions: noMentions });
  }
}

module.exports = { name: 'training', definition, execute, canUse };
