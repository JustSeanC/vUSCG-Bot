// Private operator tool. Never logs a Discord client in or triggers delivery.
require('dotenv').config();
const { createStrictPool } = require('../utils/databasePool');
const { previewAviationTourTransition, historyContext } = require('../utils/aviationTourAchievements');
const { previewHistory, approveHistory } = require('../utils/aviationTourHistory');

async function main() {
  const [mode, tourId, action, cursor, confirm, digest, operator, reason] = process.argv.slice(2);
  if (!['inventory', 'preview', 'approve'].includes(mode)
      || (mode === 'approve' && confirm !== '--confirm')) {
    throw new Error('Choose inventory, preview TOUR ACTION AFTER or approve TOUR ACTION AFTER --confirm DIGEST OPERATOR REASON.');
  }
  const env = process.env;
  const db = createStrictPool({
    host: env.DB_HOST, port: Number(env.DB_PORT || 3306), user: env.DB_USER, password: env.DB_PASSWORD,
    database: env.DB_NAME, timezone: 'Z', connectionLimit: 1,
  });
  try {
    if (mode === 'inventory') return await previewAviationTourTransition(db, { baseAwardId: env.BASE_TOUR_AWARD_ID });
    const context = historyContext({
      guildId: env.GUILD_ID,
      cgas: { channelId: env.CGAS_TOUR_CHANNEL_ID, awardId: env.CGAS_TOUR_AWARD_ID },
      base: { channelId: env.BASE_TOUR_CHANNEL_ID, awardId: env.BASE_TOUR_AWARD_ID },
    });
    const request = { tourId, action, after: Number(cursor) };
    if (mode === 'preview') return await previewHistory(db, context, request);
    return await approveHistory(db, context, request, { digest, operator, reason });
  } finally { await db.end(); }
}

main().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
  console.error(error.code || error.message);
  process.exitCode = 1;
});
