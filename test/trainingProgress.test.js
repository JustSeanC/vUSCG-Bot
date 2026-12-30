const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createHmac } = require('node:crypto');
const { ChannelType, Collection } = require('discord.js');
const service = require('../utils/training/service');
const managed = require('../utils/training/managed');
const { progressEmbed, postTrainingUpdate } = require('../utils/training/discord');
const { progress } = require('../utils/training/operationsDiscord/pilot');
const dashboard = require('../utils/training/dashboard');
const { showDashboard } = require('../utils/training/dashboardDiscord');
const qualifications = require('../utils/training/qualifications');
const { pilotProfile } = require('../utils/training/operations');

const pilot = { id: '1', pilot_id: '9999', name: 'Synthetic' };
const guild = '100000000000000049';
const secret = 'b'.repeat(64);
const lesson = i => ({ id: 'flight-' + i, name: 'Flight ' + i, outcome: null, instructor: null, source: null,
  pirepId: null, recordId: null, signedAt: null, date: null });
const pass = { ...lesson(1), outcome: 'passed', instructor: '87', source: 'pirep', pirepId: 'Synthetic1',
  recordId: 'aa000000-0000-4000-8000-000000000001', signedAt: '2026-01-02 20:08:04.000000', date: '2026-01-01' };
const track = { program: 'rw', revision: 49, run: 1, pathway: null, assignedLesson: 'flight-2', waived: 0,
  lessons: [pass, ...Array.from({ length: 9 }, (_, i) => lesson(i + 2))] };
const view = { pilotId: '1', tracks: [track], legacy: [], unavailable: [] };
const db = (...programs) => ({
  async execute(sql, args) {
    assert.match(sql, /^SELECT /);
    assert.deepEqual(args, ['1']);
    // Legacy rows contain a stale standalone pass and an unrelated latest evaluation.
    return [programs.flatMap(id => Array.from({ length: 13 }, (_, i) => ({
      program_id: id, program_name: id.toUpperCase(), enrolled_active: 1, enabled: 1, lesson_id: 'old-' + i,
      lesson_name: 'Old curriculum ' + i, passed: i === 12, latest_signoff_date: '2026-02-01 21:08',
      latest_lesson: 'Standalone', latest_outcome: 'passed', latest_instructor: '90', latest_source: 'manual',
    })))];
  },
});

// Exercise the same signed bridge and actual progress reader without network or Discord access.
function bridge(t, body, programs = ['rw'], pilotId = '1') {
  const before = process.env.GUILD_ID;
  process.env.GUILD_ID = guild;
  t.after(() => { if (before == null) delete process.env.GUILD_ID; else process.env.GUILD_ID = before; });
  t.mock.method(managed, 'enabled', () => true);
  const calls = [];
  const request = managed.createManagedBridge({ origin: 'https://crew.fixture.invalid', secret, guild,
    fetchImpl: async (url, options) => {
      const { headers, body: data } = options;
      assert.equal(url.pathname, '/api/oc/v1/service/training/program');
      assert.equal(options.method, 'POST');
      assert.equal(options.size, 131072);
      assert.deepEqual(JSON.parse(data), { projection: 'progress', pilotId, guildId: guild, programs });
      assert.equal(createHmac('sha256', secret).update(['POST', url.pathname, headers['X-OC-Training-Timestamp'],
        headers['X-OC-Training-Nonce'], data].join('\n')).digest('hex'), headers['X-OC-Training-Signature']);
      calls.push(headers['X-OC-Training-Nonce']);
      return { ok: true, json: async () => typeof body === 'function' ? body() : body };
    } });
  t.mock.method(managed, 'configuredBridge', () => request);
  return calls;
}

