const { MessageType, PermissionFlagsBits: Permissions, Routes } = require('discord.js');
const { setTimeout: delay } = require('node:timers/promises');

// discord.js 14.18 predates the current pin permission and non-deprecated REST routes.
const pinMessages = Permissions.PinMessages ?? (1n << 51n);
const snowflake = id => typeof id === 'string' && /^[1-9][0-9]{15,19}$/.test(id);
const fields = ['pinned', 'pinOwned', 'pinAt', 'pinCleanup'];
const sameIntent = (a, b) => fields.every(key => a[key] === b[key]);

function validIntent(edit) {
  if (edit.pinned === undefined) return fields.every(key => edit[key] === undefined);
  if (typeof edit.pinned !== 'boolean' || typeof edit.pinOwned !== 'boolean' ||
      typeof edit.pinCleanup !== 'boolean') return false;
  if (!edit.pinOwned) return edit.pinAt === undefined;
  return typeof edit.pinAt === 'string' && edit.pinAt.length === 24 && Number.isFinite(Date.parse(edit.pinAt)) &&
    new Date(edit.pinAt).toISOString() === edit.pinAt;
}

function warning(error) {
  if (Number(error.code) === 30003) return 'pin_capacity';
  if (Number(error.status ?? error.statusCode) === 429 || typeof error.retryAfter === 'number') return 'pin_rate';
  if (error.noticeFailure === 'permission_changed' || Number(error.status ?? error.statusCode) === 403 ||
      [50001, 50013].includes(Number(error.code))) return 'pin_permission';
  return 'pin_unverified';
}

// An existing pin's timestamp is its generation. Never adopt a pin on the strength of
// the original author, or remove a staff pin made since the last confirmed operation.
async function pinTime(rest, pins, edit, botId, storedTime) {
  const query = new URLSearchParams({ limit: '50' });
  async function find() {
    const page = await rest.get(pins, { query });
    if (!Array.isArray(page?.items) || page.items.length > 50) return [];
    return page.items.filter(item => item?.message?.id === edit.messageId);
  }
  let items = await find();
  if (!items.length && storedTime) {
    // Seek the known generation directly when it is older than the newest page.
    query.set('before', new Date(Date.parse(storedTime) + 1).toISOString());
    items = await find();
  }
  if (items.length !== 1) return null;
  const { message, pinned_at: timestamp } = items[0];
  if (message.channel_id !== edit.channelId || message.pinned !== true || message.author?.id !== botId ||
      message.webhook_id || typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) return null;
  return new Date(timestamp).toISOString();
}

async function matchingNotice(notice, { botId, guildId, edit, rest }, after, pinnedAt) {
  const ref = notice?.message_reference;
  if (!ref || (ref.guild_id !== undefined && ref.guild_id !== guildId)) return false;
  const exact = notice?.type === MessageType.ChannelPinnedMessage && snowflake(notice.id) &&
    notice.id !== edit.messageId && BigInt(notice.id) > BigInt(after) &&
    notice.author?.id === botId && !notice.webhook_id && notice.channel_id === edit.channelId &&
    (notice.guild_id === undefined || notice.guild_id === guildId) &&
    (ref.type === undefined || ref.type === 0) &&
    ref.channel_id === edit.channelId && ref.message_id === edit.messageId &&
    typeof notice.timestamp === 'string' && Math.abs(Date.parse(notice.timestamp) - Date.parse(pinnedAt)) <= 2000;
  if (!exact || ref.guild_id === guildId) return exact;
  // Discord omits guild_id on same-channel system references. Prove the channel's
  // server directly on both the discovery read and the final cleanup read.
  try {
    const room = await rest.get(Routes.channel(edit.channelId));
    return room?.id === edit.channelId && room.guild_id === guildId;
  } catch { return false; }
}

async function pinNotice(context, messages, after, pinAt) {
  const { rest, edit, botId } = context;
  const query = new URLSearchParams({ after, limit: '5' });
  let notices = await rest.get(messages, { query });
  if (Array.isArray(notices) && !notices.length) {
    // A system notice can lag the pin. Repeat only the empty read, never the PUT.
    await delay(250);
    notices = await rest.get(messages, { query });
    if (await pinTime(rest, messages + '/pins', edit, botId, pinAt) !== pinAt) return null;
  }
  // A full page may omit a competing notice. Count all pinners before checking
  // the bot identity so a fast staff repin cannot be attributed to our PUT.
  if (!Array.isArray(notices) || notices.length >= 5) return null;
  const candidates = notices.filter(value => value?.type === MessageType.ChannelPinnedMessage &&
    value.message_reference?.message_id === edit.messageId);
  return candidates.length === 1 && await matchingNotice(candidates[0], context, after, pinAt) ? candidates[0] : null;
}

