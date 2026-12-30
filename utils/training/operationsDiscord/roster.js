const dashboard = require('../dashboard');
const managed = require('../managed');
const { buildStats, followupLabels } = require('../dashboardDiscord');
const operations = require('../operations');
const { exportForm } = require('./audit');
const { statusLabels } = require('../programPolicy');
const { safe, pilotLabel } = require('../discord');
const { card, clip, screen, ButtonStyle } = require('./session');
const { target, manage, awardLabel, pages } = require('./pilot');

const pageSize = 6;
const filters = [
  { label: 'All active trainees', value: { status: 'active' } },
  { label: 'Rotary Wing', value: { status: 'active', program: 'rw' } },
  { label: 'Fixed Wing', value: { status: 'active', program: 'fw' } },
  { label: 'Other enabled programs', value: { status: 'active', filter: 'other' } },
  { label: 'Needs Follow-up', value: { status: 'active', filter: 'followup' } },
  { label: 'Pending Qualification Review', value: { status: 'active', filter: 'review' } },
  { label: 'Paused', value: { status: 'paused' } },
  { label: 'Completed', value: { status: 'completed' } },
];
const sorting = [
  { label: 'Pilot ID', value: 'pilot' }, { label: 'Most recent activity', value: 'recent' },
  { label: 'Oldest activity first', value: 'oldest' },
];
const n = count => Number(count || 0);

async function browse(state, notice, refresh = false) {
  state.pilot = null;
  state.pilotBack = null;
  const options = state.roster ||= { filter: filters[0], sort: 'pilot', page: 0 };
  const days = dashboard.followupDays();
  const [summary, rows] = await Promise.all([
    refresh || !options.summary ? dashboard.enrollmentStats(state.db, days) : options.summary,
    dashboard.roster(state.db, { ...options.filter.value, ...(options.program ? { program: options.program.id } : {}),
      sort: options.sort, days, limit: pageSize + 1, offset: options.page * pageSize }),
  ]);
  options.summary = summary;
  const embed = card('vUSCG Training Operations').setDescription([
    `**${n(summary.active_pilots)}** active trainees · **${n(summary.rw)}** RW · **${n(summary.fw)}** FW`,
    `**${n(summary.no_record) + n(summary.follow_up)}** enrollments need follow-up · **${n(summary.paused)}** paused · **${n(summary.completed_enrollments)}** completed`,
    managed.enabled() ? `**${n(summary.pending_review_pilots)}** legacy catalog review flags · Select a pilot for current curriculum progress`
      : `**${n(summary.pending_review_pilots)}** trainees pending qualification review`,
    `**${options.filter.label}**${options.program ? ` · ${safe(options.program.name)}` : ''} · Sorted by ${sorting.find(item => item.value === options.sort).label}`,
  ].join('\n')).setFooter({ text: `Page ${options.page + 1} · Follow-up after ${days} days or no recorded training` });
  if (!rows.length) embed.addFields({ name: 'Roster', value: 'No matching enrollments on this page.' });
  for (const row of rows.slice(0, pageSize)) {
    const verified = row.awards?.map(awardLabel).join(', ');
    embed.addFields({
      name: clip(`${pilotLabel(row)} · ${safe(row.program_name)}`, 256),
      value: clip([
        (statusLabels[row.status] ?? (row.active ? 'Active' : 'Paused')) +
          (managed.enabled() ? '' : ` · ${n(row.completed)}/${n(row.configured)} configured lessons passed`),
        `Latest training: ${row.latest_date || 'None'} · ${followupLabels[row.followup]}`,
        row.review_pending && (managed.enabled() ? 'Legacy catalog review flag' : 'Pending qualification review · Configured lessons passed, qualification unrecorded'),
        `Recorded qualifications: ${verified || 'None'}`,
      ].filter(Boolean).join('\n'), 490),
    });
  }
  const view = screen(state, embed, { notice, refresh: () => browse(state, null, true) });
  view.select('Open a pilot dashboard', rows.slice(0, pageSize).map(row => ({
    label: `C${row.pilot_id} — ${row.name}`, description: row.program_name, value: row,
  })), (_event, row) => selectPilot(state, row, () => browse(state, null, true)));
  view.buttons(['Filter or Sort', () => settings(state)], ['Find Pilot', searchForm(state, () => browse(state))],
    ['Staff Statistics', () => reports(state, { back: () => browse(state) })],
    state.actor.role === 'command_staff' && ['Export Training Records', () => exportForm(state, () => browse(state))]);
  pages(view, options.page, rows.length > pageSize, page => {
    options.page = page;
    return browse(state);
  });
  return view.show();
}

