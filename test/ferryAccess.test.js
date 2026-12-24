const test = require('node:test');
const assert = require('node:assert/strict');
const { Client, ChannelType, PermissionFlagsBits: P } = require('discord.js');
const { checkFerryAccess } = require('../scripts/check-ferry-access');

const guild = '991000000000000001';
const bot = '991000000000000002';
const room = '991000000000000003';
const role = '991000000000000004';
const pin = 1n << 51n;
const env = { GUILD_ID: guild, CLIENT_ID: bot, DISCORD_TOKEN: 'fixture-only', OC_NOTICE_WORKER_ENABLED: 'true' };

function fixture() {
  const client = new Client({ intents: [] });
  const state = { gets: [], subject: bot, member: bot, channels: [{ id: room, name: 'ferry-list' }],
    channel: { guild_id: guild, id: room, type: ChannelType.GuildText, name: 'ferry-list',
      permission_overwrites: [{ id: guild, type: 0, allow: '0', deny: String(pin) },
        { id: role, type: 0, allow: String(pin), deny: '0' }] },
    pages: [{ items: [], has_more: false }] };
  client.rest = { setToken: token => assert.equal(token, env.DISCORD_TOKEN),
    get: async (path, options) => {
      state.gets.push([path, options?.query?.get('before')]);
      if (path === '/users/@me') return { id: state.subject, bot: true };
      if (path === '/guilds/' + guild) return { id: guild, roles: [
        { id: guild, permissions: String(P.ViewChannel | P.ReadMessageHistory | P.SendMessages | P.EmbedLinks) },
        { id: role, permissions: '0' },
      ] };
      if (path === '/guilds/' + guild + '/members/' + bot) return { user: { id: state.member, bot: true }, roles: [role] };
      if (path === '/guilds/' + guild + '/channels') return state.channels;
      if (path === '/channels/' + room) return state.channel;
      if (path === '/channels/' + room + '/messages/pins') return state.pages.shift();
      throw Error('Unknown request');
    } };
  return { state, check: settings => checkFerryAccess(client, { ...env, ...settings }) };
}

test('ferry access uses only GETs for the configured bot and unique destination and redacts every message', async () => {
  const { check, state } = fixture();
  const at = '2026-12-17T12:02:00Z';
  const item = id => ({ pinned_at: at, message: { id, pinned: true, channel_id: room, content: 'private' } });
  state.pages = [{ items: [item('991000000000000005')], has_more: true },
    { items: [item('991000000000000006')], has_more: false }];
  assert.deepEqual(await check(), { worker: true, pins: false, cleanup: false,
    permissions: { view: true, history: true, send: true, embed: true, pin: true, manageMessages: false },
    pinCount: 2, freePins: 248 });
  assert.equal(state.gets.length, 7);
  assert.equal(state.gets.at(-1)[1], at);
});

test('ferry access refuses a changed identity, ambiguous channel or lack of history before counting pins', async () => {
  for (const change of [
    s => { s.subject = guild; }, s => { s.member = guild; }, s => { s.channels = []; },
    s => { s.channels.push({ name: 'ferry-list', id: guild }); }, s => { s.channel.guild_id = bot; },
    s => { s.channel.type = ChannelType.GuildForum; },
    s => { s.channel.permission_overwrites.push({ id: bot, type: 1, deny: String(P.ReadMessageHistory), allow: '0' }); },
  ]) {
    const { state, check } = fixture();
    change(state);
    const result = await check();
    assert.ok(result.unverified);
    assert.ok(!state.gets.some(([path]) => path.endsWith('pins')));
    assert.doesNotMatch(JSON.stringify(result), /991000|fixture-only/);
  }
  const { check, state } = fixture();
  assert.equal((await check({ GUILD_ID: '' })).unverified, 'service configuration');
  assert.equal(state.gets.length, 0);
});

test('ferry access reports missing pin authority independently and withholds ambiguous capacity', async () => {
  const { check, state } = fixture();
  state.channel.permission_overwrites.push({ id: bot, type: 1, deny: String(pin), allow: String(P.ManageMessages) });
  state.pages = [{ items: [], has_more: true }];
  const result = await check();
  assert.equal(result.permissions.pin, false);
  assert.equal(result.permissions.manageMessages, true);
  assert.equal(result.unverified, 'pin count');
  assert.equal(result.freePins, undefined);
});
