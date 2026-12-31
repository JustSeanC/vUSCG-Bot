const { acknowledge, privateReply, runInteraction, logFailure } = require('../utils/interactionResponses');
const { createFlightCommandBridge, registrationCandidates } = require('../utils/flightCommandBridge');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags } = require('discord.js');

function statusSortWeight(codeRaw) {
  const code = (codeRaw || '').toUpperCase();

  // Desired order:
  // A (Active) -> M (Maintenance) -> S (Stored) -> R/C (Retired/Scrapped) -> Unknown
  switch (code) {
    case 'A': return 0;
    case 'M': return 1;
    case 'S': return 2;
    case 'R': return 3;
    case 'C': return 3;
    default:  return 4;
  }
}


function statusInfo(codeRaw) {
  const code = (codeRaw || '').toUpperCase();

  switch (code) {
    case 'A': return { label: 'Active', emoji: '🟢', code: 'A' };
    case 'M': return { label: 'Maintenance', emoji: '🛠️', code: 'M' };
    case 'S': return { label: 'Stored', emoji: '📦', code: 'S' };
    case 'R': return { label: 'Retired', emoji: '🪦', code: 'R' };
    case 'C': return { label: 'Scrapped', emoji: '🗑️', code: 'C' };
    default:  return { label: 'Unknown', emoji: '❔', code: code || '?' };
  }
}


function formatMinutesHHMM(totalMinutes) {
  const mins = Math.max(0, parseInt(totalMinutes, 10) || 0);
  const h = Math.floor(mins / 60);
  const m = String(mins % 60).padStart(2, '0');
  return `${h}:${m}`;
}

async function reservationLabels(interaction, rows, invoke) {
  const registrations = [...new Set(rows.map(row => row.registration.toUpperCase()))];
  const result = await invoke('location', {
    request_id: interaction.id,
    discord_id: interaction.user.id,
    registrations,
  });
  return new Map(result.code === 'observed'
    ? result.outcome.aircraft.map(row => [row.registration, row.availability]) : []);
}

async function handlePagination(interaction, dataRows, title, formatRow, invoke) {
  const pageSize = 10;
  let page = 0;

  const generateEmbed = async (page, requester) => {
    const start = page * pageSize;
    const end = start + pageSize;
    const slice = dataRows.slice(start, end);
    const labels = await reservationLabels(requester, slice, invoke);

    return new EmbedBuilder()
      .setTitle(title)
      .setDescription(slice.map(row => formatRow(row) + ' | ' +
        (labels.get(row.registration.toUpperCase()) ?? 'Availability not verified')).join('\n'))
      .setFooter({ text: `Page ${page + 1} of ${Math.ceil(dataRows.length / pageSize)}` })
      .setColor('Blue');
  };

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('prev')
      .setLabel('⬅️ Previous')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(true),
    new ButtonBuilder()
      .setCustomId('next')
      .setLabel('➡️ Next')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(dataRows.length <= pageSize)
  );

  const message = await interaction.editReply({
    embeds: [await generateEmbed(page, interaction)],
    components: [row],
  });

  const collector = message.createMessageComponentCollector({ time: 5 * 60 * 1000 });

  collector.on('collect', i => runInteraction(i, 'Aircraft locations pagination failed', async () => {
    if (i.user.id !== interaction.user.id) {
      return privateReply(i, 'Only the original requester can use these buttons.');
    }

    if (i.customId === 'next' && page < Math.floor((dataRows.length - 1) / pageSize)) page++;
    else if (i.customId === 'prev' && page > 0) page--;

    const newRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('prev')
        .setLabel('⬅️ Previous')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(page === 0),
      new ButtonBuilder()
        .setCustomId('next')
        .setLabel('➡️ Next')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(page >= Math.floor((dataRows.length - 1) / pageSize))
    );

    const requestedPage = page;
    await acknowledge(i, 'deferUpdate');
    const embed = await generateEmbed(requestedPage, i);
    if (requestedPage !== page) return;
    await i.editReply({
      embeds: [embed],
      components: [newRow],
    });
  }));

  collector.on('end', async () => {
    try {
      await message.edit({ components: [] });
    } catch {
      console.warn('⚠️ Could not remove buttons after timeout.');
    }
  });
}

