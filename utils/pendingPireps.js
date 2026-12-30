const { acknowledge, logFailure } = require('./interactionResponses');
const fs = require('fs');
const { createHash } = require('node:crypto');
const { createPirepBridge, validPirepId, validReviewRevision } = require('./pirepBridge');
const { PIREP_STATE, reportUrl, readReport, reportState } = require('./pirepEvidence');
const { staffAccessProof } = require('./operationsNotices');
const { findTrainingThread } = require('./training/threads');
const { syncTrainingCard, validTrainingReceipt } = require('./training/reviewCard');
const { revisionOf, parseRevision, guidance, reviewStatus } = require('./pirepReview');
const { ChannelType, PermissionFlagsBits, MessageFlags, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const CACHE_PATH = './pending_pireps_cache.json';
const TRAINING_START = './pending_training_since';

// Retain the first upgraded watcher start through restarts. No historical
// sweep of older submissions, even if the review cache has no earlier receipt.
function trainingStart() {
  try {
    try {
      fs.writeFileSync(TRAINING_START, String(Math.floor(Date.now() / 1000)), { flag: 'wx', mode: 0o600, flush: true });
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const value = fs.readFileSync(TRAINING_START, 'utf8');
    if (!/^[1-9]\d{9}$/.test(value) || Number(value) > Date.now() / 1000) throw new Error();
    return Number(value);
  } catch (error) {
    logFailure('New managed review cards paused. Check the original private start record.', error);
    return null;
  }
}

function loadCache() {
  try {
    const cache = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
    if (!cache || typeof cache !== 'object' || Array.isArray(cache)) throw new Error('Invalid review cache');
    for (const [id, entry] of Object.entries(cache)) {
      const reserved = entry?.reserved === true && entry.messageId === undefined;
      const confirmed = entry?.reserved === undefined && typeof entry?.messageId === 'string' && entry.messageId;
      if (!validPirepId(id) || typeof entry?.channelId !== 'string' || !entry.channelId || !(reserved || confirmed) ||
          (entry.training !== undefined && !validTrainingReceipt(entry))) {
        throw new Error('Invalid review receipt');
      }
    }
    return Object.assign(Object.create(null), cache);
  } catch (error) {
    // A fresh installation may initialize once. Losing a deployed cache must
    // not replay the queue after a crash or a partial restore.
    if (error.code === 'ENOENT' && !fs.existsSync(TRAINING_START)) return Object.create(null);
    logFailure('PIREP dispatch paused. Preserve the unreadable cache and review reports in Crew Center.', error);
    return null;
  }
}

function saveCache(obj) {
  try {
    fs.writeFileSync(CACHE_PATH + '.tmp', JSON.stringify(obj, null, 2), { mode: 0o600, flush: true });
    fs.renameSync(CACHE_PATH + '.tmp', CACHE_PATH);
    return true;
  } catch (error) {
    logFailure('PIREP dispatch paused. Check cache storage and use Crew Center before retrying.', error);
    return false;
  }
}

function formatMinutesHHMM(totalMinutes) {
  const m = Math.max(0, parseInt(totalMinutes, 10) || 0);
  const h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0');
  return `${String(h).padStart(2, '0')}:${mm}`;
}

function aircraftStatusLabel(code) {
  const c = String(code || '').toUpperCase();
  return (
    {
      A: 'Active',
      M: 'Maintenance',
      S: 'Stored',
      R: 'Retired',
      C: 'Scrapped',
    }[c] || 'Unknown'
  );
}

function pirepStateLabel(state) {
  const s = Number(state);
  return (
    {
      [PIREP_STATE.PENDING]: 'Pending',
      [PIREP_STATE.ACCEPTED]: 'Approved',
      [PIREP_STATE.REJECTED]: 'Rejected',
      [PIREP_STATE.DELETED]: 'Deleted',
    }[s] || `State ${s}`
  );
}

function buildPendingEmbed(rec, pirepUrl, vatsimStatsUrl, reason) {
  const pilotLine = `**C${rec.pilot_id}** — ${rec.pilot_name || 'Unknown Name'}`;
  const acLine =
    rec.registration
      ? `**${rec.registration}** (${rec.aircraft_icao || 'Unknown'}) — **${rec.aircraft_status || '?'}** (${aircraftStatusLabel(rec.aircraft_status)})`
      : `Aircraft ID: **${rec.aircraft_id || 'Unknown'}**`;

  const submittedTs = rec.submitted_ts ? Number(rec.submitted_ts) : Math.floor(Date.now() / 1000);

  const timeHHMM = formatMinutesHHMM(rec.flight_time);
  const distNm =
    rec.distance != null && !Number.isNaN(Number(rec.distance))
      ? `${Number(rec.distance).toFixed(0)} NM`
      : '—';

  return new EmbedBuilder()
    .setTitle('Pending PIREP • Staff review')
    .setDescription(reason === 'evaluation_required'
      ? 'An instructor must record the evaluation for this flight before approval.'
      : 'Staff can choose Review guidance to check the current reason and next step privately.')
    .addFields(
      { name: 'Pilot', value: pilotLine, inline: false },
      { name: 'Aircraft', value: acLine, inline: false },
      { name: 'Dep / Arr', value: `**${rec.dpt_airport_id} → ${rec.arr_airport_id}**`, inline: true },
      { name: 'Time', value: `**${timeHHMM}**`, inline: true },
      { name: 'Distance', value: `**${distNm}**`, inline: true },
      { name: 'Source', value: `**${rec.source_name || 'Unknown'}**`, inline: true },
      { name: 'Submitted', value: `<t:${submittedTs}:F>  (<t:${submittedTs}:R>)`, inline: false },
      { name: 'Links', value: `• View PIREP: ${pirepUrl}\n• VATSIM Stats: ${vatsimStatsUrl ?? 'Not on file'}`, inline: false }

    )
    .setFooter({ text: `PIREP: ${rec.pirep_id}` });
}

function pendingMessage(rec, url, vatsimStatsBaseUrl = process.env.VATSIM_STATS_BASE_URL || 'https://stats.vatsim.net/stats', reason) {
  const cid = String(rec.vatsim_cid ?? '').trim();
  const stats = /^\d{6,8}$/.test(cid) ? `${vatsimStatsBaseUrl.replace(/\/$/, '')}/${cid}` : null;
  // Only SQL NULL denotes a native report which has never had its revision bumped.
  const revision = revisionOf(rec);
  const row = new ActionRowBuilder();
  if (validReviewRevision(revision)) {
    // A compact revision keeps even 64-character report IDs within Discord's limit.
    const token = revision === 'legacy' ? revision : Buffer.from(revision, 'hex').toString('base64url');
    row.addComponents(
      new ButtonBuilder().setCustomId(`pirep:a:${rec.pirep_id}:${token}`).setLabel('Approve').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`pirep:r:${rec.pirep_id}:${token}`).setLabel('Deny').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`pirep:g:${rec.pirep_id}:${token}`).setLabel('Review guidance').setStyle(ButtonStyle.Secondary),
    );
    if (reason === 'evaluation_required') {
      row.addComponents(new ButtonBuilder().setCustomId(`pirep:t:${rec.pirep_id}:${token}`)
        .setLabel('Record Training').setStyle(ButtonStyle.Primary));
    }
  }
  row.addComponents(new ButtonBuilder().setLabel('View').setStyle(ButtonStyle.Link).setURL(url));
  return { content: null, embeds: [buildPendingEmbed(rec, url, stats, reason)], components: [row], allowedMentions: { parse: [] } };
}

