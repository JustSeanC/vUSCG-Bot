const training = require('../service');
const ops = require('../operations');
const qualifications = require('../qualifications');
const lifecycle = require('../enrollmentLifecycle');
const { statusLabels } = require('../programPolicy');
const { OUTCOMES, TrainingError } = require('../validation');
const { safe, pilotLabel, historyEmbed, HISTORY_PAGE_SIZE, pirepReference, progressLabel } = require('../discord');
const { card, clip, screen, ButtonStyle } = require('./session');
const work = require('./workflows');
const { exportForm } = require('./audit');

const commandStaff = state => state.actor.role === 'command_staff';
const awardLabel = item => safe(item.name) + (item.program_id ? ` · ${safe(item.program_id.toUpperCase())}` : '');
const statusName = track => statusLabels[track.status] ?? (track.active ? 'Active' : 'Paused');
const join = (items, fallback = 'None') => items.filter(Boolean).join('\n') || fallback;
const pilotHome = state => () => manage(state);
const action = (label, run) => [label, run, ButtonStyle.Primary];

function pages(view, page, more, go) {
  if (page > 0 || more) view.buttons(page > 0 && ['Previous', () => go(page - 1)], more && ['Next', () => go(page + 1)]);
}

async function target(state, expected) {
  const pilot = expected.id ? await ops.samePilot(state.db, expected) : await training.findPilot(state.db, expected.pilot_id);
  const discordId = await training.linkedDiscordForPilot(state.db, pilot.pilot_id);
  if (expected.discordId && discordId !== expected.discordId) throw new TrainingError('The activated pilot’s Discord link changed. Review the account before enrolling.');
  state.pilot = pilot;
  state.discordId = discordId;
}

async function manage(state, notice) {
  const { db, pilot } = state;
  if (!pilot) return state.navigation.roster(state, notice);
  const [profile, programs] = await Promise.all([ops.pilotProfile(db, state.actor, pilot), ops.enrollments(db, pilot.id)]);
  const { tracks, awards, rank, discordId, latestEvaluation: last, latestActivity: activity } = profile;
  state.discordId = discordId;
  const status = tracks.map(track => {
    return `**${safe(track.name)}** · ${statusName(track)} · ${progressLabel(track)}` +
      (['no_record', 'follow_up'].includes(track.followup) ? ' · Follow-up suggested' : '') +
      (track.reviewPending ? ' · Pending qualification review' : '');
  });
  const unenrolled = programs.filter(program => program.status === 'not_enrolled').map(program => safe(program.name));
  const pilotIdentity = [rank && `Rank: **${safe(rank)}**`, discordId ? `Verified Discord account: \`${discordId}\`` : 'Verified Discord account: None'].filter(Boolean).join('\n');
  const embed = card(pilotLabel(pilot)).setDescription(clip(pilotIdentity, 1000))
    .addFields(
      { name: 'Training enrollments', value: clip(join(status, 'No enrollments recorded.'), 1024) },
      { name: 'Not Enrolled', value: clip(unenrolled.join(' · ') || 'None', 1024) },
      { name: 'Recorded qualifications', value: clip(awards.map(awardLabel).join(', ') || 'None', 1024) },
      { name: 'Recent training', value: clip(join([
        `Latest activity: ${activity || (tracks.some(track => track.unavailable) ? 'Unavailable' : 'None')}`,
        last && `Latest evaluation entered: ${OUTCOMES[last.lastOutcome]} · ${safe(last.lastLesson)} · C${last.lastInstructor} · ${last.lastSignoffDate.slice(0, 16)} UTC`,
      ]), 1024) },
    );
  const view = screen(state, embed, { notice, back: state.pilotBack, refresh: pilotHome(state) });
  view.buttons(action('Record Evaluation', () => work.evaluate(state)), ['Qualifications', () => awardsPage(state)],
    ['Training Progress', () => progress(state)]);
  view.buttons(['Send Materials', () => work.materials(state)], ['Manage Enrollment', () => work.enrollment(state)],
    ['Training History', () => history(state)]);
  if (commandStaff(state)) view.buttons(['Administration', () => admin(state)]);
  return view.show();
}

