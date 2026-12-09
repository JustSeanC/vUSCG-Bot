const { createHmac, randomBytes, createHash } = require('node:crypto');
const fetch = require('node-fetch');
const { ChannelType, PermissionFlagsBits: Permissions, REST, Routes } = require('discord.js');
const { findTrainingThread } = require('./training/threads');

const snowflake = value => typeof value === 'string' && /^[1-9][0-9]{15,19}$/.test(value);
const markerPattern = /^OC-[a-f0-9]{24}$/;
const trainingRequest = 'training-requested';
const trainingRequestRole = '1186042519029555330';
const pinnedTrainingNotice = kind => [trainingRequest, 'training-assigned', 'training-next', 'training-repeat'].includes(kind);
const kinds = new Map([
  [ChannelType.GuildText, 'text'], [ChannelType.GuildAnnouncement, 'announcement'],
  [ChannelType.PublicThread, 'thread'], [ChannelType.AnnouncementThread, 'thread'], [ChannelType.GuildForum, 'forum'],
]);

function createNoticeBridge({ origin, secret, environment, guild, fetchImpl = fetch }) {
  let root;
  try {
    root = new URL(origin);
    if (root.protocol !== 'https:' || root.username || root.password || root.search || root.hash || root.pathname !== '/' ||
        !/^[a-f0-9]{64}$/.test(secret ?? '') || !['internal', 'production'].includes(environment) || !snowflake(guild)) return null;
  } catch { return null; }
  return async (operation, data) => {
    if (!['catalog', 'lease', 'begin', 'settle'].includes(operation)) throw new Error('Unknown notice operation');
    const url = new URL(`/api/oc/v1/service/notifications/${operation}`, root);
    const body = JSON.stringify({ environment, guild, data });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString('hex');
    const signature = createHmac('sha256', secret).update(['POST', url.pathname, timestamp, nonce, body].join('\n')).digest('hex');
    const res = await fetchImpl(url, { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(7500), size: 96000,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-VUSCG-Timestamp': timestamp,
        'X-VUSCG-Nonce': nonce, 'X-VUSCG-Signature': signature } });
    if (!res.ok) throw new Error(`Notice service returned ${res.status}`);
    return res.json();
  };
}

function failure(code) {
  return Object.assign(new Error(code), { noticeFailure: code });
}

function classify(error, sending) {
  if (error.noticeFailure) return { status: 'failed', failure: error.noticeFailure };
  const status = Number(error.status ?? error.statusCode);
  const code = Number(error.code);
  if (status === 429 || typeof error.retryAfter === 'number') return { status: 'retry', failure: 'rate_limit',
    retryAfter: Math.max(1, Math.ceil(Number(error.retryAfter ?? 1000) / 1000)) };
  if (code === 50007) return { status: 'failed', failure: 'private_delivery_closed' };
  if (status === 403) return { status: 'failed', failure: 'permission_changed' };
  if (status === 404) return { status: 'failed', failure: 'destination_missing' };
  if (status === 400) return { status: 'failed', failure: 'invalid_message' };
  return sending ? { status: 'ambiguous', failure: 'uncertain_send' } : { status: 'retry', failure: 'temporary' };
}

async function dispatchNotice(bridge, discord, job) {
  if (!job || !/^\d{1,18}$/.test(job.id) || !/^[a-f0-9-]{36}$/.test(job.lease) || !markerPattern.test(job.marker) ||
      !['public', 'individual', 'training', 'beta'].includes(job.audience) ||
      (pinnedTrainingNotice(job.kind) && (job.audience !== 'training' || job.target?.method !== 'training'))) return;
  const identity = { id: job.id, lease: job.lease };
  if (job.reconcile) {
    let found;
    try { found = await discord.find(job); } catch { /* An unavailable read never proves that sending failed. */ }
    const receipt = found ? { status: 'delivered', ...found } : { status: 'ambiguous', failure: 'marker_not_found' };
    return settle(bridge, identity, receipt);
  }
  let destination;
  try { destination = await discord.resolve(job); }
  catch (error) { return settle(bridge, identity, classify(error, false)); }
  const target = { ...identity, recipient: destination.recipient ?? null };
  if (pinnedTrainingNotice(job.kind)) {
    if (!snowflake(destination.channel?.id) || !snowflake(destination.recipient)) {
      return settle(bridge, identity, { status: 'failed', failure: 'thread_missing' });
    }
    target.thread = destination.channel.id;
  }
  const permit = await bridge('begin', target);
  if (permit?.state !== 'sending') return;
  let receipt;
  try { receipt = { status: 'delivered', ...await discord.send(job, destination, permit) }; }
  catch (error) { receipt = classify(error, true); }
  return settle(bridge, identity, receipt);
}