async function fetchPendingPireps(db, id, state = PIREP_STATE.PENDING, offset = 0) {
  const sql = `
    SELECT
      p.id AS pirep_id,
      p.state,
      p.vuscg_review_revision,
      p.user_id,
      p.aircraft_id,
      p.dpt_airport_id,
      p.arr_airport_id,
      p.flight_time,
      p.distance,
      p.source_name,
      UNIX_TIMESTAMP(p.submitted_at) AS submitted_ts,

      u.pilot_id,
      u.name AS pilot_name,

      (SELECT IF(COUNT(*) = 1 AND COUNT(other.discord_id) = 0, CAST(MIN(dl.discord_id) AS CHAR), NULL)
         FROM discord_links dl LEFT JOIN discord_links other
           ON other.discord_id = dl.discord_id AND other.pilot_id <> dl.pilot_id
         WHERE dl.pilot_id = u.pilot_id AND u.deleted_at IS NULL) AS discord_id,

      ufv.value AS vatsim_cid,

      a.registration,
      a.icao AS aircraft_icao,
      a.status AS aircraft_status

    FROM pireps p
    JOIN users u
      ON u.id = p.user_id

    LEFT JOIN aircraft a
      ON a.id = p.aircraft_id

    LEFT JOIN user_field_values ufv
      ON ufv.user_id = u.id
     AND ufv.user_field_id = 1

    WHERE p.state = ? AND p.vuscg_filing_pending = 0 AND p.deleted_at IS NULL${id ? ' AND p.id = ?' : ''}
    ORDER BY p.submitted_at DESC, p.id DESC
    LIMIT 50 OFFSET ${Number.isSafeInteger(offset) && offset > 0 ? offset : 0}
  `;

  const [rows] = await db.query(sql, id ? [state, id] : [state]);
  return rows || [];
}


