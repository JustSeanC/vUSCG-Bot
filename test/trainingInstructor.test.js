const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { MessageFlags } = require('discord.js');
const managed = require('../utils/training/managed');
const { manage, requests } = require('../utils/training/instructor');

const guildId = '990000000000000001';
const actor = '990000000000000002';
const role = '990000000000000003';
const messageId = '990000000000000004';
const stamp = 'a'.repeat(64);
const original = { pilot: 'C123', program: 'rw' };
const choice = { id: 'start-ready', label: 'Enroll · No Stage Zero', reason: false, comments: false };
const reply = value => ({ ok: true, status: 200, json: async () => value });
const deny = status => ({ ok: false, status, json: async () => ({ detail: 'private server diagnostic' }) });

function configure(t, enabled = true) {
  for (const [key, value] of Object.entries({
    GUILD_ID: guildId, OC_TRAINING_MANAGED_BRIDGE_ENABLED: 'true', OC_TRAINING_INSTRUCTOR_ACTIONS: String(enabled),
  })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old == null) delete process.env[key]; else process.env[key] = old; });
  }
}

function definition() {
  const path = require.resolve('../commands/training');
  delete require.cache[path];
  return require(path);
}

function harness(t, { requester = actor, selected = choice, lookup = {}, steps = ['choose', 'Confirm'], program = 'rw', report, route } = {}) {
  configure(t);
  const log = { calls: [], edits: [], modals: [], roleChecks: [], filtered: [], times: [], acks: [], proofs: [] };
  let seq = 0;
  let roles = [role];
  let previousButton;
  let reviewNo = 0;
  const who = { guildId, inGuild: () => true, user: { id: requester }, guild: { members: { fetch: async args => {
    log.roleChecks.push(args);
    return { id: requester, guild: { id: guildId }, roles: { cache: new Map([guildId, ...roles].map(id => [id, {}])) } };
  } } } };
  function event() {
    return { ...who, message: { id: messageId }, id: String(990000000000000010n + BigInt(seq++)),
      deferUpdate: async () => { log.acks.push('update'); } };
  }
  function check(filter, value) {
    for (const wrong of [{ user: { id: role } }, { guildId: role }, { message: { id: role } }, { customId: 'invented' }]) {
      log.filtered.push(Boolean(filter({ ...value, ...wrong })));
    }
    if (!filter(value)) throw new Error('Current response was rejected.');
    return value;
  }
  const root = { ...event(), options: {
    getSubcommand: () => 'manage', getInteger: () => 123, getString: key => key === 'program' ? program : report,
  }, deferReply: async options => log.acks.push(options.flags),
  editReply: async body => {
    const edit = JSON.parse(JSON.stringify(body));
    log.edits.push(edit);
    const controls = edit.components.flatMap(row => row.components);
    return { id: messageId, awaitMessageComponent: async ({ filter, time }) => {
      log.times.push(time);
      if (previousButton) log.filtered.push(Boolean(filter(previousButton)));
      const step = steps.shift();
      if (!step) throw new Error('Timed out');
      const select = ['choose', 'Yes', 'No'].includes(step) && !!controls[0].options;
      const control = select || step === 'choose' ? controls[0] : controls.find(c => c.label === step);
      const selection = select && (step === 'choose' ? '0' : control.options.find(o => o.label === step).value);
      const value = { ...event(), isButton: () => !select, isStringSelectMenu: () => select,
        customId: control.custom_id, values: select ? [selection] : undefined,
        showModal: async modal => log.modals.push(modal.toJSON()),
        awaitModalSubmit: async ({ filter, time }) => {
          log.times.push(time);
          const modal = log.modals.at(-1);
          const fields = steps.shift();
          if (!fields) throw new Error('Form closed');
          return check(filter, { ...event(), customId: modal.custom_id,
            fields: { getTextInputValue: name => fields[name] ?? '' } });
        } };
      const confirm = controls.find(item => item.label === 'Confirm' || item.label === 'Confirm enrollment');
      if (confirm?.disabled) log.filtered.push(Boolean(filter({ ...value, customId: confirm.custom_id, isButton: () => true })));
      if (confirm) previousButton = { ...value, customId: confirm.custom_id };
      return check(filter, value);
    } };
  } };
  const secret = 'e'.repeat(64);
  const bridge = managed.createManagedBridge({ origin: 'https://office.fixture.invalid', secret, guild: guildId,
    fetchImpl: async (url, opts) => {
      const data = JSON.parse(opts.body);
      log.calls.push(data);
      const nonce = opts.headers['X-OC-Training-Nonce'];
      const mac = createHmac('sha256', secret).update(['POST', url.pathname, opts.headers['X-OC-Training-Timestamp'],
        nonce, opts.body].join('\n')).digest('hex');
      log.proofs.push({ path: url.pathname, nonce, valid: opts.redirect === 'error' && mac === opts.headers['X-OC-Training-Signature'] });
      assert.equal(opts.size, data.action === 'requests' ? 164000 : 16000);
      assert.equal(opts.headers['X-OC-Review-Selection'], data.action === 'lookup' ? '1' : undefined);
      const override = route?.(data, values => { roles = values; });
      if (override) return override;
      if (data.action === 'lookup') return reply({ ...original, program, name: 'Example @everyone', summary: 'Basic flight.',
        stamp, choices: [selected], ...lookup });
      if (data.action === 'review') return reply({ ...original, program, label: selected.label, summary: 'Review this training decision.',
        review: String(++reviewNo).repeat(64) });
      return reply({ message: 'Recorded once.' });
    } });
  const request = managed.instructorRequest;
  t.mock.method(managed, 'instructorRequest', (event, fields) => request(event, fields, bridge));
  t.after(() => {
    assert.equal(log.filtered.some(Boolean), false, 'foreign or stale control accepted');
    assert.ok(log.times.every(time => time > 0 && time <= 600000));
    for (const edit of log.edits) {
      assert.deepEqual(edit.allowedMentions, { parse: [], repliedUser: false });
      assert.doesNotMatch(JSON.stringify(edit), /[a-f0-9]{64}|@everyone|private server diagnostic|990000000000000002|990000000000000021/);
    }
    for (const proof of log.proofs) {
      assert.equal(proof.path, '/api/oc/v1/service/training/instructor');
      assert.ok(proof.valid);
    }
    assert.equal(new Set(log.proofs.map(p => p.nonce)).size, log.calls.length);
  });
  return { root, log, last: () => log.edits.at(-1), actions: () => log.calls.map(d => d.action) };
}

