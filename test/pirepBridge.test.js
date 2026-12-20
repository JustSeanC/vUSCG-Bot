const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { Collection, ChannelType, EmbedBuilder } = require('discord.js');
const { Response } = require('node-fetch');
const { createPirepBridge } = require('../utils/pirepBridge');
const { handlePirepButton, tickWatcher } = require('../utils/pendingPireps');

const id = 'AbC-123';
const reviewer = { discord_id: '123456789012345678', pilot_number: 'C121' };
const secret = 'a'.repeat(64);
const revision = '12'.repeat(16);
const nextRevision = '34'.repeat(16);
const token = value => Buffer.from(value, 'hex').toString('base64url');

function reply(status, code, state, currentRevision, review) {
  return new Response(JSON.stringify({ code, state, pirep_id: id, revision: currentRevision, review }), { status });
}

function client(fetchImpl, options = {}) {
  return createPirepBridge({ baseUrl: 'https://example.test', secret, fetchImpl, ...options });
}

for (const [action, state] of [['approve', 2], ['reject', 6]]) {
  test(`bridge signs ${action} with the string ID and audit identity`, async () => {
    const bridge = client(async (url, options) => {
      const path = new URL(url).pathname;
      const headers = options.headers;
      assert.equal(path, '/api/vuscgcustom/pirep-review/decision');
      assert.equal(options.redirect, 'error');
      assert.deepEqual(JSON.parse(options.body), { pirep_id: id, action, reviewer, revision });
      const canonical = [
        options.method, path, headers['X-VUSCG-Timestamp'], headers['X-VUSCG-Nonce'], options.body,
      ].join('\n');
      assert.equal(headers['X-VUSCG-Signature'], createHmac('sha256', secret).update(canonical).digest('hex'));
      return reply(200, 'changed', state);
    });
    assert.deepEqual(await bridge.decide(id, action, reviewer, revision), { code: 'changed', state, pirep_id: id });
  });
}

test('a conflicting click reports the actual resolved state', async () => {
  const bridge = client(async () => reply(409, 'not_pending', 6));
  assert.equal((await bridge.decide(id, 'approve', reviewer, revision)).state, 6);
});

test('a busy native writer does not cause the bridge to resend a decision', async () => {
  let calls = 0;
  const bridge = client(async () => {
    calls++;
    return reply(503, 'busy', null);
  });
  assert.deepEqual(await bridge.decide(id, 'approve', reviewer, revision), { code: 'busy' });
  assert.equal(calls, 1);
});

test('a timeout reconciles using a new nonce and never resends the decision', async () => {
  const calls = [];
  const bridge = client(async (url, options) => {
    calls.push({ url, nonce: options.headers['X-VUSCG-Nonce'] });
    if (calls.length === 1) {
      await new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
    }
    return reply(200, 'status', 6);
  }, { timeout: 10 });
  const keepAlive = setTimeout(() => {}, 500);
  try {
    assert.deepEqual(await bridge.decide(id, 'approve', reviewer, revision), { code: 'reconciled', state: 6 });
  } finally {
    clearTimeout(keepAlive);
  }
  assert.deepEqual(calls.map(call => call.url.split('/').pop()), ['decision', 'status']);
  assert.notEqual(calls[0].nonce, calls[1].nonce);
});

test('downtime and invalid success responses remain uncertain', async () => {
  for (const fail of [async () => { throw new Error('offline'); }, async () => reply(200, 'changed', 6)]) {
    assert.deepEqual(await client(fail).decide(id, 'approve', reviewer, revision), { code: 'uncertain' });
  }
});

test('authentication and missing reports are surfaced without retry', async () => {
  for (const [status, code, expected] of [[401, 'unauthorized', 'unauthorized'], [404, 'not_found', 'not_found']]) {
    let calls = 0;
    const bridge = client(async () => { calls++; return reply(status, code, null); });
    assert.deepEqual(await bridge.decide(id, 'approve', reviewer, revision), { code: expected });
    assert.equal(calls, 1);
  }
});

test('invalid IDs and insecure configuration never start a request', async () => {
  let calls = 0;
  const bridge = client(async () => { calls++; }, { baseUrl: 'http://example.test' });
  assert.deepEqual(await bridge.decide('invalid/id', 'approve', reviewer, revision), { code: 'invalid' });
  assert.deepEqual(await bridge.decide(id, 'approve', reviewer, revision), { code: 'unconfigured' });
  assert.equal(calls, 0);
});

