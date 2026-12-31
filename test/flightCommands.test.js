const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { Response } = require('node-fetch');
const { MessageFlags } = require('discord.js');
const { createFlightCommandBridge } = require('../utils/flightCommandBridge');
const { dispatcher } = require('../utils/dispatchInteraction');
const { acknowledge, runInteraction } = require('../utils/interactionResponses');
const manual = require('../commands/manualpirep');
const move = require('../commands/moveaircraft');
const location = require('../commands/location');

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
      id: requestId, user: { id: pilotId }, guildId: 'test-guild',
      inGuild: () => true, isButton: () => false, isChatInputCommand: () => true,
      options: {
        getString: key => values[key] ?? null, getNumber: key => values[key] ?? null,
        getBoolean: key => values[key] ?? null, getInteger: key => values[key] ?? null,
      },
      guild: { members: { fetch: async ({ force }) => {
        assert.equal(force, true);
        assert.equal(calls[0][0], 'defer');
        return { roles: { cache: new Set(isStaff === true ? ['instructor'] : isStaff || []) } };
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

test('location uses the scoped signed read and privately renders the actual reserving CID', async () => {
  const ctx = context({ search: 'c0042' }, { code: 'observed', outcome: { aircraft: [
    { registration: 'C0042', availability: 'Reserved by C0013 (awaiting filing)' },
  ] } }, false);
  ctx.db = { query: async (sql) => sql.includes('FROM aircraft') ?
    [[{ registration: 'C0042', icao: 'H60', status: 'A', airport_id: 'KAST' }]] : [[{ pilot_id: 99 }]] };
  await location.execute(ctx);
  assert.equal(ctx.calls[0][1].flags, MessageFlags.Ephemeral);
  assert.deepEqual(ctx.calls.find(([operation]) => operation === 'location')[1], {
    request_id: requestId, discord_id: pilotId, registrations: ['C0042'],
  });
  const embed = ctx.calls.find(([type]) => type === 'edit')[1].embeds[0].toJSON();
  assert.equal(embed.fields.find(field => field.name === 'Availability').value, 'Reserved by C0013 (awaiting filing)');
  assert.match(embed.fields.find(field => field.name === 'Status').value, /Active/);
});

test('location prefers the exact tail, keeps zeros and reads history for only the resolved aircraft', async () => {
  for (const [search, candidates, fleet, chosen] of [
    [' 6608 ', ['6608', 'C6608'], ['c6608'], 0],
    ['c0066', ['C0066', '0066'], ['0066'], 0],
    ['6608', ['6608', 'C6608'], ['C6608', '6608', 'C6608'], 1],
    ['c6608', ['C6608', '6608'], ['6608', 'C6608'], 1],
    ['c-0066', ['C-0066'], ['C-0066'], 0],
    ['c30j', ['C30J'], ['C30J'], 0],
  ]) {
    const tail = fleet[chosen];
    const ctx = context({ search }, { code: 'observed', outcome: { aircraft: [
      { registration: tail.toUpperCase(), availability: 'Unavailable' },
    ] } }, false);
    const queries = [];
    ctx.db = { query: async (sql, args) => {
      queries.push([sql, args]);
      return sql.includes('FROM aircraft')
        ? [fleet.map((registration, index) => ({ id: index + 10, registration, status: index === chosen ? 'M' : 'A' }))]
        : [[]];
    } };
    await location.execute(ctx);
    assert.deepEqual(queries[0][1], [candidates]);
    assert.match(queries[1][0], /p\.aircraft_id = \?/);
    assert.deepEqual(queries[1][1], [chosen + 10]);
    assert.deepEqual(ctx.calls[1][1].registrations, [tail.toUpperCase()]);
    const embed = ctx.calls[2][1].embeds[0].toJSON();
    assert.equal(embed.title, 'Aircraft: ' + tail);
    assert.equal(embed.fields.find(field => field.name === 'Availability').value, 'Unavailable');
  }
});

test('duplicate exact or alternate tails stop location before reading history or reservations', async () => {
  for (const fleet of [['6608', 'C6608', '6608'], ['C6608', 'c6608']]) {
    const ctx = context({ search: '6608' }, {}, false);
    let reads = 0;
    ctx.db = { query: async () => { reads++; return [fleet.map(registration => ({ registration }))]; } };
    await location.execute(ctx);
    assert.equal(reads, 1);
    assert.deepEqual(ctx.calls.map(([type]) => type), ['defer', 'edit']);
    assert.equal(ctx.calls[0][1].flags, MessageFlags.Ephemeral);
    assert.match(ctx.calls[1][1].content, /More than one aircraft.*staff/);
  }
});

test('a type search still falls through and requests availability for the stored tails', async () => {
  const ctx = context({ search: 'c30j' }, { code: 'observed', outcome: { aircraft: [
    { registration: 'C0042', availability: 'Available' },
  ] } }, false);
  ctx.db = { query: async sql => sql.includes('WHERE icao = ?') ? [[{ registration: 'c0042', status: 'A' }]] : [[]] };
  let page;
  ctx.interaction.editReply = async ({ embeds }) => {
    page = embeds[0].toJSON();
    return { createMessageComponentCollector: () => ({ on() {} }) };
  };
  await location.execute(ctx);
  assert.deepEqual(ctx.calls[1][1].registrations, ['C0042']);
  assert.equal(page.title, 'Aircraft Type: C30J');
  assert.match(page.description, /c0042.*Available/);
});

test('a signed location result omits private identities when denied and never retries a lost read as a write', async () => {
  const calls = [];
  const send = createFlightCommandBridge({ baseUrl: 'https://fixture.test', manualSecret, moveSecret,
    fetchImpl: async (url, options) => {
      calls.push(new URL(url).pathname);
      const headers = options.headers;
      const digest = createHmac('sha256', manualSecret)
        .update(['POST', new URL(url).pathname, headers['X-VUSCG-Timestamp'], headers['X-VUSCG-Nonce'], options.body].join('\n')).digest('hex');
      assert.equal(digest, headers['X-VUSCG-Signature']);
      throw new Error('synthetic request failure');
    } });
  assert.deepEqual(await send('location', { request_id: requestId, discord_id: pilotId,
    registrations: ['C0042'] }), { code: 'uncertain' });
  assert.deepEqual(calls, ['/api/vuscgcustom/discord-flight/location']);
  const ctx = context({ search: 'C0042' }, { code: 'identity' }, false);
  ctx.db = { query: async (sql) => sql.includes('FROM aircraft') ?
    [[{ registration: 'C0042', status: 'A' }]] : [[{ pilot_id: 99 }]] };
  await location.execute(ctx);
  const embed = ctx.calls.find(([type]) => type === 'edit')[1].embeds[0].toJSON();
  assert.equal(embed.fields.find(field => field.name === 'Availability').value, 'Availability not verified');
});

test('an unavailable aircraft gives a private next step without retrying another tail', async () => {
  const ctx = context({ registration: '0042', dep: 'KAAA', arr: 'KBBB', time: '90' }, { code: 'aircraft' }, false);
  await manual.execute(ctx);
  assert.deepEqual(ctx.calls.map(([type]) => type), ['defer', 'manual', 'edit']);
  assert.match(ctx.calls[2][1].content, /\/location .*6608 or C6608.*leading zeros.*availability and your permissions/);
});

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
    assert.equal(body.pilot_number, undefined);
    assert.equal(ctx.calls[0][1].flags, MessageFlags.Ephemeral);
    assert.match(ctx.calls.find(([type]) => type === 'edit')[1].content, /actual.*\n[\s\S]*Pending review[\s\S]*Not applied/);
    assert.deepEqual(ctx.calls.find(([type]) => type === 'notice')[1].allowedMentions, { parse: [] });
  }
});

