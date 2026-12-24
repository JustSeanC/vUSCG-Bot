const { Client, Routes, ChannelType, PermissionFlagsBits: P } = require("discord.js");

const snowflake = value => typeof value === "string" && /^[1-9][0-9]{15,19}$/.test(value);

async function countPins(rest, channelId) {
  const query = new URLSearchParams({ limit: "50" });
  const seen = new Set();
  for (let page = 0; page < 5; page++) {
    const { items, has_more } = await rest.get(Routes.channelMessages(channelId) + "/pins", { query });
    if (!Array.isArray(items) || items.length > 50 || typeof has_more !== "boolean") return null;
    for (const { message } of items) {
      if (!snowflake(message.id) || message.channel_id !== channelId || message.pinned !== true ||
          seen.has(message.id)) return null;
      seen.add(message.id);
    }
    if (!has_more) return seen.size;
    const before = items.at(-1)?.pinned_at;
    if (typeof before !== "string" || !Number.isFinite(Date.parse(before))) return null;
    query.set("before", before);
  }
  return null;
}

async function checkFerryAccess(client, env) {
  const { CLIENT_ID, GUILD_ID, DISCORD_TOKEN } = env;
  const result = { worker: env.OC_NOTICE_WORKER_ENABLED === "true", pins: env.OC_NOTICE_FERRY_PINS_ENABLED === "true",
    cleanup: env.OC_NOTICE_FERRY_PIN_CLEANUP_ENABLED === "true" };
  let step = "service configuration";
  try {
    if (!snowflake(CLIENT_ID) || !snowflake(GUILD_ID) || !DISCORD_TOKEN) throw Error();
    client.rest.setToken(DISCORD_TOKEN);
    step = "bot identity";
    const bot = await client.rest.get(Routes.user());
    if (bot.id !== CLIENT_ID || bot.bot !== true) throw Error();
    step = "guild and bot membership";
    const guild = await client.guilds.fetch({ guild: GUILD_ID, withCounts: false });
    if (guild.id !== GUILD_ID) throw Error();
    const member = await guild.members.fetch({ user: CLIENT_ID, force: true });
    if (member.id !== CLIENT_ID || member.isCommunicationDisabled()) throw Error();
    step = "unique ferry-list destination";
    const channels = await client.rest.get(Routes.guildChannels(GUILD_ID));
    const matches = channels.filter(item => item.name === "ferry-list");
    if (matches.length !== 1 || !snowflake(matches[0].id)) throw Error();
    const room = await guild.channels.fetch(matches[0].id, { force: true });
    if (room.guildId !== GUILD_ID || room.id !== matches[0].id || room.name !== "ferry-list" ||
        ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(room.type)) throw Error();
    step = "effective permissions";
    const rights = room.permissionsFor(member);
    result.permissions = { view: rights.has(P.ViewChannel), history: rights.has(P.ReadMessageHistory),
      send: rights.has(P.SendMessages), embed: rights.has(P.EmbedLinks),
      pin: rights.has(P.PinMessages ?? (1n << 51n)), manageMessages: rights.has(P.ManageMessages) };
    step = "pin count";
    if (!result.permissions.view || !result.permissions.history) throw Error();
    result.pinCount = await countPins(client.rest, room.id);
    if (result.pinCount === null) throw Error();
    result.freePins = 250 - result.pinCount;
    return result;
  } catch {
    return { ...result, unverified: step };
  }
}

if (require.main === module || ["[stdin]", "[eval]"].includes(module.id)) {
  require("dotenv").config({ quiet: true });
  const client = new Client({ intents: [], rest: { retries: 0, timeout: 8000, rejectOnRateLimit: () => true } });
  checkFerryAccess(client, process.env).then(result => {
    console.log(JSON.stringify(result));
    if (result.unverified) process.exitCode = 1;
  });
}
module.exports = { checkFerryAccess };