function settings(state) {
  const { roster } = state;
  const view = screen(state, card('Roster filters and sorting').setDescription(
    managed.enabled() ? 'Pending Qualification Review checks only the legacy lesson catalog. Select a pilot for current curriculum progress.'
      : 'Pending qualification review means all configured lessons were passed and the corresponding qualification is unrecorded. Staff still review the qualification separately.'),
  { back: () => browse(state) });
  view.select('Filter enrollments', filters.map(filter => ({ label: filter.label, value: filter })), (_event, filter) => {
    roster.filter = filter;
    roster.page = 0;
    if (filter.value.program || filter.value.filter === 'other') roster.program = null;
    return browse(state);
  });
  view.select('Sort roster', sorting, (_event, sort) => {
    roster.sort = sort;
    roster.page = 0;
    return browse(state);
  });
  view.buttons(['Choose Program', () => programs(state)]);
  return view.show();
}

async function programs(state, page = 0) {
  const all = [{ id: null, name: 'All programs' }, ...await operations.programCatalog(state.db)];
  const size = 20;
  const view = screen(state, card('Filter roster by program').setDescription(`Page ${page + 1}`), { back: () => settings(state) });
  view.select('Choose a training program', all.slice(page * size, (page + 1) * size).map(row => ({ label: row.name, value: row })),
    (_event, program) => {
      if (state.roster.filter.value.program || state.roster.filter.value.filter === 'other') state.roster.filter = filters[0];
      state.roster.program = program.id ? program : null;
      state.roster.page = 0;
      return browse(state);
    });
  pages(view, page, (page + 1) * size < all.length, next => programs(state, next));
  return view.show();
}

function searchForm(state, back) {
  return {
    title: 'Find a vUSCG pilot', fields: [{ id: 'search', label: 'Public pilot number or name prefix', max: 80, required: true }],
    submit: (_event, _value, data) => results(state, data.search, 0, back),
  };
}

async function results(state, query, page, back) {
  state.pilot = null;
  state.pilotBack = null;
  const rows = await operations.searchPilots(state.db, query, pageSize + 1, page * pageSize);
  const embed = card('Pilot search').setDescription(rows.length ? `Results for **${safe(query)}**` : 'No matching pilots on this page.')
    .setFooter({ text: `Page ${page + 1}` });
  const go = next => results(state, query, next, back);
  const view = screen(state, embed, { back, refresh: () => go(page) });
  view.select('Choose a pilot', rows.slice(0, pageSize).map(row => ({ label: `C${row.pilot_id} — ${row.name}`, value: row })),
    (_event, row) => selectPilot(state, row, () => go(page)));
  view.buttons(['New Search', searchForm(state, back)]);
  pages(view, page, rows.length > pageSize, go);
  return view.show();
}

async function selectPilot(state, row, back) {
  await target(state, row);
  state.pilotBack = back;
  return manage(state);
}

async function reports(state, { back, range = dashboard.dateRange(), instructor = false, page = 0 } = {}) {
  const embed = card(instructor ? 'Instructor activity' : 'Staff training statistics');
  const go = options => reports(state, { back, range, instructor, page, ...options });
  const view = screen(state, embed, { back, refresh: () => go({}) });
  if (instructor) {
    const { rows, imported } = await dashboard.instructors(state.db, range, pageSize + 1, page * pageSize);
    embed.setDescription(`${range.join(' to ')} UTC · Verified signoffs, excluding voids\nHistorical imports: ${n(imported.attempts)} attempts from ${n(imported.identifiers)} unverified instructor IDs.`);
    for (const row of rows.slice(0, pageSize)) {
      embed.addFields({ name: `C${row.instructor_pilot_id}`, value:
        `${row.attempts} evaluations · ${row.trainees} trainees · Latest training ${row.latest}\nPassed ${row.passed} · Needs training ${row.needs_training} · In progress ${row.in_progress}` });
    }
    if (!rows.length) embed.addFields({ name: 'Results', value: 'No verified instructors on this page.' });
    embed.setFooter({ text: `Page ${page + 1}` });
    pages(view, page, rows.length > pageSize, next => go({ page: next }));
  } else {
    const days = dashboard.followupDays();
    embed.setDescription(`${range.join(' to ')} UTC, inclusive · Evaluations exclude voided records`);
    buildStats(embed, await dashboard.stats(state.db, range, days), days);
  }
  view.buttons([instructor ? 'Summary' : 'Instructor Activity', () => go({ instructor: !instructor, page: 0 }), ButtonStyle.Primary],
    ['Change Dates', {
      title: 'Training report date range',
      fields: [{ id: 'start', label: 'Start YYYY-MM-DD', max: 10 }, { id: 'end', label: 'End YYYY-MM-DD', max: 10 }],
      submit: (_event, _value, data) => go({ range: dashboard.dateRange(data.start || undefined, data.end || undefined), page: 0 }),
    }]);
  return view.show();
}

module.exports = { browse, reports };