test('manual filing and movement send the typed tail once and announce the confirmed registration', async () => {
  for (const [command, operation, outcome] of [
    [manual, 'manual', { pirep_id: 'actual', pilot_number: '100', state: 1, credited: false,
      distance: null, aircraft_status: 'A', pilot_movement: 'pending', aircraft_movement: 'pending' }],
    [move, 'move', { from: 'KPIE', to: 'KTPA', status_before: 'A', status_after: 'A' }],
  ]) {
    for (const [typed, requested, confirmed] of [
      [' 6608 ', '6608', 'C6608'], ['c6608', 'C6608', '6608'], ['0066', '0066', 'C0066'],
      ['c-6608', 'C-6608', 'C-6608'], ['6608', '6608', '6608'],
    ]) {
      const ctx = context({ registration: typed, time: '45', dep: 'KPIE', arr: 'KTPA', airport: 'KTPA' });
      const sent = [];
      ctx.flightBridge = createFlightCommandBridge({ baseUrl: 'https://fixture.test', manualSecret, moveSecret,
        fetchImpl: async (url, options) => {
          sent.push([new URL(url).pathname, JSON.parse(options.body).registration]);
          return new Response(JSON.stringify({ code: 'committed', request_id: requestId,
            outcome: { ...outcome, registration: confirmed } }));
        } });
      await command.execute(ctx);
      assert.deepEqual(sent, [['/api/vuscgcustom/discord-flight/' + operation, requested]]);
      assert.deepEqual(ctx.calls.map(([type]) => type), ['defer', 'edit', 'notice']);
      for (const [, message] of ctx.calls.slice(1)) assert.ok(message.content.includes('**' + confirmed + '**'));
    }
  }
});

