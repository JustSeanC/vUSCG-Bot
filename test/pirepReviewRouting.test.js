const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { ChannelType, Collection, MessageFlags, PermissionFlagsBits, PermissionsBitField, OverwriteType } = require('discord.js');
const { Response } = require('node-fetch');
const { tickWatcher, handlePirepButton } = require('../utils/pendingPireps');
const { createPirepBridge } = require('../utils/pirepBridge');

const id = 'Fixture-2026';
const revision = '45'.repeat(16);
const token = Buffer.from(revision, 'hex').toString('base64url');
const report = {
  pirep_id: id, user_id: '75', pilot_id: '9876', pilot_name: 'Private Name', discord_id: '123456789012345678',
  vuscg_review_revision: revision, submitted_ts: 1820061516, source_name: 'smartCARS 3',
  flight_time: 93, registration: 'Test', aircraft_icao: 'H60', dpt_airport_id: 'KAST', arr_airport_id: 'KACV',
};
const status = (review, override = {}) => ({ code: 'status', state: 1, pirep_id: id, revision, review, ...override });
const buttons = message => message.components[0].toJSON().components;
const labels = message => buttons(message).map(button => button.label);

const guildId = '991000000000000001';
const staffRole = '991000000000000002';
function fixture(t, review) {
  const disk = { stored: '{}', denied: false, renames: 0 };
  t.mock.method(fs, 'readFileSync', () => disk.stored);
  t.mock.method(fs, 'writeFileSync', (_, content, options) => {
    if (disk.denied) throw new Error('No space');
    disk.next = content;
    disk.flushed = options?.flush === true;
  });
  t.mock.method(fs, 'renameSync', () => {
    if (++disk.renames === disk.failAt) throw new Error('Write interrupted');
    disk.stored = disk.next;
  });
  const sent = [];
  const edits = [];
  const archived = [];
  const channel = name => ({
    id: name, guildId, type: ChannelType.GuildText, isTextBased: () => true,
    permissionsFor: () => ({ has: flag => flag !== PermissionFlagsBits.ViewChannel }),
    send: async payload => {
      sent.push({ channel: name, payload });
      return { id: 'message', channelId: name };
    },
    messages: { fetch: async () => ({
      author: { id: 'bot' }, embeds: [sent.at(-1).payload.embeds[0].toJSON()],
      edit: async payload => edits.push(payload),
    }) },
  });
  const thread = { ...channel('thread'), type: ChannelType.PrivateThread, parentId: 'training',
    name: 'Training Case for C9876', members: { fetch: async () => true },
    archived: false, setArchived: async value => archived.push(value),
  };
  const matching = new Collection([[thread.id, thread]]);
  const parent = { id: 'training', threads: {
    fetchActive: async () => ({ threads: thread.archived ? new Collection() : matching }),
    fetchArchived: async () => ({ threads: thread.archived ? matching : new Collection(), hasMore: false }),
  } };
  const staff = channel('staff');
  const channels = { fetch: async name => ({ training: parent, staff, thread })[name] };
  const permission = (id, allow, deny) => ({ id, type: OverwriteType.Role,
    deny: new PermissionsBitField(deny), allow: new PermissionsBitField(allow) });
  staff.permissionOverwrites = { cache: new Collection([
    [guildId, permission(guildId, [], [PermissionFlagsBits.ViewChannel])],
    [staffRole, permission(staffRole, [PermissionFlagsBits.ViewChannel], [])],
  ]) };
  const roles = new Collection([guildId, staffRole].map(id => [id, { id, permissions: new PermissionsBitField() }]));
  const guild = { channels, id: guildId, roles: { everyone: roles.get(guildId), fetch: async () => roles },
    ownerId: 'owner', members: { fetch: async () => ({ roles: { cache: roles } }) } };
  const opts = {
    client: { user: { id: 'bot' }, channels, guilds: { fetch: async () => guild } },
    db: { query: async () => [[report]], execute: async () => [[{ id, state: 1 }]] },
    bridge: { status: async () => status(review) },
    trainingChannelId: 'training', fallbackChannelId: 'staff', guildId, reviewerRoles: [staffRole], pirepBaseUrl: 'https://example.test/pireps',
  };
  return { opts, sent, edits, archived, staff, thread, disk, cache: () => JSON.parse(disk.stored) };
}

test('only a current evaluation request reaches a pilot, no archived case is reopened', async t => {
  const h = fixture(t, 'evaluation_required');
  h.thread.archived = true;
  await tickWatcher(h.opts);
  assert.deepEqual(h.archived, []);
  assert.equal(h.sent[0].channel, 'staff');
  assert.ok(labels(h.sent[0].payload).includes('Record Training'));
});

test('a managed review without a verified lesson projection holds rather than creating another staff card', async t => {
  const h = fixture(t, 'managed_review');
  await tickWatcher(h.opts);
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.cache(), {});
});

