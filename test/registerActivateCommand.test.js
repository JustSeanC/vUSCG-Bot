const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Routes } = require('discord.js');
const { activationCommand } = require('../utils/registration/command');
const { register } = require('../scripts/register-activate-command');

const id = n => String(190000000000000000n + BigInt(n));
const app = id(1), guild = id(2);
const definition = shared => JSON.parse(JSON.stringify(activationCommand(shared)));

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'activate-test-'));
  const root = path.join(directory, 'activate-command');
  t.after(() => {
    if (fs.existsSync(root)) {
      for (const name of ['before', 'applied']) fs.rmSync(path.join(root, name + '.json'), { force: true });
      fs.rmdirSync(root);
    }
    fs.rmdirSync(directory);
  });
  const target = { ...definition(false), id: id(3), application_id: app, guild_id: guild, version: id(4),
    default_member_permissions: '8', nsfw: true, name_localizations: { fr: 'activer' } };
  const commands = [target, { ...target, id: id(5), type: 2 }, { ...target, id: id(6), name: 'training' }];
  const writes = [];
  const backup = name => JSON.parse(fs.readFileSync(path.join(root, name + '.json'), 'utf8'));
  const rest = {
    async get(url, options) {
      if (url === Routes.currentApplication()) return { id: app };
      if (url === Routes.guild(guild)) return { id: guild };
      assert.equal(url, Routes.applicationGuildCommands(app, guild));
      assert.equal(options.query.get('with_localizations'), 'true');
      return structuredClone(commands);
    },
    async patch(url, { body }) {
      assert.equal(url, Routes.applicationGuildCommand(app, guild, id(3)));
      assert.equal(backup('before').id, target.id);
      assert.deepEqual(Object.keys(body), ['options']);
      writes.push(body);
      Object.assign(target, body, { version: id(20 + writes.length) });
      return structuredClone(target);
    },
  };
  const run = (mode, overrides) => register({ app, guild, rest, directory, mode, ...overrides });
  return { run, target, commands, root, writes, rest, backup };
}

test('preview, update and restore only existing /activate options, preserving its ID, permissions and unrelated commands', async t => {
  const { run, target, commands, root, writes, backup } = fixture(t);
  delete target.options[2].required;
  target.options[2].autocomplete = false;
  target.options[3].choices[0].name_localizations = null;
  const original = structuredClone(commands);
  assert.match(await run(), /Preview only.*optional.*500.*Stage Zero/);
  assert.equal(fs.existsSync(root), false);
  assert.deepEqual(writes, []);
  assert.match(await run('apply'), /Verified/);
  assert.deepEqual(backup('before'), original[0]);
  assert.deepEqual(backup('applied'), target);
  assert.deepEqual(target, { ...original[0], version: id(21), options: definition(true).options });
  assert.equal(target.options[1].required, false);
  assert.equal(target.options[2].max_length, 500);
  assert.match(await run('apply'), /already/);
  assert.equal(writes.length, 1);
  assert.deepEqual(commands.slice(1), original.slice(1));
  commands[2].description = 'Edited elsewhere';
  assert.match(await run('rollback'), /Verified.*restored/);
  assert.deepEqual(target, { ...original[0], version: id(22), options: definition(false).options });
  assert.match(await run('rollback'), /already/);
  assert.equal(commands[2].description, 'Edited elsewhere');
  assert.equal(writes.length, 2);
  await assert.rejects(run('apply'), /backup/);
});

test('wrong bot, missing or duplicate /activate, changed options and translations never authorize a write', async t => {
  const { run, commands, target, root, writes } = fixture(t);
  await assert.rejects(run('apply', { app: id(8) }), /configured IDs/);
  await assert.rejects(run('invalid'), /operation/);
  target.guild_id = id(9);
  await assert.rejects(run('apply'), /one existing/);
  target.guild_id = guild;
  commands.shift();
  await assert.rejects(run('apply'), /one existing/);
  commands.push(target, { ...target, id: id(9) });
  await assert.rejects(run('apply'), /one existing/);
  commands.pop();
  target.options[3].choices[0].name_localizations = { fr: 'Oui' };
  await assert.rejects(run('apply'), /Unexpected/);
  target.options = definition(false).options.slice(1);
  await assert.rejects(run('apply'), /Unexpected/);
  assert.equal(fs.existsSync(root), false);
  assert.deepEqual(writes, []);
});

test('recheck before writing catches a concurrent change even after the backup was created', async t => {
  const { run, rest, target, writes, backup } = fixture(t);
  const get = rest.get;
  let reads = 0;
  rest.get = (...args) => {
    if (args[0] === Routes.applicationGuildCommands(app, guild) && ++reads === 2) target.version = id(77);
    return get(...args);
  };
  await assert.rejects(run('apply'), /changed during review/);
  assert.equal(backup('before').version, id(4));
  assert.deepEqual(writes, []);
});

test('rollback stops on a newer version, changed permissions or a replacement command', async t => {
  const { run, writes, target } = fixture(t);
  await run('apply');
  const applied = structuredClone(target);
  for (const mutation of [{ version: id(30) }, { default_member_permissions: null }, { id: id(31) }]) {
    Object.assign(target, applied, mutation);
    await assert.rejects(run('rollback'), /differs/);
  }
  assert.equal(writes.length, 1);
});

test('a lost reply or mismatched readback stays unconfirmed, without replay or automatic rollback', async t => {
  for (const loseReply of [true, false]) {
    const { run, rest, writes, target } = fixture(t);
    const patch = rest.patch;
    rest.patch = async (...args) => {
      const result = await patch(...args);
      if (loseReply) throw new Error('Sensitive API details');
      target.version = id(90);
      return result;
    };
    await assert.rejects(run('apply'), /^Error: Could not verify.*Discord may have changed/);
    await assert.rejects(run('apply'), /Missing .*receipt/);
    await assert.rejects(run('rollback'), /Missing .*receipt/);
    assert.equal(writes.length, 1);
  }
});

test('an interrupted rollback verifies restored options on the next run without another update', async t => {
  const { run, rest, writes } = fixture(t);
  await run('apply');
  const patch = rest.patch;
  rest.patch = async (...args) => {
    await patch(...args);
    throw new Error('Lost reply');
  };
  await assert.rejects(run('rollback'), /Could not verify the .*rollback/);
  assert.match(await run('rollback'), /already matches the original/);
  assert.equal(writes.length, 2);
});