async function cleanupNotice(context, notice, after, pinAt) {
  const { rest, edit, permissions, cleanupEnabled } = context;
  if (!edit.pinCleanup) return {};
  try {
    if (!cleanupEnabled || !(await permissions()).has(Permissions.ManageMessages)) return { pinWarning: 'cleanup_permission' };
    if (notice.pinned !== false || (await context.read()).pinned !== true ||
        await pinTime(rest, Routes.channelMessages(edit.channelId) + '/pins', edit, context.botId, pinAt) !== pinAt) {
      return { pinWarning: 'cleanup_unverified' };
    }
    const path = Routes.channelMessage(edit.channelId, notice.id);
    const fresh = await rest.get(path);
    if (fresh?.id !== notice.id || fresh.pinned !== false || fresh.timestamp !== notice.timestamp ||
        !(await matchingNotice(fresh, context, after, pinAt))) return { pinWarning: 'cleanup_unverified' };
    // Only this newly observed, bot-authored type-6 system notice may be removed.
    await rest.delete(path);
    return {};
  } catch (error) {
    return { pinWarning: warning(error) === 'pin_permission' ? 'cleanup_permission' : 'cleanup_unverified' };
  }
}

// Called only after an exact public edit or an exact read-only reconciliation.
// An optional pin failure must not replay the post or roll back a confirmed edit.
async function syncFerryPin(context) {
  const { rest, edit, botId, permissions, read, reconcile } = context;
  const unowned = { pinOwned: false };
  const previous = edit.pinOwned ? { pinOwned: true, pinAt: edit.pinAt } : unowned;
  const unknown = { ...previous, pinWarning: 'pin_unverified' };
  const manual = { ...unowned, pinWarning: 'pin_manual' };
  const messages = Routes.channelMessages(edit.channelId);
  const pins = messages + '/pins';
  const target = pins + '/' + edit.messageId;
  try {
    const current = await read();
    if (typeof current.pinned !== 'boolean') return unknown;
    if (current.pinned) {
      if (!edit.pinOwned) return reconcile ? unknown : manual;
      const time = await pinTime(rest, pins, edit, botId, edit.pinAt);
      if (time === null) return unknown;
      if (time !== edit.pinAt) return manual;
      if (edit.pinned) return previous;
    } else {
      if (!edit.pinned) return unowned;
      if (edit.pinOwned) return manual;
    }
    if (reconcile) return unknown;
    if (!(await permissions()).has(pinMessages)) return { ...previous, pinWarning: 'pin_permission' };
    if (!edit.pinned) {
      // Discord has no conditional unpin. Recheck the exact generation immediately before DELETE.
      if (!(await read()).pinned || await pinTime(rest, pins, edit, botId, edit.pinAt) !== edit.pinAt) return unknown;
      await rest.delete(target);
      return (await read()).pinned === false ? unowned : unknown;
    }
    // Scope the type-6 receipt to this one PUT. Never search historical posts or adopt
    // another author's operation. Do not add gateway intents for this optional feature.
    const recent = await rest.get(messages, { query: new URLSearchParams({ limit: '1' }) });
    const after = recent?.[0]?.id;
    if (!Array.isArray(recent) || recent.length !== 1 || !snowflake(after) ||
        recent[0].channel_id !== edit.channelId || BigInt(after) < BigInt(edit.messageId)) return unknown;
    const before = await read();
    if (before.pinned !== false) return before.pinned === true ? manual : unknown;
    await rest.put(target);
    if ((await read()).pinned !== true) return unknown;
    const pinAt = await pinTime(rest, pins, edit, botId);
    if (!pinAt) return unknown;
    const notice = await pinNotice(context, messages, after, pinAt);
    if (!notice) return unknown;
    return { pinOwned: true, pinAt, ...await cleanupNotice(context, notice, after, pinAt) };
  } catch (error) {
    return { ...previous, pinWarning: warning(error) };
  }
}

module.exports = { validIntent, sameIntent, syncFerryPin };