for (const [index, action] of ['lookup', 'review', 'confirm'].entries()) {
  test('a specialty refusal clears private controls and names the action at ' + action, async t => {
    const pass = { id: 'evaluate-pass', label: 'Pass lesson', reason: false, comments: false };
    const h = harness(t, { requester: '99000000000000009' + index, selected: pass, route: data => data.action === action && {
      ...deny(403), json: async () => ({ code: 'TRAINING_COMMAND_DENIED',
        type: 'urn:vuscg:problem:training-instructor-scope:evaluate:rw', title: 'private server diagnostic @everyone' }),
    } });
    await definition().execute({ interaction: h.root });
    assert.equal(h.log.acks[0], MessageFlags.Ephemeral);
    assert.equal(h.actions().at(-1), action);
    assert.match(h.last().content, /not authorized to evaluate Rotary Wing\. Ask a Rotary Wing instructor or Command/);
    assert.deepEqual(h.last().components, []);
    assert.deepEqual(h.last().embeds, []);
  });
}

test('a refusal for another program never labels this instructor decision', async t => {
  const h = harness(t, { route: data => data.action === 'confirm' && { ...deny(403), json: async () =>
    ({ code: 'TRAINING_COMMAND_DENIED', type: 'urn:vuscg:problem:training-instructor-scope:evaluate:fw' }) } });
  await manage(h.root);
  assert.match(h.last().content, /did not authorize/);
  assert.doesNotMatch(h.last().content, /Fixed Wing/);
});

test('a lost confirmation followed by a new denial does not rewrite the unknown outcome', async t => {
  let writes = 0;
  const h = harness(t, { steps: ['choose', 'Confirm', 'Retry same decision'], route: data => {
    if (data.action !== 'confirm') return;
    if (++writes === 1) throw new Error('response lost');
    return { ...deny(403), json: async () => ({ code: 'TRAINING_COMMAND_DENIED',
      type: 'urn:vuscg:problem:training-instructor-scope:enroll:rw' }) };
  } });
  await manage(h.root);
  assert.equal(writes, 2);
  assert.equal(h.log.calls[2].review, h.log.calls[3].review);
  assert.match(h.last().content, /uncertain/);
  assert.doesNotMatch(h.last().content, /authorized|Recorded once/);
});

test('only private lookup offers the report review link, from the configured bridge origin', async t => {
  const selection = '3c'.repeat(16);
  const pass = { id: 'evaluate-pass', label: 'Pass lesson', reason: false, comments: false };
  const h = harness(t, { requester: '990000000000000021', selected: pass, route: data => {
    if (data.action !== 'lookup') return;
    return { ...reply({ ...original, name: 'Trainee', summary: 'Review recording 2.', stamp, choices: [pass] }),
      headers: { get: name => name === 'X-OC-Review-Selection' ? selection : null } };
  } });
  await definition().execute({ interaction: h.root });
  assert.equal(h.log.acks[0], MessageFlags.Ephemeral);
  const link = h.log.edits[0].components.at(-1).components[0];
  assert.equal(link.label, 'Open Crew Center review');
  assert.equal(link.url, 'https://office.fixture.invalid/operations-center/training-center/review#selection=' + selection);
  assert.equal(link.custom_id, undefined);
  assert.deepEqual(h.actions(), ['lookup', 'review', 'confirm']);
  assert.ok(!JSON.stringify([h.log.calls, ...h.log.edits.slice(1)]).includes(selection));
});

for (const [i, summary] of ['Review the complete criteria.', 'This lesson is graded. The PIREP is pending.', 'Awaiting a required recording.',
  'Open this assignment in Crew Center to review the full criteria before deciding.'].entries()) {
  test('private lookup opens the exact review without implying a recording: ' + summary, async t => {
    const selection = '5a'.repeat(16);
    const h = harness(t, { requester: '99000000000000008' + i, steps: [], route: () => ({
      ...reply({ ...original, name: 'Trainee', summary, stamp, choices: [] }),
      headers: { get: name => name === 'X-OC-Review-Selection' ? selection : null },
    }) });
    await definition().execute({ interaction: h.root });
    assert.equal(h.log.acks[0], MessageFlags.Ephemeral);
    const link = h.last().components[0].components[0];
    assert.equal(link.label, 'Open Crew Center review');
    assert.equal(link.url, 'https://office.fixture.invalid/operations-center/training-center/review#selection=' + selection);
    assert.equal(link.custom_id, undefined);
    assert.deepEqual(h.actions(), ['lookup']);
    assert.deepEqual(h.last().allowedMentions.parse, []);
  });
}

