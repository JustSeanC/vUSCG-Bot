const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { Response } = require('node-fetch');
const { createFlightCommandBridge } = require('../utils/flightCommandBridge');
const manual = require('../commands/manualpirep');
const move = require('../commands/moveaircraft');

const requestId = '123456789012345678';
const pilotId = '223456789012345678';
const moveSecret = 'b'.repeat(64);
const manualSecret = 'a'.repeat(64);

test('signed commands use scoped credentials and reconcile a lost response without replay', async () => {
  const calls = [];
  const send = createFlightCommandBridge({
    baseUrl: 'https://fixture.test', manualSecret, moveSecret,
    fetchImpl: async (url, options) => {
      const path = new URL(url).pathname;
      const { headers, body } = options;
      const signature = createHmac('sha256', manualSecret).update(
        ['POST', path, headers['X-VUSCG-Timestamp'], headers['X-VUSCG-Nonce'], body].join('\n')).digest('hex');
      assert.equal(headers['X-VUSCG-Signature'], signature);
      calls.push([path.split('/').pop(), headers['X-VUSCG-Nonce']]);
      if (calls.length === 1) throw new Error('lost response');
      return new Response(JSON.stringify({ code: 'committed', request_id: requestId, outcome: {
        pirep_id: 'actual', pilot_number: '100', state: 1, credited: false, aircraft_status: 'A',
        distance: null, pilot_movement: 'pending', aircraft_movement: 'pending',
      } }));
    },
  });
  assert.equal((await send('manual', { request_id: requestId })).outcome.pirep_id, 'actual');
  assert.deepEqual(calls.map(([operation]) => operation), ['manual', 'status']);
  assert.notEqual(calls[0][1], calls[1][1]);
});

function context(values, result, isStaff = true) {
  const calls = [];
  return {
    calls, roles: { COMMAND_STAFF_ROLE_ID: 'command', INSTRUCTOR_PILOT_ROLE_ID: 'instructor' },
    interaction: {
      id: requestId, user: { id: pilotId },
      options: {
        getString: key => values[key] ?? null, getNumber: key => values[key] ?? null,
        getBoolean: key => values[key] ?? null,
      },
      guild: { members: { fetch: async ({ force }) => {
        assert.equal(force, true);
        return { roles: { cache: new Set(isStaff ? ['instructor'] : []) } };
      } } },
      reply: async message => calls.push(['reply', message]),
      deferReply: async message => calls.push(['defer', message]),
      editReply: async message => calls.push(['edit', message]),
    },
    client: { channels: { fetch: async () => ({
      isTextBased: () => true, send: async message => calls.push(['notice', message]),
    }) } },
    flightBridge: async (operation, body) => { calls.push([operation, body]); return result; },
  };
}

test('manual filing parses each supported format and uses the authenticated Discord identity', async () => {
  for (const time of ['90', '90m', '1.5', '1.5h', '1:30']) {
    const ctx = context({ time, registration: 'c42', dep: 'kpie', arr: 'ktpa', relocate: false,
      distance_nm: 0, notes: '@everyone' }, { code: 'committed', outcome: {
      pirep_id: 'actual', pilot_number: '100', state: 1, credited: false,
      distance: 0, aircraft_status: 'A', pilot_movement: 'declined', aircraft_movement: 'declined',
    } });
    await manual.execute(ctx);
    const [, body] = ctx.calls.find(([type]) => type === 'manual');
    assert.equal(body.minutes, 90);
    assert.equal(body.discord_id, pilotId);
    assert.equal(body.relocate, false);
    assert.equal(body.distance, 0);
    assert.match(ctx.calls.at(-1)[1].content, /actual.*\n[\s\S]*Pending review[\s\S]*Not applied/);
    assert.deepEqual(ctx.calls.find(([type]) => type === 'notice')[1].allowedMentions, { parse: [] });
  }
});

test('move requires fresh staff roles and only notifies after committed response', async () => {
  const values = { registration: 'c42', airport: 'ktpa', reason: 'Maintenance transfer', status: 'M' };
  const denied = context(values, { code: 'committed' }, false);
  await move.execute(denied);
  assert.deepEqual(denied.calls.map(([type]) => type), ['defer', 'edit']);
  const uncertain = context(values, { code: 'uncertain' });
  await move.execute(uncertain);
  assert.deepEqual(uncertain.calls.map(([type]) => type), ['defer', 'move', 'edit']);
  const committed = context(values, { code: 'committed', outcome: {
    from: 'KPIE', to: 'KTPA', status_before: 'A', status_after: 'M',
  } });
  await move.execute(committed);
  assert.deepEqual(committed.calls.map(([type]) => type), ['defer', 'move', 'notice', 'edit']);
  assert.match(committed.calls.at(-1)[1].content, /\*\*A\*\* → \*\*M\*\*/);
});
