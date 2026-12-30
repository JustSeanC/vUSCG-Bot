// #78. Compare the existing guild slash command. Only its options may change.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual: equal } = require('node:util');
const { REST, Routes } = require('discord.js');
const { activationCommand } = require('../utils/registration/command');

class Hold extends Error {}
function check(condition, message) {
  if (!condition) throw new Hold(message);
}
const snowflake = id => typeof id === 'string' && /^[1-9]\d{16,19}$/.test(id);
const options = shared => JSON.parse(JSON.stringify(activationCommand(shared).options));

// Discord may omit false defaults and include null localization maps on options and choices.
function normalized(list) {
  return JSON.parse(JSON.stringify(list, (key, value) => {
    if (value === false && ['required', 'autocomplete'].includes(key)) return undefined;
    if (value === null && key.endsWith('_localizations')) return undefined;
    return value;
  }));
}
function matches(command, shared) {
  return Array.isArray(command?.options) && equal(normalized(command.options), normalized(options(shared)));
}
function sameMetadata(a, b) {
  return equal({ ...a, options: null, version: null }, { ...b, options: null, version: null });
}

function privatePath(file, directory = false) {
  const info = fs.lstatSync(file);
  check((directory ? info.isDirectory() : info.isFile() && info.nlink === 1)
    && (!process.getuid || (info.uid === process.getuid() && !(info.mode & 0o077))),
  'Use an owner-only backup directory and files without links.');
}

async function register({ rest, app, guild, mode = 'dry-run', directory }) {
  check(['dry-run', 'apply', 'rollback'].includes(mode) && snowflake(app) && snowflake(guild),
    'Check the operation, CLIENT_ID and GUILD_ID. No changes made.');
  check((await rest.get(Routes.currentApplication())).id === app && (await rest.get(Routes.guild(guild))).id === guild,
    'The bot or server does not match the configured IDs. No changes made.');
  const scoped = c => c?.application_id === app && c.guild_id === guild && c.type === 1 && c.name === 'activate'
    && snowflake(c.id) && snowflake(c.version);
  const load = async () => {
    const list = await rest.get(Routes.applicationGuildCommands(app, guild), {
      query: new URLSearchParams({ with_localizations: 'true' }),
    });
    const targets = list.filter(c => c.type === 1 && c.name === 'activate');
    check(targets.length === 1 && scoped(targets[0]) && list.filter(c => c.id === targets[0].id).length === 1,
      'Expected one existing /activate slash command for this bot and server. Check registration.');
    return targets[0];
  };
  const current = await load();
  const shared = matches(current, true);
  check(shared || matches(current, false), 'Unexpected /activate options. Review the installed definition before changing it.');
  const unchanged = '/activate already has the shared registration options. No changes made.';
  if (mode === 'dry-run') return shared ? unchanged :
    'Preview only. /activate would make the member optional, limit notes to 500 characters and offer Stage Zero during review.';

  const rollback = mode === 'rollback';
  privatePath(directory, true);
  const root = path.join(directory, 'activate-command');
  const read = name => {
    const file = path.join(root, name + '.json');
    check(fs.existsSync(file), 'Missing /activate receipt. Keep registration paused and compare Discord with the private backup.');
    privatePath(file);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  };
  const save = (name, value) => fs.writeFileSync(path.join(root, name + '.json'), JSON.stringify(value),
    { mode: 0o600, flag: 'wx', flush: true });
  if (rollback || fs.existsSync(root)) {
    privatePath(root, true);
    const before = read('before');
    check(scoped(before) && matches(before, false) && sameMetadata(current, before),
      'The /activate command or server differs from the backup. Stop and check the original.');
    if (rollback && !shared) return '/activate already matches the original. No changes made.';
    check(shared && equal(read('applied'), current),
      'The /activate version differs from the saved update. Check the backup and any later changes.');
    if (!rollback) return unchanged;
  } else {
    if (shared) return unchanged;
    fs.mkdirSync(root, { mode: 0o700 });
    save('before', current);
  }

  check(equal(await load(), current), 'The /activate command changed during review. No update sent. Compare the backup.');
  try {
    const response = await rest.patch(Routes.applicationGuildCommand(app, guild, current.id), {
      body: { options: options(!rollback) },
    });
    const actual = await load();
    check(scoped(response) && response.id === current.id && response.version !== current.version
      && response.version === actual.version && sameMetadata(current, actual) && matches(actual, !rollback),
    'Unexpected /activate response.');
    if (!rollback) save('applied', actual);
    return rollback ? 'Verified the original /activate options were restored.' : 'Verified the shared registration options for /activate.';
  } catch {
    throw new Hold('Could not verify the /activate ' + (rollback ? 'rollback' : 'update') +
      '. Discord may have changed. Keep registration paused and compare the command with the private backup before retrying.');
  }
}

async function main() {
  const [flag = '--dry-run', directory, ...extra] = process.argv.slice(2);
  check(!extra.length && (flag === '--dry-run' ? directory === undefined : ['--apply', '--rollback'].includes(flag) && directory),
    'Use --dry-run, --apply PRIVATE_DIRECTORY or --rollback PRIVATE_DIRECTORY.');
  require('dotenv').config({ quiet: true });
  const { CLIENT_ID: app, GUILD_ID: guild, DISCORD_TOKEN: token } = process.env;
  check(token, 'Check the bot service settings. No changes made.');
  const rest = new REST({ version: '10', retries: 0, timeout: 8000, rejectOnRateLimit: () => true }).setToken(token);
  console.log(await register({ rest, app, guild, mode: flag.slice(2), directory }));
}

if (require.main === module) main().catch(error => {
  console.error(error instanceof Hold ? error.message : 'Unable to read the command or private backup. No update sent. Check access and retry.');
  process.exitCode = 1;
});
module.exports = { register };
