const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const { MessageFlags } = require('discord.js');
const managed = require('../utils/training/managed');
const command = require('../commands/training');

const guild = '100000000000000049';
const code = 'aabbccddeeff';
const confirm = managed.confirmChallenge;
const receipt = (outcome, expected, nativeState) => ({
  success: true, receipt: 'evaluation_saved', outcome, expected, nativeState,
});
const fixtures = {
  first: receipt('passed', 1, 1), retained: receipt('needs_training', 3, 2),
  open: receipt('in_progress', 2, 2), signed: receipt('needs_training', 1, 1),
};

// Point at the passed, synthetic P19B staff-web/php.log to qualify an exact deployed pair.
if (process.env.OC_P27_RECEIPTS) {
  const log = readFileSync(process.env.OC_P27_RECEIPTS, 'utf8');
  for (const key of Object.keys(fixtures)) {
    const prefix = 'P27_RECEIPT ' + key + ' ';
    const rows = log.split(/\r?\n/).filter(line => line.startsWith(prefix));
    assert.equal(rows.length, 1, 'Missing or repeated receipt ' + key);
    const actual = JSON.parse(rows[0].slice(prefix.length));
    assert.deepEqual(actual, fixtures[key]);
    fixtures[key] = actual;
  }
}

let actor = 100;
function harness(t) {
  const previous = process.env.GUILD_ID;
  process.env.GUILD_ID = guild;
  t.after(() => {
    if (previous === undefined) delete process.env.GUILD_ID;
    else process.env.GUILD_ID = previous;
  });
  const actorId = '100000000000000' + ++actor;
  const edits = [];
  const interaction = {
    inGuild: () => true, guildId: guild, user: { id: actorId }, id: '100000000000000181',
    guild: { members: { fetch: async () => ({ id: actorId, guild: { id: guild }, roles: { cache: new Map() } }) } },
    options: { getSubcommand: () => 'confirm', getInteger: () => null, getString: () => code },
    deferReply: async function (opts) { assert.equal(opts.flags, MessageFlags.Ephemeral); this.deferred = true; },
    editReply: async reply => edits.push(reply),
  };
  return { interaction, edits };
}

function bridge(fetchImpl) {
  return managed.createManagedBridge({ origin: 'https://crew.fixture.invalid', guild, secret: 'a'.repeat(64), fetchImpl });
}

for (const [key, label] of Object.entries({ first: 'Passed', retained: 'Needs training', open: 'In progress', signed: 'Needs training' })) {
  test('private /training confirm reports the saved evaluation without approving the PIREP · ' + key, async t => {
    const { interaction, edits } = harness(t);
    let writes = 0;
    const api = bridge(async (url, options) => {
      writes++;
      assert.equal(url.pathname, '/api/oc/v1/service/training/challenge');
      assert.equal(JSON.parse(options.body).code, code);
      assert.equal(options.size, 16000);
      return { ok: true, status: 200, json: async () => fixtures[key] };
    });
    t.mock.method(managed, 'enabled', () => true);
    t.mock.method(managed, 'confirmChallenge', (i, value) => confirm(i, value, api));
    if (key === 'first') {
      interaction.editReply = async reply => {
        if (edits.push(reply) === 1) throw new Error('Discord edit response lost');
      };
    }
    await command.execute({ interaction });
    assert.equal(writes, 1);
    assert.equal(edits.length, key === 'first' ? 2 : 1);
    for (const edit of edits) {
      assert.equal(edit.content, 'Evaluation saved as **' + label + '**. PIREP approval is separate.');
      assert.deepEqual(edit.allowedMentions.parse, []);
    }
  });
}

for (const [status, attempts] of [[403, 1], [503, 2]]) {
  test('a failed Discord receipt edit stays private and bounded after a saved evaluation · ' + status, async t => {
    const { interaction, edits } = harness(t);
    const log = t.mock.method(console, 'warn', () => {});
    const write = t.mock.method(managed, 'confirmChallenge', async () => fixtures.first);
    t.mock.method(managed, 'enabled', () => true);
    interaction.editReply = async body => {
      edits.push(body);
      throw Object.assign(new Error('Private instructor feedback'), { status });
    };
    await command.execute({ interaction });
    assert.equal(write.mock.callCount(), 1);
    assert.equal(edits.length, attempts);
    for (const edit of edits) {
      assert.equal(edit.content, 'Evaluation saved as **Passed**. PIREP approval is separate.');
      assert.deepEqual(edit.components, []);
      assert.deepEqual(edit.allowedMentions.parse, []);
    }
    assert.equal(log.mock.callCount(), 1);
    assert.deepEqual(log.mock.calls[0].arguments, ['Training receipt delivery failed:', { status }]);
  });
}

test('unknown replies never trigger another challenge or infer a pass from display text or acceptance', async t => {
  const { interaction } = harness(t);
  const uncertain = /Check the current review.*Do not sign off again/;
  for (const reply of [
    { status: 'Evaluation complete', outcome: 'passed' }, { status: 'Evaluation retained', nativeState: 2 },
    { success: false, status: 'applied' }, { success: true }, { ...fixtures.first, success: false },
    { ...fixtures.first, nativeState: '2' }, { ...fixtures.first, expected: 0 },
    { ...fixtures.first, receipt: 'unknown' }, { ...fixtures.first, outcome: 'constructor' }, [], null,
  ]) await assert.rejects(confirm(interaction, code, async () => reply), uncertain);

  for (const status of [0, 200, 408, 429, 503]) {
    let calls = 0;
    const api = bridge(async () => {
      calls++;
      if (!status) throw new Error('Lost reply');
      return { ok: status === 200, status, json: async () => { throw new Error('Broken reply'); } };
    });
    await assert.rejects(confirm(interaction, code, api), uncertain);
    assert.equal(calls, 1);
  }
});

test('a linked report alone is not a pass and valid non-evaluation results stay compatible', async t => {
  const { interaction } = harness(t);
  const linked = { success: true, receipt: 'association_saved', outcome: null, expected: 0, nativeState: 2 };
  for (const reply of [linked, { status: 'assigned' }, { status: 'held' }, { status: 'unchanged' }]) {
    assert.deepEqual(await confirm(interaction, code, async () => reply), reply);
  }
  await assert.rejects(confirm(interaction, code, async () => ({ ...linked, outcome: 'passed' })), /current review/);
});