test('a different tail or lost zero cannot confirm a write or send a notice', async () => {
  for (const [typed, returned] of [['0066', 'C66'], ['C-6608', '6608'], ['6608', 'C6609'], ['6608', null]]) {
    const ctx = context({ registration: typed, time: '45', dep: 'KPIE', arr: 'KTPA' });
    const paths = [];
    ctx.flightBridge = createFlightCommandBridge({ baseUrl: 'https://fixture.test', manualSecret, moveSecret,
      fetchImpl: async url => {
        paths.push(new URL(url).pathname.split('/').pop());
        return new Response(JSON.stringify({ code: 'committed', request_id: requestId, outcome: {
          registration: returned, pirep_id: 'actual', pilot_number: '100', state: 1, credited: false,
          distance: null, aircraft_status: 'A', pilot_movement: 'pending', aircraft_movement: 'pending',
        } }));
      } });
    await manual.execute(ctx);
    assert.deepEqual(paths, ['manual', 'status']);
    assert.deepEqual(ctx.calls.map(([type]) => type), ['defer', 'edit']);
    assert.match(ctx.calls.at(-1)[1].content, /could not be confirmed/);
  }
});

test('staff filing keeps same-airport endpoints and leaves relocation disabled', async () => {
  const input = { time: '40', registration: 'c42', dep: 'kpie', arr: 'kpie', pilot: 4201,
    route: 'SENSITIVE ROUTE', notes: 'SENSITIVE NOTES' };
  const result = { code: 'committed', outcome: {
    pirep_id: 'fixture', pilot_number: '4201', state: 2, credited: true,
    distance: 0, aircraft_status: 'A', pilot_movement: 'declined', aircraft_movement: 'declined',
  } };
  const admin = context(input, result, ['command']);
  await manual.execute(admin);
  const [, body] = admin.calls.find(([type]) => type === 'manual');
  assert.deepEqual([body.discord_id, body.pilot_number, body.dep, body.arr, body.relocate],
    [pilotId, 4201, 'KPIE', 'KPIE', false]);
  assert.doesNotMatch(admin.calls.at(-1)[1].content, /SENSITIVE/);
  const instructor = context(input, result);
  await manual.execute(instructor);
  assert.deepEqual(instructor.calls.map(([type]) => type), ['defer', 'edit']);
  const relocate = context({ ...input, relocate: true }, result, ['command']);
  await manual.execute(relocate);
  assert.deepEqual(relocate.calls.map(([type]) => type), ['reply']);
});

