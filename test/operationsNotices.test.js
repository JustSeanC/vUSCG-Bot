const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { Collection, ChannelType, Embed } = require('discord.js');
const { createNoticeBridge, leaseNotices, dispatchNotice, createDiscordNotices, classify } = require('../utils/operationsNotices');

const guildId = '991000000000000001';
const forumId = '991000000000000002';
const threadId = '991000000000000003';
const messageId = '991000000000000004';
const botId = '991000000000000005';
const marker = 'OC-000000000000000000000001';
const identity = { id: '1', lease: '00000000-0000-4000-8000-000000000001' };
const job = { ...identity, marker, audience: 'public', target: { method: 'forum', id: forumId } };
const permit = { state: 'sending', tag: null, message: { embed: { title: 'Atlantic City exercise', footer: { text: marker } },
  content: '', mentions: { roles: [], users: [] } } };

test('signs exact request, isolates environments and refuses redirects', async () => {
  const secret = 'a'.repeat(64);
  const bridge = createNoticeBridge({ origin: 'https://crew.fixture.invalid', secret, environment: 'internal', guild: guildId,
    fetchImpl: async (url, opts) => {
      assert.equal(opts.redirect, 'error');
      assert.equal(url.pathname, '/api/oc/v1/service/notifications/lease');
      assert.deepEqual(JSON.parse(opts.body), { environment: 'internal', guild: guildId, data: {} });
      const signed = createHmac('sha256', secret).update(['POST', url.pathname, opts.headers['X-VUSCG-Timestamp'],
        opts.headers['X-VUSCG-Nonce'], opts.body].join('\n')).digest('hex');
      assert.equal(signed, opts.headers['X-VUSCG-Signature']);
      return { ok: true, json: async () => ({ deliveries: [] }) };
    } });
  assert.deepEqual(await bridge('lease', {}), { deliveries: [] });
  assert.equal(createNoticeBridge({ origin: 'http://crew.fixture.invalid', secret, environment: 'internal', guild: guildId }), null);
});

test('lost acknowledgment retries the exact receipt without duplicating forum creation', async () => {
  const receipts = [];
  let calls = 0;
  const bridge = async (operation, data) => {
    if (operation === 'begin') return permit;
    receipts.push(data);
    if (receipts.length === 1) throw new Error('Receipt connection closed');
    return { state: 'delivered' };
  };
  const result = await dispatchNotice(bridge, { resolve: async () => ({}), send: async () => {
    calls++; return { thread: threadId, message: messageId };
  } }, job);
  assert.equal(calls, 1);
  assert.deepEqual(receipts[0], receipts[1]);
  assert.equal(result.state, 'delivered');
});

test('uncertain send requires marker reconciliation and never blindly reopens forum', async () => {
  const history = [];
  const bridge = async (operation, data) => {
    history.push({ operation, data });
    return operation === 'begin' ? permit : { state: data.receipt.status };
  };
  await dispatchNotice(bridge, { resolve: async () => ({}), send: async () => { throw new Error('connection lost'); } }, job);
  assert.equal(history.at(-1).data.receipt.status, 'ambiguous');
  await dispatchNotice(bridge, { find: async () => ({ thread: threadId, message: messageId }) }, { ...job, reconcile: true });
  assert.equal(history.filter(entry => entry.operation === 'begin').length, 1);
  assert.equal(history.at(-1).data.receipt.status, 'delivered');
  await dispatchNotice(bridge, { find: async () => null }, { ...job, reconcile: true });
  assert.equal(history.at(-1).data.receipt.failure, 'marker_not_found');
});

test('Discord rate limits, inaccessible destinations and closed DMs have distinct receipts', async () => {
  assert.deepEqual(classify({ status: 429, retryAfter: 6510 }, true), { status: 'retry', failure: 'rate_limit', retryAfter: 7 });
  assert.deepEqual(classify({ status: 403, code: 50007 }, true), { status: 'failed', failure: 'private_delivery_closed' });
  assert.deepEqual(classify({ status: 404 }, false), { status: 'failed', failure: 'destination_missing' });
  const result = await dispatchNotice(async (operation, input) => {
    assert.equal(operation, 'settle'); return input.receipt;
  }, { resolve: async () => { throw { status: 403 }; } }, { ...job, audience: 'individual', target: { method: 'dm' } });
  assert.equal(result.failure, 'permission_changed');
});

test('forum creation and existing post send use bounded permissions and reject unintended mentions', async () => {
  const allowed = { has: () => true };
  const forbidden = { has: () => false };
  const forum = { id: forumId, guildId, type: ChannelType.GuildForum, name: 'Mission briefings', availableTags: [],
    isThread: () => false, permissionsFor: role => role.everyone ? forbidden : allowed };
  const thread = { id: threadId, guildId, type: ChannelType.PublicThread, parentId: forumId, name: 'Briefing', parent: forum, archived: false, locked: false,
    isThread: () => true, permissionsFor: forum.permissionsFor };
  const locations = new Collection([[forumId, forum], [threadId, thread]]);
  const guild = { id: guildId, members: { me: {}, fetchMe: async () => ({ id: botId }) },
    roles: { everyone: { everyone: true }, fetch: async () => {} },
    channels: { fetch: async id => locations.get(id) } };
  const calls = [];
  const rest = { post: async (url, input) => {
    calls.push({ url, body: input.body });
    return url.endsWith('/threads') ? { id: threadId, message: { id: messageId } } : { id: messageId, channel_id: threadId };
  } };
  const transport = createDiscordNotices({ user: { id: botId } }, {}, guild, { rest });
  const opened = await transport.resolve(job);
  assert.deepEqual(await transport.send(job, opened, permit), { thread: threadId, message: messageId });
  const followup = { ...job, forumThread: threadId };
  await transport.send(followup, await transport.resolve(followup), permit);
  assert.equal(calls[0].url, `/channels/${forumId}/threads`);
  assert.equal(calls[1].url, `/channels/${threadId}/messages`);
  assert.deepEqual(calls[0].body.message.allowed_mentions.parse, []);
  assert.equal(calls[1].body.enforce_nonce, true);
  await assert.rejects(() => transport.send(job, opened, { ...permit, message: { ...permit.message, content: '@everyone' } }), /invalid_message/);
  await assert.rejects(() => transport.resolve({ ...job, target: { method: 'forum', id: '999000000000000001' } }), /destination_missing/);
});

const trainingRoleId = '1186042519029555330';
const studentId = '991000000000000021';
const instructorId = '991000000000000022';

