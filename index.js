const { Client, GatewayIntentBits, ActivityType } = require('discord.js');
const botRelease = require('./utils/botRelease');
const { createStrictPool } = require('./utils/databasePool');
const fetch = require('node-fetch');
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const turf = require('@turf/turf');
const { startInstructionWorker } = require('./utils/training/instructionDelivery');
const { startGraduationWorker } = require('./utils/training/graduation');
const { startManagedAwards } = require('./utils/training/managedAwards');
const { handleQuestion, questionsEnabled } = require('./utils/training/reviewQuestions');
const { handlePirepTraining } = require('./utils/training/pirepSignoff');
const { prefix: pilotOpsPrefix, handle: handlePilotOps } = require('./utils/training/operationsDiscord');
const { startPendingPirepWatcher, handlePirepButton } = require('./utils/pendingPireps');
const flavorTexts = require('./flavorTexts.json');
const syncRanks = require('./rankSync');
const { startActivity90DayReporter } = require('./utils/activity90Day');
const { loadTour } = require('./utils/cgas');
const cgasConfig = require('./config/cgasStations');
const { startCgasTourChecker } = require('./utils/cgasTourChecker');
const { runAviationTours, hasBaseline } = require('./utils/aviationTourAchievements');
const { startOperationsNotices } = require('./utils/operationsNotices');
const { startRegistration } = require('./utils/registration/worker');

const commands = require('./commands');
const { dispatcher } = require('./utils/dispatchInteraction');
const { logFailure } = require('./utils/interactionResponses');


// ---------- Load Geo Bounds ----------
const geoBounds = {};
try {
  fs.readdirSync('./geo_bounds').forEach(file => {
    if (file.endsWith('.json')) {
      const baseCode = path.basename(file, '.json').toUpperCase();
      geoBounds[baseCode] = JSON.parse(fs.readFileSync(`./geo_bounds/${file}`, 'utf8'));
    }
  });
  console.log(`✅ Loaded geo bounds for: ${Object.keys(geoBounds).join(', ')}`);
} catch (e) {
  console.warn('⚠️ Could not load ./geo_bounds (folder missing or unreadable). Mission polygon checks may not work.');
}

// ---------- Discord Client ----------
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  // Discord retains presence on resume. Each fresh Identify carries it again.
  presence: {
    activities: [{ type: ActivityType.Watching, name: `vUSCG • Bot v${botRelease.version}` }],
  },
});

// ---------- Database Pool ----------
const db = createStrictPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  // phpVMS timestamps and all activity boundary calculations are UTC.
  timezone: 'Z',
});

// ---------- Helpers ----------
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Check if point is inside ANY polygon in a FeatureCollection
 */
function isPointInAnyPolygon(lat, lon, featureCollection) {
  if (!featureCollection?.features?.length) return true;
  const point = turf.point([lon, lat]);
  return featureCollection.features.some(feature => turf.booleanPointInPolygon(point, feature));
}

// ----- API Usage Tracking -----
function loadApiUsage() {
  try {
    const data = fs.readFileSync('./api_usage.json', 'utf8');
    return JSON.parse(data);
  } catch (err) {
    logFailure('Could not load API usage file', err);
    return { date: "", count: 0 };
  }
}

function saveApiUsage(data) {
  try {
    fs.writeFileSync('./api_usage.json', JSON.stringify(data, null, 2));
  } catch (err) {
    logFailure('Could not save API usage file', err);
  }
}

async function logApiUsageIfNeeded(discordClient) {
  const usage = loadApiUsage();
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD

  if (usage.date !== today) {
    usage.date = today;
    usage.count = 0;
  }

  usage.count++;
  saveApiUsage(usage);

  console.log(`📈 API calls today: ${usage.count}/100`);

  if (usage.count === 90) {
    try {
      const channel = await discordClient.channels.fetch('1219417224352235591'); // API warning channel
      await channel.send('⚠️ **Warning: IsItWater API usage has exceeded 90 calls today. Approaching limit (100/day).**');
    } catch (err) {
      logFailure('Could not send API usage alert', err);
    }
  }
}

/**
 * IsItWater check with smart skipping if close to base (< 2NM)
 */
