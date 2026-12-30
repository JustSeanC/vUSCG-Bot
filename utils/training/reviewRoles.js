const { isDeepStrictEqual: same } = require('node:util');
const managed = require('./managed');
const { instructorPrograms, instructorProgram } = require('./programPolicy');
const { ensureReviewRoles, verifiedReviewRoles } = require('./reviewRoleStore');
const { readMembers, audienceCanRead } = require('./reviewAudience');

const validId = value => typeof value === 'string' && /^[1-9]\d{16,19}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;
const maxWrites = 16;

function requireProof(condition) {
  if (!condition) throw new Error('Review roles not verified.');
}

async function assignments(bridge, guildId, instructorIds) {
  requireProof(instructorIds.length && instructorIds.length <= 64 && instructorIds.every(validId));
  const response = await bridge('reviewRoles', { guildId, instructorIds });
  requireProof(Array.isArray(response?.members) && response.members.length === instructorIds.length);
  const result = new Map();
  for (const [index, id] of instructorIds.entries()) {
    const row = response.members[index];
    requireProof(row?.id === id);
    const keys = row.programs;
    requireProof(keys === null || (Array.isArray(keys) && keys.every(instructorProgram) &&
      same(keys, [...new Set(keys)].sort())));
    result.set(id, keys);
  }
  return result;
}

async function currentMember(guild, id, expected) {
  const member = await guild.members.fetch({ user: id, force: true, cache: false });
  requireProof(member.id === id && member.guild.id === guild.id && member.user.id === id &&
    member.user.bot === false && !member.partial && !member.pending &&
    same([...member.roles.cache.keys()].filter(key => key !== guild.id).sort(), expected));
  return member;
}

