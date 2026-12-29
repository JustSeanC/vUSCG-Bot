const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Routes } = require('discord.js');
const tours = require('../commands/aviationTours');
const { register } = require('../scripts/register-tour-commands');

const app = '190000000000000001';
const guild = '190000000000000002';
const names = ['mycgas', 'cgasleaderboard', 'cgastour', 'bases', 'mybases', 'baseleaderboard'];
const route = Routes.applicationGuildCommands(app, guild);
const local = name => JSON.parse(JSON.stringify(tours[name].definition.toJSON()));

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fb057-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'fb057-command-registration');
  let sequence = 190000000000000100n;
  const next = () => String(++sequence);
  const remote = data => ({ application_id: app, guild_id: guild, id: next(), version: next(), type: 1, ...data });
  const commands = [
    remote({ ...local('mycgas'), description: 'Old description', default_member_permissions: '8', nsfw: true,
      name_localizations: { fr: 'moncgas' }, options: [{ type: 6, name: 'original', description: 'Old option' }] }),
    remote({ ...local('cgasleaderboard'), options: undefined }),
    remote({ name: 'training', description: 'Unrelated' }),
    remote({ name: 'bases', type: 2, description: '' }),
  ];
  const writes = [];
  const byId = url => {
    const item = commands.find(command => Routes.applicationGuildCommand(app, guild, command.id) === url);
    assert.ok(item);
    assert.equal(item.type, 1);
    assert.ok(names.includes(item.name));
    return item;
  };
  const backup = key => JSON.parse(fs.readFileSync(path.join(root, key + '.json'), 'utf8'));
  const note = (method, item) => {
    assert.equal(backup('before').app, app, 'a durable backup must precede every write');
    writes.push([method, item.name]);
  };
  const rest = {
    async get(url, options) {
      if (url === Routes.currentApplication()) return { id: app };
      if (url === Routes.guild(guild)) return { id: guild };
      assert.equal(url, route);
      assert.equal(options.query.get('with_localizations'), 'true');
      return structuredClone(commands);
    },
    async post(url, { body }) {
      assert.equal(url, route);
      assert.deepEqual(body, local(body.name));
      assert.ok(!commands.some(command => command.name === body.name && command.type === 1));
      note('create', body);
      const saved = remote(body);
      commands.push(saved);
      return structuredClone(saved);
    },
    async patch(url, { body }) {
      const item = byId(url);
      assert.ok(Object.keys(body).every(key => ['description', 'options'].includes(key)));
      note('edit', item);
      Object.assign(item, body, { version: next() });
      return structuredClone(item);
    },
    async delete(url) {
      const item = byId(url);
      note('delete', item);
      commands.splice(commands.indexOf(item), 1);
    },
  };
  const run = (mode, overrides = {}) => register({ app, guild, rest, directory, mode, ...overrides });
  return { commands, root, writes, rest, backup, run };
}

test('the default preview is read-only and apply touches only changed tour slash commands', async t => {
  const { run, commands, writes, root, backup } = fixture(t);
  const original = structuredClone(commands);
  const preview = await run();
  assert.deepEqual(preview.created, names.slice(2));
  assert.deepEqual(preview.edited, ['mycgas']);
  assert.equal(fs.existsSync(root), false);
  assert.deepEqual(writes, []);
  await run('apply');
  assert.deepEqual(writes, [['edit', 'mycgas'], ...names.slice(2).map(name => ['create', name])]);
  assert.deepEqual(backup('before').commands, JSON.parse(JSON.stringify(original.slice(0, 2))));
  if (process.getuid) {
    assert.equal(fs.statSync(root).mode & 0o077, 0);
    for (const file of fs.readdirSync(root)) assert.equal(fs.statSync(path.join(root, file)).mode & 0o077, 0);
  }
  assert.deepEqual(commands.slice(1, 4), original.slice(1));
  assert.equal(commands[0].default_member_permissions, '8');
  assert.equal(commands[0].nsfw, true);
  assert.deepEqual(commands[0].name_localizations, original[0].name_localizations);
  assert.deepEqual((await run('apply')).created, []);
  assert.equal(writes.length, 5);
  commands[2].description = 'Independent edit';
  assert.deepEqual((await run('rollback')).restored, [...names.slice(2)].reverse().concat('mycgas'));
  assert.equal(commands.length, 4);
  assert.equal(commands[2].description, 'Independent edit');
  assert.deepEqual({ ...commands[0], version: original[0].version }, original[0]);
  assert.deepEqual((await run('rollback')).restored, []);
  await assert.rejects(run('apply'), /already exists/);
});