function resolvedMessage(message, id, state, baseUrl, reviewer) {
  const title = `PIREP Resolved — ${pirepStateLabel(state)}`;
  const original = message.embeds?.[0];
  const embed = EmbedBuilder.from(original ?? new EmbedBuilder()).setTitle(title)
    .setColor(state === PIREP_STATE.ACCEPTED ? 0x2ecc71 : 0xe74c3c);
  const footer = original?.title === title ? original.footer?.text : null;
  embed.setFooter({ text: reviewer ? `PIREP: ${id} • Reviewed by ${reviewer}` : footer || `PIREP: ${id}` });

  const row = new ActionRowBuilder();
  embed.setDescription(null);
  const url = reportUrl(id, baseUrl);
  if (url) row.addComponents(new ButtonBuilder().setLabel('View').setStyle(ButtonStyle.Link).setURL(url));
  return { content: null, embeds: [embed], components: row.components.length ? [row] : [], allowedMentions: { parse: [] } };
}

async function reconcileCache({ client, db, cache, pirepBaseUrl }) {
  for (const [id, entry] of Object.entries(cache)) {
    if (entry.reserved || entry.training) continue;
    try {
      const state = reportState(await readReport(db, id));
      if (state === PIREP_STATE.PENDING) continue;
      const channel = await client.channels.fetch(entry.channelId);
      if (channel.archived || channel.locked) continue;
      const message = await channel.messages.fetch(entry.messageId);
      if (!matchesCard(message, id, client)) continue;
      await message.edit(resolvedMessage(message, id, state, pirepBaseUrl));
      delete cache[id];
    } catch (error) {
      // A retry after a transient error or restart edits the same message.
      if ([10003, 10008].includes(error.code)) delete cache[id];
      else logFailure('Could not reconcile a PIREP review:', error);
    }
  }
}

async function privateStaffChannel(guild, channelId, botId, reviewerRoles) {
  if (!channelId || !guild.ownerId || !botId) return null;
  const channel = await guild.channels.fetch(channelId, { force: true });
  if (channel?.guildId !== guild.id || channel.type !== ChannelType.GuildText ||
      channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel) !== false) return null;
  const roles = await guild.roles.fetch();
  const owner = await guild.members.fetch({ user: guild.ownerId, force: true });
  const proof = staffAccessProof(channel, roles, botId, owner);
  const reviewer = id => reviewerRoles.includes(id);
  const staff = id => reviewer(id) || roles.get(id)?.permissions.has(PermissionFlagsBits.Administrator);
  return proof.complete && proof.everyoneDenied && !proof.memberAccess && proof.ownerCovered &&
    proof.roles.some(reviewer) && proof.roles.every(staff) ? channel : null;
}

async function activeCase(parent, rec) {
  try {
    const thread = await findTrainingThread(parent, { pilotId: rec.pilot_id, discordId: rec.discord_id });
    return thread && !thread.archived ? thread : null;
  } catch {
    return null;
  }
}

function matchesCard(message, id, client) {
  const footer = message.embeds?.[0]?.footer?.text;
  return client.user?.id && message.author?.id === client.user.id &&
    (footer === 'PIREP: ' + id || footer?.startsWith('PIREP: ' + id + ' • Reviewed by '));
}