// The service uses the same individual DM contract for ordinary and assigned-only ferries.
function assignmentFixture() {
  const assignment = { ...identity, marker, audience: 'individual', target: { method: 'dm' }, pilot: '934' };
  const state = { linked: studentId, sends: [], receipts: [], messages: [], opens: [] };
  const dm = { type: ChannelType.DM, id: threadId, recipientId: studentId,
    messages: { fetch: async () => new Collection(state.messages.map(m => [m.id, m])) } };
  const db = { query: async (_, [pilot]) => {
    assert.equal(pilot, assignment.pilot);
    return [state.linked ? [{ id: state.linked }] : []];
  } };
  const client = { user: { id: botId }, users: { createDM: async recipient => {
    state.opens.push(recipient);
    return dm;
  } } };
  const guild = { id: guildId, members: { fetch: async ({ user, force }) => {
    assert.equal(force, true);
    return { id: user };
  } } };
  const rest = { post: async (url, { body }) => {
    state.sends.push({ url, body });
    if (state.denied) throw { status: 403, code: 50007 };
    const sent = { ...body, id: messageId, channel_id: dm.id, author: { id: botId }, ...state.changed };
    state.messages.push(sent);
    if (state.lost) throw Error('lost');
    return sent;
  } };
  const transport = createDiscordNotices(client, db, guild, { rest });
  const deliver = (changes = {}) => dispatchNotice(async (operation, command) => {
    if (operation === 'begin') {
      assert.deepEqual(command, { ...identity, recipient: studentId });
      state.onBegin?.();
      return permit;
    }
    assert.equal(operation, 'settle');
    state.receipts.push(command.receipt);
    if (state.receipts.length === 1) throw Error('lost acknowledgement');
    return command.receipt;
  }, transport, { ...assignment, ...changes });
  return { deliver, state, dm };
}

test('private assignment verifies the linked pilot and exact DM after begin with no public fallback', async () => {
  const success = assignmentFixture();
  assert.deepEqual(await success.deliver(), { status: 'delivered', message: messageId, thread: threadId });
  assert.equal(success.state.sends.length, 1);
  assert.equal(success.state.sends[0].url, '/channels/' + threadId + '/messages');
  assert.deepEqual(success.state.sends[0].body.allowed_mentions, { parse: [], roles: [], users: [], replied_user: false });
  assert.deepEqual(success.state.receipts[0], success.state.receipts[1]);
  for (const change of [
    ({ state }) => { state.linked = null; },
    ({ state }) => { state.linked = instructorId; },
    ({ dm }) => { dm.recipientId = instructorId; },
    ({ dm }) => { dm.type = ChannelType.GuildText; },
  ]) {
    const fixture = assignmentFixture();
    fixture.state.onBegin = () => change(fixture);
    assert.deepEqual(await fixture.deliver(), { status: 'failed', failure: 'recipient_unlinked' });
    assert.deepEqual(fixture.state.sends, []);
  }
  const closed = assignmentFixture();
  closed.state.denied = true;
  assert.deepEqual(await closed.deliver(), { status: 'failed', failure: 'private_delivery_closed' });
  assert.equal(closed.state.sends.length, 1);
});

test('a lost assignment DM reply reconciles only the original recipient, channel and bot marker', async () => {
  const { deliver, state } = assignmentFixture();
  state.lost = true;
  const check = { reconcile: true, discordTarget: studentId };
  assert.deepEqual(await deliver(), { status: 'ambiguous', failure: 'uncertain_send' });
  assert.deepEqual(await deliver(check), { status: 'delivered', message: messageId, thread: threadId });
  const sent = state.messages[0];
  for (const change of [{ webhook_id: botId }, { channel_id: forumId }, { author: { id: instructorId } },
    { embeds: [{ footer: { text: 'not-a-marker-' + marker } }] }]) {
    state.messages = [{ ...sent, ...change }];
    assert.equal((await deliver(check)).status, 'ambiguous');
  }
  state.messages = [sent, { ...sent, id: instructorId }];
  assert.equal((await deliver(check)).status, 'ambiguous');
  state.linked = instructorId;
  assert.equal((await deliver(check)).status, 'ambiguous');
  assert.ok(state.opens.every(id => id === studentId));
  assert.equal(state.sends.length, 1);
});

test('an assignment with a public route or forum thread never opens a DM or posts publicly', async () => {
  for (const change of [
    { forumThread: threadId }, { target: { method: 'dm', id: forumId } },
    { target: { method: 'post', id: forumId } }, { audience: 'public', target: { method: 'dm', id: forumId } },
  ]) {
    const { deliver, state } = assignmentFixture();
    assert.deepEqual(await deliver(change), { status: 'failed', failure: 'invalid_message' });
    assert.deepEqual(state.opens, []);
    assert.deepEqual(state.sends, []);
  }
});

test('an unexpected private assignment receipt cannot confirm delivery or trigger another DM', async () => {
  for (const changed of [{ webhook_id: botId }, { author: { id: instructorId } }, { embeds: [] }]) {
    const { deliver, state } = assignmentFixture();
    state.changed = changed;
    assert.deepEqual(await deliver(), { status: 'ambiguous', failure: 'uncertain_send' });
    assert.equal(state.sends.length, 1);
  }
});

const trainingJob = { ...identity, marker, audience: 'training', kind: 'training-requested', pilot: '934',
  target: { method: 'training' } };
const trainingPermit = { state: 'sending', tag: null, message: { embed: { title: 'Training request', footer: { text: marker } },
  content: '<@&' + trainingRoleId + '>', mentions: { roles: [trainingRoleId], users: [] } } };

function trainingNoticeFixture({ questions, linked = true, archived = false, locked = false, roleAccess = true, sent = {} } = {}) {
  const permissions = { has: () => true };
  const parent = { id: forumId, guildId, type: ChannelType.GuildText,
    threads: { fetchActive: async () => ({ threads: new Collection([[threadId, thread]]) }),
      fetchArchived: async () => ({ threads: new Collection(), hasMore: false }) } };
  const role = { id: trainingRoleId, mentionable: true };
  const state = { linked, botId, recipientId: studentId, observers: [], authorizations: [], messages: [{ id: messageId, channelId: threadId,
    author: { id: botId }, embeds: [{ footer: { text: marker } }] }] };
  const eligible = { id: instructorId, roles: { cache: new Collection([[trainingRoleId, role]]) } };
  const thread = { id: threadId, guildId, type: ChannelType.PrivateThread, parentId: forumId,
    name: 'Training Case for C934', archived, locked,
    isThread: () => true, permissionsFor: subject => subject === role && !roleAccess ? null : permissions,
    members: { fetch: async options => {
      if (options.member) {
        assert.equal(options.member, studentId);
        assert.equal(options.force, true);
        return { id: studentId };
      }
      if (questions) {
        const audience = new Collection([[studentId, { id: studentId }], [botId, { id: botId }]]);
        for (const id of state.observers) audience.set(id, { id });
        if (state.unrelated) audience.set(instructorId, { id: instructorId });
        return audience;
      }
      return new Collection([[instructorId, { id: instructorId, guildMember: eligible }]]);
    } },
    messages: { fetch: async () => new Collection(state.messages.map(message => [message.id, message])) } };
  const calls = [];
  const guild = { id: guildId, members: { me: {}, fetch: async ({ user, force }) => {
    assert.equal(force, true);
    if (user === instructorId) state.onObserverRead?.();
    if (questions && user !== studentId) return { id: user, guild: { id: guildId }, user: { id: user, bot: false },
      roles: { cache: state.unrelated ? new Collection() : eligible.roles.cache } };
    return user === instructorId ? eligible : { id: state.recipientId, user: { bot: false } };
  }, fetchMe: async ({ force }) => {
    assert.equal(force, true);
    return { id: state.botId };
  } }, roles: { fetch: async id => id === trainingRoleId ? role : null }, channels: {
    fetch: async id => id === forumId ? parent : id === threadId ? thread : null,
  } };
  const db = { query: async (_sql, args) => {
    assert.deepEqual(args, ['934']);
    return [state.linked ? [{ id: studentId }] : []];
  } };
  const rest = { post: async (url, data) => {
    calls.push({ url, body: data.body });
    return { id: messageId, channel_id: threadId, author: { id: botId }, content: data.body.content,
      components: data.body.components, embeds: data.body.embeds, ...sent };
  } };
  const trainingBridge = async (operation, body) => {
    state.authorizations.push([operation, body]);
    return state.authorize ? state.authorize() : { allowed: true };
  };
  const transport = createDiscordNotices({ user: { id: botId }, users: { createDM: () => assert.fail('Private training must not fall back to DM') } },
    db, guild, { rest, trainingParent: forumId, trainingQuestions: questions, trainingBridge, origin: 'https://crew.fixture.invalid' });
  return { transport, calls, thread, state };
}

