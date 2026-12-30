const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { MessageFlags } = require('discord.js');
const managed = require('../utils/training/managed');

const guild = '990000000000000001';
let next = 990000000000000100n;
const success = { message: 'Request submitted. Training staff will review it before any enrollment.' };
const response = (data = success, status = 200) => ({ status, ok: status === 200, json: async () => data });

function setup(t, enabled = true) {
  for (const [key, value] of Object.entries({
    GUILD_ID: guild, OC_TRAINING_MANAGED_BRIDGE_ENABLED: 'true', OC_TRAINING_INSTRUCTOR_ACTIONS: String(enabled),
  })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old == null) delete process.env[key]; else process.env[key] = old; });
  }
  const path = require.resolve('../commands/training');
  delete require.cache[path];
  const command = require(path);
  const submit = managed.pilotRequest;
  let bridge;
  t.mock.method(managed, 'pilotRequest', (event, program) => submit(event, program, bridge));
  async function run({ program = 'rw', pilotId = null, server = guild, result = () => response(), change = () => {},
    loseEdit = false } = {}) {
    const actor = String(next++);
    const id = String(next++);
    const calls = [], checks = [], replies = [], nonces = [];
    const secret = 'a'.repeat(64);
    bridge = managed.createManagedBridge({ origin: 'https://crew.fixture.invalid', secret, guild,
      fetchImpl: async (url, options) => {
        const nonce = options.headers['X-OC-Training-Nonce'];
        const mac = createHmac('sha256', secret).update(['POST', url.pathname, options.headers['X-OC-Training-Timestamp'],
          nonce, options.body].join('\n')).digest('hex');
        nonces.push(nonce);
        calls.push({ url: url.href, data: JSON.parse(options.body), signed: options.headers['X-OC-Training-Signature'] === mac,
          redirect: options.redirect });
        return result(calls.length);
      } });
    let ack;
    const interaction = {
      id, inGuild: () => !!server, guildId: server, user: { id: actor },
      options: { getSubcommand: () => 'request', getInteger: () => pilotId, getString: () => program },
      guild: { members: { fetch: async args => {
        checks.push(args);
        const member = { id: actor, guild: { id: guild }, roles: { cache: new Map([[guild, {}]]) } };
        change(member, checks.length);
        return member;
      } } },
      deferReply: async options => { ack = options.flags; interaction.deferred = true; },
      reply: async body => { ack = body.flags; replies.push(body); },
      editReply: async body => {
        replies.push(body);
        if (loseEdit && replies.length === 1) throw new Error('Discord edit acknowledgement lost');
      },
    };
    await command.execute({ interaction, hasRole: () => false, roles: {} });
    assert.equal(ack, MessageFlags.Ephemeral);
    assert.equal(replies.length, loseEdit ? 2 : 1);
    if (loseEdit) assert.deepEqual(replies[1], replies[0]);
    assert.deepEqual(replies[0].allowedMentions, { parse: [], repliedUser: false });
    assert.equal(replies[0].components?.length ?? 0, 0);
    assert.equal(replies[0].embeds?.length ?? 0, 0);
    assert.doesNotMatch(replies[0].content, /internal detail|@everyone|https:|staff access|9900000/i);
    for (const args of checks) assert.deepEqual(args, { user: actor, force: true });
    for (const call of calls) assert.deepEqual(call, {
      url: 'https://crew.fixture.invalid/api/oc/v1/service/training/request',
      data: { guildId: guild, discordUserId: actor, roleIds: [], interactionId: id, program }, signed: true, redirect: 'error',
    });
    assert.equal(new Set(nonces).size, nonces.length);
    return { text: replies[0].content, count: calls.length, proofs: checks.length };
  }
  return { run, option: command.definition.toJSON().options.find(entry => entry.name === 'request') };
}

test('pilot requests are disabled by default and a stale command never reaches the writer', async t => {
  const { run, option } = setup(t, false);
  assert.equal(option, undefined);
  assert.equal((await run()).count, 0);
  process.env.OC_TRAINING_INSTRUCTOR_ACTIONS = 'true';
  process.env.OC_TRAINING_MANAGED_BRIDGE_ENABLED = 'false';
  assert.equal((await run()).count, 0);
});

test('one private self-request with no staff role, extra prompts, other pilot or enrollment change', async t => {
  const { run, option } = setup(t);
  assert.deepEqual(option.options.map(o => [o.name, o.required]), [['program', true]]);
  assert.deepEqual(option.options[0].choices.map(o => o.value), ['rw', 'fw', 'dlq', 'hitron', 'blackjack', 'mq9', 'vip']);
  assert.deepEqual(await run({ program: 'dlq' }), { text: success.message, count: 1, proofs: 1 });
  let help;
  await require('../commands/help').execute({ interaction: {
    deferReply: async () => {}, editReply: async body => { help = JSON.stringify(body); },
  }, roles: {}, hasRole: () => false });
  assert.match(help, /training request/);
  assert.doesNotMatch(help, /training manage/);
});

test('a lost private request receipt edit does not resubmit the application or show a false failure', async t => {
  const { run } = setup(t);
  assert.deepEqual(await run({ loseEdit: true }), { text: success.message, count: 1, proofs: 1 });
});

test('guild, verified member, program and self-only restrictions are checked before dispatch', async t => {
  const { run } = setup(t);
  for (const parameters of [{ server: null }, { server: '990000000000000002' }, { pilotId: 123 },
    { program: 'stage-zero' }, { program: 'private' }, { change: member => { member.id = guild; } },
    { change: () => { throw new Error('internal detail'); } },
    { change: () => { process.env.OC_TRAINING_INSTRUCTOR_ACTIONS = 'false'; } }]) {
    assert.equal((await run(parameters)).count, 0);
  }
});

test('pending, ineligible and unavailable outcomes do not expose server output or retry rejected requests', async t => {
  const { run } = setup(t);
  for (const [status, notice] of [[409, /pending request/i], [403, /cannot request/i], [404, /unavailable/i],
    [422, /cannot request/i], [429, /could not confirm/i]]) {
    const outcome = await run({ result: () => response({ detail: 'internal detail' }, status) });
    assert.match(outcome.text, notice);
    assert.equal(outcome.count, 1);
  }
  for (const data of [{ message: '@everyone' }, { message: ' ' }, { message: 'https://fixture.invalid' },
    { ...success, detail: 'internal detail' }]) {
    assert.match((await run({ result: () => response(data) })).text, /could not confirm/i);
  }
});

test('one lost reply reuses the same interaction with fresh proof and stops on uncertainty or membership change', async t => {
  const { run } = setup(t);
  const lost = () => { throw new Error('internal detail'); };
  assert.deepEqual(await run({ result: n => n === 1 ? lost() : response() }), { text: success.message, count: 2, proofs: 2 });
  const uncertain = await run({ result: lost });
  assert.equal(uncertain.count, 2);
  assert.match(uncertain.text, /could not confirm/i);
  const changed = await run({ result: lost, change: (member, n) => { if (n === 2) member.roles.cache.set('990000000000000003', {}); } });
  assert.equal(changed.count, 1);
  assert.match(changed.text, /could not confirm/i);
});
