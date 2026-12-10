const { EmbedBuilder, MessageFlags, SlashCommandBuilder } = require('discord.js');
const { catalog, legacyCgas, cgasGrandTour, grandBaseTour } = require('../config/aviationTours');
const { readTourAchievements } = require('../utils/aviationTourAchievements');
const { loadTour, matchStations } = require('../utils/cgas');
const { BATCH_SIZE, abbreviatedPilotName, fetchPilotVisits } = require('../utils/cgasTourChecker');
const { acknowledge, logFailure } = require('../utils/interactionResponses');
const { sendEphemeralPages } = require('../utils/pagination');
const { isStaff, resolveCommandPilot, parseUtc } = require('../utils/pilotStats');

const STATION_PAGE_SIZE = 8;
const LEADERBOARD_PAGE_SIZE = 10;
const databaseError = 'The pilot database could not be queried. Please try again later.';

const dualTourCommands = new Set(['cgastour', 'bases', 'mybases', 'baseleaderboard']);
const unavailable = 'Dual-tour commands are unavailable. Use /mycgas to check your current CGAS Tour progress.';

function dualToursEnabled() {
  return process.env.AVIATION_DUAL_TOURS_ENABLED === 'true';
}

function isTourCommandAvailable(name) {
  return dualToursEnabled() || !dualTourCommands.has(name);
}

function loadCommandTour(definition) {
  return loadTour(dualToursEnabled() ? definition : legacyCgas);
}

function formatDate(value) {
  const date = parseUtc(value);
  return date && Number.isFinite(date.getTime()) ? `<t:${Math.floor(date.getTime() / 1000)}:d>` : '—';
}

function pilotLabel(pilot) {
  return `${abbreviatedPilotName(pilot.name)} (C${pilot.pilot_id})`;
}

function stationLabel(station) {
  return `**${station.name}** (${station.airportCodes.join(' / ')})`;
}

function pageEmbed(title, description, page, pageCount) {
  return {
    embeds: [new EmbedBuilder().setColor(0x1f8b4c).setTitle(title)
      .setDescription(description).setFooter({ text: `Page ${page + 1}/${pageCount}` })],
    allowedMentions: { parse: [] },
  };
}

function progressCommand(name, definition) {
  return {
    name,
    definition: new SlashCommandBuilder().setName(name).setDescription(`Show your ${definition.name} progress`)
      .addUserOption(option => option.setName('user').setDescription('Staff: linked Discord member to view'))
      .addIntegerOption(option => option.setName('pilot_id').setDescription('Staff: public numeric vUSCG Pilot ID').setMinValue(1)),
    async execute({ interaction, db, hasRole, roles }) {
      await acknowledge(interaction, 'deferReply', { flags: MessageFlags.Ephemeral });
      if (!isTourCommandAvailable(name)) return interaction.editReply(unavailable);
      const tour = loadCommandTour(definition);
      if (!tour.valid) return interaction.editReply(`The ${tour.name} configuration is unavailable. Please contact staff.`);

      let pilot;
      let visits;
      let achievements;
      try {
        pilot = await resolveCommandPilot(db, interaction, hasRole, roles);
        if (pilot.error === 'conflicting_targets') return interaction.editReply('Choose either `user` or `pilot_id`.');
        if (pilot.error === 'forbidden_target') return interaction.editReply('Only Command Staff and Instructor Pilots may view another pilot.');
        if (pilot.error === 'target_unlinked') return interaction.editReply('That member has no linked phpVMS pilot.');
        if (pilot.error === 'unlinked') return interaction.editReply('Link your Discord account to your pilot profile or use your assigned pilot ID in your server nickname.');
        if (pilot.error === 'missing_user') return interaction.editReply(`Pilot C${pilot.pilotId} could not be found in phpVMS.`);
        const codes = [...new Set(tour.stations.flatMap(station => station.airportCodes))];
        visits = await fetchPilotVisits(db, [pilot.id], codes);
        achievements = tour.legacy ? [] : await readTourAchievements(db, tour, [pilot.id]);
      } catch (error) {
        logFailure(`${tour.name} progress query failed:`, error);
        return interaction.editReply(databaseError);
      }

      const results = matchStations(tour.stations, visits);
      const completed = results.filter(station => station.visited).length;
      const receipt = achievements[0];
      const earned = receipt ? `\nAchievement recorded ${formatDate(receipt.completed_at)}.` : '';
      const pageCount = Math.ceil(results.length / STATION_PAGE_SIZE);
      return sendEphemeralPages(interaction, { pageCount, id: `${name}:${interaction.id}`, render: async page => {
        const lines = results.slice(page * STATION_PAGE_SIZE, (page + 1) * STATION_PAGE_SIZE).map(station =>
          `${station.visited ? '✅' : '⬜'} ${stationLabel(station)}${station.status === 'retired' ? ' · Retired (historical stop)' : ''}\nFirst: ${formatDate(station.firstVisit)} · Latest: ${formatDate(station.lastVisit)}`);
        return pageEmbed(`${tour.name} · ${pilotLabel(pilot)}`,
          `**${completed}/${results.length} destinations visited**${earned}\nAccepted PIREP arrivals count. Airport aliases count as one visit.\n\n${lines.join('\n\n')}`, page, pageCount);
      } });
    },
  };
}

