const { MessageFlags } = require('discord.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const app = require('../utils/training/operationsDiscord');
const { handlePirepTraining } = require('../utils/training/pirepSignoff');
const command = require('../commands/pilot');
const service = require('../utils/training/service');
const qualifications = require('../utils/training/qualifications');
const reports = require('../utils/training/dashboard');
const ops = require('../utils/training/operations');
const { TrainingError } = require('../utils/training/validation');
const lifecycle = require('../utils/training/enrollmentLifecycle');

const guildId = '123456789012344444';
const roles = { INSTRUCTOR_PILOT_ROLE_ID: 'instructor', COMMAND_STAFF_ROLE_ID: 'command' };
const pilot = { id: '10', name: 'Fixture Pilot', pilot_id: 3250 };
const traineeDiscordId = '123456789123451234';
const reviewer = { id: '20', pilot_id: 101 };
const pirep = 'AcArS-3250';
const lesson = { id: 'flight-4', name: 'Configured lesson four', program_name: 'Rotary Wing' };
const profiles = [{
  id: 'rw', name: 'Rotary Wing', active: true, completed: [lesson], remaining: [], lastTrainingDate: '2025-11-05',
}, {
  id: 'fw', name: 'Fixed Wing', active: false, completed: [], remaining: [{ id: 'flight-1', name: 'Flight 1' }],
}];
let counter = 0;
const snowflake = () => String(123456789012300000n + BigInt(++counter));

function harness(sub, initialRole = 'instructor', target = pilot.pilot_id) {
  let role = initialRole;
  let actorLink = reviewer;
  const user = { id: snowflake() };
  const message = { id: snowflake(), author: { id: 'bot' }, embeds: [{ footer: { text: `PIREP: ${pirep}` } }] };
  const replies = [];
  const renders = [];
  let modal;
  const guild = { id: guildId, members: { fetch: async ({ user: id, force }) => {
    assert.equal(force, true);
    return id === user.id ? { roles: { cache: new Set([role]) } } : { id };
  } } };
  const base = {
    user, guild, guildId, client: { user: { id: 'bot' } }, inGuild: () => true,
    reply: async payload => replies.push(payload),
  };
  const root = {
    ...base, message, id: snowflake(), customId: 'pirep:t:' + pirep + ':legacy',
    deferReply: async ({ flags }) => { assert.equal(flags, MessageFlags.Ephemeral); root.deferred = true; },
    options: { getSubcommand: () => sub, getInteger: () => target },
    editReply: async payload => {
      assert.ok((payload.components ?? []).length <= 5);
      for (const row of payload.components ?? []) {
        const { components } = row.toJSON();
        assert.ok(components.every(component => component.custom_id.length <= 100));
      }
      renders.push(payload);
      return { id: message.id };
    },
  };
  const ctx = { interaction: root, bridge: {
    status: async id => ({ code: 'status', pirep_id: id, state: 1, revision: 'legacy', review: 'evaluation_required' }),
  }, db: { execute: async sql => {
    assert.match(sql, /JOIN ranks/);
    return [[{ name: 'ENS' }]];
  } }, roles };
  const components = () => (renders.at(-1)?.components ?? []).flatMap(row => row.toJSON().components);
  const embed = () => renders.at(-1).embeds[0].toJSON();
  const event = (id, type, values, fields, override) => {
    const interaction = {
      ...base, message, id: snowflake(), customId: id, values, fields: { getTextInputValue: key => fields?.[key] ?? '' },
      isButton: () => type === 2, isStringSelectMenu: () => type === 3, isModalSubmit: () => type === 'modal',
      deferUpdate: async () => { interaction.deferred = true; },
      showModal: async value => { modal = value.toJSON(); },
      ...override,
    };
    return interaction;
  };
  const trigger = interaction => app.handle({ ...ctx, interaction });
  const button = label => {
    const found = components().find(item => item.label === label);
    assert.ok(found, `Button "${label}" on ${embed().title}`);
    return event(found.custom_id, 2);
  };
  const select = (label, placeholder) => {
    const found = components().find(item => item.type === 3 && (!placeholder || item.placeholder === placeholder));
    assert.ok(found, 'Expected select menu');
    const option = found.options.find(item => item.label === label);
    assert.ok(option, `Option "${label}" available in ${found.placeholder}`);
    return event(found.custom_id, 3, [option.value]);
  };
  return {
    ctx, message, replies, renders, components, embed, event, trigger, button, select,
    click: label => trigger(button(label)), pick: (label, placeholder) => trigger(select(label, placeholder)),
    submit: values => trigger(event(modal.custom_id, 'modal', null, values)),
    role: current => { role = current; }, relink: current => { actorLink = current; }, actor: () => actorLink,
  };
}

function setup(t, h) {
  const previous = process.env.GUILD_ID;
  process.env.GUILD_ID = guildId;
  t.after(() => { if (previous === undefined) delete process.env.GUILD_ID; else process.env.GUILD_ID = previous; });
  t.mock.method(service, 'linkedPilot', async () => h.actor());
  t.mock.method(service, 'linkedDiscordForPilot', async () => traineeDiscordId);
  t.mock.method(service, 'findPilot', async (_db, id) => {
    assert.equal(Number(id), pilot.pilot_id);
    return pilot;
  });
  t.mock.method(service, 'progress', async () => profiles);
  t.mock.method(ops, 'enrollments', async () => [{ id: 'hitron', name: 'HITRON', status: 'not_enrolled' }]);
  t.mock.method(qualifications, 'activeAwards', async () => [
    { qualification_id: 'hitron', name: 'HITRON', program_id: '', effective_date: '2025-11-04' },
  ]);
}

async function chooseEvaluation(h) {
  await h.pick('Rotary Wing');
  assert.match(h.components()[0].options[0].description, /flight-4 · Already passed/);
  await h.pick(lesson.name);
  await h.pick('Passed');
}

test('pilot manage and roster are registered without replacing existing commands', () => {
  const list = JSON.parse(execFileSync(process.execPath, ['deploy-commands.js', '--print'], { encoding: 'utf8' }));
  const names = list.map(item => item.name);
  assert.deepEqual(new Set(names), new Set(Object.keys(require('../commands'))));
  assert.equal(names.length, new Set(names).size);
  const [{ name, options }, roster] = list.find(item => item.name === 'pilot').options;
  assert.equal(name, 'manage');
  assert.equal(options[0].name, 'pilot_id');
  assert.equal(options[0].required, true);
  assert.equal(roster.name, 'roster');
});

test('pilot dashboard uses the verified staff identity and displayed data; command controls are restricted', async t => {
  const h = harness('manage', 'member');
  setup(t, h);
  await command.execute(h.ctx);
  assert.match(h.renders.at(-1).content, /permissions/);
  assert.equal(service.findPilot.mock.calls.length, 0);

  const instructor = harness('manage');
  await command.execute(instructor.ctx);
  assert.match(instructor.embed().title, /C3250.*Fixture Pilot/);
  assert.match(instructor.embed().description, /ENS.*[\s\S]*Verified Discord account/);
  assert.match(instructor.embed().fields[0].value, /Rotary Wing.*Active[\s\S]*Fixed Wing.*Paused/);
  assert.match(instructor.embed().fields.find(field => field.name === 'Recorded qualifications').value, /HITRON/);
  assert.match(instructor.embed().fields.find(field => field.name === 'Not Enrolled').value, /HITRON/);
  assert.equal(instructor.components().some(item => item.label === 'Administration'), false);

  const staff = harness('manage', 'command');
  await command.execute(staff.ctx);
  await staff.click('Administration');
  assert.match(staff.embed().description, /training-config/);
});

test('component ownership, message, revision, role and pilot binding are enforced', async t => {
  const h = harness('manage');
  setup(t, h);
  await command.execute(h.ctx);
  const first = h.button('Record Evaluation');
  await h.trigger({ ...first, user: { id: 'another-user' } });
  assert.match(h.replies.at(-1).content, /expired|another session/);
  await h.trigger({ ...first, message: { id: 'unrelated-pilot-dashboard' } });
  assert.match(h.replies.at(-1).content, /expired|another session/);
  await h.click('Record Evaluation');
  await h.trigger(first);
  assert.match(h.replies.at(-1).content, /out of date/);
  const valid = h.select('Rotary Wing');
  await h.trigger({ ...valid, values: [String(3251)] });
  assert.match(h.replies.at(-1).content, /Choose one/);
  h.role('member');
  await h.trigger(valid);
  assert.match(h.renders.at(-1).content, /permissions/);
  assert.deepEqual(h.renders.at(-1).components, []);
});

test('a target remap and an expired interaction cannot retarget an existing dashboard', async t => {
  const h = harness('manage');
  setup(t, h);
  await command.execute(h.ctx);
  service.findPilot.mock.mockImplementation(async () => ({ ...pilot, id: '999' }));
  await h.click('Record Evaluation');
  assert.match(h.renders.at(-1).content, /pilot mapping changed/);
  service.findPilot.mock.mockImplementation(async () => pilot);
  const next = harness('manage');
  await command.execute(next.ctx);
  const start = Date.now();
  t.mock.method(Date, 'now', () => start + 11 * 60_000);
  await next.click('Record Evaluation');
  assert.match(next.replies.at(-1).content, /expired/);
});

test('PIREP Record Training shares guided evaluation and locks the submitted report to that pilot', async t => {
  const h = harness('manage');
  setup(t, h);
  t.mock.method(service, 'reviewablePilot', async (_db, id, expected) => {
    assert.equal(id, pirep);
    if (expected) assert.equal(expected.id, pilot.id);
    return pilot;
  });
  t.mock.method(service, 'previewEvaluation', async (_db, id, input) => {
    assert.equal(id, pilot.pilot_id);
    assert.deepEqual(input, {
      programId: 'rw', lessonId: 'flight-4', outcome: 'passed', date: '2025-11-09', comments: 'Private comments', pirepId: pirep,
    });
    return { pilot, lesson, data: input };
  });
  const writes = t.mock.method(service, 'createRecord', async (_db, record) => {
    assert.equal(record.source, 'pirep');
    assert.equal(record.pirepId, pirep);
    assert.equal(record.userId, pilot.id);
    return { recordId: 'saved', created: true };
  });
  await handlePirepTraining(h.ctx);
  await chooseEvaluation(h);
  await h.click('Add Details');
  await h.submit({ date: '2025-11-09', note: 'Private comments', pirep: 'wrong' });
  assert.match(h.embed().description, /AcArS-3250/);
  assert.match(h.embed().description, /Private comments/);
  assert.ok(!h.components().some(item => item.label === 'Mark Intentional Repeat'));
  const confirm = h.button('Save Evaluation');
  const secondClick = h.button('Save Evaluation');
  await Promise.all([h.trigger(confirm), h.trigger(secondClick)]);
  assert.equal(writes.mock.calls.length, 1);
  assert.match(h.embed().description, /Saved training record/);
  await h.click('View Training Progress');
  assert.match(h.embed().title, /Training progress/);
});

test('unversioned, superseded or completed review buttons cannot reopen a training case', async t => {
  const h = harness('manage');
  setup(t, h);
  const target = t.mock.method(service, 'reviewablePilot', assert.fail);
  const stale = { ...h.ctx.interaction, customId: 'pirep-training:' + pirep };
  await handlePirepTraining({ ...h.ctx, interaction: stale });
  assert.match(h.replies.at(-1).content, /out of date/);
  for (const result of [
    { state: 2, revision: 'legacy', review: 'evaluation_required' },
    { state: 1, revision: '11'.repeat(16), review: 'evaluation_required' },
    { state: 1, revision: 'legacy', review: 'revoked' },
    { state: 1, revision: 'legacy', review: 'managed_review' },
    { state: 1, revision: 'legacy' },
  ]) {
    const fixture = harness('manage');
    fixture.ctx.bridge.status = async () => ({ code: 'status', pirep_id: pirep, ...result });
    await handlePirepTraining(fixture.ctx);
    assert.match(fixture.renders.at(-1).content, /No evaluation was saved/);
  }
  assert.equal(target.mock.calls.length, 0);
});

test('a changed report while choosing a lesson cannot commit a stale signoff', async t => {
  const h = harness('manage');
  setup(t, h);
  t.mock.method(service, 'reviewablePilot', async () => pilot);
  t.mock.method(service, 'previewEvaluation', async (_db, id, input) => ({ pilot, lesson, data: input }));
  const writes = t.mock.method(service, 'createRecord', assert.fail);
  await handlePirepTraining(h.ctx);
  await chooseEvaluation(h);
  await h.click('Review Evaluation');
  h.ctx.bridge.status = async () => ({ code: 'status', pirep_id: pirep, state: 2, revision: 'legacy' });
  await h.click('Save Evaluation');
  assert.match(h.renders.at(-1).content, /No evaluation was saved/);
  assert.equal(writes.mock.calls.length, 0);
});

test('invalid PIREP messages and an acceptance change at commit fail safely', async t => {
  const h = harness('manage');
  setup(t, h);
  h.message.embeds[0].footer.text = 'PIREP: Wrong';
  await handlePirepTraining({ ...h.ctx, interaction: { ...h.ctx.interaction, id: snowflake() } });
  assert.match(h.replies.at(-1).content, /matching PIREP/);
  h.message.embeds[0].footer.text = `PIREP: ${pirep}`;
  t.mock.method(service, 'reviewablePilot', async () => pilot);
  t.mock.method(service, 'previewEvaluation', async (_db, id, input) => ({
    pilot, lesson, data: { ...input, date: '2025-11-09', comments: '' },
  }));
  t.mock.method(service, 'createRecord', async () => { throw new TrainingError('Link a submitted PIREP that is pending or accepted.'); });
  await handlePirepTraining(h.ctx);
  await chooseEvaluation(h);
  await h.click('Review Evaluation');
  await h.click('Save Evaluation');
  assert.match(h.renders.at(-1).content, /submitted PIREP/);
});

test('the dashboard filters grants by role and previews separate VIP award delivery', async t => {
  const previousVip = process.env.VUSCG_VIP_AWARD_OUTBOX_ENABLED;
  process.env.VUSCG_VIP_AWARD_OUTBOX_ENABLED = 'true';
  t.after(() => {
    if (previousVip === undefined) delete process.env.VUSCG_VIP_AWARD_OUTBOX_ENABLED;
    else process.env.VUSCG_VIP_AWARD_OUTBOX_ENABLED = previousVip;
  });
  const h = harness('manage');
  setup(t, h);
  t.mock.method(qualifications, 'catalog', async () => [
    { qualification_id: 'ip', name: 'Instructor Pilot', scope: 'organization' },
    { qualification_id: 'vip', name: 'VIP', scope: 'organization' },
  ]);
  t.mock.method(qualifications, 'state', async () => null);
  t.mock.method(qualifications, 'preview', async (_db, change) => ({ ...change, pilot, date: '2025-11-09', name: 'VIP', expectedEventId: null }));
  const committed = t.mock.method(qualifications, 'commitConfirmedChange', async (_ctx, change, actor) => {
    assert.equal(actor.role, 'instructor_pilot');
    assert.equal(change.expectedEventId, null);
    assert.equal(change.qualification, 'vip');
    assert.equal(change.reason, 'Reviewed');
    return { id: 'audit-id', created: true };
  });
  await command.execute(h.ctx);
  await h.click('Qualifications');
  assert.ok(!h.components().some(item => item.label === 'Revoke Qualification'));
  await h.click('Grant Qualification');
  assert.deepEqual(h.components()[0].options.map(option => option.label), ['VIP']);
  await h.pick('VIP');
  await h.click('Add Audit Reason');
  await h.submit({ note: 'Reviewed' });
  assert.match(h.embed().description, /native VIP Rated award update will be queued for separate delivery/);
  await h.click('Grant Qualification');
  assert.equal(committed.mock.calls.length, 1);
  assert.match(h.renders.at(-1).content, /audit-id/);
});

test('the roster uses paginated filters, safe search and direct pilot selection', async t => {
  const h = harness('roster');
  setup(t, h);
  t.mock.method(reports, 'enrollmentStats', async () => ({
    active_pilots: 29, rw: 29, fw: 0, no_record: 2, follow_up: 1, paused: 1, pending_review_pilots: 3,
  }));
  const all = Array.from({ length: 30 }, (_, idx) => ({
    id: String(idx + 10), pilot_id: 3250 + idx, name: idx ? 'Other Fixture' : pilot.name,
    active: idx !== 29, program_name: 'Rotary Wing', configured: 9, completed: 4, followup: 'follow_up',
  }));
  const rosterQuery = t.mock.method(reports, 'roster', async (_db, { offset, limit, status }) =>
    all.filter(row => row.active === (status !== 'paused')).slice(offset, offset + limit));
  t.mock.method(ops, 'searchPilots', async (_db, search) => {
    assert.equal(search, 'C3250');
    return [all[0]];
  });
  await command.execute(h.ctx);
  assert.match(h.embed().description, /29.*active trainees/);
  assert.equal(h.components()[0].options.length, 6);
  await h.click('Next');
  await h.click('Next');
  await h.click('Next');
  await h.click('Next');
  assert.equal(rosterQuery.mock.calls.at(-1).arguments[1].offset, 24);
  await h.click('Filter or Sort');
  await h.pick('Paused', 'Filter enrollments');
  assert.equal(h.components()[0].options.length, 1);
  assert.match(h.embed().fields[0].value, /Paused/);
  await h.click('Find Pilot');
  await h.submit({ search: 'C3250' });
  await h.pick('C3250 — Fixture Pilot');
  assert.match(h.embed().title, /Fixture Pilot/);
});

test('activation offers explicit independent enrollment; selecting a track cannot create a record', async t => {
  const h = harness('manage', 'command');
  setup(t, h);
  h.ctx.interaction.deferred = true;
  const rw = { id: 'rw', name: 'Rotary Wing', enabled: 1, active: null, version: null };
  const fw = { id: 'fw', name: 'Fixed Wing', enabled: 1, active: null, version: null };
  ops.enrollments.mock.mockImplementation(async () => [rw, fw]);
  t.mock.method(ops, 'instructionGroup', async (_db, _actor, input) => ({ name: input.programId }));
  const enroll = t.mock.method(ops, 'commitInstruction', async (_db, actor, input) => {
    assert.equal(actor.role, 'command_staff');
    assert.equal(input.traineeDiscordId, traineeDiscordId);
    (input.programId === 'rw' ? rw : fw).active = 1;
    return { event_id: input.programId + '-event', discord_state: null };
  });
  await app.activationEnrollment(h.ctx, { ...pilot, discordId: traineeDiscordId }, 'Pilot activated.');
  assert.match(h.embed().description, /each track separately/);
  assert.equal(enroll.mock.calls.length, 0);
  await h.pick('Rotary Wing');
  await h.click('Enroll');
  await h.click('Review Request');
  assert.equal(enroll.mock.calls.length, 0);
  await h.click('Confirm');
  await h.pick('Rotary Wing');
  assert.ok(!h.components().some(item => item.label === 'Enroll'));
  await h.click('Back');
  await h.pick('Fixed Wing');
  await h.click('Enroll');
  await h.click('Review Request');
  await h.click('Confirm');
  assert.deepEqual(enroll.mock.calls.map(call => call.arguments[2].programId), ['rw', 'fw']);
});

test('completed training offers an audited reopen instead of resume', async t => {
  const h = harness('manage');
  setup(t, h);
  const eventId = '68dc8158-ab62-403e-8671-ca9a831c169d';
  const program = { id: 'dlq', name: 'DLQ', enabled: 1, active: 0, status: 'completed',
    completion_qualification_event_id: eventId, version: '2026-11-28 10:00:00.000001' };
  ops.enrollments.mock.mockImplementation(async () => [program]);
  service.progress.mock.mockImplementation(async () => [{ ...profiles[0], id: 'dlq', name: 'DLQ', active: false, status: 'completed' }]);
  const reopen = t.mock.method(lifecycle, 'reopenEnrollment', async (_db, input) => {
    assert.equal(input.qualificationEvent, eventId);
    assert.equal(input.expectedVersion, program.version);
    assert.equal(input.actor.role, 'instructor_pilot');
    assert.equal(input.reason, 'Review recurrent skills.');
    return 'reopening-receipt';
  });
  await command.execute(h.ctx);
  assert.match(h.embed().fields[0].value, /DLQ.*Completed/);
  await h.click('Manage Enrollment');
  await h.pick('DLQ');
  assert.ok(!h.components().some(button => button.label === 'Resume'));
  await h.click('Reopen Training');
  await h.submit({ note: 'Review recurrent skills.' });
  assert.equal(reopen.mock.calls.length, 0);
  await h.click('Confirm Reopening');
  assert.equal(reopen.mock.calls.length, 1);
  assert.match(h.renders.at(-1).content, /reopening-receipt/);
});

test('materials use database categories and a confirmed event; a remapped recipient blocks delivery', async t => {
  const h = harness('manage');
  setup(t, h);
  t.mock.method(ops, 'resourceCategories', async () => [{ id: 'specialty', name: 'Configured specialty', has_links: 1 }]);
  t.mock.method(ops, 'instructionGroup', async () => ({ name: 'Configured specialty' }));
  const save = t.mock.method(ops, 'commitInstruction', async (_db, actor, input) => {
    assert.equal(actor.role, 'instructor_pilot');
    assert.equal(input.pilot.id, pilot.id);
    assert.equal(input.note, 'Use the current brief.');
    assert.equal(input.categoryId, 'specialty');
    assert.equal(input.traineeDiscordId, traineeDiscordId);
    return { event_id: 'materials-event', discord_state: null };
  });
  const review = async () => {
    await h.click('Send Materials');
    await h.pick('Configured specialty');
    await h.click('Add Note');
    await h.submit({ note: 'Use the current brief.' });
  };
  await command.execute(h.ctx);
  await review();
  assert.equal(save.mock.calls.length, 0);
  await h.click('Confirm');
  assert.match(h.renders.at(-1).content, /materials-event/);
  await review();
  service.linkedDiscordForPilot.mock.mockImplementation(async () => '123456789123454321');
  await h.click('Confirm');
  assert.equal(save.mock.calls.length, 1);
  assert.match(h.renders.at(-1).content, /verified Discord account/);
});

test('audit delivery is private and rechecks Command Staff permission immediately before upload', async t => {
  const audit = require('../utils/training/auditExport');
  const h = harness('manage', 'command');
  setup(t, h);
  let demote = false;
  const generated = t.mock.method(audit, 'exportAudit', async (_db, actor, _id, scope, deliver) => {
    assert.equal(actor.role, 'command_staff');
    assert.deepEqual(scope, { start: '2026-01-01', end: '2026-12-31', pilot: '3250', program: 'fw', status: 'completed' });
    if (demote) h.role('instructor');
    await deliver({ id: 'test-export', zip: Buffer.from('fixture') });
  });
  const choose = async () => {
    await h.click('Export Training Records');
    await h.click('Choose Report Scope');
    await h.submit({ period: '2026', pilot: 'C3250', program: 'fw', status: 'completed' });
  };
  await command.execute(h.ctx);
  await h.click('Administration');
  await choose();
  const protectedButton = h.button('Generate Private Export');
  await h.trigger({ ...protectedButton, user: { id: 'another-user' } });
  assert.equal(generated.mock.calls.length, 0);
  const sent = [];
  protectedButton.followUp = async payload => sent.push(payload);
  await h.trigger(protectedButton);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].flags, MessageFlags.Ephemeral);
  assert.equal(sent[0].files[0].name, 'vuscg-training-audit-test-export.zip');
  await choose();
  demote = true;
  const changedButton = h.button('Generate Private Export');
  changedButton.followUp = async payload => sent.push(payload);
  await h.trigger(changedButton);
  assert.equal(sent.length, 1);
  assert.match(h.renders.at(-1).content, /permissions/);
});
