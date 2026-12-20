const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, Collection } = require('discord.js');
const { postTrainingUpdate } = require('../utils/training/discord');

const pilot = { id: '10', pilot_id: 3250, name: 'Example Pilot' };
const instructor = { id: 3, pilot_id: 1003 };
const pirepId = 'A-3250';
const lesson = { id: 'flight-4', name: 'Flight 4', program_name: 'Rotary Wing' };

function discordThread(id, overrides = {}) {
  return {
    id, name: 'Training Case for C3250', parentId: 'parent', type: ChannelType.PrivateThread,
    members: { fetch: async ({ member }) => member === 'trainee' }, ...overrides,
  };
}

const collection = (...threads) => new Collection(threads.map(thread => [thread.id, thread]));
const update = {
  pilot, lesson, data: { outcome: 'passed', comments: 'Private', pirepId }, actor: { pilotId: instructor.pilot_id },
  traineeDiscordId: 'trainee',
};

test('linked reports never reopen archived threads while standalone updates retain authorized private delivery', async () => {
  const actions = [];
  const first = discordThread('200000000000000001', { parentId: 'other', archived: true });
  const second = discordThread('100000000000000001', {
    archived: true,
    setArchived: async archived => actions.push(['archive', archived]),
    send: async payload => { actions.push(['message', payload]); return { id: 'message' }; },
  });
  const guild = { channels: { fetch: async () => ({
    id: 'parent',
    threads: {
      fetchActive: async () => ({ threads: collection() }),
      fetchArchived: async ({ type, before }) => {
        assert.equal(type, 'private');
        if (before) assert.equal(before, first);
        return before ? { threads: collection(second) } : { threads: collection(first), hasMore: true };
      },
    },
  }) } };
  assert.equal(await postTrainingUpdate(guild, update, 'parent'), false);
  assert.deepEqual(actions, []);
  assert.equal(await postTrainingUpdate(guild, { ...update, data: { ...update.data, pirepId: null } }, 'parent'), true);
  assert.deepEqual(actions[0], ['archive', false]);
  assert.doesNotMatch(actions[1][1].content, /PIREP:/);
  assert.doesNotMatch(actions[1][1].content, /Private/);
});

test('missing, locked and ambiguous threads do not send updates or unlock threads', async () => {
  const forbidden = async () => assert.fail('Unexpected thread mutation');
  const active = discordThread('10', { send: forbidden });
  const locked = discordThread('20', { locked: true, archived: true, setArchived: forbidden, send: forbidden });
  for (const [activeList, archived] of [[[], []], [[], [locked]], [[active], [locked]]]) {
    const guild = { channels: { fetch: async () => ({
      id: 'parent',
      threads: {
        fetchActive: async () => ({ threads: collection(...activeList) }),
        fetchArchived: async () => ({ threads: collection(...archived) }),
      },
    }) } };
    assert.equal(await postTrainingUpdate(guild, update, 'parent'), false);
  }
});