test('one approved Instructor Pilot mention stays in the verified private thread and exact acknowledgment replays', async () => {
  const { transport, calls } = trainingNoticeFixture();
  const receipts = [];
  await dispatchNotice(async (operation, payload) => {
    if (operation === 'begin') {
      assert.deepEqual(payload, { ...identity, recipient: studentId, thread: threadId });
      return trainingPermit;
    }
    receipts.push(payload);
    if (receipts.length === 1) throw new Error('Acknowledgment lost');
    return { state: 'delivered' };
  }, transport, trainingJob);
  assert.deepEqual(receipts[0], receipts[1]);
  assert.deepEqual(receipts[0].receipt, { status: 'delivered', thread: threadId, message: messageId });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/channels/' + threadId + '/messages');
  assert.deepEqual(calls[0].body.allowed_mentions, { parse: [], users: [], roles: [trainingRoleId], replied_user: false });
  const destination = await transport.resolve(trainingJob);
  await assert.rejects(() => transport.send(trainingJob, destination, { ...trainingPermit, message: {
    ...trainingPermit.message, content: '<@&' + instructorId + '>', mentions: { roles: [instructorId], users: [] },
  } }), /invalid_message/);
  await assert.rejects(() => transport.send({ ...trainingJob, kind: 'training-feedback' }, destination, trainingPermit), /invalid_message/);
  assert.equal(calls.length, 1);
});

test('missing link, locked or archived thread and revoked instructor access cannot fall back to another destination', async () => {
  for (const [options, expected] of [
    [{ linked: false }, 'recipient_unlinked'], [{ archived: true }, 'thread_missing'],
    [{ locked: true }, 'thread_missing'], [{ roleAccess: false }, 'permission_changed'],
  ]) {
    const { transport, calls } = trainingNoticeFixture(options);
    await dispatchNotice(async (operation, payload) => {
      assert.equal(operation, 'settle');
      assert.equal(payload.receipt.failure, expected);
    }, transport, trainingJob);
    assert.equal(calls.length, 0);
  }
});

test('training reconciliation finds the marker in its pinned thread after it closes or loses role mention rights', async () => {
  const { transport, calls } = trainingNoticeFixture({ archived: true, locked: true, roleAccess: false });
  const original = { ...trainingJob, reconcile: true, discordTarget: studentId, discordThread: threadId };
  await dispatchNotice(async (operation, payload) => {
    assert.equal(operation, 'settle');
    assert.equal(payload.receipt.status, 'delivered');
    assert.equal(payload.receipt.message, messageId);
  }, transport, original);
  await dispatchNotice(async (operation, payload) => {
    assert.equal(operation, 'settle');
    assert.deepEqual(payload.receipt, { status: 'ambiguous', failure: 'marker_not_found' });
  }, transport, { ...original, discordThread: forumId });
  assert.deepEqual(calls, []);
});


test('progression notices pin the original private destination and never mention a role', async () => {
  for (const kind of ['training-assigned', 'training-next', 'training-repeat']) {
    const { transport, calls } = trainingNoticeFixture({ roleAccess: false });
    const job = { ...trainingJob, kind };
    const permit = { ...trainingPermit, message: { embed: { title: 'Training Center', footer: { text: marker } },
      content: '', mentions: { roles: [], users: [] } } };
    const receipts = [];
    await dispatchNotice(async (operation, payload) => {
      if (operation === 'begin') {
        assert.deepEqual(payload, { ...identity, recipient: studentId, thread: threadId });
        return permit;
      }
      receipts.push(payload.receipt);
      if (receipts.length === 1) throw new Error('Acknowledgment lost');
      return { state: 'delivered' };
    }, transport, job);
    assert.deepEqual(receipts[0], receipts[1]);
    assert.deepEqual(receipts[0], { status: 'delivered', thread: threadId, message: messageId });
    assert.deepEqual(calls[0].body.allowed_mentions, { parse: [], users: [], roles: [], replied_user: false });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.components[0].components[0].url,
      'https://crew.fixture.invalid/operations-center/training-center/manage?personal=1&briefing=1');
    const destination = await transport.resolve(job);
    await assert.rejects(() => transport.send(job, destination, trainingPermit), /invalid_message/);
    await dispatchNotice(async (operation, payload) => {
      assert.equal(operation, 'settle');
      assert.deepEqual(payload.receipt, { status: 'ambiguous', failure: 'marker_not_found' });
    }, transport, { ...job, reconcile: true, discordTarget: studentId, discordThread: forumId });
    await dispatchNotice(() => assert.fail('A training progression notice must have a private destination'), transport,
      { ...job, audience: 'public' });
    assert.equal(calls.length, 1);
  }
});

test('progression notice fails safely if private thread closes between lease and send', async () => {
  const { transport, calls, thread } = trainingNoticeFixture();
  const job = { ...trainingJob, kind: 'training-next' };
  await dispatchNotice(async (operation, payload) => {
    if (operation === 'begin') {
      thread.locked = true;
      return { ...trainingPermit, message: { ...trainingPermit.message, content: '', mentions: { roles: [], users: [] } } };
    }
    assert.deepEqual(payload.receipt, { status: 'failed', failure: 'thread_missing' });
    return { state: 'failed' };
  }, transport, job);
  assert.deepEqual(calls, []);
});

const progressionJob = { ...trainingJob, kind: 'training-next' };
const progressionPermit = { ...trainingPermit, message: { embed: { title: 'Training Center', footer: { text: marker } },
  content: '', mentions: { roles: [], users: [] } } };