async function checkIfWaterSmart(baseLat, baseLon, checkLat, checkLon) {
  const apiKey = process.env.RAPIDAPI_KEY;

  const toRadians = degrees => degrees * (Math.PI / 180);
  const R = 3440.1; // Earth radius in NM

  const dLat = toRadians(checkLat - baseLat);
  const dLon = toRadians(checkLon - baseLon);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(baseLat)) * Math.cos(toRadians(checkLat)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const distanceNM = R * c;

  console.log(`📏 Distance from base: ${distanceNM.toFixed(2)} NM`);

  if (distanceNM < 2) {
    console.log('✅ Close to base. Skipping API check.');
    return true;
  }

  try {
    // Throttle API call slightly to avoid per-second limit
    await sleep(1500);

    // Log API usage
    await logApiUsageIfNeeded(client);

    const url = `https://isitwater-com.p.rapidapi.com/?latitude=${checkLat}&longitude=${checkLon}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'x-rapidapi-host': 'isitwater-com.p.rapidapi.com',
        'x-rapidapi-key': apiKey,
      },
    });

    const data = await response.json();

    if (typeof data.water === 'boolean') {
      console.log(`🌊 IsItWater: (${checkLat}, ${checkLon}) = ${data.water ? 'WATER' : 'LAND'}`);
      return data.water;
    } else {
      console.warn('Unexpected IsItWater response shape');
      return false;
    }
  } catch (error) {
    logFailure('IsItWater request failed', error);
    return false;
  }
}

// ---------- Ready / Background Tasks ----------
client.once('ready', () => {
  console.log(`✅ Bot is online as ${client.user.tag}`);
  startOperationsNotices(client, db, {
    enabled: process.env.OC_NOTICE_WORKER_ENABLED,
    ferryPins: process.env.OC_NOTICE_FERRY_PINS_ENABLED,
    trainingAppointments: process.env.OC_NOTICE_TRAINING_APPOINTMENTS_ENABLED,
    trainingExamLimits: process.env.OC_NOTICE_TRAINING_EXAM_LIMITS_ENABLED,
    trainingQuestions: questionsEnabled() ? 'true' : 'false',
    trainingCertificates: process.env.OC_NOTICE_TRAINING_CERTIFICATES_ENABLED,
    ferryPinCleanup: process.env.OC_NOTICE_FERRY_PIN_CLEANUP_ENABLED,
    origin: process.env.OC_NOTICE_ORIGIN,
    secret: process.env.OC_NOTICE_SERVICE_SECRET,
    environment: process.env.OC_NOTICE_ENVIRONMENT,
    guild: process.env.GUILD_ID,
    trainingParent: process.env.TRAINING_CHANNEL_ID,
  });

  // Handle PIREP button interactions
  startGraduationWorker(client, db, process.env.GUILD_ID);
  startManagedAwards(client, db, process.env.GUILD_ID);
  startInstructionWorker(client, db, process.env.GUILD_ID);
  startRegistration(client, db);
  startPendingPirepWatcher({
    client,
    db,
    guildId: process.env.GUILD_ID,
    trainingChannelId: process.env.TRAINING_CHANNEL_ID || '1174748570948223026',
    pirepBaseUrl: process.env.PIREP_BASE_URL || 'https://crew.vuscg.com/pireps',
    vatsimStatsBaseUrl: process.env.VATSIM_STATS_BASE_URL || 'https://stats.vatsim.net/stats',
    fallbackChannelId: process.env.PENDING_PIREP_FALLBACK_CHANNEL_ID || null,
    pollSeconds: process.env.PIREP_WATCHER_POLL_SECONDS || 60,
  });
  // Start daily 90-day activity reporting
  startActivity90DayReporter({
    client,
    db,
    channelId: '1507352324194959360',
  });
  const cgasSettings = {
    guildId: process.env.GUILD_ID,
    channelId: process.env.CGAS_TOUR_CHANNEL_ID,
    roleId: process.env.CGAS_TOUR_ROLE_ID || null,
    awardId: process.env.CGAS_TOUR_AWARD_ID || null,
    intervalSeconds: process.env.CGAS_TOUR_CHECK_INTERVAL_SECONDS || 300,
  };
  if (process.env.AVIATION_DUAL_TOURS_ENABLED === 'true') {
    startCgasTourChecker({
      client, db,
      settings: {
        guildId: cgasSettings.guildId,
        intervalSeconds: cgasSettings.intervalSeconds,
        cgas: cgasSettings,
        base: {
          channelId: process.env.BASE_TOUR_CHANNEL_ID,
          roleId: process.env.BASE_TOUR_ROLE_ID || null,
          awardId: process.env.BASE_TOUR_AWARD_ID || null,
        },
      },
    }, runAviationTours);
  } else {
    startCgasTourChecker({
      client, db, tour: loadTour(cgasConfig), settings: cgasSettings,
      pauseIntake: hasBaseline,
    });
  }

  const runRankSync = () => syncRanks(client, db, process.env.GUILD_ID)
    .catch(error => logFailure('Rank sync failed', error));
  void runRankSync();
  setInterval(runRankSync, 60 * 60 * 1000);
});


// ---------- Command Dispatcher ----------
client.on('interactionCreate', dispatcher({
  commands, guildId: process.env.GUILD_ID, pilotOpsPrefix, handlePilotOps, handleQuestion, handlePirepTraining, handlePirepButton,
  roles: {
    COMMAND_STAFF_ROLE_ID: process.env.COMMAND_STAFF_ROLE_ID,
    INSTRUCTOR_PILOT_ROLE_ID: process.env.INSTRUCTOR_PILOT_ROLE_ID,
  },
  context: {
    client, db, geoBounds, flavorTexts,
    helpers: { sleep, checkIfWaterSmart, isPointInAnyPolygon, logApiUsageIfNeeded },
  },
}));
client.on('error', error => logFailure('Discord client error', error));

// ---------- Login ----------
client.login(process.env.DISCORD_TOKEN).catch(error => {
  logFailure('Discord login failed', error);
  client.destroy();
  process.exitCode = 1;
});
