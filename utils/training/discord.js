const { acknowledge, logFailure } = require('../interactionResponses');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, escapeMarkdown } = require('discord.js');
const { OUTCOMES, TrainingError, durationLabel } = require('./validation');
const { reportUrl } = require('../pirepEvidence');
const { postToTrainingThread } = require('./threads');
const { statusLabels } = require('./programPolicy');

const noMentions = { parse: [], repliedUser: false };
const safe = value => escapeMarkdown(String(value ?? '')).replace(/@/g, '@\u200b');
const pilotLabel = pilot => `C${pilot.pilot_id} — ${safe(pilot.name).slice(0, 120)}`;
const HISTORY_PAGE_SIZE = 2;
const PROGRESS_PAGE_SIZE = 12;
const total = track => track.completed.length + track.remaining.length;
const completion = (passed, count) => count ? `${Math.floor(passed / count * 100)}%` : 'unavailable';
const recentCommands = new Map();

// Crew Center already committed. A lost Discord reply may only repeat the final
// edit to the same private interaction. Never re-enter a decision or send a new message.
async function deliverReceipt(interaction, content, embed) {
  const body = { content, embeds: embed ? [embed] : [], components: [], allowedMentions: noMentions };
  try {
    await interaction.editReply(body);
  } catch (error) {
    if (error?.status >= 400 && error.status < 500) {
      logFailure('Training receipt delivery failed:', error);
      return;
    }
    try {
      await interaction.editReply(body);
    } catch (retryError) {
      logFailure('Training receipt delivery failed:', retryError);
    }
  }
}

const short = value => {
  const text = safe(value);
  return text.length <= 150 ? text : text.slice(0, 149) + '…';
};

function progressLabel(track) {
  if (track.unavailable) return 'Progress unavailable. Check Training Center in Crew Center.';
  const count = `${track.completed.length}/${total(track)}`;
  if (!track.revision) return count + ' configured lessons passed';
  return [count + (track.trackPending ? ' shared flights passed' : ' lessons passed'), 'Revision ' + track.revision,
    track.trackPending ? 'Stage 3 track pending' : track.pathway && short(track.pathway),
    track.waived && `${track.waived} waived (excluded)`].filter(Boolean).join(' · ');
}

function pirepReference(id) {
  const url = reportUrl(id);
  return url ? `[${id}](<${url}>)` : safe(id);
}

function sourceLabel(source) {
  if (source === 'pirep') return 'PIREP-linked';
  if (source === 'import') return 'Historical import, Discord identity unverified';
  return 'Standalone';
}

function checkRate(userId) {
  const now = Date.now();
  if (recentCommands.size >= 2048) {
    for (const [id, expires] of recentCommands) {
      if (expires <= now) recentCommands.delete(id);
    }
  }
  if ((recentCommands.get(userId) ?? 0) > now || recentCommands.size >= 2048) {
    throw new TrainingError('Please wait a moment before using another training command.');
  }
  recentCommands.set(userId, now + 2000);
}

async function confirm(interaction, summary, label = 'Confirm') {
  const customId = `training:${interaction.id}`;
  const acceptId = `${customId}:confirm`;
  const cancelId = `${customId}:cancel`;
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(acceptId).setLabel(label).setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(cancelId).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
  );
  const message = await interaction.editReply({
    content: null, embeds: [summary], components: [row], allowedMentions: noMentions,
  });
  let click;
  try {
    click = await message.awaitMessageComponent({
      time: 60_000,
      filter: button => button.isButton() && button.user.id === interaction.user.id &&
        button.guildId === interaction.guildId && [acceptId, cancelId].includes(button.customId),
    });
  } catch (error) {
    if (error.code !== 'InteractionCollectorError') throw error;
    await interaction.editReply({ content: 'Confirmation expired. No training change was submitted.', embeds: [], components: [] });
    return false;
  }
  await acknowledge(click, 'deferUpdate');
  const accepted = click.customId === acceptId;
  await interaction.editReply({
    content: accepted ? 'Saving training change…' : 'Cancelled. No training change was submitted.',
    embeds: [],
    components: [],
  });
  return accepted;
}