// Only an existing Discord instructor with independent, signed IP authority
// can join a notification role. These roles never change teaching or room access.
function createProgramReviews({ client, guildId }, services = {}) {
  const instructor = process.env.INSTRUCTOR_PILOT_ROLE_ID;
  const command = process.env.COMMAND_STAFF_ROLE_ID;
  const inventory = services.readMembers ?? readMembers;
  const verify = services.verifiedReviewRoles ?? verifiedReviewRoles;
  const setup = services.ensureReviewRoles ?? ensureReviewRoles;
  const canRead = services.audienceCanRead ?? audienceCanRead;
  let running;
  let generation = 0;

  function ready(guild) {
    requireProof(process.env.OC_TRAINING_REVIEW_ROLES_ENABLED === 'true' && managed.enabled() &&
      validId(guildId) && guild.id === guildId && guildId === process.env.GUILD_ID && guild.client === client &&
      client.user?.bot === true && validId(client.user.id) && validId(instructor) && validId(command) &&
      instructor === process.env.INSTRUCTOR_PILOT_ROLE_ID && command === process.env.COMMAND_STAFF_ROLE_ID &&
      new Set([guildId, client.user.id, instructor, command]).size === 4);
  }

  function checkBindings(ids) {
    requireProof(ids instanceof Map && ids.size === instructorPrograms.length &&
      new Set(ids.values()).size === ids.size && instructorPrograms.every(key => validId(ids.get(key)) &&
        ![guildId, client.user.id, instructor, command].includes(ids.get(key))));
  }

  // Include former holders for removal. An unlinked member cannot trigger an edit.
  async function snapshot(guild, bindings, bridge) {
    ready(guild);
    const members = await inventory(guild);
    const candidates = new Map();
    for (const [id, { roles, bot }] of members) {
      const holds = [...bindings.values()].some(key => roles.includes(key));
      if (bot) {
        requireProof(!holds);
      } else if (holds || roles.includes(instructor)) candidates.set(id, roles);
    }
    const roster = await assignments(bridge, guildId, [...candidates.keys()]);
    return { candidates, roster };
  }

  async function refresh() {
    generation++;
    if (process.env.OC_TRAINING_REVIEW_ROLES_ENABLED !== 'true' || !managed.enabled()) return false;
    const guild = await client.guilds.fetch(guildId);
    ready(guild);
    const bridge = services.bridge ?? managed.configuredBridge();
    const staff = await guild.roles.fetch(instructor, { force: true });
    requireProof(staff?.id === instructor && staff.guild.id === guildId && !staff.managed);
    // Prove the roster source is usable before any first-run creation.
    const first = await inventory(guild);
    const instructors = [...first].filter(([, row]) => !row.bot && row.roles.includes(instructor)).map(([id]) => id);
    const active = instructors.length ? await assignments(bridge, guildId, instructors) : new Map();
    // An unresolved IP cannot authorize provisioning or block a verified former
    // holder's removal from an already bound notification role.
    const provision = [...active.values()].some(list => list !== null);
    ready(guild);
    const bindings = await (provision ? setup : verify)(guild);
    checkBindings(bindings);
    const { candidates, roster } = await snapshot(guild, bindings, bridge);
    const removals = [], additions = [];
    let unresolved = false;
    for (const [id, roles] of candidates) {
      const programs = roster.get(id);
      if (programs === null) { unresolved = true; continue; }
      for (const [key, role] of bindings) {
        const eligible = roles.includes(instructor) && programs.includes(key);
        if (eligible !== roles.includes(role)) (eligible ? additions : removals).push({ id, role, eligible });
      }
    }
    const changes = [...removals, ...additions];
    for (const { id, role, eligible } of changes.slice(0, maxWrites)) {
      // Recheck the exact target before each single-role PUT/DELETE. Never
      // replace a member's role list or retry an ambiguous write from memory.
      requireProof(same(bindings, await verify(guild)));
      const assigned = await assignments(bridge, guildId, [id]);
      requireProof(same(assigned.get(id), roster.get(id)));
      const before = candidates.get(id);
      const member = await currentMember(guild, id, before);
      ready(guild);
      if (eligible) await member.roles.add(role, 'Training program review notices');
      else await member.roles.remove(role, 'Training program review notices');
      const after = eligible ? [...before, role].sort() : before.filter(value => value !== role);
      await currentMember(guild, id, after);
      candidates.set(id, after);
    }
    return !unresolved && changes.length <= maxWrites;
  }

  function sync() {
    if (!running) running = refresh().catch(() => false).finally(() => { running = undefined; });
    return running;
  }

  async function roleFor(guild, room, program, trainee) {
    try {
      if (!instructorProgram(program) || room.guildId !== guildId || !validId(trainee)) return null;
      // A review must not wait for a long role creation or repair pass.
      if (running) return null;
      const revision = generation;
      ready(guild);
      const bridge = services.bridge ?? managed.configuredBridge();
      const bindings = await verify(guild);
      checkBindings(bindings);
      const role = bindings.get(program);
      const state = await snapshot(guild, bindings, bridge);
      const holders = [];
      for (const [id, roles] of state.candidates) {
        const programs = state.roster.get(id);
        const holds = roles.includes(role);
        if (programs === null) {
          if (holds) return null;
          continue;
        }
        if (holds !== (roles.includes(instructor) && programs.includes(program))) return null;
        if (holds) holders.push(await currentMember(guild, id, roles));
      }
      if (!holders.length || !await canRead(room, holders, trainee)) return null;
      ready(guild);
      if (running || revision !== generation) return null;
      // This proof is private to one send. Never persist holders or carry a
      // bare role ID past the final native read and destination refresh.
      return {
        role,
        async canReadIn(current) {
          if (running || revision !== generation || current?.id !== room.id || current.guildId !== guildId) return false;
          try {
            ready(guild);
            // Spend the second roster read here, after the PIREP refresh. A
            // Discord mention reaches new holders too, even if the original
            // holders still have access. Compare the complete audience.
            if (!same(bindings, await verify(guild)) || !same(state, await snapshot(guild, bindings, bridge))) return false;
            if (!await canRead(current, holders, trainee)) return false;
            ready(guild);
            return !running && revision === generation;
          } catch { return false; }
        },
      };
    } catch { return null; }
  }

  return { sync, roleFor };
}

module.exports = { createProgramReviews };