for (const reason of ['ordinary', 'manual', 'manual_rank', 'acars_rank', 'source', 'qualification_discrepancy', 'revoked', 'evaluation_recorded', 'unknown', 'unrecognized']) {
  test(reason + ' routes privately without a trainee assertion or signoff action', async t => {
    const h = fixture(t, reason);
    await tickWatcher(h.opts);
    assert.equal(h.sent.length, 1);
    const { payload, channel } = h.sent[0];
    assert.equal(channel, 'staff');
    assert.doesNotMatch(JSON.stringify(payload), /trainee|Record Training|unrecognized|<@/i);
    assert.ok(labels(payload).includes('Review guidance'));
    assert.deepEqual(payload.allowedMentions.parse, []);
    assert.match(JSON.stringify(payload), /01:33/);
    assert.equal(payload.enforceNonce, true);
    await tickWatcher(h.opts);
    assert.equal(h.sent.length, 1);
    assert.equal(h.edits.length, 0);
  });
}

test('no post to an open fallback, no unarchive on stale or failed authority', async t => {
  const h = fixture(t, 'evaluation_required');
  h.staff.permissionsFor = () => ({ has: () => true });
  for (const result of [status('evaluation_required', { revision: 'legacy' }), { code: 'busy' }, { code: 'unconfigured' }]) {
    h.opts.bridge.status = async () => result;
    await tickWatcher(h.opts);
  }
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.archived, []);
});

test('reconcile changed guidance on the original card after restart without a second send', async t => {
  const h = fixture(t, 'evaluation_required');
  await tickWatcher(h.opts);
  assert.equal(h.sent[0].channel, 'thread');
  h.opts.bridge.status = async () => status('qualification_discrepancy');
  await tickWatcher(h.opts);
  assert.equal(h.sent.length, 1);
  assert.equal(h.edits.length, 1);
  assert.doesNotMatch(JSON.stringify(h.edits[0]), /discrepancy|trainee|Record Training/i);
  assert.equal(h.edits[0].content, null);
  assert.equal(h.cache()[id].messageId, 'message');
});

test('an ambiguous dispatch stays reserved across repeated polls, restart and destination changes', async t => {
  t.mock.method(console, 'warn', () => {});
  const h = fixture(t, 'evaluation_required');
  let attempts = 0;
  let before;
  h.thread.send = async () => {
    attempts++;
    before = h.cache()[id];
    throw new Error('uncertain');
  };
  await tickWatcher(h.opts);
  await tickWatcher(h.opts);
  h.thread.locked = true;
  await tickWatcher({ ...h.opts, client: { ...h.opts.client } });
  h.opts.bridge.status = async () => status('ordinary');
  await tickWatcher({ ...h.opts, client: { ...h.opts.client } });
  assert.equal(attempts, 1);
  assert.deepEqual(before, { channelId: 'thread', reserved: true });
  assert.equal(h.disk.flushed, true);
  assert.deepEqual(h.cache()[id], before);
  assert.equal(h.sent.length, 0);
});

test('a failed cache write after delivery leaves the original reservation untouched', async t => {
  t.mock.method(console, 'warn', () => {});
  const h = fixture(t, 'ordinary');
  const send = h.staff.send;
  h.staff.send = async payload => {
    h.disk.denied = true;
    return send(payload);
  };
  await tickWatcher(h.opts);
  assert.deepEqual(h.cache()[id], { channelId: 'staff', reserved: true });
  h.disk.denied = false;
  await tickWatcher({ ...h.opts, client: { ...h.opts.client } });
  assert.equal(h.sent.length, 1);
  assert.equal(h.edits.length, 0);
});

test('corrupt, uncertain and unwritable cache states never allow dispatch', async t => {
  t.mock.method(console, 'warn', () => {});
  const h = fixture(t, 'ordinary');
  for (const body of ['{', '[]', 'null', '{"Other":{"channelId":"staff"}}', '{"Other":{"channelId":"staff","reserved":true,"messageId":"message"}}']) {
    h.disk.stored = body;
    await tickWatcher(h.opts);
    assert.equal(h.disk.stored, body);
  }
  h.disk.stored = '{}';
  h.disk.denied = true;
  await tickWatcher(h.opts);
  h.disk.denied = false;
  h.disk.failAt = h.disk.renames + 1;
  await tickWatcher(h.opts);
  assert.equal(h.sent.length, 0);
});

test('no wider fallback access or re-routing to a reassigned pilot', async t => {
  t.mock.method(console, 'warn', () => {});
  const h = fixture(t, 'evaluation_required');
  h.thread.locked = true;
  h.opts.reviewerRoles = ['wrong-role'];
  await tickWatcher(h.opts);
  assert.equal(h.sent.length, 0);
  h.opts.reviewerRoles = [staffRole];
  await tickWatcher(h.opts);
  assert.equal(h.sent[0].channel, 'staff');
  h.opts.bridge.status = async () => status('ordinary');
  h.opts.db.query = async () => [[{ ...report, pilot_id: '5432', user_id: '91' }]];
  h.opts.reviewerRoles = [];
  await tickWatcher(h.opts);
  assert.equal(h.sent.length, 1);
  assert.equal(h.edits.length, 0);
});