function interactionContext(allowed, result) {
  const calls = [];
  return {
    calls,
    roles: { INSTRUCTOR_PILOT_ROLE_ID: 'training' },
    db: {
      async query(sql, params) {
        assert.match(sql, /^SELECT u\.pilot_id FROM discord_links/);
        assert.deepEqual(params, [reviewer.discord_id]);
        return [[{ pilot_id: 121 }]];
      },
    },
    bridge: {
      async status() { return { code: 'unconfigured' }; },
      async decide(pirepId, action, actor, expectedRevision) {
        assert.deepEqual([pirepId, action, actor, expectedRevision], [id, 'approve', reviewer, revision]);
        calls.push(['decision']);
        return result;
      },
    },
    interaction: {
      customId: `pirep:a:${id}:${token(revision)}`,
      user: { id: reviewer.discord_id, tag: 'Instructor' },
      client: { user: { id: 'bot' } },
      guild: { members: { fetch: async options => {
        assert.deepEqual(options, { user: reviewer.discord_id, force: true });
        return { roles: { cache: new Set(allowed ? ['training'] : []) } };
      } } },
      message: { author: { id: 'bot' }, embeds: [new EmbedBuilder().setFooter({ text: `PIREP: ${id}` }).toJSON()] },
      reply: async message => calls.push(['reply', message]),
      deferUpdate: async () => calls.push(['defer']),
      editReply: async message => calls.push(['edit', message]),
      followUp: async message => calls.push(['followUp', message]),
    },
  };
}

test('Discord permission is checked before requesting a decision', async () => {
  const context = interactionContext(false, {});
  await handlePirepButton(context);
  assert.deepEqual(context.calls.map(([call]) => call), ['defer', 'followUp']);
  assert.match(context.calls[1][1].content, /permission/);
});

test('confirmed denial removes Discord buttons even if the reviewer clicked approve', async () => {
  const context = interactionContext(true, { code: 'not_pending', state: 6 });
  await handlePirepButton(context);
  assert.deepEqual(context.calls.map(([call]) => call), ['defer', 'decision', 'edit']);
  const message = context.calls[2][1];
  assert.match(message.embeds[0].data.title, /Rejected/);
  assert.deepEqual(message.components[0].toJSON().components.map(button => button.label), ['View']);
  assert.doesNotMatch(message.embeds[0].data.footer.text, /Reviewed by/);
});

test('unconfirmed decisions leave buttons in place and point to phpVMS', async () => {
  const context = interactionContext(true, { code: 'reconciled', state: 1 });
  await handlePirepButton(context);
  assert.deepEqual(context.calls.map(([call]) => call), ['defer', 'decision', 'followUp']);
  assert.match(context.calls[2][1].content, /native phpVMS admin/);
});

test('a guarded native decision points to the exact private training review without repeating approval', async () => {
  const context = interactionContext(true, { code: 'native_review', state: 1, revision });
  const query = context.db.query;
  context.db.query = (sql, args) => sql.includes('p.vuscg_review_revision')
    ? [[{ pirep_id: id, vuscg_review_revision: revision }]] : query(sql, args);
  context.bridge.status = async () => ({ code: 'status', pirep_id: id, state: 1, revision, review: 'managed_review' });
  await handlePirepButton(context);
  assert.deepEqual(context.calls.map(([call]) => call), ['defer', 'decision', 'edit', 'followUp']);
  const message = context.calls[3][1];
  assert.equal(message.flags, require('discord.js').MessageFlags.Ephemeral);
  assert.match(message.content, /\/operations-center\/training-center\/review\?report=AbC-123/);
  assert.doesNotMatch(message.content, /Record Training/);
});

test('training handoff accepts only the exact protected database signal and a safe report URL', () => {
  const { isManagedEvaluationFence, trainingReviewUrl } = require('../utils/training/coveredReview');
  const signal = { code: 'ER_SIGNAL_EXCEPTION', sqlState: '45000', sqlMessage: 'Managed training evaluation requires Crew Center' };
  assert.equal(isManagedEvaluationFence(signal), true);
  assert.equal(isManagedEvaluationFence({ ...signal, sqlMessage: 'Training record changed' }), false);
  assert.equal(isManagedEvaluationFence({ ...signal, sqlState: '23000' }), false);
  assert.equal(trainingReviewUrl('AbC-123', 'https://crew.example.test/native'),
    'https://crew.example.test/operations-center/training-center/review?report=AbC-123');
  assert.equal(trainingReviewUrl('AbC-123', 'https://user:secret@crew.example.test'), null);
  assert.equal(trainingReviewUrl('AbC-123', 'http://crew.example.test'), null);
  assert.equal(trainingReviewUrl('AbC-123&extra=1', 'https://crew.example.test'), null);
});

