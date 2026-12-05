const { escapeMarkdown } = require('discord.js');
const { createFlightCommandBridge, commandFailure, sendCommandNotice } = require('../utils/flightCommandBridge');

function parseTimeToMinutes(inputRaw) {
  const s = String(inputRaw).trim().toLowerCase();

  // H:MM format (e.g., 1:30)
  const hm = s.match(/^(\d{1,3})\s*:\s*([0-5]?\d)$/);
  if (hm) {
    const h = parseInt(hm[1], 10);
    const m = parseInt(hm[2], 10);
    return h * 60 + m;
  }

  // 90m
  const mins = s.match(/^(\d{1,4})\s*m$/);
  if (mins) return parseInt(mins[1], 10);

  // 1.5h or 1h
  const hoursWithH = s.match(/^(\d+(\.\d+)?)\s*h$/);
  if (hoursWithH) return Math.round(parseFloat(hoursWithH[1]) * 60);

  // Decimal number with a dot -> treat as hours (1.25)
  if (/^\d+(\.\d+)$/.test(s)) {
    return Math.round(parseFloat(s) * 60);
  }

  // Plain integer -> treat as minutes (90)
  if (/^\d{1,4}$/.test(s)) {
    return parseInt(s, 10);
  }

  return null; // invalid
}
function formatMinutesHHMM(totalMinutes) {
  const m = Math.max(0, parseInt(totalMinutes, 10) || 0);
  const h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0');
  return `${String(h).padStart(2, '0')}:${mm}`;
}

module.exports = {
  name: 'manualpirep',

  async execute({ interaction, client, flightBridge = createFlightCommandBridge() }) {
    const options = interaction.options;
    const registration = options.getString('registration', true).trim().toUpperCase();
    const dep = options.getString('dep', true).trim().toUpperCase();
    const arr = options.getString('arr', true).trim().toUpperCase();
    const minutes = parseTimeToMinutes(options.getString('time', true));
    const route = options.getString('route')?.trim() || null;
    const notes = options.getString('notes')?.trim() || null;
    const distance = options.getNumber('distance_nm') ?? null;
    const relocate = options.getBoolean('relocate') ?? true;
    if (!minutes || minutes > 2000) {
      return interaction.reply({ content: '❌ Invalid flight time. Use **90**, **90m**, **1.5**, **1.5h**, or **1:30**.', ephemeral: true });
    }
    if (!/^[A-Z0-9-]{1,16}$/.test(registration) || ![dep, arr].every(airport => /^[A-Z0-9]{2,5}$/.test(airport)) ||
        (distance !== null && (!Number.isFinite(distance) || distance < 0 || distance > 5000)) ||
        (route?.length ?? 0) > 500 || (notes?.length ?? 0) > 500) {
      return interaction.reply({ content: '❌ Check the registration, airports, distance (0–5000 NM), and route/notes (500 characters each).', ephemeral: true });
    }

    await interaction.deferReply({ ephemeral: true });
    const result = await flightBridge('manual', {
      request_id: interaction.id, discord_id: interaction.user.id,
      registration, dep, arr, minutes, route, notes, distance, relocate,
    });
    if (result.code !== 'committed') return interaction.editReply({ content: commandFailure(result) });
    const outcome = result.outcome;
    const approval = { 1: 'Pending review', 2: 'Accepted', 6: 'Rejected' }[outcome.state];
    const relocation = { moved: 'Moved', unchanged: 'Already at destination', held: 'Held by native movement policy',
      pending: 'Awaiting native acceptance', declined: 'Not requested', rejected: 'Report rejected' };
    const summary = [
      `**C${outcome.pilot_number}** · PIREP \`${outcome.pirep_id}\``,
      `• Aircraft: **${registration}** (${outcome.aircraft_status})`,
      `• Airports: **${dep} → ${arr}**`,
      `• Time: **${formatMinutesHHMM(minutes)}**${outcome.distance == null ? '' : ` | Distance: **${outcome.distance} NM**`}`,
      `• Review: **${approval}** | Native credit: **${outcome.credited ? 'Applied' : 'Not applied'}**`,
      `• Pilot: ${relocation[outcome.pilot_movement]} | Aircraft: ${relocation[outcome.aircraft_movement]}`,
    ].join('\n');
    await sendCommandNotice(client, process.env.MANUAL_PIREP_CHANNEL_ID || '1219417084652556348', interaction.id,
      ['✈️ **Manual PIREP Filed**', summary, route && `• Route: ${escapeMarkdown(route)}`, notes && `• Notes: ${escapeMarkdown(notes)}`]
        .filter(Boolean).join('\n'));
    return interaction.editReply({ content: `✅ Manual PIREP filed.\n${summary}`, allowedMentions: { parse: [] } });
  },
};