async function progress(state, page = 0) {
  const { db, pilot } = state;
  const [tracks, awards] = await Promise.all([
    training.progress(db, pilot.id, { includeLessonActivity: true }), qualifications.activeAwards(db, pilot.id),
  ]);
  const chunks = tracks.flatMap(track => {
    const lessons = track.lessons ?? [...track.remaining.map(item => ({ ...item, passed: false })),
      ...track.completed.map(item => ({ ...item, passed: true }))];
    if (!lessons.length) return [{ track, lessons }];
    return Array.from({ length: Math.ceil(lessons.length / 6) }, (_, i) => ({ track, lessons: lessons.slice(i * 6, i * 6 + 6) }));
  });
  page = Math.min(page, Math.max(0, chunks.length - 1));
  const current = chunks[page];
  const embed = card(`Training progress · ${pilotLabel(pilot)}`).setDescription(clip(
    `**Recorded qualifications** · ${awards.map(awardLabel).join(', ') || 'None'}\n\n` +
    (current ? `**${safe(current.track.name)}** · ${statusName(current.track)}\n` +
       progressLabel(current.track) +
       (current.track.assignment ? '\nCurrent assignment: ' + safe(current.track.assignment) : '') +
       (current.track.curriculumComplete || current.track.trackPending || current.track.unavailable ? '' : '\nCurriculum completeness has not been established.') : 'No enrollments recorded.'), 1200));
  for (const lesson of current?.lessons ?? []) {
    const latest = lesson.latest;
    embed.addFields({
      name: clip(`${lesson.passed ? 'Passed' : 'Incomplete'} · ${safe(lesson.name)} (${safe(lesson.id)})`, 256),
      value: latest ? clip(join([
        `Most recent: ${OUTCOMES[latest.outcome]} · ${latest.date} UTC · C${latest.instructor}`,
        latest.source === 'import' && 'Historical instructor identity',
        latest.pirepId && `PIREP: ${pirepReference(latest.pirepId)}`,
      ]), 450) : lesson.passed && current.track.revision ? 'Verified prior credit' : 'No effective evaluation',
    });
  }
  embed.setFooter({ text: `Page ${page + 1} of ${Math.max(1, chunks.length)}` });
  const go = next => progress(state, next);
  const view = screen(state, embed, { back: pilotHome(state), refresh: () => go(page) });
  pages(view, page, page + 1 < chunks.length, go);
  return view.show();
}

async function history(state, page = 0) {
  const { db, pilot } = state;
  const rows = await training.history(db, pilot.id, HISTORY_PAGE_SIZE + 1, page * HISTORY_PAGE_SIZE);
  const embed = historyEmbed(pilot, rows, page + 1).setColor(0x00548d).setFooter({ text: `Page ${page + 1}` });
  const go = next => history(state, next);
  const view = screen(state, embed, { back: pilotHome(state), refresh: () => go(page) });
  view.buttons(['Enrollment Audit', () => enrollmentHistory(state, 0, () => go(page))]);
  if (commandStaff(state)) {
    const choices = rows.slice(0, HISTORY_PAGE_SIZE).filter(row => !row.voided_at)
      .map(row => ({ label: `Void · ${row.training_date} · ${row.lesson_name}`, value: row.record_id }));
    view.select('Void an evaluation', choices, (_event, id) => work.voidForm(state, id, () => go(page)));
  }
  pages(view, page, rows.length > HISTORY_PAGE_SIZE, go);
  return view.show();
}