test('pending watcher posts approval and training controls in the trainee thread', async t => {
  const fs = require('node:fs');
  const longId = 'a'.repeat(64);
  let cache;
  let message;
  t.mock.method(fs, 'readFileSync', () => '{}');
  t.mock.method(fs, 'writeFileSync', (path, contents) => { cache = JSON.parse(contents); });
  t.mock.method(fs, 'renameSync', () => {});
  const thread = {
    id: 'thread', parentId: 'training', type: ChannelType.PrivateThread,
    members: { fetch: async () => true },
    name: 'Training Case for C121',
    send: async payload => { message = payload; return { id: 'message', channelId: 'thread' }; },
  };
  const guild = {
    channels: { fetch: async () => ({
      id: 'training',
      threads: {
        fetchActive: async () => ({ threads: new Collection([[thread.id, thread]]) }),
        fetchArchived: async () => ({ threads: new Collection(), hasMore: false }),
      },
    }) },
  };
  await tickWatcher({
    client: { guilds: { fetch: async () => guild } },
    db: { query: async (sql, params) => {
      assert.match(sql, /WHERE p\.state =/);
      assert.deepEqual(params, [1]);
      return [[{ pirep_id: longId, vuscg_review_revision: revision, pilot_id: 121, discord_id: reviewer.discord_id, dpt_airport_id: 'KAST', arr_airport_id: 'KACV' }]];
    } },
    bridge: { status: async () => ({ code: 'status', pirep_id: longId, state: 1, revision, review: 'evaluation_required' }) },
    guildId: 'guild',
    trainingChannelId: 'training',
    pirepBaseUrl: 'https://example.test/pireps',
  });
  assert.deepEqual(message.components[0].toJSON().components.map(button => button.label), ['Approve', 'Deny', 'Review guidance', 'Record Training', 'View']);
  assert.equal(message.components[0].toJSON().components[0].custom_id, `pirep:a:${longId}:${token(revision)}`);
  assert.ok(message.components[0].toJSON().components[0].custom_id.length <= 100);
  assert.equal(cache[longId].channelId, 'thread');
  assert.equal(cache[longId].messageId, 'message');
  assert.ok(message.components[0].toJSON().components.every(c => !c.custom_id || c.custom_id.length <= 100));
});