test('pinned curriculum supersedes native counts, lesson detail and latest activity in both private views', async t => {
  const calls = bridge(t, view);
  const tracks = await service.progress(db('rw'), pilot.id);
  const description = progressEmbed(pilot, tracks, 1).toJSON().description;
  assert.match(description, /1\/10 lessons passed · Revision 49/);
  assert.match(description, /Current assignment: Flight 2/);
  assert.match(description, /Most recent signoff entered: .*Flight 1 · Passed · C87/);
  assert.doesNotMatch(description, /Old curriculum|Standalone|\/13|Next incomplete/);
  t.mock.method(qualifications, 'activeAwards', async () => []);
  let detail;
  await progress({ pilot, db: db('rw'), routes: new Map(), number: 0, interaction: {
    editReply: async payload => { detail = payload.embeds[0].toJSON(); return { id: 'fixture' }; },
  } });
  assert.match(detail.description, /1\/10 lessons passed/);
  assert.match(detail.fields[0].name, /^Passed · Flight 1/);
  assert.match(detail.fields[0].value, /Passed · 2026-01-01 UTC · C87/);
  assert.match(detail.fields[1].value, /No effective evaluation/);
  assert.equal(new Set(calls).size, 2);
});

test('self-paced advancement, corrections, missing evidence and replay never infer or add a pass', async t => {
  const live = structuredClone(view);
  bridge(t, live);
  for (const outcome of ['passed', 'passed', 'needs_training', 'in_progress', null]) {
    live.tracks[0].lessons[0] = outcome === null ? lesson(1) : { ...pass, outcome };
    const [current] = await service.progress(db('rw'), pilot.id);
    assert.equal(current.completed.length, Number(outcome === 'passed'));
    assert.equal(current.completed.length + current.remaining.length, 10);
    assert.equal(current.assignment, 'Flight 2');
    assert.equal(current.lastOutcome, outcome ?? undefined);
    assert.equal(current.lessons[0].latest?.outcome, outcome ?? undefined);
  }
});

test('selected FW pathway, earlier verified credit, exemptions and a true legacy enrollment coexist', async t => {
  const fw = { ...track, program: 'fw', run: 3, revision: 77, pathway: 'Selected track', waived: 1,
    lessons: [{ ...lesson(1), outcome: 'passed' }, lesson(2)] };
  bridge(t, { ...view, tracks: [fw], legacy: ['dlq'] }, ['fw', 'dlq']);
  const tracks = await service.progress(db('fw', 'dlq'), pilot.id);
  assert.match(progressEmbed(pilot, tracks, 1).toJSON().description, /1\/2 lessons passed · Revision 77 · Selected track · 1 waived/);
  assert.equal(tracks[0].run, 3);
  assert.equal(tracks[0].lastInstructor, undefined);
  assert.equal(tracks[1].remaining.length, 12);
  assert.equal(tracks[1].completed[0].name, 'Old curriculum 12');
});

test('passing the shared FW flights never finishes the program or triggers qualification review', async t => {
  const fw = { ...track, program: 'fw', revision: 77, trackPending: true,
    pathway: 'Shared flights — Stage 3 track pending', lessons: [pass, { ...lesson(2), outcome: 'passed' }] };
  bridge(t, { ...view, tracks: [fw, track] }, ['fw', 'rw']);
  const fixture = db('fw', 'rw');
  t.mock.method(qualifications, 'activeAwards', async () => []);
  t.mock.method(service, 'first', async () => null);
  t.mock.method(service, 'linkedDiscordForPilot', async () => null);
  const profile = () => pilotProfile(fixture, { role: 'instructor_pilot' }, pilot);
  const { tracks } = await profile();
  assert.equal(tracks[0].reviewPending, false);
  assert.equal(tracks[0].curriculumComplete, false);
  const pending = /2\/2 shared flights passed · Revision 77 · Stage 3 track pending/;
  const description = progressEmbed(pilot, tracks, 1).toJSON().description;
  assert.match(description, pending);
  assert.doesNotMatch(description, /Program completion|Overall:|100%|unavailable/);
  assert.match(progressEmbed(pilot, tracks, 2).toJSON().description, /Overall progress awaits the Fixed Wing Stage 3 choice/);
  let detail;
  await progress({ pilot, db: fixture, routes: new Map(), number: 0, interaction: {
    editReply: async payload => { detail = payload.embeds[0].toJSON(); return { id: 'fixture' }; },
  } });
  assert.match(detail.description, pending);
  assert.doesNotMatch(detail.description, /completeness|100%/);
  assert.equal(detail.fields.length, 2);
  fw.trackPending = false;
  fw.pathway = 'Little Rock';
  fw.lessons.push(lesson(3));
  const selected = (await profile()).tracks;
  assert.match(progressEmbed(pilot, selected, 1).toJSON().description, /2\/3 lessons passed · Revision 77 · Little Rock/);
  fw.lessons[2].outcome = 'passed';
  assert.equal((await profile()).tracks[0].reviewPending, true);
});