async function syncManaged(opts, guild, bridge, cache, rec, status, mode = 'watch', spend = () => {}) {
  const id = rec.pirep_id;
  const staffChannel = () => privateStaffChannel(guild, opts.fallbackChannelId, opts.client.user.id,
    opts.reviewerRoles ?? [process.env.INSTRUCTOR_PILOT_ROLE_ID, process.env.COMMAND_STAFF_ROLE_ID]);
  const result = await syncTrainingCard({ opts, guild, rec, status, existing: cache[id], staffChannel, mode,
    refresh: async () => {
      const rows = await fetchPendingPireps(opts.db, id, rec.state);
      if (rows.length !== 1 || rows[0].pirep_id !== id || rows[0].state !== rec.state ||
          revisionOf(rows[0]) !== status.revision || rows[0].pilot_id !== rec.pilot_id ||
          rows[0].user_id !== rec.user_id || rows[0].discord_id !== rec.discord_id) return false;
      spend();
      return JSON.stringify(await reviewStatus(bridge, id)) === JSON.stringify(status);
    },
    persist: receipt => {
      cache[id] = receipt;
      if (!saveCache(cache)) throw new Error('Review receipt unavailable');
    },
  });
  const previous = cache[id]?.training?.previousStaff;
  if (mode === 'watch' && previous && ['confirmed', 'unchanged'].includes(result) &&
      status.state !== PIREP_STATE.PENDING && previous.resolved !== status.state) {
    const room = await staffChannel();
    if (room?.id !== previous.channelId) return result;
    const message = await room.messages.fetch({ message: previous.messageId, force: true, cache: false });
    if (message?.id !== previous.messageId || message.channelId !== room.id || message.webhookId ||
        !matchesCard(message, id, opts.client)) return result;
    if (message.embeds[0].title !== 'PIREP Resolved — ' + pirepStateLabel(status.state)) {
      await message.edit(resolvedMessage(message, id, status.state, opts.pirepBaseUrl));
    }
    previous.resolved = status.state;
    if (!saveCache(cache)) throw new Error('Review receipt unavailable');
  }
  return result;
}

// The maintenance command has no batch or decision path. It must run while
// the single watcher is stopped, against its original private receipt store.
async function reconcileTrainingReview(opts, id, mode) {
  if (!validPirepId(id) || !['check', 'deliver'].includes(mode)) return 'invalid';
  const cache = loadCache();
  if (!cache) return 'cache-unverified';
  const rows = await fetchPendingPireps(opts.db, id);
  if (!rows.length) return 'not-pending';
  if (rows.length !== 1 || rows[0].pirep_id !== id) return 'unverified';
  const bridge = opts.bridge ?? createPirepBridge();
  const status = await reviewStatus(bridge, id);
  if (status?.state !== PIREP_STATE.PENDING || status.reason !== 'managed_review') return 'unverified';
  const guild = await opts.client.guilds.fetch(opts.guildId);
  return syncManaged(opts, guild, bridge, cache, rows[0], status, mode);
}