async function enrollmentHistory(state, page, back) {
  const rows = await lifecycle.history(state.db, state.pilot.id, 4, page * 3);
  const embed = card(`Enrollment audit · ${pilotLabel(state.pilot)}`).setDescription(
    rows.length ? 'Completion and reopening history' : 'No enrollment lifecycle events on this page.');
  for (const row of rows.slice(0, 3)) embed.addFields({
    name: clip(`${safe(row.program_name)} · ${row.action === 'complete' ? 'Completed' : 'Reopened'}`, 256),
    value: clip(join([`${row.created_at} UTC · ${safe(row.origin)}${row.actor_pilot_id ? ` · C${row.actor_pilot_id}` : ''}`,
      `Qualification event: \`${row.qualification_event_id}\``, row.reason && `Reason: ${safe(row.reason)}`]), 1024),
  });
  const go = next => enrollmentHistory(state, next, back);
  const view = screen(state, embed.setFooter({ text: `Page ${page + 1}` }), { back, refresh: () => go(page) });
  pages(view, page, rows.length > 3, go);
  return view.show();
}

async function awardsPage(state, page = 0, audit = false) {
  const { db, pilot } = state;
  const size = audit ? 3 : 12;
  const rows = audit ? await qualifications.history(db, pilot.id, size + 1, page * size)
    : (await qualifications.activeAwards(db, pilot.id)).slice(page * size, (page + 1) * size + 1);
  const embed = card(`${audit ? 'Qualification history' : 'Qualifications'} · ${pilotLabel(pilot)}`)
    .setDescription(audit ? 'Recorded decisions and external delivery audit.' : clip(join(rows.slice(0, size).map(item =>
      `**${awardLabel(item)}** · Effective ${item.effective_date}`), 'No recorded qualifications on this page.'), 3800));
  if (audit && !rows.length) embed.setDescription('No qualification events on this page.');
  if (audit) for (const row of rows.slice(0, size)) {
    const delivery = (row.delivery ?? []).map(job => `${safe(job.target)}: ${safe(job.state)}${job.result ? ` (${safe(job.result)})` : ''}`);
    embed.addFields({
      name: clip(`${row.action === 'grant' ? 'Granted' : 'Revoked'} · ${awardLabel(row)} · ${row.effective_date}`, 256),
      value: clip(join([
        `C${row.reviewer_pilot_id} · ${row.created_at} UTC · \`${row.event_id}\``,
        row.reason && `Reason: ${safe(row.reason)}`,
        delivery.length ? delivery.join(' · ') : 'No external delivery queued.',
      ]), 1000),
    });
  }
  if (!audit) embed.addFields({ name: 'External synchronization', value: 'Recorded status is shown here. Open Audit History for delivery states.' });
  embed.setFooter({ text: `Page ${page + 1}` });
  const go = next => awardsPage(state, next, audit);
  const view = screen(state, embed, { back: audit ? () => awardsPage(state) : pilotHome(state), refresh: () => go(page) });
  if (!audit) view.buttons(action('Grant Qualification', () => work.award(state, 'grant', () => go(0))),
    commandStaff(state) && ['Revoke Qualification', () => work.award(state, 'revoke', () => go(0))],
    ['Audit History', () => awardsPage(state, 0, true)]);
  pages(view, page, rows.length > size, go);
  return view.show();
}

async function admin(state) {
  ops.assertStaff(state.actor, true);
  const embed = card(`Administration · ${pilotLabel(state.pilot)}`)
    .setDescription('Use **/training-config** to list, add or update resource categories and links.');
  const view = screen(state, embed, { back: pilotHome(state), refresh: () => admin(state) });
  view.buttons(['Manage Enrollment', () => work.enrollment(state)], ['Void an Evaluation', () => history(state)],
    ['Qualification Audit', () => awardsPage(state, 0, true)]);
  view.buttons(['Instruction Deliveries', () => work.deliveries(state, () => admin(state))],
    ['Staff Statistics', () => state.navigation.reports(state, { back: () => admin(state) })],
    ['Export Training Records', () => exportForm(state, () => admin(state))]);
  return view.show();
}

module.exports = { target, manage, progress, awardLabel, pages };