test('a persisted acceptance retires signoff buttons without replaying flight credit', async () => {
  let flightMinutes = 300;
  let state = 1;
  const bridge = client(async () => {
    // Model the bridge contract. Native Laravel accounting is exercised on the staging installation.
    if (state === 2) return reply(409, 'not_pending', state);
    state = 2;
    flightMinutes += 45;
    return reply(200, 'changed', state);
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const context = interactionContext(true, {});
    context.bridge = bridge;
    context.db.execute = async (sql, params) => {
      assert.match(sql, /^SELECT p.id/);
      assert.deepEqual(params, [id]);
      return [[{ id, state, deleted_at: null }]];
    };
    await handlePirepButton(context);
    const [, payload] = context.calls.at(-1);
    assert.deepEqual(payload.components[0].toJSON().components.map(button => button.label), ['View']);
    assert.match(payload.embeds[0].data.title, /Approved/);
  }
  // Neither approval, displaying the button, nor the second approval creates a signoff or adds more credit.
  assert.equal(flightMinutes, 345);
});

test('accepted bridge response with a deleted report keeps the signoff action unavailable', async () => {
  const context = interactionContext(true, { code: 'not_pending', state: 2 });
  context.db.execute = async () => [[{ id, state: 2, deleted_at: '2025-01-01' }]];
  await handlePirepButton(context);
  const [, payload] = context.calls.at(-1);
  assert.deepEqual(payload.components[0].toJSON().components.map(button => button.label), ['View']);
  assert.match(payload.embeds[0].data.title, /Deleted/);
});

test('watcher restart retries incomplete external resolution without creating new messages', async t => {
  const fs = require('node:fs');
  const ids = [id, 'Rest-654'];
  let persisted = JSON.stringify(Object.fromEntries(ids.map(report => [report, { channelId: 'thread', messageId: report }])));
  t.mock.method(fs, 'readFileSync', () => persisted);
  t.mock.method(fs, 'writeFileSync', (_, contents) => { persisted = contents; });
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(console, 'warn', () => {});
  const edits = [];
  let firstFailure = true;
  const channel = { messages: { fetch: async report => ({
    author: { id: 'bot' }, embeds: [{ footer: { text: 'PIREP: ' + report } }], edit: async payload => {
    if (report === id && firstFailure) {
      firstFailure = false;
      throw new Error('Discord timeout');
    }
    edits.push([report, payload.components[0].toJSON().components.map(button => button.label)]);
  } }) } };
  const options = {
    client: { user: { id: 'bot' }, channels: { fetch: async () => channel }, guilds: { fetch: async () => null } },
    db: { execute: async (_, [report]) => [[{ id: report, state: report === id ? 2 : 6, deleted_at: null }]],
      query: async () => [[]] },
    guildId: 'staging',
  };
  await tickWatcher(options);
  assert.deepEqual(Object.keys(JSON.parse(persisted)), [id]);
  await tickWatcher(options);
  await tickWatcher(options);
  assert.deepEqual(edits, [['Rest-654', ['View']], [id, ['View']]]);
  assert.deepEqual(JSON.parse(persisted), {});
});


test('review controls fail closed when the message binding is stale or the role lookup fails', async () => {
  const mismatched = interactionContext(true, { code: 'disabled' });
  mismatched.interaction.message.embeds[0].footer.text = 'PIREP: Other-Report';
  await handlePirepButton(mismatched);
  assert.deepEqual(mismatched.calls.map(([call]) => call), ['reply']);
  const unavailable = interactionContext(true, {});
  unavailable.interaction.guild.members.fetch = async () => { throw new Error('Discord unavailable'); };
  await handlePirepButton(unavailable);
  assert.deepEqual(unavailable.calls.map(([call]) => call), ['defer', 'followUp']);
});

test('a disabled decision never simulates a resolution', async () => {
  const context = interactionContext(true, { code: 'disabled' });
  await handlePirepButton(context);
  assert.deepEqual(context.calls.map(([call]) => call), ['defer', 'decision', 'followUp']);
  assert.match(context.calls.at(-1)[1].content, /Approval through Discord is disabled/);
});

test('missing training evidence refreshes the pending card with a record action', async () => {
  const context = interactionContext(true, {});
  const query = context.db.query;
  context.db.query = async (sql, params) => {
    if (!sql.includes('p.vuscg_review_revision')) return query(sql, params);
    return [[{ pirep_id: id, vuscg_review_revision: revision, dpt_airport_id: 'KAST', arr_airport_id: 'KACV' }]];
  };
  context.bridge = client(async url => url.endsWith('/status') ? reply(200, 'status', 1, revision, 'evaluation_required')
    : reply(409, 'training_record_required', 1, revision));
  await handlePirepButton(context);
  const [, message] = context.calls.find(([call]) => call === 'edit');
  assert.ok(message.components[0].toJSON().components.some(button => button.custom_id === `pirep:t:${id}:${token(revision)}`));
  assert.match(context.calls.at(-1)[1].content, /completed evaluation.*click Approve again/);
});

test('missing and malformed revisions never send a decision', async () => {
  let calls = 0;
  const bridge = client(async () => { calls++; });
  for (const invalid of [undefined, '', 'LEGACY', 'bad', 12]) {
    assert.deepEqual(await bridge.decide(id, 'approve', reviewer, invalid), { code: 'invalid' });
  }
  assert.equal(calls, 0);
});

test('legacy cards refresh from one report snapshot without a decision', async () => {
  const context = interactionContext(true, {});
  context.interaction.customId = `pirep:approve:${id}`;
  context.db.query = async (sql, params) => {
    assert.match(sql, /p\.vuscg_review_revision/);
    assert.deepEqual(params, [1, id]);
    return [[{ pirep_id: id, vuscg_review_revision: null, dpt_airport_id: 'KAST', arr_airport_id: 'KACV' }]];
  };
  await handlePirepButton(context);
  assert.deepEqual(context.calls.map(([call]) => call), ['defer', 'edit', 'followUp']);
  assert.equal(context.calls[1][1].components[0].toJSON().components[0].custom_id, `pirep:a:${id}:legacy`);
});

test('an old click submits its original revision and refreshes changed details for a new click', async () => {
  const context = interactionContext(true, {});
  const query = context.db.query;
  context.db.query = async (sql, params) => {
    if (!sql.includes('p.vuscg_review_revision')) return query(sql, params);
    return [[{ pirep_id: id, vuscg_review_revision: nextRevision, dpt_airport_id: 'KAST', arr_airport_id: 'KSEA' }]];
  };
  const requests = [];
  context.bridge = client(async (url, options) => {
    if (url.endsWith('/status')) return reply(200, 'status', 1, nextRevision, 'ordinary');
    requests.push(JSON.parse(options.body));
    return reply(409, 'stale', 1, nextRevision);
  });
  await handlePirepButton(context);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].revision, revision);
  const [, message] = context.calls.find(([call]) => call === 'edit');
  assert.equal(message.components[0].toJSON().components[0].custom_id, `pirep:a:${id}:${token(nextRevision)}`);
  assert.ok(message.embeds[0].data.fields.some(field => field.value.includes('KSEA')));
  assert.match(context.calls.at(-1)[1].content, /click again/);
});
