const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, Collection } = require('discord.js');
const { createNoticeBridge, leaseNotices, createDiscordNotices, dispatchNotice, dispatchBatch } = require('../utils/operationsNotices');

const capability = 'training-appointment-dm-v1';
const guild = '991000000000000001';
const author = '991000000000000002';
const recipient = '991000000000000003';
const thread = '991000000000000004';
const sent = '991000000000000005';
const marker = 'OC-' + 'a'.repeat(24);
const job = { id: '86', lease: '00000000-0000-4000-8000-000000000086', kind: 'training-appointment',
  audience: 'individual', target: { method: 'dm' }, pilot: '91001', marker, reconcile: false, discordThread: null,
  discordTarget: null, forumThread: null };
const message = process.env.OC_P93_SYNTHETIC_EMBED ? JSON.parse(process.env.OC_P93_SYNTHETIC_EMBED) :
  { content: '', mentions: { users: [], roles: [] }, embed: { title: 'Training · Session in one hour',
    description: '<t:1981857600:F> · Open Training Center → Calendar for details.', footer: { text: marker },
    fields: [{ name: 'Session instructions', value: 'Synthetic room' }] } };

function service(settings = {}) {
  const requests = [];
  let lease = [];
  const bridge = createNoticeBridge({ origin: 'https://crew.fixture.invalid', secret: 'a'.repeat(64), guild,
    environment: 'internal', ...settings, fetchImpl: async (url, options) => {
      requests.push({ path: url.pathname, data: JSON.parse(options.body).data });
      const headers = { 'X-OC-Training-Exam-Limits': 'training-exam-limit-dm-v1', 'X-OC-Training-Appointments': capability, 'X-OC-Ferry-Pins': 'ferry-message-pin-v1',
        'X-OC-Notice-Recovery': 'notice-recovery-v1' };
      return { ok: true, headers: { get: key => headers[key] }, json: async () => ({ deliveries: lease }) };
    } });
  return { requests, bridge, next: jobs => { lease = jobs; } };
}

test('a group drains full successful leases without overriding the provider or overlapping batches', async () => {
  const contact = { recipient, channel: { id: thread } };
  const group = Array.from({ length: 21 }, (_, index) => ({ ...job, id: String(index + 1) }));
  const sends = [];
  const settled = [];
  let outcome = 'delivered';
  let synchronized = true;
  const bridge = async (action, data) => {
    if (action === 'begin') {
      if (sends.length !== settled.length) synchronized = false;
      return { state: 'sending' };
    }
    if (outcome === 'timeout') throw Error('lost response');
    settled.push(data.id);
    return { state: outcome };
  };
  const discord = { resolve: async () => contact, send: async entry => {
    sends.push(entry.id);
    return { thread, message: sent };
  } };
  const drain = items => dispatchBatch(bridge, discord, items);
  const delays = [];
  for (let index = 0; index < group.length; index += 5) delays.push(await drain(group.slice(index, index + 5)));
  assert.deepEqual(delays, [5000, 5000, 5000, 5000, 30000]);
  assert.ok(delays.slice(0, -1).reduce((sum, delay) => sum + delay, 0) < 90000);
  assert.ok(Math.ceil(60000 / delays[0]) * (1 + 5 * 2) < 180);
  assert.deepEqual(settled, group.map(item => item.id));
  assert.deepEqual(sends, settled);
  assert.equal(synchronized, true);
  const full = group.slice(0, 5);
  assert.equal(await drain(full.map(item => ({ ...item, kind: undefined }))), 30000);
  for (outcome of ['retry', 'ambiguous', 'suppressed', 'failed', 'timeout']) {
    assert.equal(await drain(full), 30000);
  }
});

test('legacy workers and unadvertised services cannot negotiate appointment DMs', async () => {
  const old = service();
  await leaseNotices(old.bridge);
  await leaseNotices(old.bridge);
  assert.equal(old.bridge.appointmentsAvailable(), false);
  assert.ok(old.requests.every(request => !request.data.capabilities.includes(capability)));
  old.next([job]);
  await assert.rejects(leaseNotices(old.bridge), /Invalid notice lease/);
  const current = service({ trainingAppointments: 'true', ferryPins: 'true' });
  await assert.rejects(current.bridge('lease', { capabilities: [capability] }), /not advertised/);
  await leaseNotices(current.bridge);
  current.next([job]);
  assert.deepEqual(await leaseNotices(current.bridge), { deliveries: [job] });
  assert.ok(current.requests.at(-1).path.endsWith('/pin-lease'));
  assert.ok(current.requests.at(-1).data.capabilities.includes(capability));
  current.next([{ ...job, audience: 'public' }]);
  await assert.rejects(leaseNotices(current.bridge), /Invalid notice lease/);
  assert.equal(current.bridge.appointmentsAvailable(), false);
});