const questionJob = { ...trainingJob, kind: 'training-question' };
const questionId = 'ab'.repeat(16);
const questionPermit = { state: 'sending', tag: null, message: { questionId, content: '', mentions: { users: [], roles: [] },
  embed: { title: 'Question from your instructor', description: '**Lesson 2**\n\nWhat happened on final?', color: 0x005e9b, footer: { text: marker } } } };

test('a private review question requires a negotiated worker and signed training pairing', async () => {
  const capability = 'training-question-v2';
  for (const [setting, advertised, allowed] of [['true', capability, true], ['false', capability, false],
    ['true', null, false], ['true', 'training-question-v1', false]]) {
    const bridge = createNoticeBridge({ origin: 'https://crew.fixture.invalid', secret: 'a'.repeat(64),
      environment: 'internal', guild: guildId, trainingQuestions: setting, fetchImpl: async (url, options) => {
        const lease = url.pathname.endsWith('/lease');
        if (lease) assert.equal(JSON.parse(options.body).data.capabilities.includes(capability), allowed);
        return { ok: true, headers: { get: name => name === 'X-OC-Training-Questions' ? advertised : null },
          json: async () => lease ? { deliveries: [questionJob] } : {} };
      } });
    await bridge('catalog', { entries: [] });
    if (!allowed) await assert.rejects(() => leaseNotices(bridge), /Invalid notice lease/);
    else assert.deepEqual((await leaseNotices(bridge)).deliveries, [questionJob]);
  }
});

test('one reply button bound to the question and existing private training thread, no pings, exact recovery', async () => {
  const f = trainingNoticeFixture({ questions: 'true' });
  const receipts = [];
  await dispatchNotice(async (op, data) => {
    if (op === 'begin') {
      assert.deepEqual(data, { ...identity, recipient: studentId, thread: threadId });
      return questionPermit;
    }
    receipts.push(data.receipt);
  }, f.transport, questionJob);
  assert.deepEqual(receipts[0], { status: 'delivered', thread: threadId, message: messageId });
  assert.equal(f.calls.length, 1);
  const { body } = f.calls[0];
  assert.deepEqual(body.allowed_mentions, { parse: [], users: [], roles: [], replied_user: false });
  assert.equal(body.content, '');
  assert.equal(body.components[0].components[0].custom_id, 'tcq:reply:' + questionId);
  Object.assign(f.state.messages[0], body);
  const repair = { ...questionJob, reconcile: true, questionId, discordTarget: studentId, discordThread: threadId };
  assert.deepEqual(await f.transport.find(repair), { thread: threadId, message: messageId });
  await assert.rejects(() => f.transport.find({ ...repair, questionId: '00'.repeat(16) }), /message_changed/);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.state.authorizations, [['questionAudience', {
    guildId, questionId, discordUserId: studentId, observerIds: [],
  }]], 'A receipt read must not need new send authority');
});

test('a private question needs current approval for every observer even when the Discord IP role remains', async t => {
  const previous = process.env.INSTRUCTOR_PILOT_ROLE_ID;
  process.env.INSTRUCTOR_PILOT_ROLE_ID = trainingRoleId;
  t.after(() => {
    if (previous === undefined) delete process.env.INSTRUCTOR_PILOT_ROLE_ID;
    else process.env.INSTRUCTOR_PILOT_ROLE_ID = previous;
  });
  const other = '991000000000000023';
  for (const change of ['allowed', 'revoked', 'extra', 'offline', 'joined', 'left', 'swapped', 'role-lost', 'locked', 'unlinked', 'too-many']) {
    const { state, thread, calls, transport } = trainingNoticeFixture({ questions: 'true' });
    state.observers = change === 'too-many'
      ? Array.from({ length: 65 }, (_, i) => String(997000000000000000n + BigInt(i))) : [other, instructorId];
    state.authorize = () => {
      if (change === 'revoked') return { allowed: false };
      if (change === 'extra') return { allowed: true, other: true };
      if (change === 'offline') throw new Error('Offline fixture');
      if (change === 'joined') state.observers.push('991000000000000024');
      if (change === 'left') state.observers.pop();
      if (change === 'swapped') state.onObserverRead = () => { state.observers[0] = '991000000000000024'; };
      if (change === 'role-lost') state.unrelated = true;
      if (change === 'locked') thread.locked = true;
      if (change === 'unlinked') state.linked = false;
      return { allowed: true };
    };
    const receipts = [];
    await dispatchNotice(async (op, body) => {
      if (op === 'begin') return questionPermit;
      receipts.push(body.receipt);
    }, transport, questionJob);
    assert.deepEqual(state.authorizations, change === 'too-many' ? [] : [['questionAudience', {
      guildId, questionId, discordUserId: studentId, observerIds: [instructorId, other],
    }]], change);
    assert.equal(calls.length, Number(change === 'allowed'), change);
    assert.equal(receipts[0].status, change === 'allowed' ? 'delivered' : 'failed', change);
  }
});

test('never send questions to another thread audience, through a disabled worker or with altered content', async () => {
  for (const change of ['disabled', 'unrelated', 'tampered', 'public', 'missing', 'wrong-kind']) {
    const f = trainingNoticeFixture({ questions: change === 'disabled' ? 'false' : 'true' });
    const job = change === 'wrong-kind' ? progressionJob : questionJob;
    const permit = structuredClone(questionPermit);
    await dispatchNotice(async (op, data) => {
      if (op === 'begin') {
        if (change === 'unrelated') f.state.unrelated = true;
        if (change === 'tampered') permit.message.embed.url = 'https://example.invalid/';
        if (change === 'public') f.thread.type = ChannelType.PublicThread;
        if (change === 'missing') delete permit.message.questionId;
        return permit;
      }
      assert.notEqual(data.receipt.status, 'delivered');
    }, f.transport, job);
    assert.equal(f.calls.length, 0, change);
  }
});

test('training progression rejects ferry, staff and direct-message delivery before resolving a destination', async () => {
  const variants = [
    { audience: 'public', target: { method: 'forum', id: forumId } },
    { audience: 'staff', target: { method: 'post', id: forumId }, staff: { accessRoles: [trainingRoleId], pingRoles: [] } },
    { audience: 'individual', target: { method: 'dm' } },
    { target: { method: 'training', id: forumId } },
    { forumThread: forumId },
    { operation: 'edit' },
  ];
  for (const variant of variants) {
    const fixture = trainingNoticeFixture();
    const invalid = { ...progressionJob, ...variant };
    await dispatchNotice(() => assert.fail('Wrong audience or destination must never receive a permit'), fixture.transport, invalid);
    await assert.rejects(() => fixture.transport.resolve(invalid), /invalid_message/);
    await assert.rejects(() => fixture.transport.find(invalid), /invalid_message/);
    await assert.rejects(() => fixture.transport.send(invalid, {}, progressionPermit), /invalid_message/);
    assert.deepEqual(fixture.calls, []);
  }
});

