const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
const { generatePreview, renderDiscordPreview } = require('../utils/missionPreview');
const mission = require('../commands/mission');

const pick = { type: 'SAR', aircraft: 'H60', base: 'demo', duration: 'short' };
const fixture = { ...pick, id: 'example', title: 'Example', objective: 'Synthetic', secret: 'must-not-leak' };

test('preview is deterministic, versioned, synthetic, and explicitly review-only', () => {
  const option = { now: () => 0 };
  const out = generatePreview(pick, option);
  assert.deepEqual(out, generatePreview(pick, option));
  assert.equal(out.schema, 'vuscg.mission-preview.v1');
  assert.equal(out.source, 'synthetic');
  assert.equal(out.status, 'preview');
  assert.equal(out.requiresReview, true);
  assert.equal(out.scenario.base, 'DEMO');
  assert.doesNotMatch(JSON.stringify(out), /https?:|token|coordinates/);
  const filtered = generatePreview(pick, { ...option, candidates: [fixture] });
  assert.doesNotMatch(JSON.stringify(filtered), /must-not-leak|secret/);
  assert.match(renderDiscordPreview(out).content, /Nothing is assigned or filed/);
});

test('no-match and time-budget outcomes do not invent a scenario', () => {
  const miss = { ...fixture, type: 'EP' };
  for (const out of [
    generatePreview({ ...pick, base: 'KVQQ' }),
    generatePreview({ ...pick, type: 'LE' }),
    generatePreview(pick, { candidates: [...Array(8).fill(miss), fixture], now: () => 0 }),
  ]) {
    assert.equal(out.status, 'no_match');
    assert.equal(out.scenario, null);
  }
  let clock = 0;
  const limited = generatePreview(pick, { candidates: [fixture], now: () => clock += 25 });
  assert.equal(limited.status, 'budget_exhausted');
  assert.equal(limited.scenario, null);
});

test('explicit preview replies privately and never falls through to the legacy provider or database', async () => {
  const original = process.env.MISSION_SYNTHETIC_PREVIEW_ENABLED;
  try {
    for (const enabled of [false, true]) {
      if (enabled) process.env.MISSION_SYNTHETIC_PREVIEW_ENABLED = 'true';
      else delete process.env.MISSION_SYNTHETIC_PREVIEW_ENABLED;
      const calls = [];
      const interaction = { options: { getBoolean: name => name === 'preview', getString: name => pick[name] },
        reply: async body => calls.push(body), deferReply: () => assert.fail('must not publicly defer') };
      await mission.execute({ interaction, get db() { assert.fail('preview must not access DB'); },
        get helpers() { assert.fail('preview must not access providers'); } });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].flags, MessageFlags.Ephemeral);
      assert.deepEqual(calls[0].allowedMentions, { parse: [] });
      assert.match(calls[0].content, enabled ? /Harbor search exercise/ : /not enabled/);
    }
  } finally {
    if (original === undefined) delete process.env.MISSION_SYNTHETIC_PREVIEW_ENABLED;
    else process.env.MISSION_SYNTHETIC_PREVIEW_ENABLED = original;
  }
});