test('two marks entered within the same minute sort by actual sign-off time, independent of lesson order', async t => {
  const ground = { ...pass, id: 'ground-1', name: 'Ground', recordId: 'aa000000-0000-4000-8000-000000000002',
    signedAt: '2026-01-02 20:08:04.000001', source: 'manual', pirepId: null };
  bridge(t, { ...view, tracks: [{ ...track, assignedLesson: null, lessons: [ground, pass] }] });
  const tracks = await service.progress(db('rw'), pilot.id);
  const description = progressEmbed(pilot, tracks, 1).toJSON().description;
  assert.match(description, /2\/2 lessons passed/);
  assert.match(description, /Most recent signoff entered: .*Ground · Passed · C87 · Ground sign-off/);
  assert.doesNotMatch(description, /Standalone|Next incomplete|Current assignment/);
});

test('roster avoids legacy fractions and distinguishes aggregate catalog flags from managed scores', async t => {
  t.mock.method(managed, 'enabled', () => true);
  t.mock.method(dashboard, 'roster', async () => [{ ...pilot, status: 'active', program_id: 'rw',
    completed: 0, configured: 13, review_pending: false, followup: 'recent' }]);
  t.mock.method(dashboard, 'stats', async () => ({
    enrollment: { completed: 7, pending_review_enrollments: 2 }, attempts: {}, awards: [], recent: [],
  }));
  let page;
  const interaction = { options: { getInteger: () => null, getString: () => null },
    editReply: async payload => { page = payload.embeds[0].toJSON(); } };
  await showDashboard({ interaction }, 'roster');
  assert.match(page.description, /\/training pilot/);
  assert.doesNotMatch(page.fields[0].value, /0\/13/);
  await showDashboard({ interaction }, 'stats');
  assert.match(page.fields[0].value, /Legacy catalog passes only: 7/);
  assert.match(page.fields[1].value, /Legacy catalog review flags: 2/);
});

test('ambiguous, unpinned or lost replies never reuse stale counts, imply 0 passed or reveal private details', async t => {
  let reply;
  bridge(t, () => { if (!reply) throw new Error('sensitive exception'); return reply; });
  for (reply of [{ ...view, pilotId: '2' }, { ...view, legacy: ['rw'] }, { ...view, tracks: [] },
    { ...view, tracks: [{ ...track, trackPending: true, pathway: 'Shared flights' }] },
    { ...view, tracks: [{ ...track, trackPending: 'false' }] },
    { ...view, tracks: [], unavailable: ['rw'] }, { ...view, tracks: [{ ...track, lessons: [pass, pass] }] },
    { ...view, tracks: [{ ...track, lessons: [pass, { ...pass, id: 'flight-2' }] }] },
    { ...view, tracks: [{ ...track, assignedLesson: 'different' }] }, { managed: true }, null]) {
    const tracks = await service.progress(db('rw'), pilot.id);
    const description = progressEmbed(pilot, tracks, 1).toJSON().description;
    assert.match(description, /Progress unavailable/);
    assert.doesNotMatch(description, /Old curriculum|Standalone|\d+\/\d+|sensitive exception/);
  }
});