async function settle(bridge, identity, receipt) {
  const command = { ...identity, receipt };
  try { return await bridge('settle', command); }
  catch { return bridge('settle', command); }
}

function allowedPayload(message, job) {
  const { embed, content, mentions } = message ?? {};
  const authorized = role => snowflake(role);
  if (!embed || typeof embed.title !== 'string' || typeof content !== 'string' || !embed.footer?.text?.endsWith(job.marker) ||
      !Array.isArray(mentions?.roles) || mentions.roles.length > 5 || !mentions.roles.every(authorized) ||
      !Array.isArray(mentions.users) || mentions.users.length > 1 || !mentions.users.every(snowflake) ||
      (job.kind === trainingRequest ? (job.audience !== 'training' || mentions.roles.length !== 1 ||
        mentions.roles[0] !== trainingRequestRole) :
        (job.audience === 'individual' || job.audience === 'training') && mentions.roles.length > 0) ||
      (job.audience !== 'individual' && mentions.users.length > 0)) throw failure('invalid_message');
  if (content !== [...mentions.roles.map(id => `<@&${id}>`), ...mentions.users.map(id => `<@${id}>`)].join(' ')) throw failure('invalid_message');
  return { content, embeds: [embed], allowed_mentions: { parse: [], users: mentions.users, roles: mentions.roles, replied_user: false } };
}

async function resolveLinkedRecipient(db, guild, pilot) {
  if (!/^\d{1,15}$/.test(pilot ?? '')) throw failure('recipient_unlinked');
  const [rows] = await db.query(`SELECT CAST(l.discord_id AS CHAR) AS id FROM discord_links l
    JOIN users u ON u.pilot_id = l.pilot_id AND u.deleted_at IS NULL
    WHERE l.pilot_id = ? AND (SELECT COUNT(*) FROM discord_links r WHERE r.discord_id = l.discord_id) = 1 LIMIT 2`, [pilot]);
  if (rows.length !== 1 || !snowflake(rows[0].id)) throw failure('recipient_unlinked');
  await guild.members.fetch({ user: rows[0].id, force: true });
  return rows[0].id;
}

