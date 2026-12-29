const { ChannelType, PermissionFlagsBits: P } = require('discord.js');

// A role mention cannot give an instructor access to a private thread.
// Verify moderator visibility or a current instructor member independently.
async function instructorCanRead(guild, room, role, roleId, participants, trainee) {
  if (!role || role.id !== roleId || role.managed) return false;
  const access = room.permissionsFor(role);
  if (!access?.has(P.ViewChannel)) return false;
  if (access.has(P.ManageThreads)) return true;
  participants ??= await room.members.fetch({ withMember: true, limit: 100 });
  const instructor = participants.find(person => person.id !== trainee && person.guildMember?.roles.cache.has(roleId));
  if (!instructor) return false;
  const member = await guild.members.fetch({ user: instructor.id, force: true });
  return member?.id === instructor.id && member.roles.cache.has(roleId);
}

async function findPrivateTrainingThreads(parent, pilotId, maxArchivePages = Infinity) {
  if (!parent?.threads || !/^\d{1,15}$/.test(String(pilotId))) return [];
  const name = `Training Case for C${pilotId}`;
  const matches = new Map();
  const collect = threads => {
    for (const thread of threads.values()) {
      if (thread.parentId === parent.id && thread.type === ChannelType.PrivateThread && thread.name === name) {
        matches.set(thread.id, thread);
      }
    }
  };

  const active = await parent.threads.fetchActive();
  collect(active.threads);
  let before;
  let pages = 0;
  do {
    if (++pages > maxArchivePages) throw new Error('Unable to verify a unique training thread within the lookup limit');
    if (matches.size > 1) return [...matches.values()];
    // Discord orders joined archived private threads by descending snowflake.
    const archived = await parent.threads.fetchArchived({ type: 'private', limit: 100, before });
    collect(archived.threads);
    if (!archived.hasMore) break;
    const next = archived.threads.last();
    if (!next || (before && BigInt(next.id) >= BigInt(before.id))) throw new Error('Training thread pagination stalled');
    before = next;
  } while (true);

  return [...matches.values()];
}

async function findTrainingThread(parent, { pilotId, discordId }, maxArchivePages) {
  if (!discordId) return null;
  const matches = await findPrivateTrainingThreads(parent, pilotId, maxArchivePages);
  if (matches.length !== 1) return null;
  const [thread] = matches;
  if (thread.locked || !(await thread.members.fetch({ member: discordId, force: true }))) return null;
  return thread;
}

async function postToTrainingThread(parent, trainee, payload, { reopen = true } = {}) {
  let thread;
  try {
    thread = await findTrainingThread(parent, trainee);
    if (!thread || (thread.archived && !reopen)) return null;
    if (thread.archived) await thread.setArchived(false, 'Post an update in the existing trainee thread');
  } catch {
    return null;
  }
  return thread.send({ ...payload, allowedMentions: { parse: [], repliedUser: false } });
}

module.exports = { findPrivateTrainingThreads, findTrainingThread, postToTrainingThread, instructorCanRead };
