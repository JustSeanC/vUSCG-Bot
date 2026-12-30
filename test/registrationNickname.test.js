const test = require('node:test');
const assert = require('node:assert/strict');
const syncRanks = require('../rankSync');
const { onboard } = require('../utils/registration/onboarding');

test('activation and hourly rank sync agree on the Ensign nickname and preserve Cadet', async () => {
  const job = {
    step: 'nickname', pilotId: '2000', name: 'Example Pilot', userId: '12', discordId: '990000000000000001',
    actorPilotId: '1100', actorDiscordId: '990000000000000002', activatedAt: '2026-01-01T00:00:00Z',
  };
  const pilot = { id: job.userId, pilot_id: job.pilotId, name: job.name, rank_id: 12, state: 1, verified: 1 };
  const cache = new Map();
  const guild = { id: '990000000000000003', members: { cache, fetch: async ({ user } = {}) => cache.get(user) } };
  const bridge = { commandRole: '990000000000000004' };
  const cadet = '1174513529253007370';
  const writes = [];
  const trainee = { id: job.discordId, guild, user: { tag: 'example' }, roles: { cache: new Set([cadet]) },
    setNickname: async name => { writes.push(name); trainee.nickname = name; } };
  cache.set(job.discordId, trainee);
  cache.set(job.actorDiscordId, { id: job.actorDiscordId, guild, user: {}, roles: { cache: new Set([bridge.commandRole]) } });
  const links = [{ pilot_id: job.pilotId, discord_id: job.discordId },
    { pilot_id: job.actorPilotId, discord_id: job.actorDiscordId }];
  const db = {
    execute: async (sql, [id]) => [sql.includes('FROM users') ? [pilot] : links.filter(link => link.pilot_id === id)],
    query: async (sql, params) => {
      if (sql.includes('FROM discord_links')) return [links];
      assert.match(sql, /FROM users WHERE state IN \(1,3\) AND pilot_id >= \?/);
      assert.deepEqual(params, [2000]);
      return [[pilot]];
    },
  };
  await onboard({ db, guild, bridge }, job);
  await onboard({ db, guild, bridge }, job);
  assert.equal(trainee.nickname, 'C2000 ENS Example P');
  await syncRanks({ guilds: { fetch: async () => guild } }, db, guild.id);
  assert.deepEqual(writes, ['C2000 ENS Example P']);
  assert.deepEqual([...trainee.roles.cache], [cadet]);

  pilot.rank_id = 13;
  await assert.rejects(onboard({ db, guild, bridge }, job));
  assert.equal(writes.length, 1);
});
