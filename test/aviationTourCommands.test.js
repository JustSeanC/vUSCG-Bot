const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { afterEach, beforeEach, test } = require('node:test');
const { MessageFlags } = require('discord.js');
const commands = require('../commands/aviationTours');
const metadata = require('../commands/metadata');
const help = require('../commands/help');

let originalGate;
beforeEach(() => {
  originalGate = process.env.AVIATION_DUAL_TOURS_ENABLED;
  process.env.AVIATION_DUAL_TOURS_ENABLED = 'true';
});
afterEach(() => {
  if (originalGate === undefined) delete process.env.AVIATION_DUAL_TOURS_ENABLED;
  else process.env.AVIATION_DUAL_TOURS_ENABLED = originalGate;
});

const roles = { COMMAND_STAFF_ROLE_ID: 'command', INSTRUCTOR_PILOT_ROLE_ID: 'instructor' };
const noStaff = () => false;
let nextInteractionId = 100000000000000000n;

function interactionFixture({ pilotId, targetUser } = {}) {
  const collector = new EventEmitter();
  const edits = [];
  const acknowledges = [];
  const interaction = {
    id: String(nextInteractionId++),
    user: { id: 'requester' },
    options: { getInteger: () => pilotId, getUser: () => targetUser },
    deferReply: async body => { acknowledges.push(body); },
    editReply: async body => { edits.push(body); return { createMessageComponentCollector: () => collector }; },
  };
  async function navigate(user = interaction.user) {
    let denial;
    const button = {
      id: String(nextInteractionId++), user, customId: 'fixture:next',
      deferUpdate: async () => {},
      editReply: async body => { edits.push(body); },
      reply: async body => { denial = body; },
    };
    await collector.listeners('collect')[0](button);
    return denial;
  }
  return { interaction, acknowledges, edits, navigate };
}

const pilot = { id: 1, pilot_id: '0042', name: 'Avery Very Private' };
const arrivals = ['KAST', 'AST', 'DCA', 'VQQ', 'MOB', 'LDR'].map(code =>
  ({ user_id: pilot.id, code, first_visit: '2026-12-01 08:00:00', last_visit: '2026-12-01 08:00:00' }));

function dbFixture({ receiptTourId } = {}) {
  return { query: async (sql, params) => {
    if (sql.includes('FROM discord_links')) return [[{ pilot_id: pilot.pilot_id }]];
    if (sql.includes('FROM users')) return [[pilot]];
    if (sql.includes('FROM pireps')) {
      assert.match(sql, /p\.state = \? AND p\.deleted_at IS NULL/);
      assert.match(sql, /p\.arr_airport_id IN/);
      assert.deepEqual(params.slice(0, 2), [pilot.id, 2]);
      return [arrivals.filter(arrival => params.includes(arrival.code))];
    }
    if (sql.includes('FROM bot_aviation_tour_completions') && receiptTourId && params.includes(receiptTourId)) {
      return [[{ user_id: pilot.id, completed_at: '2025-01-01 00:00:00' }]];
    }
    if (/bot_(?:aviation|cgas)_/.test(sql)) return [[]];
    assert.fail(`Unexpected database query: ${sql}`);
  } };
}

function embedOf(fixture) {
  return fixture.edits.at(-1).embeds[0].toJSON();
}

test('both tour progress views count accepted arrival aliases once and keep distinct denominators', async () => {
  for (const [name, title, progress] of [
    ['mycgas', 'CGAS Grand Tour', '2/23'],
    ['mybases', 'Grand Base Tour', '5/26'],
  ]) {
    const fixture = interactionFixture();
    await commands[name].execute({ interaction: fixture.interaction, db: dbFixture(), hasRole: noStaff, roles });
    const embed = embedOf(fixture);
    assert.equal(fixture.acknowledges[0].flags, MessageFlags.Ephemeral);
    assert.equal(embed.title, `${title} · Avery P. (C0042)`);
    assert.match(embed.description, new RegExp(`${progress} destinations visited`));
    assert.doesNotMatch(embed.description, /Achievement recorded/);
    assert.doesNotMatch(embed.title, /Private/);
  }
});

test('a previous CGAS achievement stays visible beside current visits and does not become a Base Tour award', async () => {
  const db = dbFixture({ receiptTourId: 'cgas-grand-tour' });
  for (const name of ['mycgas', 'mybases']) {
    const fixture = interactionFixture();
    await commands[name].execute({ interaction: fixture.interaction, db, hasRole: noStaff, roles });
    const description = embedOf(fixture).description;
    if (name === 'mycgas') {
      assert.match(description, /2\/23 destinations visited/);
      assert.match(description, /Achievement recorded <t:1735689600:d>/);
    } else {
      assert.match(description, /5\/26 destinations visited/);
      assert.doesNotMatch(description, /Achievement recorded/);
    }
  }
});

