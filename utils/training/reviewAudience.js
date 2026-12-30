const { ChannelType, PermissionFlagsBits: P, Routes } = require('discord.js');

const snowflake = id => typeof id === 'string' && /^[1-9]\d{15,19}$/.test(id) && BigInt(id) <= 0xffffffffffffffffn;
const pageSize = 1000;
const maxPages = 20;

// A role's cached members can omit holders. Inspect raw pages before discord.js
// deduplicates IDs or filters roles through the guild cache. Keep bots in the proof.
async function readMembers(guild) {
  try {
    if (!snowflake(guild.id)) throw new Error();
    const expected = guild.memberCount;
    const result = new Map();
    let after;
    for (let page = 0; page < maxPages; page++) {
      const query = new URLSearchParams({ limit: String(pageSize) });
      if (after) query.set('after', after);
      const rows = await guild.client.rest.get(Routes.guildMembers(guild.id), { query });
      if (!Array.isArray(rows) || rows.length > pageSize) throw new Error();
      for (const { user, roles, guild_id: guildId } of rows) {
        if ((guildId !== undefined && guildId !== guild.id) || !snowflake(user.id) || user.id === guild.id ||
            (after && BigInt(user.id) <= BigInt(after)) || (user.bot !== undefined && typeof user.bot !== 'boolean') ||
            !Array.isArray(roles) || !roles.every(snowflake) || new Set(roles).size !== roles.length) throw new Error();
        result.set(user.id, { roles: roles.filter(id => id !== guild.id).sort(), bot: user.bot === true });
        after = user.id;
      }
      if (rows.length < pageSize) {
        if (!result.size || guild.memberCount !== expected || (expected !== undefined && result.size !== expected)) throw new Error();
        return result;
      }
    }
  } catch { /* Do not expose Discord responses or return a partial inventory. */ }
  throw new Error('Unable to verify server membership.');
}

// The caller supplies the freshly checked holders and destination. A private
// thread inherits its parent's permissions but also requires membership or moderation.
async function audienceCanRead(room, members, traineeId) {
  try {
    const thread = room.type === ChannelType.PrivateThread;
    if ((!thread && room.type !== ChannelType.GuildText) || !snowflake(room.guildId) || !snowflake(room.id) ||
        (thread && (room.archived !== false || room.locked !== false)) ||
        ((thread || traineeId != null) && !snowflake(traineeId)) || !Array.isArray(members) || !members.length) return false;
    const seen = new Set();
    for (const member of members) {
      if (!snowflake(member.id) || member.id === traineeId || seen.has(member.id) || member.guild.id !== room.guildId ||
          member.user.id !== member.id || member.user.bot !== false || member.pending || member.partial) return false;
      seen.add(member.id);
      const rights = room.permissionsFor(member);
      if (!rights?.has([P.ViewChannel, P.ReadMessageHistory])) return false;
      if (thread && !rights.has(P.ManageThreads)) {
        const participant = await room.members.fetch({ member: member.id, force: true, cache: false });
        if (participant?.id !== member.id || participant.partial || (participant.thread && participant.thread.id !== room.id)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = { readMembers, audienceCanRead };