test('ignore missing or invalid selectors and links supplied in JSON, without blocking a closed review', async t => {
  const h = harness(t, { steps: ['Close'], route: () => ({
    ...reply({ ...original, name: 'Trainee', summary: 'Existing report.', stamp,
      recordingReviewLink: 'https://untrusted.invalid', choices: [choice] }),
    headers: { get: () => 'a'.repeat(32) + '?pilot=123' },
  }) });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup']);
  assert.doesNotMatch(JSON.stringify(h.log.edits), /https:|pilot=123|#selection/);
});

test('disabled by default, no registered subcommand or legacy fallback after rollback', async t => {
  configure(t, false);
  const command = definition();
  assert.equal(command.definition.toJSON().options.some(o => ['manage', 'requests'].includes(o.name)), false);
  let result;
  await command.execute({ interaction: { inGuild: () => true, guildId, options: {
    getSubcommand: () => 'manage', getInteger: () => 123 }, reply: async body => { result = body; } } });
  assert.equal(result.flags, MessageFlags.Ephemeral);
  assert.match(result.content, /unavailable/);
  process.env.OC_TRAINING_INSTRUCTOR_ACTIONS = 'true';
  process.env.OC_TRAINING_MANAGED_BRIDGE_ENABLED = 'false';
  assert.equal(managed.instructorEnabled(), false);
  await assert.rejects(managed.instructorRequest({}, {}, () => assert.fail('unexpected bridge')), /authorize/);
});

const waiting = { ...original, name: 'Sample @everyone', status: 'awaiting',
  id: 'f067dd31-10e4-437b-ade0-1df6e03750e0', revision: 7 };

test('private request menu reviews the exact applicant, then uses the existing stage choice and confirmation', async t => {
  const h = harness(t, { requester: '990000000000000118', steps: ['choose', 'No', 'Confirm enrollment'],
    lookup: { canEnroll: true }, route: data => data.action === 'requests' && reply({ pending: [waiting] }) });
  h.root.options.getSubcommand = () => 'requests';
  h.root.options.getInteger = () => null;
  const command = definition();
  const spec = command.definition.toJSON().options.find(o => o.name === 'requests');
  assert.equal(spec.options?.length ?? 0, 0);
  await command.execute({ interaction: h.root });
  assert.equal(h.log.acks[0], MessageFlags.Ephemeral);
  assert.deepEqual(h.actions(), ['requests', 'lookup', 'enrollment']);
  const [list, lookup, confirmed] = h.log.calls;
  assert.equal(list.pilot, undefined);
  assert.equal(lookup.pilot, waiting.pilot);
  assert.equal(lookup.requestId, waiting.id);
  assert.equal(lookup.requestRevision, '7');
  assert.equal(confirmed.requestId, undefined);
  assert.equal(confirmed.stamp, stamp);
  assert.equal(confirmed.stageZero, 'no');
  assert.equal(h.log.roleChecks.length, 3);
  assert.equal(new Set(h.log.calls.map(c => c.interactionId)).size, 3);
  assert.ok(!JSON.stringify(h.log.edits).includes(waiting.id));
  const menu = h.log.edits[0].components[0].components[0];
  assert.equal(menu.options[0].value, '0');
  assert.match(menu.options[0].label, /C123 · Rotary Wing · Sample/);
  assert.equal(h.last().components.length, 0);
});

test('changing pages rechecks access and binds only the request on the current page', async t => {
  const pending = Array.from({ length: 26 }, (_, i) => ({ ...waiting, pilot: 'C' + (98 + i),
    id: waiting.id.slice(0, -2) + String(i).padStart(2, '0'), program: 'dlq' }));
  const h = harness(t, { steps: ['Next', 'choose', 'Confirm enrollment'], program: 'dlq',
    lookup: { canEnroll: true }, route: data => data.action === 'requests' && reply({ pending }) });
  await requests(h.root);
  assert.deepEqual(h.actions(), ['requests', 'requests', 'lookup', 'enrollment']);
  assert.equal(h.log.edits[0].components[0].components[0].options.length, 25);
  assert.equal(h.log.edits[1].components[0].components[0].options.length, 1);
  assert.equal(h.log.calls[2].requestId, pending[25].id);
  assert.equal(h.log.calls[3].stageZero, undefined);
});

for (const [name, pending] of Object.entries({ empty: [], duplicate: [waiting, waiting],
  malformed: [{ ...waiting, revision: 0 }], unexpected: [{ ...waiting, status: 'enrolled' }],
  wrongProgram: [{ ...waiting, program: 'other' }], excessive: Array(51).fill(waiting) })) {
  test('request menu clears private choices without write · ' + name, async t => {
    const h = harness(t, { route: () => reply({ pending }) });
    await requests(h.root);
    assert.deepEqual(h.actions(), ['requests']);
    assert.equal(h.last().components.length, 0);
    assert.doesNotMatch(JSON.stringify(h.log.edits), /C123|Sample/);
    assert.match(h.last().content, pending.length ? /Reopen/ : /No enrollment requests/);
  });
}

for (const status of [403, 409]) {
  test('access loss or withdrawn request cannot be confirmed · ' + status, async t => {
    const h = harness(t, { steps: ['choose'], route: data => data.action === 'requests'
      ? reply({ pending: [waiting] }) : deny(status) });
    await requests(h.root);
    assert.deepEqual(h.actions(), ['requests', 'lookup']);
    assert.equal(h.last().components.length, 0);
    assert.doesNotMatch(JSON.stringify(h.last()), /C123|Sample/);
    if (status === 409) assert.match(h.last().content, /Reopen \/training requests/);
  });
}

const resume = { id: 'resume', label: 'Resume training', reason: false, comments: false };
test('a paused applicant opens the current resume decision without a new pilot lookup', async t => {
  const h = harness(t, { steps: ['choose', 'Confirm resume'], selected: resume, lookup: { canEnroll: false },
    route: data => data.action === 'requests' && reply({ pending: [waiting] }) });
  await requests(h.root);
  assert.deepEqual(h.actions(), ['requests', 'lookup', 'review', 'confirm']);
  assert.equal(h.log.calls[1].requestId, waiting.id);
  assert.equal(h.log.calls[2].stamp, stamp);
  assert.equal(h.log.calls[2].choice, 'resume');
  assert.equal(h.log.edits[1].embeds[0].title, 'Resume training');
  assert.ok(h.log.calls[3].review);
  assert.equal(h.log.calls[3].stageZero, undefined);
  assert.equal(h.last().components.length, 0);
});

for (const [action, status] of [['review', 409], ['confirm', 409], ['confirm', 403]]) {
  test('paused request cannot switch to a different enrollment after ' + action + ' refusal ' + status, async t => {
    const h = harness(t, { steps: ['choose', 'Confirm resume'], selected: resume, lookup: { canEnroll: false },
      route: data => data.action === 'requests' ? reply({ pending: [waiting] }) : data.action === action && deny(status) });
    await requests(h.root);
    assert.deepEqual(h.actions(), ['requests', 'lookup', 'review', ...(action === 'confirm' ? ['confirm'] : [])]);
    assert.equal(h.last().components.length, 0);
    assert.doesNotMatch(JSON.stringify(h.last()), /Recorded once|Sample|C123/);
  });
}

test('closing a private request list never starts enrollment', async t => {
  const h = harness(t, { steps: ['Close'], route: () => reply({ pending: [waiting] }) });
  await requests(h.root);
  assert.deepEqual(h.actions(), ['requests']);
  assert.equal(h.last().components.length, 0);
  assert.match(h.last().content, /Closed/);
});

test('enabled command stays ephemeral, confirms the displayed entry decision and sends fresh proof each time', async t => {
  const h = harness(t);
  const command = definition();
  const metadata = command.definition.toJSON().options.find(o => o.name === 'manage');
  assert.deepEqual(metadata.options.map(o => o.name), ['pilot_id', 'program', 'pirep_id']);
  assert.deepEqual(metadata.options[1].choices.map(o => o.value), ['rw', 'fw', 'stage-zero', 'dlq', 'hitron', 'blackjack', 'mq9', 'vip']);
  await command.execute({ interaction: h.root });
  assert.equal(h.log.acks[0], MessageFlags.Ephemeral);
  assert.deepEqual(h.actions(), ['lookup', 'review', 'confirm']);
  assert.equal(h.log.modals.length, 0);
  assert.equal(h.log.edits[0].components[0].components[0].label, choice.label);
  assert.equal(h.log.edits[1].embeds[0].title, choice.label);
  assert.equal(h.last().embeds[0].description, 'Recorded once.');
  assert.deepEqual(h.last().components, []);
  assert.equal(new Set(h.log.calls.map(c => c.interactionId)).size, 3);
  assert.deepEqual(h.log.roleChecks, Array(3).fill({ user: actor, force: true }));
  const inputs = h.log.calls.map(({ discordUserId, guildId: guild, roleIds, interactionId, ...rest }) => {
    assert.equal(discordUserId, actor);
    assert.equal(guild, guildId);
    assert.deepEqual(roleIds, [role]);
    return rest;
  });
  assert.deepEqual(inputs, [{ action: 'lookup', ...original }, { action: 'review', ...original, stamp, choice: choice.id },
    { action: 'confirm', review: '1'.repeat(64) }]);
});

for (const program of ['rw', 'fw', 'stage-zero', 'dlq', 'hitron', 'blackjack', 'mq9', 'vip']) {
  test(program + ' enrollment uses one confirmation and exactly the required Stage Zero decision', async t => {
    const stage = program === 'rw' ? 'No' : program === 'fw' ? 'Yes' : null;
    const steps = [...(stage ? [stage] : []), 'Confirm enrollment'];
    const h = harness(t, { program, steps, lookup: { canEnroll: true, choices: [] } });
    await manage(h.root);
    assert.deepEqual(h.actions(), ['lookup', 'enrollment']);
    const { interactionId, guildId: guild, discordUserId, roleIds, ...data } = h.log.calls[1];
    assert.deepEqual(data, { action: 'enrollment', pilot: original.pilot, program, stamp, ...(stage && { stageZero: stage.toLowerCase() }) });
    assert.equal(h.log.modals.length, 0);
    assert.equal(h.log.roleChecks.length, 2);
    assert.equal(h.log.edits.length, stage ? 3 : 2);
    assert.equal(h.log.edits[0].content.includes('Stage Zero required?'), !!stage);
    if (stage) {
      assert.equal(h.log.edits[0].components[0].components[0].placeholder, 'Stage Zero required?');
      assert.ok(h.log.edits[0].components[0].components[0].options.every(o => !o.default));
      assert.equal(h.log.edits[1].components[0].components[0].options.find(o => o.default).label, stage);
      assert.ok(h.log.edits[1].content.endsWith(stage));
    }
    assert.equal(h.last().embeds[0].description, 'Recorded once.');
  });
}

test('the first lesson belongs only to the No choice, even after switching and retrying Yes', async t => {
  const summary = 'First lesson when ready · Circuits.';
  let writes = 0;
  const h = harness(t, { program: 'rw', lookup: { canEnroll: true, choices: [], summary },
    steps: ['No', 'Yes', 'Confirm enrollment', 'Retry same decision'],
    route: data => { if (data.action === 'enrollment' && ++writes === 1) return deny(503); } });
  await manage(h.root);
  const [initial, ready, fundamentals, retry] = h.log.edits.map(edit => edit.embeds[0].description);
  assert.doesNotMatch(initial, /Circuits/);
  assert.match(initial, /Stage Zero/);
  assert.equal(ready, summary);
  assert.match(fundamentals, /Stage Zero CFI/);
  assert.doesNotMatch(fundamentals, /Circuits/);
  assert.equal(retry, fundamentals);
  assert.deepEqual(h.log.calls.slice(1).map(call => call.stageZero), ['yes', 'yes']);
});

test('enrollment changes its answer before confirmation and freezes the exact signed retry after uncertainty', async t => {
  let writes = 0;
  const h = harness(t, { lookup: { canEnroll: true }, steps: ['Yes', 'No', 'Confirm enrollment', 'Retry same decision'],
    route: data => { if (data.action === 'enrollment' && ++writes === 1) return deny(503); } });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'enrollment', 'enrollment']);
  const [, { interactionId: a, ...one }, { interactionId: b, ...two }] = h.log.calls;
  assert.deepEqual(one, two);
  assert.equal(one.stageZero, 'no');
  assert.equal(one.stamp, stamp);
  assert.notEqual(a, b);
  const retry = h.log.edits.at(-2);
  assert.match(retry.content, /uncertain/);
  assert.deepEqual(retry.components.flatMap(row => row.components.map(c => c.label)), ['Retry same decision', 'Close']);
});

