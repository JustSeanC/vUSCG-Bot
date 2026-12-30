const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { Client, ActivityType, GatewayIntentBits, GatewayOpcodes } = require('discord.js');
const { WebSocketShard } = require('@discordjs/ws');

// Run the real entry point and discord.js login with no environment, database, sockets or workers.
async function boot(t, release) {
  const packets = [];
  let login;
  let shard;
  class OfflineClient extends Client {
    login() {
      t.after(() => this.destroy());
      this.rest.get = async () => ({ url: 'wss://example.invalid', shards: 1, session_start_limit: { remaining: 1 } });
      this.options.ws.buildStrategy = manager => ({
        destroy() {},
        spawn() {},
        connect() {
          shard = new WebSocketShard({ options: manager.options, waitForIdentify() {} }, 0);
          shard.send = packet => packets.push(JSON.parse(JSON.stringify(packet)));
          shard.waitForEvent = async () => {};
          return shard.identify();
        },
      });
      login = super.login('synthetic');
      return login;
    }
  }
  const modules = {
    'discord.js': { Client: OfflineClient, GatewayIntentBits, ActivityType },
    './utils/botRelease': release,
    './utils/databasePool': { createStrictPool: () => ({}) },
    './utils/dispatchInteraction': { dispatcher: () => () => {} },
    dotenv: { config() {} },
    fs: { readdirSync: () => [] },
  };
  runInNewContext(readFileSync(require.resolve('../index'), 'utf8'), {
    require: name => modules[name] ?? {},
    process: { env: { CREW_VERSION: '0.9.8', DESKTOP_VERSION: '0.7.1', npm_package_version: '1.0.0' } },
  });
  await login;
  return { packets, shard };
}

test('#78 Pickles identifies with its own version on startup and reconnect', async t => {
  const release = require('../utils/botRelease');
  assert.match(release.version, /^0\.\d+\.\d+[a-z]?$/);
  const { packets, shard } = await boot(t, release);
  await shard.resume({ sessionId: 'synthetic', sequence: 1 });
  await shard.identify();
  assert.deepEqual(packets.map(p => p.op), [GatewayOpcodes.Identify, GatewayOpcodes.Resume, GatewayOpcodes.Identify]);
  for (const { d } of [packets[0], packets[2]]) {
    assert.deepEqual(d.presence.activities, [{ type: ActivityType.Watching, name: `vUSCG • Bot v${release.version}` }]);
    assert.equal(d.presence.status, 'online');
  }
});

test('#78 emergency suffixes clear on feature and major releases and return on rollback', async t => {
  for (const version of ['0.7.2a', '0.7.2z', '0.7.3', '0.7.3a', '0.8.0', '0.7.3a']) {
    const { packets } = await boot(t, { version });
    assert.deepEqual(packets[0].d.presence.activities, [{ type: ActivityType.Watching, name: `vUSCG • Bot v${version}` }]);
  }
});