function createDiscordNotices(client, db, guild, { trainingParent, rest = new REST({ version: '10', retries: 0,
  timeout: 8000, rejectOnRateLimit: ['/channels'] }).setToken(client.token) } = {}) {
  const member = () => guild.members.me ?? guild.members.fetchMe();
  const scope = channel => channel?.guildId === guild.id;
  const base = channel => channel.isThread() ? channel.parent : channel;
  const restricted = channel => base(channel)?.permissionsFor(guild.roles.everyone)?.has(Permissions.ViewChannel) === false;
  async function channel(id) {
    const match = await guild.channels.fetch(id, { force: true });
    if (!scope(match)) throw failure('destination_missing');
    return match;
  }
  async function publicTarget(job, verifyWrite = true) {
    const parent = await channel(job.target.id);
    const item = job.forumThread ? await channel(job.forumThread) : parent;
    const kind = kinds.get(item.type);
    if (!kind || (job.forumThread ? parent.type !== ChannelType.GuildForum || item.parentId !== parent.id || kind !== 'thread' :
        (job.target.method === 'forum') !== (kind === 'forum'))) throw failure('destination_missing');
    if (job.audience === 'beta' && !restricted(item)) throw failure('permission_changed');
    const permissions = item.permissionsFor(await member());
    const need = item.isThread() ? Permissions.SendMessagesInThreads : Permissions.SendMessages;
    if (!permissions?.has([Permissions.ViewChannel, Permissions.ReadMessageHistory]) ||
        (verifyWrite && (!permissions.has([need, Permissions.EmbedLinks]) || item.locked))) throw failure('permission_changed');
    return item;
  }
  async function privateThreadPermissions(room, recipient) {
    if (!scope(room) || room.type !== ChannelType.PrivateThread || room.parentId !== trainingParent ||
        (await room.members.fetch({ member: recipient, force: true }))?.id !== recipient) throw failure('thread_missing');
    const permissions = room.permissionsFor(await member());
    if (!permissions?.has([Permissions.ViewChannel, Permissions.ReadMessageHistory])) throw failure('permission_changed');
    return permissions;
  }
  async function trainingThreadAccess(room, recipient, requireInstructorRole) {
    if (room?.locked || room?.archived) throw failure('thread_missing');
    const permissions = await privateThreadPermissions(room, recipient);
    if (!permissions.has([Permissions.SendMessagesInThreads, Permissions.EmbedLinks])) throw failure('permission_changed');
    if (!requireInstructorRole) return;
    const role = await guild.roles.fetch(trainingRequestRole, { force: true });
    const rolePermissions = role && room.permissionsFor(role);
    if (!role || role.id !== trainingRequestRole || role.managed || !rolePermissions?.has(Permissions.ViewChannel) ||
        (!role.mentionable && !permissions.has(Permissions.MentionEveryone))) throw failure('permission_changed');
    if (!rolePermissions.has(Permissions.ManageThreads)) {
      const participants = await room.members.fetch({ withMember: true, limit: 100 });
      const instructor = participants.find(participant => participant.guildMember?.roles.cache.has(role.id));
      if (!instructor || !(await guild.members.fetch({ user: instructor.id, force: true })).roles.cache.has(role.id)) {
        throw failure('permission_changed');
      }
    }
  }
  async function privateTarget(job) {
    const recipient = await resolveLinkedRecipient(db, guild, job.pilot);
    if (job.target.method === 'dm' && job.audience === 'individual') {
      const dm = await client.users.createDM(recipient);
      return { channel: dm, recipient };
    }
    if (job.target.method === 'training' && job.audience === 'training' && snowflake(trainingParent)) {
      const thread = await findTrainingThread(await channel(trainingParent), { pilotId: job.pilot, discordId: recipient },
        pinnedTrainingNotice(job.kind) ? 3 : undefined);
      if (!scope(thread) || thread.archived || thread.type !== ChannelType.PrivateThread) throw failure('thread_missing');
      if (pinnedTrainingNotice(job.kind)) await trainingThreadAccess(thread, recipient, job.kind === trainingRequest);
      return { channel: thread, recipient };
    }
    throw failure('thread_missing');
  }
  async function findMessage(room, marker) {
    const messages = await room.messages.fetch({ limit: 35 });
    return messages.find(msg => msg.author.id === client.user.id && msg.embeds.some(embed => embed.footer?.text?.endsWith(marker)));
  }
  return {
    async catalog() {
      const own = await member();
      const [channels, active, roles] = await Promise.all([guild.channels.fetch(), guild.channels.fetchActiveThreads(), guild.roles.fetch()]);
      const combined = new Map([...channels, ...active.threads]);
      return [
        ...[...combined.values()].filter(item => item && scope(item) && kinds.has(item.type)).map(item => {
          const kind = kinds.get(item.type);
          const permissions = item.permissionsFor(own);
          const write = item.isThread() ? Permissions.SendMessagesInThreads : Permissions.SendMessages;
          const tags = Object.fromEntries((item.availableTags ?? []).filter(tag => !tag.moderated || permissions?.has(Permissions.ManageThreads))
            .slice(0, 20).map(tag => [tag.id, tag.name]));
          return { id: item.id, guild: guild.id, kind, label: item.name, category: base(item)?.parent?.name ?? '',
            restricted: restricted(item), tags, usable: !!permissions?.has([Permissions.ViewChannel, Permissions.ReadMessageHistory, write, Permissions.EmbedLinks]) && !item.locked };
        }),
        ...[...roles.values()].filter(role => role.id !== guild.id && !role.managed).map(role => ({ id: role.id,
          guild: guild.id, kind: 'role', label: role.name, category: '', restricted: false, tags: {}, usable: true })),
      ].slice(0, 1100);
    },
    async resolve(job) {
      return ['public', 'beta'].includes(job.audience) ? { channel: await publicTarget(job), recipient: null } : privateTarget(job);
    },
    async send(job, destination, permit) {
      const pinned = pinnedTrainingNotice(job.kind);
      const room = pinned ? await channel(destination.channel.id) : destination.channel;
      if (pinned) {
        if (await resolveLinkedRecipient(db, guild, job.pilot) !== destination.recipient) throw failure('recipient_unlinked');
        await trainingThreadAccess(room, destination.recipient, job.kind === trainingRequest);
      }
      const payload = allowedPayload(permit.message, job);
      if (payload.allowed_mentions.users.some(id => id !== destination.recipient)) throw failure('recipient_unlinked');
      if (scope(room)) {
        const references = new Set([...JSON.stringify(payload.embeds).matchAll(/<#([1-9][0-9]{15,19})>/g)].map(match => match[1]));
        if (references.size > 2) throw failure('invalid_message');
        for (const id of references) {
          const reference = await channel(id);
          if (!reference.permissionsFor(await member())?.has(Permissions.ViewChannel) ||
              (job.audience === 'beta' && !restricted(reference))) throw failure('permission_changed');
        }
        for (const id of payload.allowed_mentions.roles) {
          const role = await guild.roles.fetch(id, { force: true });
          if (!role || role.managed || id === guild.id || (!role.mentionable && !room.permissionsFor(await member())?.has(Permissions.MentionEveryone))) {
            throw failure('permission_changed');
          }
        }
      }
      if (job.target.method === 'forum' && !job.forumThread) {
        if (permit.tag && !room.availableTags?.some(tag => tag.id === permit.tag)) throw failure('forum_inaccessible');
        const name = payload.embeds[0].title.replace(/\\/g, '').slice(0, 100).trim() || 'Operations notice';
        const post = await rest.post(Routes.threads(room.id), { body: { name, message: payload, applied_tags: permit.tag ? [permit.tag] : [] } });
        if (!snowflake(post?.id) || !snowflake(post.message?.id)) throw new Error('Unconfirmed forum receipt');
        return { thread: post.id, message: post.message.id };
      }
      const nonce = createHash('sha256').update(job.marker).digest('hex').slice(0, 25);
      const sent = await rest.post(Routes.channelMessages(room.id), { body: { ...payload, nonce, enforce_nonce: true } });
      if (!snowflake(sent?.id) || sent.channel_id !== room.id) throw new Error('Unconfirmed channel receipt');
      return { thread: room.id, message: sent.id };
    },
    async find(job) {
      if (pinnedTrainingNotice(job.kind)) {
        if (!snowflake(job.discordThread)) throw failure('thread_missing');
        const recipient = await resolveLinkedRecipient(db, guild, job.pilot);
        if (recipient !== job.discordTarget) throw failure('recipient_unlinked');
        const room = await channel(job.discordThread);
        await privateThreadPermissions(room, recipient);
        const message = await findMessage(room, job.marker);
        return message && { thread: room.id, message: message.id };
      }
      const target = ['public', 'beta'].includes(job.audience) ? { channel: await publicTarget(job, false) } : await privateTarget(job);
      if (target.recipient && target.recipient !== job.discordTarget) throw failure('recipient_unlinked');
      const room = target.channel;
      if (job.target.method !== 'forum' || job.forumThread) {
        const message = await findMessage(room, job.marker);
        return message && { thread: room.id, message: message.id };
      }
      const [active, archived] = await Promise.all([room.threads.fetchActive(), room.threads.fetchArchived({ type: 'public', limit: 25 })]);
      const posts = new Map([...active.threads, ...archived.threads]);
      for (const post of [...posts.values()].filter(thread => thread.parentId === room.id && thread.ownerId === client.user.id).slice(0, 30)) {
        const starter = await post.fetchStarterMessage().catch(() => null);
        if (starter?.author.id === client.user.id && starter.embeds.some(embed => embed.footer?.text?.endsWith(job.marker))) {
          return { thread: post.id, message: starter.id };
        }
      }
      return null;
    },
  };
}

function startOperationsNotices(client, db, settings) {
  if (settings.enabled !== 'true') return () => {};
  const bridge = createNoticeBridge(settings);
  if (!bridge) return () => {};
  let stopped = false;
  let timer;
  let catalogAt = 0;
  let discord;
  const poll = async () => {
    try {
      if (!client.isReady()) return;
      discord ??= createDiscordNotices(client, db, await client.guilds.fetch(settings.guild), settings);
      if (Date.now() >= catalogAt) {
        catalogAt = Date.now() + 5 * 60000;
        const catalog = await discord.catalog();
        for (let index = 0; index < catalog.length; index += 150) await bridge('catalog', { entries: catalog.slice(index, index + 150) });
        catalogAt = Date.now() + 30 * 60000;
      }
      const response = await bridge('lease', {});
      if (!Array.isArray(response?.deliveries) || response.deliveries.length > 5) return;
      for (const delivery of response.deliveries) {
        try { await dispatchNotice(bridge, discord, delivery); }
        catch { /* The server retains the lease and reconciles it without a blind resend. */ }
      }
    } catch { /* The Crew Center monitor retains delivery state. Never log raw transport objects. */ }
    finally { if (!stopped) timer = setTimeout(poll, 30000).unref(); }
  };
  timer = setTimeout(poll, 2500).unref();
  return () => { stopped = true; clearTimeout(timer); };
}

module.exports = { createNoticeBridge, dispatchNotice, createDiscordNotices, startOperationsNotices, classify };
