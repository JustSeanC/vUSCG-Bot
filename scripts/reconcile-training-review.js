// Run in the existing service directory with its verified watcher stopped.
// One report on private stdin. No gateway login, commands, decisions or batch scan.
const fs = require('node:fs');
const { Client, ClientUser, Routes } = require('discord.js');
const { createStrictPool } = require('../utils/databasePool');
const { validPirepId } = require('../utils/pirepBridge');
const { reconcileTrainingReview } = require('../utils/pendingPireps');

async function run(mode, report, env) {
  if (!validPirepId(report) || !['check', 'deliver'].includes(mode)) return 'invalid';
  if (![env.CLIENT_ID, env.GUILD_ID, env.TRAINING_CHANNEL_ID, env.INSTRUCTOR_PILOT_ROLE_ID]
    .every(id => /^[1-9]\d{15,19}$/.test(id ?? '')) ||
    !env.DISCORD_TOKEN || !env.DB_NAME || !env.DB_USER || !env.DB_HOST || !env.PIREP_BRIDGE_URL) return 'configuration';
  if (!fs.lstatSync('pending_pireps_cache.json').isFile()) return 'cache-unverified';
  const client = new Client({ intents: [], rest: { retries: 0, timeout: 8000, rejectOnRateLimit: () => true } });
  let db, locked = false;
  try {
    if (mode === 'deliver') {
      fs.writeFileSync('pending_training_repair.lock', '', { flag: 'wx', mode: 0o600 });
      locked = true;
    }
    client.rest.setToken(env.DISCORD_TOKEN);
    const own = await client.rest.get(Routes.user());
    if (own.id !== env.CLIENT_ID || !own.bot) return 'identity-unverified';
    client.user = new ClientUser(client, own);
    db = createStrictPool({ host: env.DB_HOST, user: env.DB_USER, password: env.DB_PASSWORD,
      database: env.DB_NAME, timezone: 'Z', connectionLimit: 1 });
    return await reconcileTrainingReview({ client, db, guildId: env.GUILD_ID, trainingChannelId: env.TRAINING_CHANNEL_ID,
      fallbackChannelId: env.PENDING_PIREP_FALLBACK_CHANNEL_ID, pirepBaseUrl: env.PIREP_BASE_URL || env.PIREP_BRIDGE_URL },
    report, mode);
  } finally {
    if (locked) fs.unlinkSync('pending_training_repair.lock');
    await db?.end();
    await client.destroy();
  }
}

if (require.main === module) {
  require('dotenv').config({ quiet: true });
  const mode = process.argv.length === 3 && process.argv[2].startsWith('--') ? process.argv[2].slice(2) : '';
  run(mode, fs.readFileSync(0, 'utf8').trim(), process.env).catch(() => 'unverified').then(result => {
    console.log(JSON.stringify({ result }));
    if (!['ready', 'found', 'verified', 'confirmed', 'not-pending', 'not-outstanding'].includes(result)) process.exitCode = 1;
  });
}
