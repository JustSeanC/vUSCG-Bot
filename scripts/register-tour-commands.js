// FB-057 only. No bulk PUT or global command writes.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual: equal } = require('node:util');
const { REST, Routes } = require('discord.js');
const tours = require('../commands/aviationTours');

const names = ['mycgas', 'cgasleaderboard', 'cgastour', 'bases', 'mybases', 'baseleaderboard'];
const snowflake = id => typeof id === 'string' && /^\d{17,20}$/.test(id);
class Stop extends Error {}
function check(condition, message) {
  if (!condition) throw new Stop(message);
}

function definitions() {
  return names.map(name => {
    const body = JSON.parse(JSON.stringify(tours[name].definition.toJSON()));
    check(body.type === 1 && body.name === name, 'Unexpected local tour command. No changes made.');
    return body;
  });
}

function options(command) {
  // Discord may omit false defaults or return null localization maps.
  return (command.options || []).map(({ required = false, autocomplete = false,
    name_localizations, description_localizations, ...option }) => ({ ...option, required, autocomplete }));
}

function patch(before, desired) {
  const body = {};
  if (before.description !== desired.description) body.description = desired.description;
  if (!equal(options(before), options(desired))) {
    check(!before.options?.some(option => option.name_localizations || option.description_localizations),
      'Existing localized options need reconciliation before changing /' + before.name + '.');
    body.options = desired.options || [];
  }
  return body;
}

function privatePath(file, directory = false) {
  const info = fs.lstatSync(file);
  check((directory ? info.isDirectory() : info.isFile() && info.nlink === 1)
    && (!process.getuid || (info.uid === process.getuid() && !(info.mode & 0o077))),
  'Use a private backup directory and owner-only files. Do not use links.');
}

function storage(directory, mode) {
  check(directory, 'Supply a private backup directory for apply or rollback.');
  privatePath(directory, true);
  const root = path.join(fs.realpathSync(directory), 'fb057-command-registration');
  if (mode === 'apply') {
    check(!fs.existsSync(root), 'Registration backup already exists. Use rollback or choose a new private directory.');
    fs.mkdirSync(root, { mode: 0o700 });
  }
  privatePath(root, true);
  return {
    save(key, data) {
      const file = path.join(root, key + '.json');
      fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600, flag: 'wx', flush: true });
      privatePath(file);
    },
    read(key, optional = false) {
      const file = path.join(root, key + '.json');
      if (optional && !fs.existsSync(file)) return null;
      privatePath(file);
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    },
  };
}