test('training progression rechecks the linked member, private parent and current bot identity after begin', async () => {
  for (const [change, expected] of [
    [({ state }) => { state.linked = false; }, 'recipient_unlinked'],
    [({ state }) => { state.recipientId = instructorId; }, 'recipient_unlinked'],
    [({ thread }) => { thread.parentId = '991000000000000099'; }, 'thread_missing'],
    [({ thread }) => { thread.type = ChannelType.PublicThread; }, 'thread_missing'],
    [({ state }) => { state.botId = instructorId; }, 'permission_changed'],
  ]) {
    const fixture = trainingNoticeFixture();
    const outcome = await dispatchNotice(async (operation, command) => {
      if (operation === 'begin') {
        change(fixture);
        return progressionPermit;
      }
      assert.equal(operation, 'settle');
      return command.receipt;
    }, fixture.transport, progressionJob);
    assert.deepEqual(outcome, { status: 'failed', failure: expected });
    assert.deepEqual(fixture.calls, []);
  }
});

test('training reconciliation ignores an unrelated author, channel, webhook, or non-exact marker in its original thread', async () => {
  const recovery = { ...progressionJob, reconcile: true, discordTarget: studentId, discordThread: threadId };
  for (const changed of [
    { author: { id: instructorId } }, { channelId: forumId }, { webhookId: forumId },
    { embeds: [{ footer: { text: 'prefixed-' + marker } }] },
    { embeds: [{ footer: { text: marker } }, { footer: { text: 'Unrelated message' } }] },
  ]) {
    const fixture = trainingNoticeFixture();
    fixture.state.messages[0] = { ...fixture.state.messages[0], ...changed };
    const outcome = await dispatchNotice(async (operation, command) => {
      assert.equal(operation, 'settle');
      return command.receipt;
    }, fixture.transport, recovery);
    assert.deepEqual(outcome, { status: 'ambiguous', failure: 'marker_not_found' });
    assert.deepEqual(fixture.calls, []);
  }
});

test('unconfirmed training receipt stays ambiguous instead of permitting a second send', async () => {
  const fixture = trainingNoticeFixture({ sent: { author: { id: instructorId } } });
  const recorded = await dispatchNotice(async (operation, command) => operation === 'begin' ? progressionPermit : command.receipt,
    fixture.transport, progressionJob);
  assert.deepEqual(recorded, { status: 'ambiguous', failure: 'uncertain_send' });
  fixture.state.messages = [];
  const recovery = { ...progressionJob, reconcile: true, discordTarget: studentId, discordThread: threadId };
  const reconciled = await dispatchNotice(async (operation, command) => {
    assert.equal(operation, 'settle');
    return command.receipt;
  }, fixture.transport, recovery);
  assert.deepEqual(reconciled, { status: 'ambiguous', failure: 'marker_not_found' });
  assert.equal(fixture.calls.length, 1);
});

const editIdentity = { messageId, channelId: threadId, revision: 1, digest: 'a'.repeat(64) };
const ferryJob = { ...job, kind: 'ferry-status', operation: 'edit', forumThread: threadId, edit: editIdentity };
const ferryPermit = { state: 'sending', tag: null, edit: editIdentity, message: {
  content: '', mentions: { roles: [], users: [] }, embed: {
    title: 'Ferry C6031', description: 'Available for an eligible pilot to claim.', color: 2401167,
    fields: [{ name: 'Status', value: 'Available' }, { name: 'Departure', value: 'KACY' },
      { name: 'Final destination', value: 'KCHS' }], footer: { text: `${marker}\nFerry update 1` },
  },
} };

function editNoticeFixture(options = {}) {
  const delivery = options.job ?? ferryJob;
  const messageKey = delivery.edit.messageId;
  const channelKey = delivery.edit.channelId;
  const targetKey = delivery.target.id;
  const authorKey = options.botId ?? botId;
  const state = { writable: true, readable: true, missing: false, fetches: 0, ...options,
    post: options.post ?? delivery.target.method === 'post',
    current: structuredClone(options.current ?? { id: messageKey, channelId: channelKey, author: { id: authorKey },
      content: '<@&991000000000000010>', embeds: [{ title: 'Ferry C6031', footer: { text: `Crew Center · ${marker}` } }] }) };
  const permissions = { has: requested => {
    const flags = Array.isArray(requested) ? requested : [requested];
    const { PermissionFlagsBits: p } = require('discord.js');
    if (flags.some(flag => [p.ViewChannel, p.ReadMessageHistory].includes(flag))) return state.readable;
    return state.writable;
  } };
  const forum = { id: targetKey, guildId, type: ChannelType.GuildForum, availableTags: [],
    isThread: () => false, permissionsFor: () => permissions };
  const room = { id: channelKey, guildId: state.wrongGuild ? '991000000000000099' : guildId,
    type: state.post ? ChannelType.GuildText : ChannelType.PublicThread, parentId: targetKey, parent: forum,
    isThread: () => !state.post, permissionsFor: () => permissions, archived: !!state.archived, locked: !!state.locked,
    messages: { fetch: async args => {
      assert.deepEqual(args, { message: messageKey, force: true, cache: false });
      state.fetches++;
      if (state.missing) throw { code: 10008, status: 404 };
      if (state.readError) throw state.readError;
      const current = structuredClone(state.current);
      return state.sdkFetch ? { ...current, embeds: current.embeds.map(data => new Embed(data)) } : current;
    } },
  };
  if (state.wrongParent) room.parentId = '991000000000000098';
  const guild = { id: guildId, members: { me: {} }, roles: { everyone: {} }, channels: {
    fetch: async id => id === channelKey ? room : id === targetKey ? forum : null,
  } };
  const calls = [];
  const rest = { post: async () => assert.fail('Ferry edits never create a message or forum'), patch: async (url, input) => {
    calls.push({ url, body: structuredClone(input.body) });
    assert.equal(url, `/channels/${channelKey}/messages/${messageKey}`);
    const result = { id: messageKey, channel_id: channelKey, author: { id: authorKey }, content: input.body.content,
      embeds: input.body.embeds.map(embed => ({ type: 'rich', ...structuredClone(embed),
        fields: (embed.fields ?? []).map(field => ({ inline: false, ...field })),
        ...(Object.hasOwn(state, 'scanVersion') ? { content_scan_version: state.scanVersion } : {}) })) };
    Object.assign(result, state.responseChanges);
    if (!state.patchError || state.applyBeforeError) state.current = structuredClone(result);
    if (state.patchError) throw state.patchError;
    return state.patchResponse ?? result;
  } };
  const transport = createDiscordNotices({ user: { id: authorKey } }, {}, guild, { rest });
  return { transport, calls, room, state };
}

async function runEdit(fixture, delivery = ferryJob, approval = ferryPermit, options = {}) {
  const history = [];
  let settlements = 0;
  const result = await dispatchNotice(async (operation, data) => {
    history.push({ operation, data: structuredClone(data) });
    if (operation === 'begin') {
      assert.deepEqual(data, { id: delivery.id, lease: delivery.lease, recipient: null });
      options.onBegin?.();
      return approval;
    }
    assert.equal(operation, 'settle');
    if (options.loseAcknowledgment && settlements++ === 0) throw Error('Receipt interrupted');
    return { state: data.receipt.status };
  }, fixture.transport, delivery);
  return { result, history, receipt: history.at(-1)?.data.receipt };
}

