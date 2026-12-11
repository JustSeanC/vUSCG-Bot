const { performance } = require('node:perf_hooks');

const SCHEMA = 'vuscg.mission-preview.v1';
const MAX_CANDIDATES = 8;
const MAX_MS = 25;
const FIXTURES = Object.freeze([
  Object.freeze({ id: 'demo-harbor-search', type: 'SAR', aircraft: 'H60', base: 'DEMO', duration: 'short',
    title: 'Harbor search exercise', objective: 'In the simulator, review the fictional harbor exercise area and discuss a search plan.' }),
  Object.freeze({ id: 'demo-coastal-observation', type: 'EP', aircraft: 'AS65', base: 'DEMO', duration: 'medium',
    title: 'Coastal observation exercise', objective: 'In the simulator, describe a fictional coastal observation scenario.' }),
  Object.freeze({ id: 'demo-crew-training', type: 'T', aircraft: 'CN35', base: 'DEMO', duration: 'medium',
    title: 'Crew coordination exercise', objective: 'In the simulator, review the briefing and discuss crew responsibilities.' }),
]);

function generatePreview(request, { candidates = FIXTURES, now = () => performance.now() } = {}) {
  const result = (status, scenario = null) => ({ schema: SCHEMA, source: 'synthetic', status,
    requiresReview: true, scenario });
  const { type, aircraft, base, duration } = request;
  const requestedBase = typeof base === 'string' && base.length <= 8 ? base.trim().toUpperCase() : base;
  if (base != null && requestedBase !== '' && requestedBase !== 'DEMO') return result('no_match');
  const started = now();
  for (let i = 0; i < Math.min(candidates.length, MAX_CANDIDATES); i++) {
    if (now() - started >= MAX_MS) return result('budget_exhausted');
    const entry = candidates[i];
    if (entry.type === type && entry.aircraft === aircraft && entry.duration === duration) {
      if (now() - started >= MAX_MS) return result('budget_exhausted');
      const { id, title, objective } = entry;
      return result('preview', { id, title, objective, base: 'DEMO', type, aircraft, duration });
    }
  }
  return result('no_match');
}

function renderDiscordPreview(preview) {
  const intro = 'Private simulation preview · Synthetic data only. Nothing is assigned or filed.';
  const content = preview.status === 'preview'
    ? [intro, '', preview.scenario.title, preview.scenario.objective, '',
      'Review it before use. Any flight must be arranged separately through the normal eligibility and filing process.'].join('\n')
    : intro + '\n\n' + (preview.status === 'budget_exhausted'
      ? 'The preview search reached its limit. No scenario was selected.'
      : 'No synthetic scenario matches those choices. Try SAR / H60 / Short, base DEMO or blank.');
  return { content, allowedMentions: { parse: [] } };
}

module.exports = { generatePreview, renderDiscordPreview };
