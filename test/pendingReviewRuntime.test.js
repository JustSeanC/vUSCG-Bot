const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const roles = require('../utils/training/reviewRoles');
const cards = require('../utils/training/reviewCard');

const flag = 'OC_TRAINING_REVIEW_ROLES_ENABLED';
const guildId = '990000000000000001';
const flush = () => new Promise(resolve => setImmediate(resolve));

function runtime(t, value, create) {
  const previous = process.env[flag];
  const set = current => {
    if (current === undefined) delete process.env[flag];
    else process.env[flag] = current;
  };
  set(value);
  t.after(() => set(previous));
  const factory = t.mock.method(roles, 'createProgramReviews', create);
  const reviews = [];
  t.mock.method(cards, 'syncTrainingCard', async ({ opts }) => { reviews.push(opts.programReviews); });
  const watcher = require.resolve('../utils/pendingPireps');
  delete require.cache[watcher];
  const { startPendingPirepWatcher } = require(watcher);
  t.after(() => { delete require.cache[watcher]; });

  // No receipt file, timer, account, bridge or Discord connection is used.
  t.mock.method(fs, 'existsSync', file => !file.endsWith('.lock'));
  t.mock.method(fs, 'readFileSync', file => file === './pending_training_since' ? '1600000000' : '{}');
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(fs, 'renameSync', () => {});
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  const timers = [];
  t.mock.method(global, 'setInterval', (run, ms) => {
    const timer = { run, ms, unref() { this.detached = true; } };
    timers.push(timer);
    return timer;
  });
  const client = { guilds: { fetch: async id => ({ id }) } };
  const opts = {
    client, guildId, pollSeconds: 30, pirepBaseUrl: 'https://review.fixture.invalid/pireps',
    db: { query: async () => [[{ pirep_id: 'Sample-01', state: 1 }]] },
    bridge: { status: async id => ({ code: 'status', pirep_id: id, state: 1, revision: 'ab'.repeat(16),
      review: 'managed_review', training: { program_id: 'rw' } }) },
  };
  return { client, timers, factory, reviews, warnings, start: () => startPendingPirepWatcher({ ...opts }) };
}

test('one program controller reaches each card while a separate, non-overlapping sync is busy', async t => {
  let release;
  const busy = new Promise(resolve => { release = resolve; });
  const controller = { sync: t.mock.fn(() => busy), roleFor: async () => null };
  const h = runtime(t, 'true', () => controller);
  h.start();
  h.start();
  await flush();
  assert.equal(h.factory.mock.callCount(), 1);
  assert.deepEqual(h.factory.mock.calls[0].arguments, [{ client: h.client, guildId }]);
  assert.equal(h.timers.length, 2);
  const sync = h.timers.find(timer => timer.ms === 600_000);
  const poll = h.timers.find(timer => timer.ms === 30_000);
  assert.equal(sync.detached, true);
  assert.equal(controller.sync.mock.callCount(), 1);
  await sync.run();
  assert.equal(controller.sync.mock.callCount(), 1);
  await poll.run();
  assert.deepEqual(h.reviews, [controller, controller]);
  release(true);
  await flush();
  await sync.run();
  assert.equal(controller.sync.mock.callCount(), 2);
  assert.deepEqual(h.warnings, []);
});

for (const value of [undefined, 'false', 'TRUE', '']) {
  test('no program sync for ' + JSON.stringify(value), async t => {
    const h = runtime(t, value, assert.fail);
    h.start();
    await flush();
    assert.equal(h.factory.mock.callCount(), 0);
    assert.deepEqual(h.timers.map(timer => timer.ms), [30_000]);
    assert.deepEqual(h.reviews, [value === undefined ? undefined : null]);
    assert.deepEqual(h.warnings, []);
  });
}

test('failed setup preserves pending reviews without a mention or another timer', async t => {
  const h = runtime(t, 'true', () => { throw new Error('Private detail'); });
  h.start();
  await flush();
  assert.deepEqual(h.reviews, [null]);
  assert.deepEqual(h.timers.map(timer => timer.ms), [30_000]);
  assert.equal(h.warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(h.warnings), /Private detail/);
});

test('sync errors release the next scheduled pass and never interrupt the report scan', async t => {
  let attempts = 0;
  const controller = { async sync() {
    if (++attempts === 1) throw new Error('Private detail');
    return attempts > 2;
  }, roleFor: async () => null };
  const h = runtime(t, 'true', () => controller);
  h.start();
  await flush();
  const sync = h.timers.find(timer => timer.ms === 600_000);
  await sync.run();
  await sync.run();
  assert.equal(attempts, 3);
  assert.equal(h.warnings.length, 2);
  assert.deepEqual(h.reviews, [controller]);
  assert.doesNotMatch(JSON.stringify(h.warnings), /Private detail/);
});
