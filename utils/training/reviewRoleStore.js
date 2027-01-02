const fs = require('node:fs');
const path = require('node:path');
const { REST, Routes, PermissionFlagsBits } = require('discord.js');
const { instructorPrograms, isTrack, programNames } = require('./programPolicy');

const reviewRoleNames = Object.freeze(Object.fromEntries(instructorPrograms.map(program =>
  [program, (isTrack(program) ? program.toUpperCase() : programNames[program]) + ' Instructor'])));
const snowflake = id => typeof id === 'string' && /^[1-9]\d{16,19}$/.test(id);
const label = name => name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const programs = new Map(instructorPrograms.map(key => [label(reviewRoleNames[key]), key]));
const exists = file => fs.lstatSync(file, { throwIfNoEntry: false });
const encode = state => JSON.stringify(state) + '\n';

function checkIdentity(guild, state) {
  if (!snowflake(state.guildId) || state.guildId !== process.env.GUILD_ID || guild.id !== state.guildId ||
      !snowflake(state.botId) || state.botId === state.guildId || guild.client.user.id !== state.botId ||
      guild.client.user.bot !== true) throw new Error();
}

function readProtected(file, info = fs.lstatSync(file)) {
  if (!info.isFile() || info.nlink !== 1 || info.size > 4096 ||
      (process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o077)))) throw new Error();
  return fs.readFileSync(file, 'utf8');
}

function read(file, identity) {
  const info = exists(file);
  if (!info) return { ...identity, roles: {} };
  const raw = readProtected(file, info);
  const { roles } = JSON.parse(raw);
  // Only this writer's exact ordered prefix is resumable. Reject duplicate keys, skipped
  // programs, foreign guilds or bots, and partial or manually edited receipts.
  const ids = Object.values(roles);
  const state = { ...identity, roles: Object.fromEntries(instructorPrograms.slice(0, ids.length).map(k => [k, roles[k]])) };
  if (!ids.length || !ids.every(snowflake) || new Set(ids).size !== ids.length ||
      ids.includes(identity.guildId) || ids.includes(identity.botId) || encode(state) !== raw) throw new Error();
  return state;
}

function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeNew(file, data) {
  fs.writeFileSync(file, encode(data), { flag: 'wx', mode: 0o600, flush: true });
}

function plainRole(role, name) {
  // The SDK wraps role flags, while the creation response carries a number.
  // InPrompt would allow self-selection outside the managed audience.
  const flags = role.flags?.bitfield ?? role.flags ?? 0;
  return role.name === name && role.managed === false && role.hoist === false && role.mentionable === false &&
    role.tags == null && flags === 0;
}

// This SDK keeps a null value for a type 20 channel. Prove the entire inventory
// again by ID before accepting one such channel with no explicit overwrites.
async function verifyRawChannels(guild, state, channels) {
  if ([...channels.values()].filter(channel => channel === null).length !== 1) throw new Error();
  const rows = await guild.client.rest.get(Routes.guildChannels(guild.id));
  checkIdentity(guild, state);
  if (!Array.isArray(rows) || rows.length !== channels.size) throw new Error();
  const remaining = new Set(channels.keys());
  for (const { id, guild_id, type, permission_overwrites: entries } of rows) {
    if (!snowflake(id) || BigInt(id) > 0xffffffffffffffffn || !remaining.delete(id) ||
        guild_id !== guild.id || !Array.isArray(entries)) throw new Error();
    const channel = channels.get(id);
    if (channel === null) {
      if (type !== 20 || entries.length !== 0) throw new Error();
      continue;
    }
    const cache = channel.permissionOverwrites.cache;
    if (!Number.isInteger(type) || type < 0 || type === 20 || type !== channel.type ||
        entries.length !== cache.size) throw new Error();
    const targets = new Set(cache.keys());
    for (const entry of entries) {
      const overwrite = cache.get(entry.id);
      if (!snowflake(entry.id) || BigInt(entry.id) > 0xffffffffffffffffn || !targets.delete(entry.id) ||
          ![0, 1].includes(entry.type) || entry.type !== overwrite.type ||
          typeof overwrite.allow.bitfield !== 'bigint' || entry.allow !== String(overwrite.allow.bitfield) ||
          typeof overwrite.deny.bitfield !== 'bigint' || entry.deny !== String(overwrite.deny.bitfield)) throw new Error();
    }
  }
}