// Rotate even when an item has no safe destination and therefore no cache receipt.
const lastScan = new WeakMap();
const lastReceipt = new WeakMap();
async function tickWatcher(opts) {
  if (fs.existsSync('./pending_training_repair.lock')) {
    console.warn('PIREP watcher paused. Verify the private repair and its receipt before restarting.');
    return;
  }
  const { client, db, guildId, trainingChannelId, pirepBaseUrl, vatsimStatsBaseUrl, fallbackChannelId,
    bridge = createPirepBridge() } = opts;
  const cache = loadCache();
  if (!cache) return;
  await reconcileCache({ client, db, cache, pirepBaseUrl });
  if (!saveCache(cache)) return;

  const cursor = lastScan.get(client) ?? { page: 0, start: 0 };
  const pending = await fetchPendingPireps(db, null, PIREP_STATE.PENDING, cursor.page);
  if (!pending.length) lastScan.delete(client);
  const prior = Object.keys(cache).filter(id => cache[id].training && !pending.some(row => row.pirep_id === id));
  if (!guildId || (!pending.length && !prior.length)) return;
  const guild = await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) return;
  let parent;
  let staff;
  let warned = false;
  const staffChannel = () => staff ??= privateStaffChannel(guild, fallbackChannelId, client.user?.id,
    opts.reviewerRoles ?? [process.env.INSTRUCTOR_PILOT_ROLE_ID, process.env.COMMAND_STAFF_ROLE_ID]);
  const caseFor = async rec => {
    parent ??= guild.channels.fetch(trainingChannelId).catch(() => null);
    return activeCase(await parent, rec);
  };
  // The existing bridge shares 30 requests/minute with actual decisions. At most six
  // background reads per tick (minimum 30 s), rotating across the pending queue.
  const batch = [];
  // Keep original receipts across native disposition changes. Refresh at most
  // two off-page reports per poll without taking slots from ordinary decisions.
  const at = (lastReceipt.get(client) ?? 0) % (prior.length || 1);
  const revisit = prior.slice(at).concat(prior.slice(0, at)).slice(0, 2);
  lastReceipt.set(client, at + revisit.length);
  for (const id of revisit) {
    const state = reportState(await readReport(db, id));
    if (![PIREP_STATE.PENDING, PIREP_STATE.ACCEPTED, PIREP_STATE.REJECTED].includes(state)) continue;
    const rows = await fetchPendingPireps(db, id, state);
    if (rows.length === 1 && rows[0].pirep_id === id) batch.push(rows[0]);
  }
  const start = cursor.start % (pending.length || 1);
  const page = pending.slice(start, start + 6 - batch.length);
  if (pending.length) lastScan.set(client, start + page.length < pending.length
    ? { page: cursor.page, start: start + page.length }
    : { page: pending.length === 50 ? cursor.page + 50 : 0, start: 0 });
  const priorCount = batch.length;
  batch.push(...page);
  let remaining = 6;
  for (const [index, rec] of batch.entries()) {
    const resume = () => lastScan.set(client, { page: cursor.page, start: start + index - priorCount });
    if (!remaining) { resume(); break; }
    const id = String(rec.pirep_id);
    const url = reportUrl(id, pirepBaseUrl);
    if (!url) continue;
    const existing = cache[id];
    if (existing?.reserved && !existing.training) continue;
    try {
      remaining--;
      const status = await reviewStatus(bridge, id);
      if (existing?.training || status?.reason === 'managed_review') {
        if (!remaining) { resume(); break; }
        if (status?.training) await syncManaged(opts, guild, bridge, cache, rec, status, 'watch', () => { remaining--; });
        continue;
      }
      // Leave the legacy review audience and its newest-50 dispatch window alone.
      if (cursor.page > 0) continue;
      if (!status || status.state !== PIREP_STATE.PENDING || status.revision !== revisionOf(rec)) continue;
      const reason = status.reason;
      const fingerprint = createHash('sha256').update(JSON.stringify([revisionOf(rec), reason, rec.user_id])).digest('hex');
      if (existing?.fingerprint === fingerprint) continue;

      const payload = pendingMessage(rec, url, vatsimStatsBaseUrl, reason);
      if (existing) {
        const channel = existing.channelId === fallbackChannelId ? await staffChannel() : await caseFor(rec);
        if (channel?.id !== existing.channelId) continue;
        const message = await channel.messages.fetch(existing.messageId);
        if (!matchesCard(message, id, client)) continue;
        await message.edit(payload);
        existing.fingerprint = fingerprint;
      } else {
        const thread = reason === 'evaluation_required' ? await caseFor(rec) : null;
        const destination = thread ?? await staffChannel();
        if (!destination) {
          if (!warned) console.warn('PIREP review stays in Crew Center. Configure a private reviewer channel and verify its access.');
          warned = true;
          continue;
        }
        const nonce = createHash('sha256').update('pirep-review:' + id).digest('hex').slice(0, 25);
        // The nonce window can expire during downtime. Reserve the one destination before
        // contacting Discord, even if a crash here means staff must review in Crew Center.
        cache[id] = { channelId: destination.id, reserved: true };
        if (!saveCache(cache)) return;
        const message = await destination.send({ ...payload, nonce, enforceNonce: true });
        if (!message?.id || (message.channelId ?? message.channel?.id) !== destination.id) {
          throw new Error('Missing exact Discord message receipt');
        }
        cache[id] = { channelId: destination.id, messageId: message.id, fingerprint };
      }
      if (!saveCache(cache)) return;
    } catch (error) {
      // Never cross-post to the other audience after an ambiguous send or edit.
      logFailure(cache[id]?.reserved
        ? 'PIREP delivery unconfirmed. No automatic retry. Review the original report in Crew Center.'
        : 'Could not update a PIREP review:', error);
    }
  }
}