test('a missing correction reason keeps the other feedback for the same private lesson', async t => {
  const h = harness(t, { selected: { id: 'evaluate-passed', label: 'Pass lesson', reason: true, comments: true },
    report: 'Report_7', steps: ['choose', { reason: '   ', comments: 'Stable hover.' }, 'Edit details',
      { reason: 'Checked the replacement recording.', comments: 'Stable hover.' }, 'Confirm'] });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'review', 'confirm']);
  assert.equal(h.log.modals.length, 2);
  assert.equal(h.log.modals[1].components[1].components[0].value, 'Stable hover.');
  const problem = h.log.edits.find(e => e.content?.includes('Reason for this decision'));
  assert.deepEqual(problem.components[0].components.map(c => c.label), ['Edit details', 'Cancel']);
  assert.doesNotMatch(JSON.stringify(problem), /Stable hover/);
  assert.equal(h.log.calls[1].report, 'Report_7');
  assert.equal(h.log.calls[1].comments, 'Stable hover.');
  assert.equal(h.log.calls[1].reason, 'Checked the replacement recording.');
});

test('pasted formatting in ground evidence stays editable before preview and confirmation', async t => {
  const pasted = 'Reviewed\u200bsignals.';
  const corrected = 'Reviewed signals.\nConfirmed the response.';
  const h = harness(t, { selected: { id: 'ground-passed', label: 'Pass ground lesson', reason: true, comments: false },
    steps: ['choose', { reason: pasted }, 'Edit details', { reason: corrected }, 'Confirm'],
    route: data => data.reason === pasted && deny(422) });
  await manage(h.root);
  assert.equal(h.log.modals.length, 2);
  assert.equal(h.log.modals[1].components[0].components[0].value, pasted);
  const problem = h.log.edits.find(e => e.content?.includes('Evidence for this assessment'));
  assert.match(problem.content, /retype/i);
  assert.deepEqual(problem.components[0].components.map(c => c.label), ['Edit details', 'Cancel']);
  assert.doesNotMatch(JSON.stringify(problem), /Reviewed/);
  assert.deepEqual(h.actions(), ['lookup', 'review', 'confirm']);
  assert.equal(h.log.calls[1].reason, corrected);
});