test('native sign-off menu stays separate, private standalone update reflects managed totals without comments or mentions', async t => {
  const calls = bridge(t, view);
  const [manual] = await service.progress(db('rw'), pilot.id, { standaloneMenu: true });
  assert.equal(manual.remaining.length, 12);
  assert.equal(calls.length, 0);
  const [current] = await service.progress(db('rw'), pilot.id);
  const delivered = [];
  const thread = { id: 'private', parentId: 'parent', type: ChannelType.PrivateThread, name: 'Training Case for C9999',
    members: { fetch: async ({ member }) => member === 'verified' }, send: async payload => { delivered.push(payload); return {}; } };
  const server = { channels: { fetch: async () => ({ id: 'parent', threads: {
    fetchActive: async () => ({ threads: new Collection([['private', thread]]) }),
    fetchArchived: async () => ({ threads: new Collection() }),
  } }) } };
  const payload = { pilot, lesson: { program_name: 'RW', name: 'Manual' }, track: current,
    data: { outcome: 'passed', comments: 'Private comment' }, traineeDiscordId: 'verified', actor: { pilotId: 77 } };
  assert.equal(await postTrainingUpdate(server, payload, 'parent'), true);
  assert.equal(await postTrainingUpdate(server, { ...payload, traineeDiscordId: 'wrong' }, 'parent'), false);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].content, /Standalone result: Passed/);
  assert.match(delivered[0].content, /Progress: 1\/10 lessons passed/);
  assert.doesNotMatch(delivered[0].content, /Private comment|Old curriculum|Synthetic1/);
  assert.deepEqual(delivered[0].allowedMentions.parse, []);
  const shared = { ...current, id: 'fw', trackPending: true, remaining: [] };
  assert.equal(await postTrainingUpdate(server, { ...payload, lesson: { program_name: 'FW', name: 'Manual' },
    track: shared }, 'parent'), true);
  assert.match(delivered[1].content, /1\/1 shared flights passed .*Stage 3 track pending/);
  assert.doesNotMatch(delivered[1].content, /100%|qualification review|Private comment/);
});

if (process.env.OC_TEST_P28_PROGRESS_LOG) {
  test('paired Crew Center common entry shows only the shared flights before Stage 3 selection', async t => {
    const log = readFileSync(process.env.OC_TEST_P28_PROGRESS_LOG, 'utf8');
    const matches = [...log.matchAll(/^P28_PICKLES_SHARED (.+)$/gm)];
    assert.equal(matches.length, 1);
    const shared = JSON.parse(matches[0][1]);
    bridge(t, shared, ['fw'], '4');
    const { withManagedProgress } = require('../utils/training/managedProgress');
    const [current] = await withManagedProgress(4, [{ id: 'fw', name: 'Fixed Wing', active: true }]);
    assert.equal(current.trackPending, true);
    assert.equal(current.assignment, current.remaining[0].name);
    assert.equal(current.curriculumComplete, false);
    assert.match(progressEmbed(pilot, [current], 1).toJSON().description, /0\/5 shared flights passed .*Stage 3 track pending/);
  });

  test('paired Crew Center signed projection fixture renders a retained pass and next assignment', async t => {
    const log = readFileSync(process.env.OC_TEST_P28_PROGRESS_LOG, 'utf8');
    const matches = [...log.matchAll(/^P28_PICKLES_PROGRESS (.+)$/gm)];
    assert.equal(matches.length, 1);
    bridge(t, JSON.parse(matches[0][1]));
    const [current] = await service.progress(db('rw'), pilot.id);
    assert.equal(current.revision, 1);
    assert.equal(current.completed.length, 1);
    assert.equal(current.completed[0].id, 'flight-1');
    assert.equal(current.remaining.length, 1);
    assert.equal(current.remaining[0].id, 'ground-1');
    assert.equal(current.assignment, current.remaining[0].name);
  });
}