// One watcher per client, even if the ready handler runs again.
const watchers = new WeakSet();
function startPendingPirepWatcher(opts) {
  if (watchers.has(opts.client)) return;
  if (!fs.existsSync(TRAINING_START) && !fs.existsSync(CACHE_PATH)) {
    try {
      fs.writeFileSync(CACHE_PATH, '{}', { flag: 'wx', mode: 0o600, flush: true });
    } catch (error) {
      logFailure('PIREP watcher paused. Verify the private receipt store before restarting.', error);
      return;
    }
  }
  watchers.add(opts.client);
  const enabled = process.env.OC_TRAINING_REVIEW_ROLES_ENABLED;
  let programReviews = enabled === undefined ? undefined : null;
  if (enabled === 'true') {
    try {
      const { createProgramReviews } = require('./training/reviewRoles');
      programReviews = createProgramReviews({ client: opts.client, guildId: opts.guildId });
    } catch (error) {
      logFailure('Training review mentions are paused. Check the program role settings.', error);
    }
  }
  opts = { ...opts, trainingSince: trainingStart(), programReviews };
  const interval = Number(opts.pollSeconds);
  const pollSeconds = Number.isFinite(interval) ? Math.min(3600, Math.max(30, interval)) : 60;
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await tickWatcher(opts);
    } catch (error) {
      logFailure('Pending PIREP watcher tick failed:', error);
    } finally {
      running = false;
    }
  }
  void tick();
  setInterval(tick, pollSeconds * 1000);

  // Never wait for a roster sync before scanning pending reports. Skip missed
  // intervals rather than starting a second pass while Discord is still busy.
  if (!programReviews) return;
  let syncing = false;
  async function sync() {
    if (syncing) return;
    syncing = true;
    try {
      if (!await programReviews.sync()) {
        console.warn('Training review role sync is incomplete. The watcher will retry in ten minutes.');
      }
    } catch (error) {
      logFailure('Training review roles could not sync. The watcher will retry in ten minutes.', error);
    } finally {
      syncing = false;
    }
  }
  void sync();
  setInterval(sync, 10 * 60_000).unref();
}