test('flight feedback keeps valid joined characters outside the ground evidence rule', async t => {
  const comments = 'Stable approach \u{1f469}\u200d\u2708\ufe0f';
  const h = harness(t, { selected: { id: 'evaluate-passed', label: 'Pass lesson', reason: false, comments: true },
    steps: ['choose', { comments }, 'Confirm'] });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'review', 'confirm']);
  assert.equal(h.log.calls[1].comments, comments);
});

test('invalid ground evidence can be cancelled without creating a preview or a decision', async t => {
  const h = harness(t, { selected: { id: 'ground-passed', label: 'Pass ground lesson', reason: true, comments: false },
    steps: ['choose', { reason: 'Pasted\tcolumn' }, 'Cancel'] });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup']);
  assert.match(h.log.edits.at(-2).content, /Evidence for this assessment/);
  assert.match(h.last().content, /Cancelled/);
  assert.deepEqual(h.last().components, []);
});

test('an interrupted comment preview can be retried without losing feedback or confirming the earlier review', async t => {
  let lose = true;
  const h = harness(t, { selected: { ...choice, id: 'evaluate-passed', label: 'Pass lesson' }, report: 'Report_17',
    steps: ['choose', 'Add comments', { comments: 'Maintain the scan.' }, 'Retry preview', 'Confirm'],
    route: data => {
      if (data.action === 'review' && data.comments && lose) {
        lose = false;
        throw new Error('private server diagnostic');
      }
    } });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'review', 'review', 'review', 'confirm']);
  const [, prior, { interactionId: firstId, ...attempt }, { interactionId: nextId, ...retried }, submit] = h.log.calls;
  assert.equal(prior.comments, undefined);
  assert.deepEqual(retried, attempt);
  assert.notEqual(firstId, nextId);
  assert.equal(attempt.report, 'Report_17');
  assert.equal(attempt.comments, 'Maintain the scan.');
  assert.equal(attempt.stamp, stamp);
  assert.equal(submit.review, '2'.repeat(64));
  const failure = h.log.edits.at(-3);
  assert.deepEqual(failure.components[0].components.map(c => c.label), ['Retry preview', 'Cancel']);
  assert.deepEqual(failure.embeds, []);
  assert.doesNotMatch(JSON.stringify(failure), /Maintain the scan/);
  assert.equal(h.log.edits.at(-2).embeds[0].fields.at(-1).value, 'Maintain the scan.');
  assert.equal(h.log.roleChecks.length, 5);
});