test('lease negotiation signs all three capabilities and falls back through known server contracts', async () => {
  const versions = [
    { capabilities: ['ferry-message-edit-v1', 'staff-storage-v1', 'training-progression-v1'] },
    { capabilities: ['ferry-message-edit-v1', 'staff-storage-v1'] },
    { capabilities: ['ferry-message-edit-v1'] },
    {},
  ];
  const secret = 'a'.repeat(64);
  for (let version = 0; version < versions.length; version++) {
    const bodies = [];
    const nonces = new Set();
    const bridge = createNoticeBridge({ origin: 'https://crew.fixture.invalid', secret,
      environment: 'internal', guild: guildId, fetchImpl: async (url, options) => {
        bodies.push(JSON.parse(options.body).data);
        const nonce = options.headers['X-VUSCG-Nonce'];
        nonces.add(nonce);
        const message = ['POST', url.pathname, options.headers['X-VUSCG-Timestamp'], nonce, options.body].join('\n');
        assert.equal(options.headers['X-VUSCG-Signature'], createHmac('sha256', secret).update(message).digest('hex'));
        return bodies.length <= version ? { ok: false, status: 422, json: async () => ({ code: 'NOTICE_INVALID' }) }
          : { ok: true, json: async () => ({ deliveries: [] }) };
      } });
    assert.deepEqual(await leaseNotices(bridge), { deliveries: [] });
    assert.deepEqual(bodies, versions.slice(0, version + 1));
    assert.equal(nonces.size, version + 1);
  }
});

test('lease negotiation cannot downgrade after auth, transport, malformed or unrelated service errors', async () => {
  for (const [status, code] of [[403, 'NOTICE_INVALID'], [401, 'AUTH_REQUIRED'], [422, 'SCOPE_DENIED'], [500, 'NOTICE_INVALID']]) {
    let calls = 0;
    const bridge = createNoticeBridge({ origin: 'https://crew.fixture.invalid', secret: 'a'.repeat(64),
      environment: 'internal', guild: guildId, fetchImpl: async () => {
        calls++; return { ok: false, status, json: async () => ({ code }) };
      } });
    await assert.rejects(() => leaseNotices(bridge));
    assert.equal(calls, 1);
  }
  let calls = 0;
  await assert.rejects(() => leaseNotices(async () => { calls++; throw Error('Connection interrupted'); }));
  assert.equal(calls, 1);
  const malformed = createNoticeBridge({ origin: 'https://crew.fixture.invalid', secret: 'a'.repeat(64),
    environment: 'internal', guild: guildId, fetchImpl: async () => {
      calls++; return { ok: false, status: 422, json: async () => { throw Error('Invalid JSON'); } };
    } });
  await assert.rejects(() => leaseNotices(malformed));
  assert.equal(calls, 2);
});

test('ferry status edits the exact original message in a forum without new announcements or mentions', async () => {
  const fixture = editNoticeFixture();
  const { receipt } = await runEdit(fixture);
  assert.deepEqual(receipt, { status: 'delivered', thread: threadId, message: messageId });
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.state.fetches, 2);
  assert.equal(fixture.calls[0].body.content, '');
  assert.deepEqual(fixture.calls[0].body.allowed_mentions, { parse: [], roles: [], users: [], replied_user: false });
  assert.equal(fixture.calls[0].body.embeds[0].footer.text, `${marker}\nFerry update 1`);
});

test('Discord REST accepts provider scan metadata only when the authorized ferry receipt still matches', async () => {
  const match = editNoticeFixture({ scanVersion: 4 });
  assert.deepEqual((await runEdit(match)).receipt, { status: 'delivered', thread: threadId, message: messageId });
  assert.equal(match.calls.length, 1);
  assert.equal(Object.hasOwn(match.calls[0].body.embeds[0], 'content_scan_version'), false);

  // A real private Discord edit returned 0. Reconcile that same post without a second PATCH.
  const first = editNoticeFixture({ scanVersion: 0, sdkFetch: true });
  assert.equal((await runEdit(first)).receipt.status, 'delivered');
  const check = { ...ferryJob, reconcile: true, expectedMessage: ferryPermit.message };
  assert.equal((await runEdit(first, check)).receipt.status, 'delivered');
  assert.equal(first.calls.length, 1);
  first.state.current.embeds[0].title = 'Unexpected content';
  assert.equal((await runEdit(first, check)).receipt.failure, 'message_changed');
  assert.equal(first.calls.length, 1);

  for (const scanVersion of ['4', '0', -1, 1.5, null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = editNoticeFixture({ scanVersion });
    assert.deepEqual((await runEdit(invalid)).receipt, { status: 'ambiguous', failure: 'uncertain_edit' });
    assert.equal(invalid.calls.length, 1);
  }
  for (const responseChanges of [
    { author: { id: studentId } }, { id: studentId }, { channel_id: forumId },
    { webhook_id: studentId }, { attachments: [{}] }, { components: [{}] },
  ]) {
    const invalid = editNoticeFixture({ scanVersion: 4, responseChanges });
    assert.deepEqual((await runEdit(invalid)).receipt, { status: 'ambiguous', failure: 'uncertain_edit' });
    assert.equal(invalid.calls.length, 1);
  }
});

test('plain channel ferry status edits retain the same destination and message', async () => {
  const fixture = editNoticeFixture({ post: true });
  const delivery = { ...ferryJob, target: { method: 'post', id: threadId }, forumThread: null };
  assert.equal((await runEdit(fixture, delivery)).receipt.status, 'delivered');
  assert.equal(fixture.calls.length, 1);
});

test('begin can coalesce to a newer authorized snapshot while preserving exact message identity', async () => {
  const fixture = editNoticeFixture();
  const approval = structuredClone(ferryPermit);
  approval.edit = { ...editIdentity, revision: 2, digest: 'b'.repeat(64) };
  approval.message.embed.fields[0].value = 'Claimed';
  approval.message.embed.footer.text = `${marker}\nFerry update 2`;
  assert.equal((await runEdit(fixture, ferryJob, approval)).receipt.status, 'delivered');
  assert.equal(fixture.calls[0].body.embeds[0].fields[0].value, 'Claimed');
  assert.equal(fixture.calls[0].body.embeds[0].footer.text, `${marker}\nFerry update 2`);
});

test('private, beta, malformed and unknown edit jobs cannot become creates or call begin', async () => {
  const bad = [
    { audience: 'individual' }, { audience: 'training' }, { audience: 'beta' }, { kind: 'mission-published' },
    { operation: 'replace' }, { operation: undefined }, { edit: undefined },
    ...[0, -1, 1.5, 1000000001, '1'].map(revision => ({ edit: { ...editIdentity, revision } })),
    { edit: { ...editIdentity, digest: 'A'.repeat(64) } }, { edit: { ...editIdentity, messageId: 'wrong' } },
    { target: { method: 'dm', id: threadId } },
  ];
  for (const change of bad) {
    const fixture = editNoticeFixture();
    const { receipt, history } = await runEdit(fixture, { ...ferryJob, ...change });
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.failure, 'invalid_message');
    assert.equal(history.some(entry => entry.operation === 'begin'), false);
    assert.equal(fixture.calls.length, 0);
    assert.equal(fixture.state.fetches, 0);
  }
  await assert.rejects(() => editNoticeFixture().transport.send(ferryJob, {}, ferryPermit), /invalid_message/);
});