test('ordinary same-airport filing uses its own linked identity and default relocation', async () => {
  const ctx = context({ time: '25', registration: 'c42', dep: 'kpie', arr: 'kpie' }, { code: 'airport' }, false);
  ctx.interaction.guild.members.fetch = async () => assert.fail('Self-filing must not need a staff role');
  await manual.execute(ctx);
  assert.deepEqual(ctx.calls.map(([type]) => type), ['defer', 'manual', 'edit']);
  const request = ctx.calls[1][1];
  assert.deepEqual([request.discord_id, request.dep, request.arr, request.relocate], [pilotId, 'KPIE', 'KPIE', true]);
  assert.equal(Object.hasOwn(request, 'pilot_number'), false);
  assert.match(ctx.calls[2][1].content, /could not find a requested airport/);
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
  assert.deepEqual(committed.calls.map(([type]) => type), ['defer', 'move', 'edit', 'notice']);
  assert.match(committed.calls[2][1].content, /\*\*A\*\* → \*\*M\*\*/);
});

test('move acknowledges a missing gateway member before staff lookup and deduplicates the interaction', async () => {
  const ctx = context({ registration: 'C42', airport: 'KTPA' }, { code: 'uncertain' });
  ctx.interaction.commandName = 'moveaircraft';
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const fetchMember = ctx.interaction.guild.members.fetch;
  ctx.interaction.guild.members.fetch = async options => {
    const member = await fetchMember(options);
    await waiting;
    return member;
  };
  const dispatch = dispatcher({ commands: { moveaircraft: move }, roles: ctx.roles,
    guildId: ctx.interaction.guildId, context: ctx, pilotOpsPrefix: 'pilot-ops:' });
  const run = dispatch(ctx.interaction);
  await dispatch({ ...ctx.interaction });
  assert.deepEqual(ctx.calls.map(([type]) => type), ['defer']);
  release();
  await run;
  assert.deepEqual(ctx.calls.map(([type]) => type), ['defer', 'move', 'edit']);
});

test('a failed live Discord role check gives a safe retry instruction without writing', async () => {
  const ctx = context({ registration: 'C42', airport: 'KTPA' }, {});
  ctx.interaction.guild.members.fetch = async () => { throw Object.assign(new Error('synthetic-token'), { status: 503 }); };
  await move.execute(ctx);
  assert.deepEqual(ctx.calls.map(([type]) => type), ['defer', 'edit']);
  assert.match(ctx.calls.at(-1)[1].content, /Try again when Discord is available/);
});

test('ambiguous or expired initial acknowledgments cannot produce a second response or leak request details', async () => {
  for (const code of [10062, 40060, 'ECONNRESET']) {
    const secret = 'synthetic-interaction-token';
    const errors = [];
    let attempts = 0;
    const interaction = {
      reply: async () => assert.fail('No second initial response'),
      deferReply: async () => {
        attempts++;
        throw Object.assign(new Error(secret), { code, status: 400, url: '/interactions/' + secret,
          requestBody: { headers: { Authorization: secret } } });
      },
    };
    await runInteraction(interaction, 'Fixture command', () => acknowledge(interaction, 'deferReply'),
      { warn: (...args) => errors.push(args) });
    assert.equal(attempts, 1);
    assert.deepEqual(errors, [['Fixture command', { code, status: 400, response: 'deferReply', acknowledged: false }]]);
    assert.doesNotMatch(JSON.stringify(errors), /synthetic-interaction-token|Authorization|requestBody/i);
  }
});

test('component failures keep shared messages intact and modal openers acknowledge only once', async () => {
  const log = { warn() {} };
  const prompts = [];
  const button = {
    deferUpdate: async () => {},
    editReply: async () => assert.fail('Shared message must remain intact'),
    followUp: async body => prompts.push(body),
  };
  await runInteraction(button, 'Fixture button', async () => {
    await acknowledge(button, 'deferUpdate');
    throw new Error('Synthetic service failure');
  }, log);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].flags, MessageFlags.Ephemeral);

  let opened = 0;
  const modalButton = { showModal: async () => { opened++; }, reply: async () => assert.fail('Modal already shown') };
  await runInteraction(modalButton, 'Fixture modal', async () => {
    await acknowledge(modalButton, 'showModal', {});
    await acknowledge(modalButton, 'reply', {});
  }, log);
  assert.equal(opened, 1);
});