for (const status of [403, 409]) {
  test('a denied or stale retry drops the private input and cannot sign off · ' + status, async t => {
    let previews = 0;
    const h = harness(t, { selected: { id: 'ground-passed', label: 'Pass ground lesson', reason: true, comments: false },
      steps: ['choose', { reason: 'Private ground observation' }, 'Retry preview'],
      route: data => data.action === 'review' && deny(++previews === 1 ? 503 : status) });
    await manage(h.root);
    assert.deepEqual(h.actions(), ['lookup', 'review', 'review']);
    assert.equal(h.log.calls[2].reason, 'Private ground observation');
    assert.match(h.last().content, status === 403 ? /authorize/ : /expired/);
    assert.deepEqual(h.last().components, []);
    assert.doesNotMatch(JSON.stringify(h.log.edits), /Private ground observation/);
  });
}

test('cancelling a failed preview never reissues the request or writes the lesson', async t => {
  const h = harness(t, { steps: ['choose', 'Cancel'], route: data => data.action === 'review' && deny(503) });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'review']);
  assert.match(h.last().content, /Cancelled/);
  assert.deepEqual(h.last().components, []);
});

test('optional evaluation comments rotate review and controls, preserving report and form values', async t => {
  const h = harness(t, { selected: { ...choice, id: 'evaluate-passed', label: 'Pass lesson' }, report: 'Report_1-23',
    steps: ['choose', 'Add comments', { comments: 'Approach' }, 'Edit details', { comments: 'Approach revised' }, 'Confirm'] });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'review', 'review', 'review', 'confirm']);
  assert.equal(h.log.calls[1].comments, undefined);
  assert.equal(h.log.calls[2].comments, 'Approach');
  assert.equal(h.log.modals[1].components[0].components[0].value, 'Approach');
  assert.equal(h.log.calls[3].comments, 'Approach revised');
  assert.ok(h.log.calls.slice(0, -1).every(d => d.report === 'Report_1-23'));
  assert.equal(h.log.calls.at(-1).review, '3'.repeat(64));
  assert.equal(h.log.edits.at(-2).embeds[0].fields.at(-1).value, 'Approach revised');
});

test('staff discover the action privately only while enabled', async t => {
  configure(t);
  const help = require('../commands/help');
  async function rendered(staff) {
    let text;
    await help.execute({ interaction: { deferReply: async () => {}, editReply: async body => { text = JSON.stringify(body); } },
      roles: { INSTRUCTOR_PILOT_ROLE_ID: role }, hasRole: id => staff && id === role });
    return text;
  }
  assert.match(await rendered(true), /training manage/);
  assert.doesNotMatch(await rendered(false), /training manage/);
  process.env.OC_TRAINING_INSTRUCTOR_ACTIONS = 'false';
  assert.doesNotMatch(await rendered(true), /training manage/);
});

