// rankSync.js
// Keeps Discord roles and nicknames in sync with phpVMS rank_id values.
const { logFailure } = require('./utils/interactionResponses');
const firstSyncedPilotId = 2000;

// Map phpVMS rank_id → Discord role ID
const rankRoles = {
  14: "1412809022523834449", // O-3 LT
  15: "1412809241634410566", // O-4 LCDR
  16: "1412809285360029706", // O-5 CDR
  17: "1412809322357850255", // O-6 CAPT
};

// Map phpVMS rank_id → short title for nickname/logging
const rankTitles = {
  12: "ENS",   // O-1 Ensign
  13: "LTJG",  // O-2 LTJG
  14: "LT",    // O-3 LT
  15: "LCDR",  // O-4 LCDR
  16: "CDR",   // O-5 CDR
  17: "CAPT",  // O-6 CAPT
};

function formatRankNickname(pilot) {
  const name = String(pilot.name ?? '').trim();
  const [first, last] = name.split(/\s+/);
  return [`C${pilot.pilot_id}`, rankTitles[pilot.rank_id], first, last?.[0].toUpperCase()]
    .filter(Boolean).join(' ').slice(0, 32);
}

function findRankMember(members, links, pilotId) {
  const linked = links.filter(link => String(link.pilot_id) === String(pilotId));
  if (linked.length !== 1) return undefined;
  const discordId = String(linked[0].discord_id);
  if (links.some(link => String(link.discord_id) === discordId && String(link.pilot_id) !== String(pilotId))) {
    return undefined;
  }
  return members.get(discordId);
}

async function syncRanks(client, db, guildId) {
  const guild = await client.guilds.fetch(guildId);
  await guild.members.fetch(); // populate cache

  // Pull active (state=1) and on-leave (state=3) pilots
  const [rows] = await db.query(
    "SELECT pilot_id, rank_id, state, name, flight_time FROM users WHERE state IN (1,3) AND pilot_id >= ?",
    [firstSyncedPilotId]
  );

  const [links] = await db.query('SELECT CAST(discord_id AS CHAR) AS discord_id, pilot_id FROM discord_links');

  for (const pilot of rows) {
    try {
      const member = findRankMember(guild.members.cache, links, pilot.pilot_id);
      if (!member) {
        console.warn(`Skipping rank sync for C${pilot.pilot_id}: no unambiguous Discord account.`);
        continue;
      }

      const hours = pilot.flight_time ? (pilot.flight_time / 60).toFixed(1) : 0;
      const rankTitle = rankTitles[pilot.rank_id] || `Unknown(${pilot.rank_id})`;

      console.log(
        `🔍 Sync check → Pilot C${pilot.pilot_id} | Rank=${rankTitle} | flight_time=${pilot.flight_time || 0} mins (~${hours} hrs)`
      );

      // ------------------------
      // ROLE SYNC (O-3 to O-6)
      // ------------------------
      if (pilot.rank_id >= 14 && pilot.rank_id <= 17) {
        const desiredRole = rankRoles[pilot.rank_id];

        // Remove other O-3 → O-6 roles
        for (const roleId of Object.values(rankRoles)) {
          if (roleId !== desiredRole && member.roles.cache.has(roleId)) {
            await member.roles.remove(roleId).catch(() => {});
          }
        }

        // Add the correct rank role
        if (desiredRole && !member.roles.cache.has(desiredRole)) {
          await member.roles.add(desiredRole).catch(() => {});
          console.log(`✅ Synced ${member.user.tag} → Discord role for ${rankTitle}`);
        }
      } else {
        // If O-1 (12) or O-2 (13), ensure no O-3+ roles
        for (const roleId of Object.values(rankRoles)) {
          if (member.roles.cache.has(roleId)) {
            await member.roles.remove(roleId).catch(() => {});
            console.log(
              `🧹 Removed higher role(s) from ${member.user.tag} (rank=${rankTitle})`
            );
          }
        }
      }

      // ------------------------
      // NICKNAME SYNC
      // ------------------------
      const newNickname = formatRankNickname(pilot);

      if (member.nickname !== newNickname) {
        await member.setNickname(newNickname).catch(() => {});
        console.log(`✏️ Updated nickname for ${member.user.tag} → ${newNickname}`);
      }

    } catch (err) {
      logFailure('Could not synchronize a pilot rank', err);
    }
  }

  console.log(`[⏰ Rank Sync] Completed at ${new Date().toLocaleTimeString()}`);
}

module.exports = syncRanks;
module.exports.firstSyncedPilotId = firstSyncedPilotId;
module.exports.formatRankNickname = formatRankNickname;
module.exports.findRankMember = findRankMember;