module.exports = {
  name: 'location',

  async execute(ctx) {
    const { interaction, db } = ctx;
    const invoke = ctx.flightBridge ?? createFlightCommandBridge();

    const input = interaction.options.getString('search').trim().toUpperCase();

    await acknowledge(interaction, 'deferReply', { flags: MessageFlags.Ephemeral });
    try {

      // 1) Resolve the full fleet before checking availability. An exact tail always wins.
      const candidates = registrationCandidates(input);
      const [regRows] = await db.query(
        `SELECT id, registration, airport_id, hub_id, status, flight_time, icao
         FROM aircraft
         WHERE deleted_at IS NULL AND BINARY UPPER(registration) IN (?)`,
        [candidates]
      );

      const matches = candidates.map(tail => regRows.filter(row => row.registration.toUpperCase() === tail))
        .find(rows => rows.length > 0);
      if (matches?.length > 1) {
        return interaction.editReply({ content: 'More than one aircraft matches this registration. Ask staff to check the fleet.' });
      }
      if (matches) {
        const ac = matches[0];
        const hours = ac.flight_time != null ? (ac.flight_time / 60).toFixed(1) : '0.0';
        const s = statusInfo(ac.status);
        const labels = await reservationLabels(interaction, [ac], invoke);

        const [recentPireps] = await db.query(
          `SELECT p.submitted_at, p.dpt_airport_id, p.arr_airport_id, p.flight_time, u.pilot_id
           FROM pireps p
           LEFT JOIN users u ON u.id = p.user_id
           WHERE p.aircraft_id = ? AND p.submitted_at IS NOT NULL AND p.deleted_at IS NULL
           ORDER BY p.submitted_at DESC, p.created_at DESC
           LIMIT 3`,
          [ac.id]
        );

        const recentActivity = recentPireps.length
          ? recentPireps.map((p, idx) => {
              const suffix = String(p.pilot_id ?? '');
              const cid = /^C?[0-9]+$/.test(suffix) ? (suffix.startsWith('C') ? suffix : `C${suffix}`) : 'Unknown CID';
              const from = p.dpt_airport_id || 'UNK';
              const to = p.arr_airport_id || 'UNK';
              const time = formatMinutesHHMM(p.flight_time);
              return `${idx + 1}. **${cid}** • ${from} → ${to} • **${time}**`;
            }).join('\n')
          : 'No filed PIREPs found for this aircraft.';

        const embed = new EmbedBuilder()
          .setTitle(`Aircraft: ${ac.registration}`)
          .addFields(
            { name: 'Type', value: ac.icao || 'Unknown', inline: true },
            { name: 'Status', value: `${s.emoji} **${s.code}** — ${s.label}`, inline: true },
            { name: 'Availability', value: labels.get(ac.registration.toUpperCase()) ?? 'Availability not verified', inline: true },
            { name: 'Total Flight Time', value: `${hours} hours`, inline: true },
            { name: 'Current Location', value: ac.airport_id || 'Unknown', inline: true },
            { name: 'Home Location', value: ac.hub_id || 'Unknown', inline: true },
            { name: 'Recent Activity (Last 3 Filed PIREPs)', value: recentActivity, inline: false },
          )
          .setColor('Blue');

        return interaction.editReply({ embeds: [embed] });
      }

      // 2) Type lookup (icao)
      const [typeRows] = await db.query(
        `SELECT registration, icao, status, airport_id, hub_id
         FROM aircraft
         WHERE icao = ?
         ORDER BY registration ASC`,
        [input]
      );

      if (typeRows.length > 0) {
  // Sort: A/M/S first, Unknown mid, R/C last
  typeRows.sort((a, b) => {
    const wa = statusSortWeight(a.status);
    const wb = statusSortWeight(b.status);
    if (wa !== wb) return wa - wb;
    // tie-breakers
    const ia = (a.icao || '').localeCompare(b.icao || '');
    if (ia !== 0) return ia;
    return (a.registration || '').localeCompare(b.registration || '');
  });

  return handlePagination(
    interaction,
    typeRows,
    `Aircraft Type: ${input}`,
    ac => {
      const s = statusInfo(ac.status);
      const cur = ac.airport_id || 'UNK';
      const code = (ac.status || '').toUpperCase();

      // For R/C omit home
      if (code === 'R' || code === 'C') {
        return `• **${ac.registration}** — ${s.emoji} ${s.code} | Cur: **${cur}**`;
      }

      const home = ac.hub_id || 'UNK';
      return `• **${ac.registration}** — ${s.emoji} ${s.code} | Cur: **${cur}** | Home: **${home}**`;
    }, invoke
  );
}


      // 3) Airport lookup (current location airport_id)
      const [airportRows] = await db.query(
        `SELECT registration, icao, status, airport_id, hub_id
         FROM aircraft
         WHERE airport_id = ?
         ORDER BY icao ASC, registration ASC`,
        [input]
      );

      if (airportRows.length > 0) {
  // Sort: A/M/S first, Unknown mid, R/C last
  airportRows.sort((a, b) => {
    const wa = statusSortWeight(a.status);
    const wb = statusSortWeight(b.status);
    if (wa !== wb) return wa - wb;
    // tie-breakers
    const ia = (a.icao || '').localeCompare(b.icao || '');
    if (ia !== 0) return ia;
    return (a.registration || '').localeCompare(b.registration || '');
  });

  return handlePagination(
    interaction,
    airportRows,
    `Aircraft Currently at: ${input}`,
    ac => {
      const s = statusInfo(ac.status);
      const type = ac.icao || 'UNK';
      const code = (ac.status || '').toUpperCase();

      // For R/C omit home
      if (code === 'R' || code === 'C') {
        return `• **${ac.registration}** (${type}) — ${s.emoji} ${s.code}`;
      }

      const home = ac.hub_id || 'UNK';
      return `• **${ac.registration}** (${type}) — ${s.emoji} ${s.code} | Home: **${home}**`;
    }, invoke
  );
}


      // 4) Nothing found
      await interaction.editReply({
        content: `❌ No aircraft found matching **${input}**.`,
      });

    } catch (err) {
      logFailure('❌ Error fetching location info:', err);
      await interaction.editReply({
        content: '❌ An error occurred while fetching location info.',
      });
    }
  },
};