test('/training enroll uses the same one-confirmation Fixed Wing review and preserves private instructions exactly once', async t => {
  const h = harness(t, { program: 'fw', steps: ['No', 'Confirm enrollment', 'Retry same decision'],
    lookup: { choices: [], canEnroll: true }, route: data => {
      if (data.action === 'enrollment' && !lost) { lost = true; throw new Error('Lost receipt'); }
    } });
  let lost = false;
  const command = definition();
  const now = Date.now() + 5000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(managed, 'enrollmentRoute', async () => 'review');
  h.root.options.getSubcommand = () => 'enroll';
  h.root.options.getBoolean = () => null;
  const note = 'Bring the lesson checklist.';
  h.root.options.getString = key => ({ track: 'fw', note })[key];
  const db = { execute: async sql => {
    if (sql.startsWith('SELECT CAST')) return [[{ id: 4, pilot_id: 123 }]];
    if (sql.startsWith('SELECT program_id')) return [[{ program_id: 'fw', name: 'Fixed Wing' }]];
    if (sql.startsWith('SELECT e.*')) return [[]];
    throw new Error('Unexpected legacy write');
  } };
  await command.execute({ interaction: h.root, db });
  assert.equal(h.log.acks[0], MessageFlags.Ephemeral);
  assert.deepEqual(h.actions(), ['lookup', 'enrollment', 'enrollment']);
  assert.ok(!('note' in h.log.calls[0]));
  assert.equal(h.log.edits[0].embeds[0].fields.at(-1).value, note);
  for (const call of h.log.calls.slice(1)) {
    assert.equal(call.pilot, original.pilot);
    assert.equal(call.program, 'fw');
    assert.equal(call.stageZero, 'no');
    assert.equal(call.stamp, stamp);
    assert.equal(call.note, note);
  }
  assert.equal(h.last().embeds[0].description, 'Recorded once.');
});

test('new enrollment never switches to another action when the eligibility record changes', async t => {
  const h = harness(t, { program: 'dlq', lookup: { canEnroll: false, summary: 'Mission Ready required.' } });
  await manage(h.root, { program: 'dlq' });
  assert.deepEqual(h.actions(), ['lookup']);
  assert.deepEqual(h.last().components, []);
  assert.match(h.last().content, /No enrollment made/);
  assert.match(h.last().embeds[0].description, /Mission Ready required/);
});

test('ordinary flight outcomes use direct private buttons and preserve the exact selected review', async t => {
  const selected = { ...choice, id: 'evaluate-needs-training', label: 'Needs more training' };
  const h = harness(t, { selected, steps: [selected.label, 'Confirm'], lookup: { choices: [
    { ...choice, id: 'evaluate-passed', label: 'Pass lesson' }, selected,
    { ...choice, id: 'evaluate-in-progress', label: 'Keep in progress' },
  ] } });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'review', 'confirm']);
  const controls = h.log.edits[0].components[0].components;
  assert.deepEqual(controls.map(c => c.label), ['Pass lesson', selected.label, 'Keep in progress', 'Close']);
  assert.equal(h.log.calls[1].choice, selected.id);
  assert.equal(h.log.edits[1].embeds[0].title, selected.label);
  assert.equal(h.log.modals.length, 0);
});

test('multiple choices use a private indexed menu', async t => {
  const h = harness(t, { lookup: { choices: [choice, { ...choice, id: 'start-fundamentals', label: 'Enroll · Require Stage Zero' }] } });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'review', 'confirm']);
  assert.deepEqual(h.log.edits[0].components[0].components[0].options.map(option => option.value), ['0', '1']);
  assert.equal(h.log.calls[1].choice, choice.id);
});

test('a separate MR decision is confirmed only with the supplied eligibility stamp', async t => {
  const h = harness(t, { selected: { ...choice, id: 'grant-mr', label: 'Approve MR' } });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'review', 'confirm']);
  assert.equal(h.log.calls[1].choice, 'grant-mr');
  assert.equal(h.log.calls[1].stamp, stamp);
  assert.equal(h.log.edits[1].embeds[0].title, 'Approve MR');
  assert.ok(!('choice' in h.log.calls.at(-1)));
});

test('a specialty decision shows the exact program and requires separate human confirmation', async t => {
  const h = harness(t, { program: 'hitron', selected: { ...choice, id: 'grant-specialty', label: 'Grant HITRON' } });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'review', 'confirm']);
  assert.equal(h.log.calls[1].choice, 'grant-specialty');
  assert.equal(h.log.calls[1].program, 'hitron');
  assert.equal(h.log.calls[1].stamp, stamp);
  assert.equal(h.log.edits[1].embeds[0].title, 'Grant HITRON');
  assert.ok(!('qualification' in h.log.calls.at(-1)));
});

test('a review returned for another program cannot be confirmed', async t => {
  const selected = { ...choice, id: 'grant-specialty', label: 'Grant HITRON' };
  const h = harness(t, { program: 'hitron', selected, route: ({ action }) => action === 'review' &&
    reply({ ...original, label: selected.label, summary: 'Incorrect program.', review: 'b'.repeat(64) }) });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'review']);
});

test('disabled at the last step, no confirm or alternate route', async t => {
  const h = harness(t, { route: data => {
    if (data.action === 'review') process.env.OC_TRAINING_INSTRUCTOR_ACTIONS = 'false';
  } });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'review']);
  assert.match(h.last().content, /authorize/);
});