test('wrong application, guild, remote scope or duplicate targets stop before any writes', async t => {
  const { run, commands, writes, root } = fixture(t);
  await assert.rejects(run('apply', { app: guild }), /does not match/);
  await assert.rejects(run('apply', { guild: 'wrong' }), /GUILD_ID/);
  commands[0].guild_id = app;
  await assert.rejects(run('apply'), /scope/);
  commands[0].guild_id = guild;
  commands.push({ ...commands[0], id: '190000000000001001' });
  await assert.rejects(run('apply'), /Ambiguous/);
  assert.equal(fs.existsSync(root), false);
  assert.deepEqual(writes, []);
});

test('recheck immediately before applying preserves new edits and never overwrites a backup', async t => {
  const { run, commands, writes, rest } = fixture(t);
  const get = rest.get;
  let reads = 0;
  rest.get = async (url, options) => {
    if (url === route && ++reads === 2) commands[0].description = 'Concurrent edit';
    return get(url, options);
  };
  await assert.rejects(run('apply'), /Registration changed/);
  assert.deepEqual(writes, []);
  assert.equal(commands[0].description, 'Concurrent edit');
  await assert.rejects(run('apply'), /already exists/);
  assert.deepEqual((await run('rollback')).conflicts, ['mycgas']);
});

test('rollback leaves newer versions, changed definitions and same-name replacements alone', async t => {
  const { run, commands, writes } = fixture(t);
  await run('apply');
  commands[0].version = '190000000000001001';
  commands.find(c => c.name === 'cgastour').id = '190000000000001002';
  commands.find(c => c.name === 'mybases').description = 'Newer edit';
  writes.length = 0;
  const result = await run('rollback');
  assert.deepEqual(result.conflicts, ['mybases', 'cgastour', 'mycgas']);
  assert.deepEqual(writes, [['delete', 'baseleaderboard'], ['delete', 'bases']]);
});

test('interruption after a write never authorizes blind deletion or replay', async t => {
  const { run, rest, commands, writes } = fixture(t);
  const create = rest.post;
  rest.post = async (...args) => {
    await create(...args);
    throw new Error('lost acknowledgement');
  };
  await assert.rejects(run('apply'), /lost acknowledgement/);
  assert.deepEqual(writes, [['edit', 'mycgas'], ['create', 'cgastour']]);
  const result = await run('rollback');
  assert.deepEqual(result.conflicts, ['cgastour']);
  assert.deepEqual(result.restored, ['mycgas']);
  assert.ok(commands.some(c => c.name === 'cgastour'));
  assert.equal(commands[0].description, 'Old description');
});

test('a missing edit preimage or renamed command cannot become a rollback deletion', async t => {
  const { run, backup, root, commands } = fixture(t);
  await run('apply');
  const saved = backup('before');
  saved.commands = saved.commands.filter(item => item.name !== 'mycgas');
  fs.writeFileSync(path.join(root, 'before.json'), JSON.stringify(saved));
  commands.find(item => item.name === 'cgastour').name = 'newer-name';
  const result = await run('rollback');
  assert.deepEqual(result.conflicts, ['cgastour', 'mycgas']);
  assert.ok(commands.some(c => c.name === 'newer-name'));
  assert.ok(commands.some(c => c.name === 'mycgas'));
});