function progressEmbed(pilot, tracks, page, awards = []) {
  const active = tracks.filter(track => track.active);
  const embed = new EmbedBuilder().setTitle(`Training progress · ${pilotLabel(pilot)}`);
  const labels = awards.map(award => `${safe(award.name)}${award.program_id ? ` (${safe(award.program_id)})` : ''}`);
  if (!awards.some(award => award.qualification_id === 'mr')) labels.unshift('Mission Rated unawarded');
  embed.addFields({ name: 'Qualifications', value: labels.join(' · ').slice(0, 1024) });
  if (!tracks.length) return embed.setDescription('No training enrollments.');
  const pages = tracks.flatMap(track => {
    const lessons = track.lessons ?? [
      ...track.completed.map(lesson => ({ ...lesson, passed: true })),
      ...track.remaining,
    ];
    if (!lessons.length) return [{ track, lessons }];
    const chunks = [];
    for (let start = 0; start < lessons.length; start += PROGRESS_PAGE_SIZE) {
      chunks.push({ track, lessons: lessons.slice(start, start + PROGRESS_PAGE_SIZE) });
    }
    return chunks;
  });
  const current = pages[page - 1];
  if (!current) throw new TrainingError(`Training progress has ${pages.length} page(s).`);
  const { track, lessons } = current;
  const allDone = active.reduce((sum, item) => sum + item.completed.length, 0);
  const allCount = active.reduce((sum, item) => sum + total(item), 0);
  const overall = active.every(item => item.curriculumComplete && total(item))
    ? completion(allDone, allCount)
    : 'unavailable while an active curriculum is incomplete';
  const lastSignoff = track.lastSignoffDate
    ? `${track.lastSignoffDate.slice(0, 16)} UTC · ${short(track.lastLesson)} · ${OUTCOMES[track.lastOutcome]} · C${track.lastInstructor} · ` +
      (track.revision && track.lastSource === 'manual' ? 'Ground sign-off' : sourceLabel(track.lastSource))
    : 'None';
  const description = [
    `**${short(track.name)} (${safe(track.id)})** · ${statusLabels[track.status] ?? (track.active ? 'Active' : 'Paused')}`,
    progressLabel(track),
    track.assignment && `Current assignment: ${short(track.assignment)}`,
    ['rw', 'fw'].includes(track.id) && !awards.some(award => award.qualification_id === 'mr' && (!award.program_id || award.program_id === track.id))
      ? 'Mission Rated for this track: unawarded' : '',
    !track.unavailable && !track.trackPending && `Program completion: ${track.curriculumComplete ? completion(track.completed.length, total(track)) : 'unavailable while the curriculum is incomplete'}`,
    active.some(item => item.unavailable) ? 'Overall progress unavailable until all active programs can be checked.'
      : active.some(item => item.trackPending) ? 'Overall progress awaits the Fixed Wing Stage 3 choice.'
      : active.length && `Active enrollments: ${active.length} · Overall: ${allDone}/${allCount} configured lessons · ${overall}`,
    !track.unavailable && `Most recent signoff entered: ${lastSignoff}`,
    track.lastSource === 'pirep' ? `Record: \`${track.lastRecordId}\` · Training date: ${track.lastSignoffTrainingDate} · PIREP: ${pirepReference(track.lastPirepId)}` : '',
    !track.unavailable && `Most recent training date: ${track.lastTrainingDate ?? 'None'}`,
    !track.revision && !track.unavailable && `Next incomplete configured lesson: ${track.remaining[0] ? short(track.remaining[0].name) : 'None'}`,
  ].filter(Boolean);
  for (const lesson of lessons) {
    const status = lesson.passed ? 'Passed' : (OUTCOMES[lesson.latest?.outcome] ?? 'Remaining');
    description.push(`${status} · ${short(lesson.name)} (${safe(lesson.id)})`);
  }
  return embed
    .setDescription(description.join('\n'))
    .setFooter({ text: `Page ${page}/${pages.length} · Use the page option to browse programs or lessons` });
}

function historyEmbed(pilot, rows, page) {
  const embed = new EmbedBuilder().setTitle(`Training history · ${pilotLabel(pilot)}`)
    .setDescription('Attempts are listed newest training date first. Voided attempts do not contribute to progress.');
  for (const row of rows.slice(0, HISTORY_PAGE_SIZE)) {
    embed.addFields({
      name: `${row.training_date} · ${safe(row.program_name).slice(0, 70)} · ${safe(row.lesson_name).slice(0, 70)}`,
      value: [
        `${OUTCOMES[row.outcome]}${row.voided_at ? ' · VOIDED' : ''} · C${row.instructor_pilot_id} · ${sourceLabel(row.source)}`,
        `ID: \`${row.record_id}\``,
        `Recorded duration: ${durationLabel(row.duration_minutes)}`,
        ...(row.source === 'pirep' ? [`PIREP: ${pirepReference(row.pirep_id)}`] : []),
      ].join('\n'),
    });
    if (row.comments) embed.addFields({ name: 'Instructor comments', value: safe(row.comments) });
    if (row.voided_at) embed.addFields({
      name: `Voided by C${row.voided_by_pilot_id} · ${row.voided_at} UTC`,
      value: safe(row.void_reason),
    });
  }
  if (!rows.length) embed.setDescription(page === 1 ? 'No training attempts recorded.' : 'No attempts on this page.');
  return embed.setFooter({
    text: `Page ${page}${rows.length > HISTORY_PAGE_SIZE ? ` · Use page:${page + 1} for older attempts` : ''}`,
  });
}

async function postTrainingUpdate(guild, { pilot, lesson, data, actor, track, traineeDiscordId },
  parentId = process.env.TRAINING_CHANNEL_ID || '1174748570948223026') {
  try {
    if (!traineeDiscordId) return false;
    const parent = await guild.channels.fetch(parentId);
    const lines = [
      `**Training Update — C${pilot.pilot_id}**`,
      `Program: ${safe(lesson.program_name)}`,
      `Lesson: ${short(lesson.name)}`,
      `${track?.revision || track?.unavailable ? 'Standalone result' : 'Result'}: ${OUTCOMES[data.outcome]}`,
      `Instructor: C${actor.pilotId}`,
    ];
    if (data.pirepId) lines.push(`PIREP: ${pirepReference(data.pirepId)}`);
    if (track) lines.push(`Progress: ${progressLabel(track)}`);
    return Boolean(await postToTrainingThread(parent, { pilotId: pilot.pilot_id, discordId: traineeDiscordId }, {
      content: lines.join('\n'),
    }, { reopen: !data.pirepId }));
  } catch {
    return false;
  }
}

module.exports = {
  noMentions, safe, pilotLabel, pirepReference, checkRate, confirm, deliverReceipt, progressLabel, progressEmbed, historyEmbed, postTrainingUpdate, HISTORY_PAGE_SIZE,
};
