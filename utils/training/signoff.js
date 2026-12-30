const { EmbedBuilder } = require('discord.js');
const service = require('./service');
const { requireSpecialty } = require('./legacyScope');
const { createPirepBridge } = require('../pirepBridge');
const { signoffReview } = require('../pirepReview');
const { commitEvaluation } = require('./operations');
const { OUTCOMES, TrainingError, durationLabel } = require('./validation');
const { noMentions, safe, pilotLabel, confirm, postTrainingUpdate, pirepReference, progressLabel } = require('./discord');

function canUse(action, targeted, hasRole, roles) {
  const command = Boolean(roles.COMMAND_STAFF_ROLE_ID && hasRole(roles.COMMAND_STAFF_ROLE_ID));
  const instructor = Boolean(roles.INSTRUCTOR_PILOT_ROLE_ID && hasRole(roles.INSTRUCTOR_PILOT_ROLE_ID));
  if (['void', 'duration', 'pause', 'configure'].includes(action)) return command;
  if (['record', 'pilot', 'roster', 'stats', 'instructors', 'enroll', 'materials', 'delivery'].includes(action) || (action === 'history' && targeted)) return command || instructor;
  return action === 'progress' || action === 'history';
}

async function staffActor({ interaction, db, roles }, action, original) {
  if (!interaction.inGuild() || !process.env.GUILD_ID || interaction.guildId !== process.env.GUILD_ID) {
    throw new TrainingError('Training is available only in the configured vUSCG server.');
  }
  const member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
  const has = roleId => roleId && member.roles.cache.has(roleId);
  if (!canUse(action, true, has, roles)) {
    throw new TrainingError('Your training staff permissions could not be confirmed.');
  }
  const role = has(roles.COMMAND_STAFF_ROLE_ID) ? 'command_staff' : 'instructor_pilot';
  if (action === 'pilot') await requireSpecialty({ interaction, roles }, 'review', null, role);
  const pilot = await service.linkedPilot(db, interaction);
  if (original && (String(pilot.id) !== String(original.id) || String(pilot.pilot_id) !== String(original.pilot_id ?? original.pilotId))) {
    throw new TrainingError('Your linked pilot account changed. Run the command again.');
  }
  return { id: String(pilot.id), discordId: interaction.user.id, pilotId: String(pilot.pilot_id),
    role };
}

async function confirmedActor(ctx, action, summary, original, label) {
  if (!(await confirm(ctx.interaction, summary, label))) return null;
  return staffActor(ctx, action, original);
}

function signoffSummary(staffPilot, { pilot, lesson, data, repeat = false }) {
  if (data.pirepId && repeat) throw new TrainingError('Linked evaluations allow one active record per lesson and outcome.');
  return new EmbedBuilder().setTitle('Confirm training attempt').setDescription([
    pilotLabel(pilot),
    `${safe(lesson.program_name)} · ${safe(lesson.name)} (${data.lessonId})`,
    `${OUTCOMES[data.outcome]} · ${data.date} · Instructor C${staffPilot.pilotId ?? staffPilot.pilot_id}`,
    data.pirepId ? `PIREP: ${pirepReference(data.pirepId)}` : '',
    `Recorded training duration: ${durationLabel(data.duration)}`,
    data.comments ? `Comments: ${safe(data.comments)}` : '',
    repeat ? 'An identical attempt may be saved as an intentional repeat.' : '',
  ].filter(Boolean).join('\n'));
}

async function prepareSignoff(ctx, input, previous) {
  if (!input.data.pirepId) return input;
  const review = await signoffReview(ctx.bridge ?? createPirepBridge(), input.data.pirepId, previous);
  return { ...input, review };
}

async function persistSignoff(ctx, actor, input) {
  const { db, interaction } = ctx;
  const { pilot, lesson, data } = input;
  const current = await prepareSignoff(ctx, input, input.review);
  await requireSpecialty(ctx, 'evaluate', data.programId, actor.role);
  const saved = await commitEvaluation(db, actor, interaction.id, current);
  const content = saved.created ? `Saved training record \`${saved.recordId}\`.`
    : `This interaction already saved \`${saved.recordId}\`${saved.voided ? ' (now voided)' : ''}.`;

  let tracks;
  try {
    tracks = await service.progress(db, pilot.id);
  } catch {
    // A committed training record remains authoritative if a follow-up query fails.
  }
  const track = tracks?.find(item => item.id === data.programId);
  const counts = track ? ` ${progressLabel(track)}`
    : ' Use /training pilot to refresh progress.';
  if (saved.created) {
    const traineeDiscordId = await service.linkedDiscordForPilot(db, pilot.pilot_id).catch(() => null);
    await postTrainingUpdate(interaction.guild, { pilot, lesson, data, actor, track, traineeDiscordId });
  }
  return content + counts;
}

async function saveSignoff(ctx, staffPilot, draft) {
  const input = await prepareSignoff(ctx, draft);
  const actor = await confirmedActor(ctx, 'record', signoffSummary(staffPilot, input), staffPilot, 'Save attempt');
  if (!actor) return;
  await ctx.interaction.editReply({ content: await persistSignoff(ctx, actor, input), allowedMentions: noMentions });
}

module.exports = { canUse, staffActor, confirmedActor, prepareSignoff, signoffSummary, persistSignoff, saveSignoff };