test('only required correction fields prompt, cancel leaves no write and discards controls', async t => {
  const h = harness(t, { selected: { id: 'evaluate-needs-training', label: 'Needs more training', reason: true, comments: true },
    report: 'Sample1', steps: ['choose', { reason: ' New evidence ', comments: 'Contact @everyone' }, 'Cancel'] });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'review']);
  assert.equal(h.log.calls[1].reason, 'New evidence');
  assert.equal(h.log.modals[0].components.length, 2);
  assert.ok(h.log.modals[0].components.every(row => row.components[0].required && row.components[0].max_length === 400));
  assert.deepEqual(h.last().components, []);
  assert.match(h.last().content, /without changes/);
});

for (const [action, setup, expected] of [
  ['lesson evaluation', { selected: { ...choice, id: 'evaluate-passed', label: 'Pass lesson' } }, ['lookup', 'review', 'confirm']],
  ['enrollment', { lookup: { canEnroll: true }, steps: ['No', 'Confirm enrollment'] }, ['lookup', 'enrollment']],
]) {
  test('lost Discord edit after a saved ' + action + ' retries the same private receipt only', async t => {
    const h = harness(t, setup);
    const edit = h.root.editReply;
    let lost = false;
    h.root.editReply = async body => {
      const message = await edit(body);
      if (!lost && h.last().embeds?.[0]?.description === 'Recorded once.') {
        lost = true;
        throw new Error('Lost private delivery acknowledgement');
      }
      return message;
    };
    await manage(h.root);
    assert.ok(lost);
    assert.deepEqual(h.actions(), expected);
    assert.deepEqual(h.last(), h.log.edits.at(-2));
    assert.equal(h.last().embeds[0].description, 'Recorded once.');
    assert.deepEqual(h.last().components, []);
  });
}

test('an inconsistent instructor receipt cannot override a failed or uncertain decision', async t => {
  const h = harness(t, { steps: ['choose', 'Confirm', 'Close'], route: data =>
    data.action === 'confirm' ? reply({ success: false, message: 'Recorded once.' }) : null });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'review', 'confirm']);
  assert.match(h.last().content, /uncertain/);
  assert.doesNotMatch(JSON.stringify(h.log.edits), /Recorded once/);
});

test('a lost response permits only explicit same-review retry, with no automatic write', async t => {
  let calls = 0;
  const h = harness(t, { steps: ['choose', 'Confirm', 'Retry same decision'],
    route: data => { if (data.action === 'confirm' && ++calls === 1) throw new Error('private server diagnostic'); } });
  await manage(h.root);
  assert.deepEqual(h.actions(), ['lookup', 'review', 'confirm', 'confirm']);
  assert.equal(h.log.calls[2].review, h.log.calls[3].review);
  assert.notEqual(h.log.calls[2].interactionId, h.log.calls[3].interactionId);
  assert.match(h.log.edits[2].content, /uncertain/);
  assert.equal(h.last().embeds[0].description, 'Recorded once.');
});

test('eligibility is authoritative on every request, including revoked access', async t => {
  const h = harness(t, { route: (data, setRoles) => {
    if (data.action === 'review') setRoles([]);
    if (data.action === 'confirm') return deny(403);
  } });
  await manage(h.root);
  assert.deepEqual(h.log.calls[2].roleIds, []);
  assert.match(h.last().content, /authorize/);
  assert.deepEqual(h.last().components, []);
});

for (const [name, options, count, match] of [
  ['empty actions display full guidance', { lookup: { choices: [], summary: 'x'.repeat(1800) } }, 1, /x{1800}/],
  ['wrong target rejected', { lookup: { pilot: 'C124' } }, 1, /could not be verified/],
  ['duplicate choices rejected', { lookup: { choices: [choice, choice] } }, 1, /could not be verified/],
  ['non-boolean enrollment status rejected', { lookup: { canEnroll: 'false' } }, 1, /could not be verified/],
  ['report lookup cannot enroll a pilot', { lookup: { canEnroll: true }, report: 'A12' }, 1, /could not be verified/],
  ['cancelled enrollment makes no write', { lookup: { canEnroll: true }, steps: ['No', 'Cancel'] }, 1, /without changes/],
  ['specialty admission denied at confirmation', { lookup: { canEnroll: true }, program: 'vip',
    steps: ['Confirm enrollment'], route: data => data.action === 'enrollment' ? deny(403) : null }, 2, /authorize/],
  ['unknown report format rejected locally', { report: 'url/report' }, 0, /original report/],
  ['leading hyphen rejected locally', { report: '-Report12' }, 0, /original report/],
  ['leading underscore rejected locally', { report: '_Report12' }, 0, /original report/],
  ['changed action rejected', { route: d => d.action === 'review' ? reply({ ...original, label: 'Different',
    summary: 'Changed', review: stamp }) : null }, 2, /could not be verified/],
  ['expired review', { route: d => d.action === 'confirm' ? deny(409) : null }, 3, /expired/],
  ['timeout before confirmation', { steps: ['choose'] }, 2, /closed/],
  ['missing required reason', { selected: { ...choice, reason: true }, steps: ['choose', { reason: ' ' }] }, 1, /Reason/],
  ['malformed receipt remains uncertain', { route: d => d.action === 'confirm' ? reply({}) : null }, 3, /uncertain/],
]) {
  test(name, async t => {
    const h = harness(t, options);
    await manage(h.root);
    assert.equal(h.log.calls.length, count);
    assert.match(h.last().content || h.last().embeds[0].description, match);
    assert.deepEqual(h.last().components, []);
  });
}