test('message ownership, marker, channel, guild and forum parent are verified before begin', async () => {
  for (const [options, expected] of [
    [{ missing: true }, 'message_missing'], [{ wrongGuild: true }, 'destination_missing'],
    [{ wrongParent: true }, 'destination_missing'], [{ readable: false }, 'permission_changed'],
    [{ writable: false }, 'permission_changed'], [{ archived: true }, 'destination_missing'],
    [{ current: { id: messageId, channelId: threadId, author: { id: '991000000000000099' }, embeds: [] } }, 'message_owner'],
    [{ current: { id: messageId, channelId: threadId, author: { id: botId }, webhookId: '991000000000000099', embeds: [] } }, 'message_owner'],
    [{ current: { id: messageId, channelId: forumId, author: { id: botId }, embeds: [] } }, 'message_missing'],
    [{ current: { id: messageId, channelId: threadId, author: { id: botId }, embeds: [{ footer: { text: 'Other message' } }] } }, 'message_changed'],
  ]) {
    const fixture = editNoticeFixture(options);
    const { receipt, history } = await runEdit(fixture);
    assert.equal(receipt.failure, expected);
    assert.equal(history.some(entry => entry.operation === 'begin'), false);
    assert.equal(fixture.calls.length, 0);
  }
});

test('an observed newer update cannot be overwritten, and conflicting same-version bytes remain a delivery issue', async () => {
  for (const revision of [1, 2]) {
    const fixture = editNoticeFixture();
    fixture.state.current.embeds[0].footer.text = `${marker}\nFerry update ${revision}`;
    const { receipt } = await runEdit(fixture);
    assert.equal(receipt.failure, revision === 2 ? 'stale_edit' : 'message_changed');
    assert.equal(fixture.calls.length, 0);
  }
});

test('duplicate events confirm the already matching snapshot without a second PATCH', async () => {
  const fixture = editNoticeFixture();
  await runEdit(fixture);
  const { receipt } = await runEdit(fixture);
  assert.equal(receipt.status, 'delivered');
  assert.equal(fixture.calls.length, 1);
});

test('an edit permit cannot change identity, regress revision, replace the same-version digest or add mentions', async () => {
  const variants = [
    { edit: { ...editIdentity, messageId: '991000000000000099' } },
    { edit: { ...editIdentity, channelId: forumId } }, { edit: { ...editIdentity, revision: 0 } },
    { edit: { ...editIdentity, digest: 'b'.repeat(64) } }, { tag: forumId },
    { message: { ...ferryPermit.message, content: '@everyone' } },
    { message: { ...ferryPermit.message, mentions: { roles: [trainingRoleId], users: [] } } },
    { message: { ...ferryPermit.message, mentions: { roles: [], users: [studentId] } } },
    { message: { ...ferryPermit.message, embed: { ...ferryPermit.message.embed, footer: { text: marker } } } },
    { message: { ...ferryPermit.message, embed: { ...ferryPermit.message.embed, content_scan_version: 4 } } },
  ];
  for (const variant of variants) {
    const fixture = editNoticeFixture();
    assert.equal((await runEdit(fixture, ferryJob, { ...ferryPermit, ...variant })).receipt.failure, 'invalid_message');
    assert.equal(fixture.calls.length, 0);
  }
});

test('permission and observed-version changes after begin stop the PATCH', async () => {
  for (const [change, expected] of [
    [fixture => { fixture.state.writable = false; }, 'permission_changed'],
    [fixture => { fixture.state.current.embeds[0].footer.text = `${marker}\nFerry update 2`; }, 'stale_edit'],
  ]) {
    const fixture = editNoticeFixture();
    const { receipt } = await runEdit(fixture, ferryJob, ferryPermit, { onBegin: () => change(fixture) });
    assert.equal(receipt.failure, expected);
    assert.equal(fixture.calls.length, 0);
  }
});

test('edit rate limits, deleted messages, permission loss and uncertain transport preserve distinct receipts', async () => {
  for (const [patchError, expected] of [
    [{ status: 429, retryAfter: 6510 }, { status: 'retry', failure: 'rate_limit', retryAfter: 7 }],
    [{ status: 403 }, { status: 'failed', failure: 'permission_changed' }],
    [{ status: 404, code: 10008 }, { status: 'failed', failure: 'message_missing' }],
    [Error('Transport interrupted'), { status: 'ambiguous', failure: 'uncertain_edit' }],
  ]) {
    const fixture = editNoticeFixture({ patchError });
    assert.deepEqual((await runEdit(fixture)).receipt, expected);
    assert.equal(fixture.calls.length, 1);
  }
});

test('lost edit acknowledgment replays the exact receipt and never repeats the PATCH', async () => {
  const fixture = editNoticeFixture();
  const { history, result } = await runEdit(fixture, ferryJob, ferryPermit, { loseAcknowledgment: true });
  assert.equal(result.state, 'delivered');
  const receipts = history.filter(entry => entry.operation === 'settle');
  assert.deepEqual(receipts[0], receipts[1]);
  assert.equal(fixture.calls.length, 1);
});

test('uncertain applied edit with SDK scan metadata reconciles the exact snapshot by GET only', async () => {
  const fixture = editNoticeFixture({ patchError: Error('Response interrupted'), applyBeforeError: true,
    sdkFetch: true, scanVersion: 4 });
  assert.equal((await runEdit(fixture)).receipt.failure, 'uncertain_edit');
  const delivery = { ...ferryJob, reconcile: true, expectedMessage: ferryPermit.message };
  const { receipt, history } = await runEdit(fixture, delivery);
  assert.deepEqual(receipt, { status: 'delivered', thread: threadId, message: messageId });
  assert.equal(history.some(entry => entry.operation === 'begin'), false);
  assert.equal(fixture.calls.length, 1);
  fixture.state.current.embeds[0].fields[1].value = 'KJFK';
  assert.deepEqual((await runEdit(fixture, delivery)).receipt, { status: 'ambiguous', failure: 'message_changed' });
  assert.equal(fixture.calls.length, 1);
});