test('the background status budget rotates even when no safe channel exists', async t => {
  t.mock.method(console, 'warn', () => {});
  const h = fixture(t, 'ordinary');
  h.opts.fallbackChannelId = null;
  h.opts.db.query = async () => [Array.from({ length: 10 }, (_, n) => ({ ...report, pirep_id: id + n }))];
  const seen = [];
  h.opts.bridge.status = async reportId => { seen.push(reportId); return status('ordinary', { pirep_id: reportId }); };
  await tickWatcher(h.opts);
  assert.equal(seen.length, 6);
  await tickWatcher(h.opts);
  assert.equal(new Set(seen).size, 10);
  assert.equal(h.sent.length, 0);
});

test('signed status uses the existing HTTPS action and never retries an assessment as a decision', async () => {
  const requested = [];
  const bridge = createPirepBridge({ baseUrl: 'https://example.test', secret: '1'.repeat(64), fetchImpl: async (url, options) => {
    requested.push([url, Object.keys(options.headers), JSON.parse(options.body)]);
    return new Response(JSON.stringify(status('qualification_discrepancy')), { status: 200 });
  } });
  assert.deepEqual(await bridge.status(id), status('qualification_discrepancy'));
  assert.equal(requested[0][0], 'https://example.test/api/vuscgcustom/pirep-review/status');
  assert.ok(requested[0][1].includes('X-VUSCG-Signature'));
  assert.deepEqual(requested[0][2], { pirep_id: id });
  assert.deepEqual(await bridge.status('unsafe/id'), { code: 'invalid' });
  assert.equal(requested.length, 1);
});

test('a qualification hold and correction lead to one signed approval of the original 93-minute report', async () => {
  let corrected = false;
  let accepted = false;
  let minutes = 0;
  const messages = [];
  const ctx = {
    roles: { COMMAND_STAFF_ROLE_ID: 'command' },
    db: {
      query: async sql => sql.includes('p.vuscg_review_revision') ? [[report]] : [[{ pilot_id: 1234 }]],
      execute: async () => [[{ id, state: accepted ? 2 : 1, deleted_at: null }]],
    },
    bridge: createPirepBridge({ baseUrl: 'https://example.test', secret: '1'.repeat(64), fetchImpl: async (url, request) => {
      const body = JSON.parse(request.body);
      assert.equal(body.pirep_id, id);
      const response = (code, state, http) => new Response(JSON.stringify({ code, pirep_id: id, revision, state }), { status: http });
      if (url.endsWith('/status')) return new Response(JSON.stringify(status('qualification_discrepancy')));
      assert.equal(body.revision, revision);
      assert.equal(body.action, 'approve');
      if (!corrected) return response('training_record_required', 1, 409);
      if (accepted) return response('not_pending', 2, 409);
      accepted = true;
      minutes += report.flight_time;
      return response('changed', 2, 200);
    } }),
  };
  const click = () => handlePirepButton({ ...ctx, interaction: {
    customId: `pirep:a:${id}:${token}`, user: { id: '123456789012345677', tag: 'Reviewer' }, client: { user: { id: 'bot' } },
    guild: { members: { fetch: async () => ({ roles: { cache: new Set(['command']) } }) } },
    message: { author: { id: 'bot' }, embeds: [{ footer: { text: 'PIREP: ' + id } }] },
    deferUpdate: async () => {}, followUp: async payload => messages.push(payload), editReply: async payload => messages.push(payload),
  } });
  await click();
  assert.equal(minutes, 0);
  assert.ok(!labels(messages[0]).includes('Record Training'));
  assert.match(messages[1].content, /qualification/);
  corrected = true;
  await Promise.all([click(), click()]);
  assert.equal(minutes, 93);
  assert.ok(messages.slice(2).every(card => labels(card).join() === 'View'));
});

test('review guidance is fresh, private, staff-only and never decides the report', async () => {
  let allowed = false;
  const replies = [];
  let reads = 0;
  const ctx = {
    roles: { INSTRUCTOR_PILOT_ROLE_ID: 'ip' }, db: { query: async () => [[report]] },
    bridge: { status: async () => { reads++; return status('qualification_discrepancy'); }, decide: assert.fail },
    interaction: {
      customId: `pirep:g:${id}:${token}`, user: { id: 'reviewer' }, client: { user: { id: 'bot' } },
      guild: { members: { fetch: async () => ({ roles: { cache: new Set(allowed ? ['ip'] : []) } }) } },
      message: { author: { id: 'bot' }, embeds: [{ footer: { text: 'PIREP: ' + id } }] },
      deferUpdate: async () => {}, editReply: async () => {}, followUp: async payload => replies.push(payload), reply: assert.fail,
    },
  };
  await handlePirepButton(ctx);
  assert.equal(reads, 0);
  allowed = true;
  await handlePirepButton({ ...ctx, interaction: { ...ctx.interaction } });
  assert.equal(reads, 1);
  assert.ok(replies.every(item => item.flags === MessageFlags.Ephemeral));
  assert.match(replies[1].content, /qualification/i);
  assert.match(replies[1].content, /\/operations-center\/training-center\/legacy\?pilot=75/);
  assert.doesNotMatch(replies[1].content, /Record Training|trainee/i);
});