// Use the full REST collections, including categories. A name is only a collision
// check, never evidence that a pre-existing role belongs to this watcher.
async function inventory(guild, state) {
  const [roles, channels, me] = await Promise.all([
    guild.roles.fetch(), guild.channels.fetch(), guild.members.fetchMe({ force: true }),
  ]);
  checkIdentity(guild, state);
  if (!(roles instanceof Map) || !(channels instanceof Map) || !roles.has(guild.id) ||
      me.id !== state.botId || me.guild.id !== guild.id || !me.permissions.has(PermissionFlagsBits.ManageRoles) ||
      me.roles.highest.id === guild.id || !roles.has(me.roles.highest.id) ||
      [...me.roles.cache.keys()].some(id => !roles.has(id))) throw new Error();
  for (const [id, role] of roles) {
    if (!snowflake(id) || role.id !== id || role.guild.id !== guild.id) throw new Error();
    const program = programs.get(label(role.name));
    if (program && state.roles[program] !== id) throw new Error();
  }
  const ids = new Set(Object.values(state.roles));
  for (const [program, id] of Object.entries(state.roles)) {
    const role = roles.get(id);
    if (!plainRole(role, reviewRoleNames[program]) || role.permissions.bitfield !== 0n ||
        role.editable !== true || !(me.roles.highest.comparePositionTo(role) > 0)) throw new Error();
  }
  if ([...channels.values()].includes(null)) await verifyRawChannels(guild, state, channels);
  for (const [id, channel] of channels) {
    if (channel === null) continue; // Proven empty by verifyRawChannels.
    if (!snowflake(id) || channel.id !== id || channel.guildId !== guild.id ||
        !(channel.permissionOverwrites.cache instanceof Map)) throw new Error();
    for (const [target, overwrite] of channel.permissionOverwrites.cache) {
      if (target !== overwrite.id || ids.has(target)) throw new Error();
    }
  }
  return new Set(roles.keys());
}

async function resolveRoles(guild, directory, provision) {
  try {
    const identity = { version: 1, guildId: guild.id, botId: guild.client.user.id };
    checkIdentity(guild, identity);
    directory = path.resolve(directory);
    if (!fs.lstatSync(directory).isDirectory()) throw new Error();
    const file = path.join(directory, 'pending_training_review_roles.json');
    const pending = file + '.pending', temp = file + '.tmp';
    if (exists(pending) || exists(temp)) throw new Error();
    const state = read(file, identity);
    const changed = () => exists(temp) || encode(read(file, identity)) !== encode(state);
    const bound = Object.keys(state.roles).length;
    if (!provision && bound !== instructorPrograms.length) throw new Error();
    let known = await inventory(guild, state);
    let writer;
    for (const program of instructorPrograms.slice(bound)) {
      if (!guild.client.token || changed()) throw new Error();
      // GuildRoleManager.create uses the shared client's automatic POST retries.
      // This single-purpose writer must never repeat a create after a lost reply.
      writer ??= new REST({ version: '10', retries: 0, hashSweepInterval: 0, handlerSweepInterval: 0 })
        .setToken(guild.client.token);
      const name = reviewRoleNames[program];
      const intent = { ...identity, program, name };
      writeNew(pending, intent);
      syncDirectory(directory);
      // Recheck after exclusive reservation in case another watcher just finished.
      if (changed()) throw new Error();
      checkIdentity(guild, identity);
      const created = await writer.post(Routes.guildRoles(guild.id), {
        body: { name, permissions: '0', hoist: false, mentionable: false },
        reason: 'Pickles training review notifications',
      });
      checkIdentity(guild, identity);
      if (!snowflake(created.id) || created.id === identity.botId || known.has(created.id) ||
          !plainRole(created, name) || created.permissions !== '0' ||
          readProtected(pending) !== encode(intent) || changed()) throw new Error();
      // Retain the exact creation receipt before checking Discord again. A failed
      // read can resume by ID. An ambiguous write leaves .pending for reconciliation.
      state.roles[program] = created.id;
      writeNew(temp, state);
      fs.renameSync(temp, file);
      syncDirectory(directory);
      fs.unlinkSync(pending);
      syncDirectory(directory);
      known = await inventory(guild, state);
    }
    if (exists(pending) || changed()) throw new Error();
    return new Map(Object.entries(state.roles));
  } catch {
    // Never expose Discord errors, filesystem details or identities to diagnostics.
    throw new Error();
  }
}

async function ensureReviewRoles(guild, directory = '.') {
  return resolveRoles(guild, directory, true);
}

async function verifiedReviewRoles(guild, directory = '.') {
  return resolveRoles(guild, directory, false);
}

module.exports = { reviewRoleNames, ensureReviewRoles, verifiedReviewRoles };