function scenario() {
  const state = { linked: recipient, posts: [], reads: 0, settles: [], begins: [], opens: 0 };
  const dm = { type: ChannelType.DM, id: thread, recipientId: recipient, messages: {
    fetch: async () => { state.reads++; return new Collection(state.posts.map(entry => [entry.id, entry])); },
  } };
  const db = { query: async (_, [pilot]) => {
    assert.equal(pilot, job.pilot);
    return [[{ id: state.linked }]];
  } };
  const client = { user: { id: author }, users: { createDM: async id => {
    assert.equal(id, recipient);
    state.opens++;
    return dm;
  } } };
  const server = { id: guild, members: { fetch: async ({ user, force }) => {
    assert.equal(force, true);
    return { id: user };
  } } };
  const rest = { post: async (path, { body }) => {
    assert.equal(path, '/channels/' + thread + '/messages');
    if (state.closed) throw { status: 403, code: 50007 };
    const reply = { ...body, id: sent, author: { id: author }, channel_id: thread };
    state.posts.push(reply);
    if (state.lost) throw Error('lost response');
    return reply;
  } };
  const discord = createDiscordNotices(client, db, server, { rest });
  const permit = { state: 'sending', tag: null, expiresUtc: Math.floor(Date.now() / 1000) + 30,
    message: structuredClone(message) };
  const bridge = async (action, command) => {
    if (action === 'begin') {
      state.begins.push(command);
      state.change?.();
      return permit;
    }
    assert.equal(action, 'settle');
    state.settles.push(command.receipt);
    if (state.settles.length === 1) throw Error('lost receipt');
    return command.receipt;
  };
  const deliver = (change = {}) => dispatchNotice(bridge, discord, { ...job, ...change });
  return { state, dm, permit, deliver };
}

const examKind = 'training-exam-limit';
const examCapability = 'training-exam-limit-dm-v1';
const prompts = process.env.OC_P93_EXAM_PROMPTS ? JSON.parse(process.env.OC_P93_EXAM_PROMPTS) : [
  'Ask your instructor to review your next steps.',
  'A trainee needs your review before another attempt.',
].map(next => ({ content: '', mentions: { users: [], roles: [] }, embed: {
  title: 'Training · Exam attempt limit reached', color: 0x005e9b, footer: { text: marker },
  description: next + '\nOpen Training Center → Assessments.',
} }));
function exam(message) {
  const result = scenario();
  result.permit.message = structuredClone(message);
  return { ...result, deliver: changes => result.deliver({ kind: examKind, ...changes }) };
}

test('exam prompts require their own gate and capability even for a calendar-enabled worker', async () => {
  const old = service({ trainingAppointments: 'true' });
  await leaseNotices(old.bridge);
  assert.equal(old.bridge.examLimitsAvailable(), false);
  old.next([{ ...job, kind: examKind }]);
  await assert.rejects(leaseNotices(old.bridge), /Invalid notice lease/);
  const current = service({ trainingExamLimits: 'true' });
  await assert.rejects(current.bridge('lease', { capabilities: [examCapability] }), /not advertised/);
  await leaseNotices(current.bridge);
  current.next([{ ...job, kind: examKind }]);
  assert.equal((await leaseNotices(current.bridge)).deliveries.length, 1);
  assert.ok(current.requests.at(-1).data.capabilities.includes(examCapability));
  assert.ok(!current.requests.at(-1).data.capabilities.includes(capability));
  current.next([{ ...job, kind: examKind, audience: 'training' }]);
  await assert.rejects(leaseNotices(current.bridge), /Invalid notice lease/);
});

test('only the two fixed exam prompts go to exact linked rooms with no pings', async () => {
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    const { state, deliver } = exam(prompt);
    assert.deepEqual(await deliver(), { status: 'delivered', message: sent, thread });
    assert.equal(state.posts.length, 1);
    assert.deepEqual(state.begins, [{ id: job.id, lease: job.lease, recipient, thread }]);
    assert.deepEqual(state.posts[0].allowed_mentions, { parse: [], users: [], roles: [], replied_user: false });
    assert.deepEqual(state.posts[0].embeds, [prompt.embed]);
    assert.equal(state.posts[0].enforce_nonce, true);
    assert.deepEqual(state.settles[0], state.settles[1]);
  }
});