test('SDK scan metadata does not conceal changes or enter the expected ferry snapshot', async () => {
  const fixture = editNoticeFixture({ sdkFetch: true, scanVersion: 4 });
  assert.equal((await runEdit(fixture)).receipt.status, 'delivered');
  const original = structuredClone(fixture.state.current);
  const reconcile = { ...ferryJob, reconcile: true, expectedMessage: ferryPermit.message };
  for (const [change, failure] of [
    [message => { message.content = 'Changed content'; }, 'message_changed'],
    [message => { message.embeds[0].title = 'Changed title'; }, 'message_changed'],
    [message => { message.embeds[0].description = 'Changed details'; }, 'message_changed'],
    [message => { message.embeds[0].color++; }, 'message_changed'],
    [message => { message.embeds[0].fields.reverse(); }, 'message_changed'],
    [message => { message.embeds[0].fields[0].inline = true; }, 'message_changed'],
    [message => { message.embeds[0].footer.text = marker + '\nFerry update 2'; }, 'stale_edit'],
    [message => { message.embeds[0].footer.icon_url = 'https://fixture.invalid/icon.png'; }, 'message_changed'],
    [message => { message.embeds[0].url = 'https://fixture.invalid'; }, 'message_changed'],
    [message => { message.embeds[0].content_scan_version = '4'; }, 'message_changed'],
  ]) {
    fixture.state.current = structuredClone(original);
    change(fixture.state.current);
    assert.deepEqual((await runEdit(fixture, reconcile)).receipt, { status: 'ambiguous', failure });
  }
  fixture.state.current = original;
  const expectedMessage = structuredClone(ferryPermit.message);
  expectedMessage.embed.content_scan_version = 4;
  const rejected = await runEdit(fixture, { ...reconcile, expectedMessage });
  assert.deepEqual(rejected.receipt, { status: 'ambiguous', failure: 'invalid_message' });
  assert.equal(fixture.calls.length, 1);
});

test('reconciliation never claims a marker-only original, missing message or wrong-owner message as delivered', async () => {
  for (const [options, expected] of [
    [{}, 'message_changed'], [{ missing: true }, 'message_missing'],
    [{ current: { id: messageId, channelId: threadId, author: { id: studentId }, embeds: [] } }, 'message_owner'],
  ]) {
    const fixture = editNoticeFixture(options);
    const { receipt } = await runEdit(fixture, { ...ferryJob, reconcile: true, expectedMessage: ferryPermit.message });
    assert.deepEqual(receipt, { status: 'ambiguous', failure: expected });
    assert.equal(fixture.calls.length, 0);
  }
});

test('exact-snapshot reconciliation can read a closed thread without trying to reopen or edit it', async () => {
  const fixture = editNoticeFixture();
  await runEdit(fixture);
  fixture.room.archived = true;
  fixture.room.locked = true;
  fixture.state.writable = false;
  assert.equal((await runEdit(fixture, { ...ferryJob, reconcile: true, expectedMessage: ferryPermit.message })).receipt.status, 'delivered');
  assert.equal(fixture.calls.length, 1);
});

test('unconfirmed PATCH response remains ambiguous even when it names another message', async () => {
  const fixture = editNoticeFixture({ patchResponse: { id: '991000000000000099', channel_id: threadId } });
  assert.deepEqual((await runEdit(fixture)).receipt, { status: 'ambiguous', failure: 'uncertain_edit' });
  assert.equal(fixture.calls.length, 1);
});

test('a post destination cannot be replaced with a child of a different approved forum', async () => {
  const fixture = editNoticeFixture();
  const delivery = { ...ferryJob, target: { method: 'post', id: forumId } };
  assert.equal((await runEdit(fixture, delivery)).receipt.failure, 'destination_missing');
  assert.equal(fixture.calls.length, 0);
});

test('reconciliation read failure remains ambiguous without scheduling an edit retry', async () => {
  const fixture = editNoticeFixture({ readError: { status: 429, retryAfter: 2000 } });
  assert.deepEqual((await runEdit(fixture, { ...ferryJob, reconcile: true, expectedMessage: ferryPermit.message })).receipt,
    { status: 'ambiguous', failure: 'rate_limit' });
  assert.equal(fixture.calls.length, 0);
});

test('unexpected attachment or component changes cannot be carried into a ferry status update', async () => {
  for (const extra of [{ attachments: [{ id: '991000000000000090' }] }, { components: [{ type: 1 }] }]) {
    const fixture = editNoticeFixture();
    Object.assign(fixture.state.current, extra);
    assert.equal((await runEdit(fixture)).receipt.failure, 'message_changed');
    assert.equal(fixture.calls.length, 0);
  }
});

test('successive authorized ferry snapshots and changed departures keep one original public message', async () => {
  const fixture = editNoticeFixture();
  const statuses = ['Available', 'Claimed', 'Assigned', 'Flight in progress', 'Awaiting filing', 'Awaiting PIREP review',
    'Available for next leg', 'Needs staff review', 'Positioning carrier', 'Awaiting loading', 'Awaiting unloading',
    'Completed', 'Paused', 'Cancelled', 'Archived'];
  for (const [index, status] of statuses.entries()) {
    const edit = { ...editIdentity, revision: index + 1, digest: (index + 1).toString(16).padStart(64, '0') };
    const approval = structuredClone(ferryPermit);
    approval.edit = edit;
    approval.message.embed.fields[0].value = status;
    approval.message.embed.fields[1].value = index < 6 ? 'KACY' : 'KJFK';
    approval.message.embed.description = 'Authoritative Crew Center status: ' + status;
    approval.message.embed.footer.text = `${marker}\nFerry update ${edit.revision}`;
    const { receipt } = await runEdit(fixture, { ...ferryJob, edit }, approval);
    assert.deepEqual(receipt, { status: 'delivered', thread: threadId, message: messageId });
  }
  assert.equal(fixture.calls.length, statuses.length);
  assert.equal(fixture.state.current.embeds[0].fields[1].value, 'KJFK');
  assert.ok(fixture.calls.every(call => call.url === `/channels/${threadId}/messages/${messageId}` &&
    call.body.content === '' && call.body.allowed_mentions.roles.length === 0 && call.body.allowed_mentions.users.length === 0));
});

if (process.env.OC_NOTICE_EDIT_FIXTURE) {
  test('paired backend-rendered lease, permit and reconciliation retain one exact Discord message', async () => {
    const source = JSON.parse(require('node:fs').readFileSync(process.env.OC_NOTICE_EDIT_FIXTURE, 'utf8'));
    const fixture = editNoticeFixture({ job: source.job, current: source.originalMessage, botId: source.botId ?? botId });
    const { receipt } = await runEdit(fixture, source.job, source.permit);
    assert.deepEqual(receipt, { status: 'delivered', thread: source.job.edit.channelId, message: source.job.edit.messageId });
    assert.equal(fixture.calls.length, 1);
    assert.equal(fixture.calls[0].body.content, '');
    assert.deepEqual(fixture.calls[0].body.allowed_mentions, { parse: [], roles: [], users: [], replied_user: false });
    const reconcile = { ...source.job, edit: source.permit.edit, reconcile: true, expectedMessage: source.permit.message };
    assert.deepEqual((await runEdit(fixture, reconcile)).receipt, receipt);
    assert.equal(fixture.calls.length, 1);
  });
}