async function fetchCgasLeaderboard(db, tour) {
  const codes = [...new Set(tour.stations.flatMap(station => station.airportCodes))];
  const [pilots] = await db.query('SELECT id, pilot_id, name FROM users WHERE state=1 ORDER BY id');
  const standings = [];

  for (let offset = 0; offset < pilots.length; offset += BATCH_SIZE) {
    const batch = pilots.slice(offset, offset + BATCH_SIZE);
    const ids = batch.map(pilot => pilot.id);
    const visits = await fetchPilotVisits(db, ids, codes);
    const achievements = tour.id && !tour.legacy ? await readTourAchievements(db, tour, ids) : [];
    const earned = new Set(achievements.map(receipt => String(receipt.user_id)));

    const byUser = new Map();
    for (const visit of visits) {
      const key = String(visit.user_id);
      if (!byUser.has(key)) byUser.set(key, []);
      byUser.get(key).push(visit);
    }
    for (const pilot of batch) {
      const key = String(pilot.id);
      const stations = matchStations(tour.stations, byUser.get(key) || []);
      standings.push({ ...pilot, visited: stations.filter(station => station.visited).length, earned: earned.has(key) });
    }
  }

  return standings.sort((a, b) => b.visited - a.visited || Number(a.pilot_id) - Number(b.pilot_id));
}

function leaderboardCommand(name, definition) {
  return {
    name,
    definition: new SlashCommandBuilder().setName(name).setDescription(`Staff: rank active pilots by ${definition.name} progress`),
    async execute({ interaction, db, hasRole, roles }) {
      await acknowledge(interaction, 'deferReply', { flags: MessageFlags.Ephemeral });
      if (!isTourCommandAvailable(name)) return interaction.editReply(unavailable);
      if (!isStaff(hasRole, roles)) return interaction.editReply('Only Command Staff and Instructor Pilots may view tour leaderboards.');
      const tour = loadCommandTour(definition);
      if (!tour.valid) return interaction.editReply(`The ${tour.name} configuration is unavailable. Please contact staff.`);
      let pilots;
      try {
        pilots = await fetchCgasLeaderboard(db, tour);
      } catch (error) {
        logFailure(`${tour.name} leaderboard query failed:`, error);
        return interaction.editReply(databaseError);
      }
      if (!pilots.length) return interaction.editReply('No active pilots were found.');
      const pageCount = Math.ceil(pilots.length / LEADERBOARD_PAGE_SIZE);
      return sendEphemeralPages(interaction, { pageCount, id: `${name}:${interaction.id}`, render: async page => {
        const offset = page * LEADERBOARD_PAGE_SIZE;
        const lines = pilots.slice(offset, offset + LEADERBOARD_PAGE_SIZE).map((pilot, index) => {
          let status = '';
          if (pilot.earned) status = ' · Achievement recorded';
          else if (pilot.visited === tour.stations.length) status = ' · All destinations visited';
          return `**${offset + index + 1}. ${pilotLabel(pilot)}** — ${pilot.visited}/${tour.stations.length}${status}`;
        });
        return pageEmbed(`${tour.name} · Staff Leaderboard`,
          `Ranked by distinct destinations visited.\n\n${lines.join('\n')}`, page, pageCount);
      } });
    },
  };
}

function directoryCommand(name, title, description, stations, renderStation) {
  return {
    name,
    definition: new SlashCommandBuilder().setName(name).setDescription(`List ${title} destinations`),
    async execute({ interaction }) {
      await acknowledge(interaction, 'deferReply', { flags: MessageFlags.Ephemeral });
      if (!isTourCommandAvailable(name)) return interaction.editReply(unavailable);
      const pageCount = Math.ceil(stations.length / STATION_PAGE_SIZE);
      return sendEphemeralPages(interaction, { pageCount, id: `${name}:${interaction.id}`, render: async page => {
        const lines = stations.slice(page * STATION_PAGE_SIZE, (page + 1) * STATION_PAGE_SIZE).map(renderStation);
        return pageEmbed(title, `${description}\n\n${lines.join('\n')}`, page, pageCount);
      } });
    },
  };
}

const cgasStations = new Set(cgasGrandTour.stations.map(station => station.id));
const baseStations = new Set(grandBaseTour.stations.map(station => station.id));

function directoryStation(station) {
  const tours = [cgasStations.has(station.id) && cgasGrandTour.name, baseStations.has(station.id) && grandBaseTour.name].filter(Boolean);
  const status = station.status === 'retired' ? 'Retired (historical stop)' : 'Active';
  return `${stationLabel(station)} · ${status} · ${tours.join(' and ')}`;
}

module.exports = {
  fetchCgasLeaderboard,
  isTourCommandAvailable,
  mycgas: progressCommand('mycgas', cgasGrandTour),
  mybases: progressCommand('mybases', grandBaseTour),
  cgasleaderboard: leaderboardCommand('cgasleaderboard', cgasGrandTour),
  baseleaderboard: leaderboardCommand('baseleaderboard', grandBaseTour),
  cgastour: directoryCommand('cgastour', cgasGrandTour.name,
    `Visit all **${cgasGrandTour.stations.length} required destinations**. Check your progress with /mycgas.`, cgasGrandTour.stations, stationLabel),
  bases: directoryCommand('bases', grandBaseTour.name,
    `The vUSCG aviation base directory lists **${grandBaseTour.stations.length} required destinations** for the Grand Base Tour. Check your progress with /mybases.`,
    catalog, directoryStation),
};