test('exam prompt rejects score or recipient leaks, wrong links, elapsed permission and fallback', async () => {
  for (const change of [{ audience: 'public' }, { audience: 'training' }, { target: { method: 'post', id: thread } },
    { target: { method: 'training' } }, { checkOnly: true }, { forumThread: thread }, { target: { method: 'dm', tag: thread } }]) {
    const sample = exam(prompts[0]);
    await sample.deliver(change);
    assert.equal(sample.state.opens, 0);
  }
  for (const mutate of [
    ({ permit }) => { permit.message.embed.fields = [{ name: 'private', value: 'feedback' }]; },
    ({ permit }) => { permit.message.embed.description += ' 50%'; },
    ({ permit }) => { permit.message.embed.title = 'Training · Rewrite'; },
    ({ permit }) => { permit.message.mentions.users = [recipient]; permit.message.content = '<@' + recipient + '>'; },
    ({ permit }) => { permit.expiresUtc = 10; },
    ({ state }) => { state.closed = true; },
    ({ state }) => { state.change = () => { state.linked = author; }; },
  ]) {
    const sample = exam(prompts[0]);
    mutate(sample);
    await sample.deliver();
    assert.equal(sample.state.posts.length, 0);
  }
});

test('uncertain exam sends check only the original marker and room without a second post', async () => {
  const { state, deliver } = exam(prompts[1]);
  state.lost = true;
  assert.equal((await deliver()).status, 'ambiguous');
  const check = { reconcile: true, discordThread: thread, discordTarget: recipient };
  assert.equal((await deliver({ ...check, discordThread: author })).status, 'ambiguous');
  assert.equal(state.reads, 0);
  assert.deepEqual(await deliver(check), { status: 'delivered', message: sent, thread });
  state.posts[0].embeds[0].description = 'Unrecognized';
  assert.equal((await deliver(check)).status, 'ambiguous');
  assert.equal(state.posts.length, 1);
  assert.equal(state.begins.length, 1);
});

test('uses the exact linked DM and one idempotent receipt, with no pings', async () => {
  const { state, deliver } = scenario();
  assert.deepEqual(await deliver(), { status: 'delivered', message: sent, thread });
  assert.deepEqual(state.begins, [{ id: job.id, lease: job.lease, recipient, thread }]);
  assert.equal(state.posts.length, 1);
  assert.deepEqual(state.posts[0].allowed_mentions, { parse: [], users: [], roles: [], replied_user: false });
  assert.equal(state.posts[0].enforce_nonce, true);
  assert.equal(state.posts[0].content, '');
  assert.deepEqual(state.posts[0].embeds, [message.embed]);
  assert.equal(state.settles.length, 2);
  assert.deepEqual(state.settles[0], state.settles[1]);
});

test('no public, thread, role, account change, expired or closed-DM fallback', async () => {
  for (const invalid of [{ audience: 'public' }, { target: { method: 'training' } }, { target: { method: 'dm', id: thread } },
    { forumThread: thread }, { replacement: true }, { reconcile: true }, { pilot: '' }, { edit: {} }]) {
    const { state, deliver } = scenario();
    await deliver(invalid);
    assert.equal(state.opens, 0);
    assert.equal(state.posts.length, 0);
  }
  for (const alter of [
    ({ state }) => { state.change = () => { state.linked = author; }; },
    ({ state, dm }) => { state.change = () => { dm.recipientId = author; }; },
    ({ state }) => { state.closed = true; },
    ({ permit }) => { permit.expiresUtc = 1; },
    ({ permit }) => { delete permit.expiresUtc; },
    ({ permit }) => { permit.message.mentions.users = [recipient]; permit.message.content = '<@' + recipient + '>'; },
    ({ permit }) => { permit.message.embed.fields[0].value = '@everyone'; },
    ({ permit }) => { permit.message.embed.footer.text = 'x · ' + marker; },
    ({ permit }) => { permit.message.embed.url = 'https://fixture.invalid'; },
  ]) {
    const fixture = scenario();
    alter(fixture);
    assert.equal((await fixture.deliver()).status, 'failed');
    assert.equal(fixture.state.posts.length, 0);
  }
});

test('ambiguous outcomes inspect only the original private room and never post again', async () => {
  const { state, deliver } = scenario();
  state.lost = true;
  assert.deepEqual(await deliver(), { status: 'ambiguous', failure: 'uncertain_send' });
  const inspection = { reconcile: true, discordThread: thread, discordTarget: recipient };
  assert.equal((await deliver({ ...inspection, discordThread: sent })).status, 'ambiguous');
  assert.equal((await deliver({ ...inspection, discordTarget: author })).status, 'ambiguous');
  assert.equal(state.reads, 0);
  assert.deepEqual(await deliver(inspection), { status: 'delivered', message: sent, thread });
  state.posts[0].author.id = recipient;
  assert.equal((await deliver(inspection)).status, 'ambiguous');
  assert.equal(state.posts.length, 1);
  assert.equal(state.begins.length, 1);
});
