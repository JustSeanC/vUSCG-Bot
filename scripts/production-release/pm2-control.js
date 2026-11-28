const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { parseEnv } = require('node:util');

const [operation, root, name, backup, expectedId] = process.argv.slice(2);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function inspect() {
  const entries = JSON.parse(execFileSync('pm2', ['jlist'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const candidates = entries.filter(entry => entry.name === name || entry.pm2_env?.pm_cwd === root);
  const [process] = candidates;
  const info = process?.pm2_env;
  check(candidates.length === 1 && process.name === name && info.pm_cwd === root &&
    info.pm_exec_path === path.join(root, 'index.js') && info.exec_mode === 'fork_mode' &&
    Number(info.instances ?? 1) === 1, 'Expected exactly one existing single-instance PM2 app using this directory and index.js.');
  if (expectedId !== undefined) check(String(process.pm_id) === expectedId, 'PM2 application ID changed.');
  return process;
}

function environment(info) {
  // Use the same precedence as dotenv in the existing app. Keep values out of logs.
  const dotfile = path.join(root, '.env');
  const fileEnv = existsSync(dotfile) ? parseEnv(readFileSync(dotfile, 'utf8')) : {};
  check(!['true', true].includes(info.TRAINING_GRADUATION_ENABLED ?? info.env?.TRAINING_GRADUATION_ENABLED ?? fileEnv.TRAINING_GRADUATION_ENABLED),
    'TRAINING_GRADUATION_ENABLED must stay disabled for cutover.');
  const configured = {};
  for (const key of ['DISCORD_TOKEN', 'CLIENT_ID', 'GUILD_ID']) {
    configured[key] = info[key] ?? info.env?.[key] ?? fileEnv[key];
    check(typeof configured[key] === 'string' && configured[key].length > 0, 'The existing PM2 bot is missing ' + key + '.');
  }
  check(/^\d{17,20}$/.test(configured.CLIENT_ID) && /^\d{17,20}$/.test(configured.GUILD_ID), 'Expected valid production Discord application and guild IDs.');
  return configured;
}

async function registration(method, env, payload) {
  const response = await fetch(`https://discord.com/api/v10/applications/${env.CLIENT_ID}/guilds/${env.GUILD_ID}/commands${method === 'GET' ? '?with_localizations=true' : ''}`, {
    method,
    headers: { Authorization: 'Bot ' + env.DISCORD_TOKEN, 'Content-Type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  });
  check(response.ok, 'Discord command operation failed with HTTP ' + response.status + '.');
  const commands = await response.json();
  check(Array.isArray(commands), 'Unexpected Discord response.');
  return commands;
}

function editable(command) {
  const fields = ['type', 'name', 'name_localizations', 'description', 'description_localizations',
    'options', 'default_member_permissions', 'nsfw'];
  return Object.fromEntries(fields.filter(key => Object.hasOwn(command, key)).map(key => [key, command[key]]));
}

async function main() {
  const app = inspect();
  if (operation === 'id') {
    console.log(app.pm_id);
    return;
  }
  if (operation === 'pid') {
    console.log(app.pid);
    return;
  }
  if (operation === 'online') {
    check(app.pm2_env.status === 'online' && app.pid > 0, 'The existing PM2 entry is not online.');
    console.log(app.pid);
    return;
  }
  if (operation === 'stopped') {
    check(app.pm2_env.status === 'stopped' && app.pid === 0, 'The existing PM2 worker has not stopped.');
    return;
  }
  const env = environment(app.pm2_env);
  if (operation === 'ready') return;
  check(app.pm2_env.status === 'stopped' && app.pid === 0, 'Stop the PM2 worker before changing registration.');
  const snapshot = path.join(backup, 'discord-commands.json');

  if (operation === 'snapshot') {
    const commands = (await registration('GET', env)).map(editable);
    writeFileSync(snapshot, JSON.stringify({ app: env.CLIENT_ID, guild: env.GUILD_ID, commands }), { flag: 'wx', mode: 0o600 });
    return;
  }
  const previous = JSON.parse(readFileSync(snapshot, 'utf8'));
  check(previous.app === env.CLIENT_ID && previous.guild === env.GUILD_ID && Array.isArray(previous.commands),
    'Discord command snapshot does not match the configured application and guild.');
  if (operation === 'restore') {
    await registration('PUT', env, previous.commands);
  } else if (operation === 'publish') {
    const requested = JSON.parse(readFileSync(path.join(backup, 'new-commands.json'), 'utf8'));
    check(Array.isArray(requested) && requested.some(command => command.name === 'training') &&
      requested.some(command => command.name === 'qualification') && requested.every(command => command.name !== 'promote'),
      'Unexpected release command list.');
    const key = command => (command.type ?? 1) + ':' + command.name;
    const replaced = new Set(requested.map(key));
    await registration('PUT', env, [...requested, ...previous.commands.filter(command => key(command) !== '1:promote' && !replaced.has(key(command)))]);
  } else {
    throw new Error('Unknown PM2 release operation.');
  }
}

main().catch(error => {
  console.error(error.message.startsWith('Command failed:') ? 'Unable to inspect the existing PM2 application.' : error.message);
  process.exitCode = 1;
});
