const { Collection } = require('discord.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const { legacyCgas, cgasGrandTour, grandBaseTour } = require('../config/aviationTours');
const { loadTour } = require('../utils/cgas');
const { completionEmbed, announcementMatches, deliverAnnouncements, awardPhpVmsAwards } = require('../utils/cgasTourChecker');

const legacy = loadTour(legacyCgas);
const cgas = loadTour(cgasGrandTour);
const bases = loadTour(grandBaseTour);
const pilot = { name: 'Jordan PrivateSurname', pilot_id: 42 };
const recipient = { user: pilot, discordId: 'private-discord-id', member: {} };

function completion(tour, state = 'sending') {
  return {
    id: 96, user_id: 1007, pilot_id: pilot.pilot_id, tour_version: tour.version,
    completed_at: '2026-02-20T12:00:00Z', final_station_name: 'CGAS Washington',
    announcement_status: state, announcement_attempts: 0,
  };
}

function existingMessage(job, tour, authorId = 'tour-bot') {
  return { id: 'confirmed-message', channelId: 'verified-channel', author: { id: authorId },
    embeds: [completionEmbed(job, recipient, tour.stations.length, tour.legacy ? undefined : tour).toJSON()] };
}

test('legacy titles reconcile only the legacy tour and require the original pilot, date and stop', () => {
  const job = completion(legacy);
  for (const title of ['🏆 CGAS Tour Complete!', '🏆 Base Tour Complete!']) {
    const message = existingMessage(job, legacy);
    message.embeds[0].title = title;
    assert.equal(announcementMatches(message, job), true);
    assert.equal(announcementMatches(message, completion(cgas), cgas), false);
    assert.equal(announcementMatches(message, completion(bases), bases), false);
    assert.equal(announcementMatches(message, { ...job, pilot_id: 4 }), false);
    assert.equal(announcementMatches(message, { ...job, completed_at: '2026-02-21T12:00:00Z' }), false);
    assert.equal(announcementMatches(message, { ...job, final_station_name: 'CGAS Sitka' }), false);
  }
});

test('modern announcement receipts distinguish the two tours for the same pilot, day and final stop', () => {
  const cgasJob = completion(cgas);
  const baseJob = completion(bases);
  const cgasMessage = existingMessage(cgasJob, cgas);
  const baseMessage = existingMessage(baseJob, bases);
  assert.equal(cgasMessage.embeds[0].title, '🏆 CGAS Grand Tour Complete!');
  assert.equal(baseMessage.embeds[0].title, '🏆 Grand Base Tour Complete!');
  assert.match(cgasMessage.embeds[0].footer.text, /\/mycgas/);
  assert.match(baseMessage.embeds[0].footer.text, /\/mybases/);
  assert.equal(announcementMatches(cgasMessage, cgasJob, cgas), true);
  assert.equal(announcementMatches(baseMessage, baseJob, bases), true);
  assert.equal(announcementMatches(cgasMessage, baseJob, bases), false);
  assert.equal(announcementMatches(baseMessage, cgasJob, cgas), false);
});

function announcementFixture(tour, status, { history = new Collection(), failure, loseReceipt = false } = {}) {
  const job = completion(tour, status);
  const transitions = [];
  const attempts = [];
  const observed = new Set();
  const db = { query: async (sql, params = []) => {
    const table = tour.legacy ? 'bot_cgas_completions' : 'bot_aviation_tour_completions';
    if (/^SELECT\b/i.test(sql.trim()) && sql.includes(table)) {
      if (!tour.legacy) assert.deepEqual(params.slice(0, 2), [tour.id, 'verified-channel']);
      for (const state of ['sending', 'pending']) {
        if (new RegExp("announcement_status\\s*=\\s*'" + state + "'").test(sql)) {
          observed.add(state);
          return [[...(job.announcement_status === state ? [job] : [])]];
        }
      }
    }
    if (sql.includes('SELECT pilot_id')) return [[pilot]];
    if (sql.includes('SELECT dl.discord_id')) return [[{ discord_id: recipient.discordId }]];
    if (sql.trim().startsWith('UPDATE ' + table)) {
      const [, state] = sql.match(/SET\s+(?:c\.)?announcement_status\s*=\s*'(\w+)'/) || [];
      assert.ok(state, 'announcement transition must change its durable status');
      if (state === 'sent' && loseReceipt) {
        loseReceipt = false;
        throw new Error('simulated Discord receipt interruption');
      }
      transitions.push({ state, params });
      job.announcement_status = state;
      return [{ affectedRows: 1 }];
    }
    throw new Error('Unexpected delivery query ' + sql);
  } };
  const channel = {
    id: 'verified-channel', guildId: 'verified-guild',
    isTextBased: () => true,
    messages: { fetch: async () => history },
    send: async payload => {
      attempts.push(payload);
      if (failure) throw failure;
      const message = { id: 'new-message', channelId: 'verified-channel', author: { id: 'tour-bot' },
        embeds: payload.embeds.map(embed => embed.toJSON()) };
      history.set(message.id, message);
      return message;
    },
  };
  const client = { user: { id: 'tour-bot' }, channels: { fetch: async () => channel }, guilds: {} };
  return { attempts, transitions, observed,
    run: () => deliverAnnouncements(db, client, { channelId: 'verified-channel', guildId: 'verified-guild' },
      tour.stations.length, tour.legacy ? undefined : tour) };
}

test('a previously interrupted send on either tour recovers its exact bot receipt without reposting', async () => {
  for (const tour of [legacy, cgas, bases]) {
    const stored = existingMessage(completion(tour), tour);
    if (tour.legacy) stored.embeds[0].title = '🏆 Base Tour Complete!';
    const fixture = announcementFixture(tour, 'sending', { history: new Collection([[stored.id, stored]]) });
    await fixture.run();
    await fixture.run();
    assert.deepEqual(fixture.transitions.map(row => row.state), ['sent']);
    assert.ok(fixture.transitions[0].params.includes(stored.id));
    assert.deepEqual(fixture.attempts, []);
    assert.deepEqual(fixture.observed, new Set(['sending', 'pending']));
  }
});

test('Discord acknowledgement before a database interruption is reconciled without a second send', async () => {
  const fixture = announcementFixture(bases, 'pending', { loseReceipt: true });
  await assert.rejects(fixture.run, /simulated Discord receipt interruption/);
  assert.deepEqual(fixture.transitions.map(row => row.state), ['sending']);
  await fixture.run();
  await fixture.run();
  assert.deepEqual(fixture.transitions.map(row => row.state), ['sending', 'sent']);
  assert.equal(fixture.attempts.length, 1);
});

test('a matching-looking history entry from another author cannot settle or retry an uncertain send', async () => {
  const otherBotMessage = existingMessage(completion(bases), bases, 'unrelated-bot');
  const fixture = announcementFixture(bases, 'sending', { history: new Collection([[otherBotMessage.id, otherBotMessage]]) });
  await fixture.run();
  await fixture.run();
  assert.deepEqual(fixture.transitions.map(row => row.state), ['uncertain']);
  assert.deepEqual(fixture.attempts, []);
});

test('ambiguous Discord failures leave the new tour notice protected and mention-free', async () => {
  for (const failure of [new Error('socket reset'), Object.assign(new Error('unavailable'), { status: 503 })]) {
    const fixture = announcementFixture(bases, 'pending', { failure });
    await fixture.run();
    await fixture.run();
    assert.deepEqual(fixture.transitions.map(row => row.state), ['sending', 'uncertain']);
    assert.equal(fixture.attempts.length, 1);
    const [payload] = fixture.attempts;
    const embed = payload.embeds[0].toJSON();
    assert.match(embed.description, /Jordan P\. \(C42\)/);
    assert.doesNotMatch(embed.description, /PrivateSurname|private-discord-id|<@/);
    assert.deepEqual(payload.allowedMentions, { parse: [], users: [] });
  }
});

test('native delivery selects only the tour and its pinned award and safely retries an interrupted receipt', async () => {
  const jobs = [
    { id: 1, user_id: 1007, tour_id: cgas.id, award_id: 16, award_attempts: 0, award_status: 'pending' },
    { id: 2, user_id: 1007, tour_id: bases.id, award_id: 27, award_attempts: 0, award_status: 'pending' },
  ];
  const nativeAwards = new Set(['27:1007']);
  const attemptedAwards = [];
  let loseCgasReceipt = true;
  const db = { query: async (sql, params) => {
    if (sql.startsWith('SHOW TABLES LIKE')) return [[{ table: 'user_awards' }]];
    if (sql.includes('SELECT id, user_id, award_attempts')) {
      assert.match(sql, /tour_id=\? AND award_id=\?/);
      return [jobs.filter(job => job.tour_id === params[0] && job.award_id === params[1]
        && ['pending', 'failed'].includes(job.award_status))];
    }
    if (sql.startsWith('SELECT id FROM awards')) return [[{ id: params[0] }]];
    if (sql.startsWith('INSERT IGNORE INTO user_awards')) {
      const [award, user, pinnedAward, pinnedUser] = params;
      assert.deepEqual([pinnedAward, pinnedUser], [award, user]);
      assert.match(sql, /WHERE NOT EXISTS/);
      attemptedAwards.push(award);
      nativeAwards.add(award + ':' + user);
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT 1 FROM user_awards')) return [nativeAwards.has(params.join(':')) ? [{}] : []];
    if (sql.startsWith('UPDATE bot_aviation_tour_completions')) {
      const job = jobs.find(candidate => candidate.id === params.at(-1));
      if (sql.includes("award_status='awarded'")) {
        if (job.id === 1 && loseCgasReceipt) {
          loseCgasReceipt = false;
          throw new Error('simulated receipt interruption');
        }
        job.award_status = 'awarded';
      } else {
        assert.match(sql, /award_status='failed'/);
        job.award_status = 'failed';
      }
      return [{ affectedRows: 1 }];
    }
    throw new Error('Unexpected award query ' + sql);
  } };

  await awardPhpVmsAwards(db, {}, bases);
  await awardPhpVmsAwards(db, { awardId: 16 }, bases);
  await awardPhpVmsAwards(db, { awardId: 27 }, cgas);
  assert.deepEqual(attemptedAwards, []);
  await awardPhpVmsAwards(db, { awardId: 16 }, cgas);
  assert.deepEqual(jobs.map(job => job.award_status), ['failed', 'pending']);
  await awardPhpVmsAwards(db, { awardId: 16 }, cgas);
  await awardPhpVmsAwards(db, { awardId: 27 }, bases);
  await awardPhpVmsAwards(db, { awardId: 27 }, bases);
  assert.deepEqual(jobs.map(job => job.award_status), ['awarded', 'awarded']);
  assert.deepEqual(attemptedAwards, [16, 16, 27]);
  assert.deepEqual(nativeAwards, new Set(['16:1007', '27:1007']));
});

async function verifyAwardBatch(tour, ids) {
  for (const failure of ['rejected', 'ignored', 'duplicate']) {
    const outcomes = [];
    const native = new Set();
    const db = { query: async (sql, params) => {
      if (sql.startsWith('SHOW TABLES LIKE')) return [[{ table: 'user_awards' }]];
      if (sql.includes('SELECT id, user_id, award_attempts')) {
        if (ids) assert.match(sql, /baselined=1 AND id IN \(\?,\?\)/);
        else if (tour) assert.match(sql, /baselined=0/);
        assert.deepEqual(params, tour ? [tour.id, 16, ...(ids || []), 6] : [6]);
        return [[{ id: 1, user_id: 101, award_attempts: 2 }, { id: 2, user_id: 102, award_attempts: 0 }]];
      }
      if (sql.startsWith('SELECT id FROM awards')) return [[{ id: 16 }]];
      if (sql.startsWith('INSERT IGNORE INTO user_awards')) {
        if (params[1] === 101) {
          if (failure === 'rejected') throw new Error('synthetic insert rejection');
          return [{ affectedRows: 0 }];
        }
        native.add(params[1]);
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('SELECT 1 FROM user_awards')) {
        assert.match(sql, /WHERE award_id=\? AND user_id=\?/);
        if (failure === 'duplicate' && params[1] === 101) return [sql.includes('LIMIT 1') ? [{}] : [{}, {}]];
        return [native.has(params[1]) ? [{}] : []];
      }
      if (sql.startsWith(tour ? 'UPDATE bot_aviation_tour_completions' : 'UPDATE bot_cgas_completions')) {
        assert.match(sql, /award_attempts=award_attempts\+1/);
        if (sql.includes("award_status='failed'")) {
          assert.match(sql, /award_next_attempt_at=DATE_ADD/);
          if (failure === 'ignored') assert.match(params[0], /No native award confirmed/);
          if (failure === 'duplicate') assert.match(params[0], /Multiple native awards/);
          assert.doesNotMatch(params[0], /synthetic insert rejection/);
          outcomes.push([params[2], 'failed', params[1]]);
        } else {
          assert.match(sql, /award_status='awarded'/);
          outcomes.push([params[0], 'awarded']);
        }
        return [{ affectedRows: 1 }];
      }
      throw new Error('Unexpected award query ' + sql);
    } };

    await awardPhpVmsAwards(db, { awardId: 16 }, tour, ids);
    assert.deepEqual(outcomes, [[1, 'failed', 4], [2, 'awarded']]);
    assert.deepEqual([...native], [102]);
  }
}

for (const [label, tour, ids] of [['legacy', undefined], ['current', cgas], ['reviewed', cgas, [1, 2]]]) {
  test(label + ' awards require one native receipt and isolate failures to the affected pilot', () => verifyAwardBatch(tour, ids));
}
