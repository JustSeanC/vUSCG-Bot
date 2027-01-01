const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { ChannelType, MessageFlags } = require('discord.js');
const { dispatcher } = require('../utils/dispatchInteraction');
const { handleQuestion, questionsEnabled } = require('../utils/training/reviewQuestions');
const { createManagedBridge } = require('../utils/training/managed');

const [guild, parent, thread, message, pilot, bot] = Array.from({ length: 6 }, (_, i) => '91300000000000000' + i);
const question = 'c'.repeat(32);
const origin = 'https://crew.fixture.invalid';
const secret = '1'.repeat(64);

beforeEach(() => Object.assign(process.env, {
  GUILD_ID: guild, TRAINING_CHANNEL_ID: parent, OC_TRAINING_MANAGED_BRIDGE_ENABLED: 'true',
  OC_NOTICE_TRAINING_QUESTIONS_ENABLED: 'true', OC_TRAINING_MANAGED_BRIDGE_ORIGIN: origin,
  OC_NOTICE_ORIGIN: origin, OC_TRAINING_MANAGED_BRIDGE_SECRET: secret,
}));

function fixture(button = false) {
  const calls = [];
  const interaction = {
    guildId: guild, channelId: thread, user: { id: pilot }, client: { user: { id: bot } },
    customId: button ? 'tcq:reply:' + question : 'tcq:submit:' + question + ':' + message,
    isButton: () => button, isModalSubmit: () => !button, inGuild: () => true, isFromMessage: () => true,
    guild: { members: { fetch: async ({ user, force }) => {
      assert.equal(force, true);
      return { id: user, guild: { id: guild }, user: { bot: false } };
    } } },
    channel: { id: thread, guildId: guild, parentId: parent, type: ChannelType.PrivateThread, archived: false,
      locked: false, members: { fetch: async ({ member }) => ({ id: member }) } },
    message: { id: message, channelId: thread, author: { id: bot },
      components: [{ components: [{ customId: 'tcq:reply:' + question }] }] },
    fields: { getTextInputValue: () => '  Extended downwind.  ' },
    showModal: modal => calls.push(modal.toJSON()), reply: response => calls.push(response),
    deferReply: info => calls.push(info), editReply: response => calls.push(response),
  };
  return { interaction, calls };
}

test('question audience signs the exact linked identities on the program route and accepts only explicit approval', async () => {
  const request = { guildId: guild, questionId: question, discordUserId: pilot, observerIds: [] };
  const ids = Array.from({ length: 64 }, (_, i) => String(10000000000000000000n + BigInt(i)));
  const reads = [];
  let result = { allowed: true };
  const bridge = createManagedBridge({ guild, origin, secret, fetchImpl: async (url, options) => {
    const path = '/api/oc/v1/service/training/program';
    assert.equal(url.pathname, path);
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'POST');
    const stamp = options.headers['X-OC-Training-Timestamp'];
    const nonce = options.headers['X-OC-Training-Nonce'];
    assert.equal(options.headers['X-OC-Training-Signature'], createHmac('sha256', secret)
      .update(['POST', path, stamp, nonce, options.body].join('\n')).digest('hex'));
    reads.push(JSON.parse(options.body));
    return { ok: true, json: async () => result };
  } });
  for (const observerIds of [[], ids]) {
    const data = { ...request, observerIds };
    assert.deepEqual(await bridge('questionAudience', data), { allowed: true });
    assert.deepEqual(reads.at(-1), { ...data, projection: 'questionAudience' });
  }
  for (const extra of [{ pilotId: '934' }, { guildId: parent }, { discordUserId: Number(pilot) },
    { questionId: question.toUpperCase() }, { observerIds: [parent, parent] }, { observerIds: [guild] },
    { observerIds: [pilot] }, { observerIds: [Number(parent)] }, { observerIds: [...ids, parent] }]) {
    await assert.rejects(() => bridge('questionAudience', { ...request, ...extra }));
  }
  assert.equal(reads.length, 2);
  for (result of [null, [], {}, { allowed: false }, { allowed: 1 }, { allowed: true, extra: true }]) {
    await assert.rejects(() => bridge('questionAudience', request));
  }
  const count = reads.length;
  process.env.OC_NOTICE_TRAINING_QUESTIONS_ENABLED = 'false';
  await assert.rejects(() => bridge('questionAudience', request));
  assert.equal(reads.length, count);
});

test('the private question button opens a reply form tied to this precise message without a command or ping', async () => {
  const { interaction, calls } = fixture(true);
  await dispatcher({ commands: {}, guildId: guild, pilotOpsPrefix: 'ops:', handleQuestion })(interaction);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].custom_id, 'tcq:submit:' + question + ':' + message);
  const field = calls[0].components[0].components[0];
  assert.match(field.label, /400/);
  assert.equal(field.max_length, 800);
});