test('progress target options and tour leaderboards preserve staff-only access', async () => {
  const deniedDb = { query: async () => assert.fail('Denied lookup reached the database') };
  for (const name of ['mycgas', 'mybases', 'cgasleaderboard', 'baseleaderboard']) {
    const fixture = interactionFixture({ pilotId: 42 });
    await commands[name].execute({ interaction: fixture.interaction, db: deniedDb, roles, hasRole: noStaff });
    assert.equal(fixture.acknowledges[0].flags, MessageFlags.Ephemeral);
    assert.match(fixture.edits[0], /Only Command Staff and Instructor Pilots/);
  }

  for (const [name, staffRole, progress] of [
    ['cgasleaderboard', roles.COMMAND_STAFF_ROLE_ID, '2/23'],
    ['baseleaderboard', roles.INSTRUCTOR_PILOT_ROLE_ID, '5/26'],
  ]) {
    const fixture = interactionFixture();
    await commands[name].execute({ interaction: fixture.interaction, db: dbFixture(), roles, hasRole: role => role === staffRole });
    assert.equal(fixture.acknowledges[0].flags, MessageFlags.Ephemeral);
    assert.match(embedOf(fixture).description, new RegExp(`Avery P\\. \\(C0042\\)\\*\\* — ${progress}`));
    assert.doesNotMatch(embedOf(fixture).description, /Very Private/);
  }
});

test('directory lists active and historical tour membership and restricts pagination to requester', async () => {
  for (const [name, count] of [['cgastour', 23], ['bases', 26]]) {
    const fixture = interactionFixture();
    await commands[name].execute({ interaction: fixture.interaction });
    assert.match(embedOf(fixture).description, new RegExp(`${count} required destinations`));
    assert.equal(fixture.acknowledges[0].flags, MessageFlags.Ephemeral);
    const denial = await fixture.navigate({ id: 'different-pilot' });
    assert.match(denial.content, /Only the requester/);
    assert.equal(denial.flags, MessageFlags.Ephemeral);
    assert.equal(fixture.edits.length, 1);
    for (let page = 1; page < Math.ceil(count / 8); page++) await fixture.navigate();
    const pages = fixture.edits.map(edit => edit.embeds[0].toJSON().description).join('\n');
    assert.match(pages, /CGAS Washington\*\* \(KDCA \/ DCA\)/);
    if (name === 'bases') {
      assert.match(pages, /Washington.*Active · CGAS Grand Tour and Grand Base Tour/);
      assert.match(pages, /San Diego.*Retired \(historical stop\) · Grand Base Tour/);
      assert.match(pages, /HITRON Jacksonville.*Active · Grand Base Tour/);
      assert.match(pages, /ATC Mobile.*Active · Grand Base Tour/);
    } else {
      assert.doesNotMatch(pages, /San Diego|HITRON Jacksonville|ATC Mobile/);
    }
  }
});

test('tour command definitions retain original names and staff target options', () => {
  for (const name of ['mycgas', 'cgasleaderboard', 'cgastour', 'bases', 'mybases', 'baseleaderboard']) {
    assert.equal(commands[name].definition.toJSON().name, name);
    assert.equal(metadata[name].access, name.endsWith('leaderboard') ? 'staffOrInstructor' : 'member');
  }
  for (const name of ['mycgas', 'mybases']) {
    assert.deepEqual(commands[name].definition.toJSON().options.map(option => option.name), ['user', 'pilot_id']);
  }
});


test('default-off keeps the legacy 26-stop CGAS commands and hides new private commands', async () => {
  delete process.env.AVIATION_DUAL_TOURS_ENABLED;
  const db = dbFixture({ receiptTourId: 'cgas-grand-tour' });
  for (const name of ['mycgas', 'cgasleaderboard']) {
    const fixture = interactionFixture();
    await commands[name].execute({ interaction: fixture.interaction, db, roles, hasRole: () => true });
    assert.equal(fixture.acknowledges[0].flags, MessageFlags.Ephemeral);
    assert.match(embedOf(fixture).description, /5\/26/);
    assert.doesNotMatch(embedOf(fixture).description, /Achievement recorded/);
  }
  const deniedDb = { query: async () => assert.fail('Unavailable command reached the database') };
  for (const name of ['cgastour', 'bases', 'mybases', 'baseleaderboard']) {
    const fixture = interactionFixture();
    await commands[name].execute({ interaction: fixture.interaction, db: deniedDb, roles, hasRole: () => true });
    assert.equal(fixture.acknowledges[0].flags, MessageFlags.Ephemeral);
    assert.match(fixture.edits[0], /unavailable/);
  }
  const fixture = interactionFixture();
  await help.execute({ interaction: fixture.interaction, roles, hasRole: () => true });
  const entries = embedOf(fixture).fields.map(field => field.value).join('\n');
  assert.match(entries, /\/mycgas\b/);
  assert.match(entries, /\/cgasleaderboard\b/);
  assert.doesNotMatch(entries, /\/(?:cgastour|bases|mybases|baseleaderboard)\b/);
});