async function register({ rest, app, guild, mode = 'dry-run', directory }) {
  check(['dry-run', 'apply', 'rollback'].includes(mode) && snowflake(app) && snowflake(guild),
    'Check the operation, CLIENT_ID and GUILD_ID. No changes made.');
  check((await rest.get(Routes.currentApplication())).id === app && (await rest.get(Routes.guild(guild))).id === guild,
    'The token application or configured guild does not match. No changes made.');
  const route = Routes.applicationGuildCommands(app, guild);
  const byId = id => Routes.applicationGuildCommand(app, guild, id);
  const scoped = item => item?.application_id === app && item.guild_id === guild
    && snowflake(item.id) && snowflake(item.version);
  const load = async () => {
    const commands = await rest.get(route, { query: new URLSearchParams({ with_localizations: 'true' }) });
    check(Array.isArray(commands) && commands.every(item => scoped(item) && Number.isInteger(item.type))
      && new Set(commands.map(item => item.id)).size === commands.length,
    'Unexpected command scope. Check the configured app and guild.');
    const targets = commands.filter(item => item.type === 1 && names.includes(item.name));
    check(new Set(targets.map(item => item.name)).size === targets.length, 'Ambiguous tour command names. Check registration.');
    return { commands, targets: new Map(targets.map(item => [item.name, item])) };
  };

  const result = { mode, created: [], edited: [], restored: [], conflicts: [] };
  if (mode === 'rollback') {
    const files = storage(directory, mode);
    const backup = files.read('before');
    check(backup.app === app && backup.guild === guild && Array.isArray(backup.commands)
      && backup.commands.every(item => scoped(item) && item.type === 1 && names.includes(item.name))
      && Array.isArray(backup.changes) && backup.changes.every(name => names.includes(name)),
    'The backup does not match these guild commands. Rollback stopped.');
    for (const name of backup.changes.reverse()) {
      const before = backup.commands.find(item => item.name === name);
      const receipt = files.read(name, true);
      const { targets, commands } = await load();
      const live = targets.get(name);
      if (!before && !live && !commands.some(item => item.id === receipt?.after?.id)) continue;
      if (before && live && equal({ ...live, version: before.version }, before)) continue;
      // Without a verified response and unchanged readback, never assume ownership.
      if (!live || !receipt || !equal(receipt.before, before ?? null)
          || !equal(live, receipt.after) || (before && before.id !== live.id)) {
        result.conflicts.push(name);
        continue;
      }
      if (before) await rest.patch(byId(live.id), { body: patch(live, before) });
      else await rest.delete(byId(live.id));
      const readback = await load();
      const restored = readback.targets.get(name);
      check(before ? restored && equal({ ...restored, version: before.version }, before)
        : !restored && !readback.commands.some(item => item.id === live.id),
        'Rollback readback failed for /' + name + '. Keep the backup and check registration.');
      result.restored.push(name);
    }
    return result;
  }

  const { targets: current } = await load();
  const changes = [];
  for (const definition of definitions()) {
    const before = current.get(definition.name);
    const body = before ? patch(before, definition) : definition;
    if (!Object.keys(body).length) continue;
    result[before ? 'edited' : 'created'].push(definition.name);
    changes.push({ definition, before, body });
  }
  if (mode === 'dry-run' || !changes.length) return result;
  const files = storage(directory, mode);
  files.save('before', { app, guild, commands: [...current.values()], changes: changes.map(item => item.definition.name) });
  for (const { definition, before, body } of changes) {
    const { name } = definition;
    check(equal((await load()).targets.get(name), before), 'Registration changed for /' + name + '. Stop and check the backup before retrying.');
    const response = before ? await rest.patch(byId(before.id), { body }) : await rest.post(route, { body });
    const live = (await load()).targets.get(name);
    check(scoped(response) && response.type === 1 && response.name === name
      && (!before || before.id === response.id) && response.id === live?.id && response.version === live.version
      && !Object.keys(patch(live, definition)).length, 'Registration readback failed for /' + name + '. Keep the backup and check registration.');
    files.save(name, { before: before ?? null, after: live });
  }
  return result;
}

async function main() {
  const [flag = '--dry-run', directory, ...extra] = process.argv.slice(2);
  check(!extra.length && (flag === '--dry-run' ? !directory : ['--apply', '--rollback'].includes(flag) && directory),
    'Use --dry-run, --apply PRIVATE_DIRECTORY or --rollback PRIVATE_DIRECTORY.');
  require('dotenv').config();
  const { CLIENT_ID: app, GUILD_ID: guild, DISCORD_TOKEN: token } = process.env;
  check(token, 'DISCORD_TOKEN is missing. No changes made.');
  const rest = new REST({ version: '10', retries: 0 }).setToken(token);
  const result = await register({ rest, app, guild, mode: flag.slice(2), directory });
  console.log(JSON.stringify(result));
  if (result.conflicts.length) {
    console.error('Left changed or unconfirmed commands untouched. Check them against the private backup.');
    process.exitCode = 1;
  }
}

if (require.main === module) main().catch(error => {
  console.error(error instanceof Stop ? error.message : 'Registration interrupted. Check Discord and the private backup before retrying.');
  process.exitCode = 1;
});
module.exports = { register };