test('the reply limit counts Unicode characters like the website and desktop, including supplementary characters', async () => {
  for (const [value, ok] of [['💭'.repeat(400), true], ['💭'.repeat(401), false], ['a'.repeat(401), false],
    ['a'.repeat(398) + '\r\nb', true], ['\u200b', false]]) {
    const { interaction, calls } = fixture();
    interaction.fields.getTextInputValue = () => value;
    const sent = [];
    await handleQuestion({ interaction }, async (operation, data) => {
      sent.push(data.answer);
      return { id: question, replayed: false };
    });
    assert.deepEqual(sent, ok ? [value.replace('\r\n', '\n')] : []);
    assert.equal(calls[0].flags, MessageFlags.Ephemeral);
    assert.match(calls.at(-1).content, ok ? /Reply saved/ : /400/);
  }
});

test('only the signed reply travels to Crew Center and an exact retry stays private', async () => {
  for (const replayed of [false, true]) {
    const { interaction, calls } = fixture();
    const sent = [];
    const bridge = createManagedBridge({ guild, origin, secret, fetchImpl: async (url, options) => {
      sent.push([new URL(url).pathname, JSON.parse(options.body)]);
      assert.equal(options.redirect, 'error');
      return { ok: true, json: async () => ({ id: question, replayed }) };
    } });
    await handleQuestion({ interaction }, bridge);
    assert.deepEqual(sent, [['/api/oc/v1/service/training/question', {
      guildId: guild, discordUserId: pilot, questionId: question, answer: 'Extended downwind.', thread, message,
    }]]);
    assert.equal(calls[0].flags, MessageFlags.Ephemeral);
    assert.match(calls[1].content, replayed ? /already saved/ : /Reply saved/);
    assert.deepEqual(calls[1].allowedMentions.parse, []);
    assert.doesNotMatch(calls[1].content, /downwind/);
  }
});

test('wrong parent, channel, message, author, membership, disabled pairing and empty replies cannot write', async () => {
  for (const change of [
    i => { i.channel.parentId = thread; }, i => { i.channel.type = ChannelType.PublicThread; },
    i => { i.message.id = thread; }, i => { i.message.author.id = pilot; }, i => { i.message.components = []; },
    i => { i.channel.members.fetch = async () => null; }, i => { i.fields.getTextInputValue = () => ' '; },
    i => { i.isFromMessage = () => false; }, i => { i.channel.archived = true; },
    () => { process.env.OC_NOTICE_TRAINING_QUESTIONS_ENABLED = 'false'; },
  ]) {
    const { interaction, calls } = fixture();
    change(interaction);
    let sent = false;
    await handleQuestion({ interaction }, async () => { sent = true; });
    assert.equal(sent, false);
    assert.equal(calls[0].flags, MessageFlags.Ephemeral);
  }
  assert.equal(questionsEnabled(), false);
  process.env.OC_NOTICE_TRAINING_QUESTIONS_ENABLED = 'true';
  process.env.OC_NOTICE_ORIGIN = 'https://other.invalid';
  assert.equal(questionsEnabled(), false);
});

test('a refused late reply points to current questions without disclosing the instructor or retrying', async () => {
  // Crew Center rejects a retired question or one whose instructor lost the last teaching grant.
  const conflict = { type: 'about:blank', status: 409, code: 'TRAINING_COMMAND_CONFLICT', title: 'Private detail' };
  for (const [status, problem, refused] of [[409, conflict, true], [409, null, false],
    [409, { ...conflict, type: 'other' }, false], [409, { ...conflict, code: 'OTHER' }, false],
    [409, { ...conflict, status: 403 }, false], [503, conflict, false]]) {
    const { interaction, calls } = fixture();
    const requests = [];
    const bridge = createManagedBridge({ guild, origin, secret, fetchImpl: async (url, options) => {
      requests.push([url.pathname, JSON.parse(options.body).questionId]);
      return { ok: false, status, json: async () => problem };
    } });
    await handleQuestion({ interaction }, bridge);
    assert.deepEqual(requests, [['/api/oc/v1/service/training/question', question]]);
    assert.equal(calls[0].flags, MessageFlags.Ephemeral);
    assert.deepEqual(calls[1].allowedMentions.parse, []);
    assert.match(calls[1].content, refused ? /did not accept.*My flight questions/ : /couldn’t confirm/);
    assert.doesNotMatch(calls[1].content, /Private detail|downwind|instructor|TRAINING_COMMAND|Reply saved/i);
  }
});

test('ambiguous response cannot cause a false success, automatic resend or disclosure', async () => {
  for (const response of [{ id: 'b'.repeat(32), replayed: false }, { id: question }, null]) {
    const { interaction, calls } = fixture();
    let attempts = 0;
    await handleQuestion({ interaction }, async () => {
      attempts++;
      if (!response) throw new Error('private answer');
      return response;
    });
    assert.equal(attempts, 1);
    assert.match(calls.at(-1).content, /couldn’t confirm/);
    assert.doesNotMatch(calls.at(-1).content, /private answer/);
  }
});