async function handlePirepButton(ctx) {
  const { interaction, db, roles, bridge = createPirepBridge() } = ctx;
  const reply = content => acknowledge(interaction, 'reply', { content, flags: MessageFlags.Ephemeral });
  const [prefix, control, pirepId, token, ...extra] = String(interaction.customId || '').split(':');
  const legacy = token === undefined && ['approve', 'reject'].includes(control);
  const action = legacy ? control : { a: 'approve', r: 'reject', g: 'guidance' }[control];
  const revision = parseRevision(token);
  if (prefix !== 'pirep' || extra.length || !validPirepId(pirepId) || !['approve', 'reject', 'guidance'].includes(action) ||
      (!legacy && !validReviewRevision(revision)) || !matchesCard(interaction.message, pirepId, interaction.client)) {
    return reply('❌ This review button is unavailable or does not match its PIREP.');
  }

  await acknowledge(interaction, 'deferUpdate');
  const member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true }).catch(() => null);
  if (!member || ![roles.INSTRUCTOR_PILOT_ROLE_ID, roles.COMMAND_STAFF_ROLE_ID].some(id => id && member.roles.cache.has(id))) {
    return interaction.followUp({ content: '❌ Your permission to review PIREPs could not be verified.', flags: MessageFlags.Ephemeral });
  }
  const notify = content => interaction.followUp({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  const refresh = async (expectedRevision, explain) => {
    const [record] = await fetchPendingPireps(db, pirepId);
    const url = reportUrl(pirepId);
    if (record?.pirep_id === pirepId && url) {
      const current = revisionOf(record);
      const status = await reviewStatus(bridge, pirepId);
      if (!validReviewRevision(current) || (expectedRevision && current !== expectedRevision) ||
          (status && (status.state !== PIREP_STATE.PENDING || status.revision !== current))) {
        return notify('The current review could not be loaded. Open the PIREP in Crew Center to verify its state.');
      }
      const reason = status?.reason ?? 'unknown';
      const notice = explain ? guidance(record, reason)
        : 'The pending report has been refreshed. Review the updated details and click again to decide.';
      // Never move a fresh pilot identity into a previous pilot’s thread.
      const channel = interaction.channel;
      if (channel) {
        const destination = channel.type === ChannelType.PrivateThread
          ? await activeCase(channel.parent, record)
          : await privateStaffChannel(interaction.guild, process.env.PENDING_PIREP_FALLBACK_CHANNEL_ID,
            interaction.client.user.id, [roles.INSTRUCTOR_PILOT_ROLE_ID, roles.COMMAND_STAFF_ROLE_ID]);
        if (destination?.id !== channel.id) {
          return notify('Open this report in Crew Center. The original review channel is no longer verified for this pilot.');
        }
      }
      await interaction.editReply(pendingMessage(record, url, undefined, reason));
      return notify(notice);
    }
    const state = reportState(await readReport(db, pirepId));
    if (state === PIREP_STATE.PENDING) return notify('The pending review could not be refreshed. Open the PIREP in phpVMS.');
    await interaction.editReply(resolvedMessage(interaction.message, pirepId, state));
    return notify(`The report is now ${pirepStateLabel(state)}.`);
  };
  const refreshSafely = async (expectedRevision, explain = false) => {
    try {
      await refresh(expectedRevision, explain);
    } catch {
      await notify('The report could not be refreshed. Open the original PIREP in Crew Center to verify its state.');
    }
  };
  if (legacy) return refreshSafely();
  if (action === 'guidance') return refreshSafely(revision, true);

  const reviewer = { discord_id: interaction.user.id, pilot_number: null };
  try {
    const [links] = await db.query(`SELECT u.pilot_id FROM discord_links d
      JOIN users u ON u.pilot_id = d.pilot_id WHERE d.discord_id = ? LIMIT 1`, [reviewer.discord_id]);
    const pilotId = String(links[0]?.pilot_id ?? '');
    if (/^[0-9]{1,15}$/.test(pilotId)) reviewer.pilot_number = 'C' + pilotId;
  } catch {
    console.warn('Could not look up the Discord PIREP reviewer’s linked pilot number.');
  }

  const result = await bridge.decide(pirepId, action, reviewer, revision);
  if (['training_record_required', 'training_review', 'native_review'].includes(result.code)) {
    return refreshSafely(result.revision, true);
  }
  if (result.code === 'stale' || (result.code === 'reconciled' && result.state === PIREP_STATE.PENDING &&
      validReviewRevision(result.revision) && result.revision !== revision)) return refreshSafely(result.revision);
  const resolved = Number.isInteger(result.state) && result.state !== PIREP_STATE.PENDING;
  if (!resolved) {
    const explanation = {
      not_found: 'The PIREP was not found.',
      invalid: 'The bridge rejected the PIREP ID or request.',
      unauthorized: 'The bridge rejected authentication.',
      busy: 'The review is temporarily busy.',
      disabled: 'Approval through Discord is disabled.',
      reconciled: 'The PIREP was still pending at the last check. The original request may still be running.',
    }[result.code] ?? 'The bridge is unavailable or the outcome could not be confirmed.';
    return interaction.followUp({
      content: `❌ ${explanation} Check the PIREP in the native phpVMS admin interface before taking action.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  let state = result.state;
  try {
    if (state === PIREP_STATE.ACCEPTED) {
      state = reportState(await readReport(db, pirepId));
      if (state === PIREP_STATE.PENDING) throw new Error('Acceptance is not yet visible in the bot database');
    }
    const reviewer = result.code === 'changed' && state === result.state ? interaction.user.tag : null;
    await interaction.editReply(resolvedMessage(interaction.message, pirepId, state, undefined, reviewer));
  } catch {
    return interaction.followUp({
      content: `phpVMS reported ${pirepStateLabel(result.state)}. The review message will reconcile once the persisted state can be shown.`,
      flags: MessageFlags.Ephemeral,
    });
  }
}

module.exports = {
  startPendingPirepWatcher,
  handlePirepButton,
  tickWatcher,
  reconcileTrainingReview,
};
