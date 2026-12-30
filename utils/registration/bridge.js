const fetch = require('node-fetch');
const { trainingHeaders } = require('../training/headers');
const { TrainingError, snowflake, pilotNumber } = require('../training/validation');

const unavailable = 'Registration is unavailable here. Check Pending Pilots in Crew Center.';
const uncertain = 'No activation receipt came back. Check Pending Pilots in Crew Center before trying again.';
// A partial configuration must never invoke the old direct account writer.
const legacy = () => [undefined, '', 'false'].includes(process.env.OC_REGISTRATION_ENABLED);

function createRegistrationBridge(env = process.env, fetchImpl = fetch) {
  const secret = env.OC_TRAINING_MANAGED_BRIDGE_SECRET;
  let guildId, origin, access, channelId, commandRole;
  try {
    guildId = snowflake(env.GUILD_ID);
    channelId = snowflake(env.OC_REGISTRATION_CHANNEL_ID);
    commandRole = snowflake(env.COMMAND_STAFF_ROLE_ID);
    access = env.OC_REGISTRATION_ROLE_IDS.split(',').map(v => snowflake(v.trim()));
    const url = new URL(env.OC_TRAINING_MANAGED_BRIDGE_ORIGIN);
    if (env.OC_REGISTRATION_ENABLED !== 'true' || env.OC_TRAINING_MANAGED_BRIDGE_ENABLED !== 'true' ||
        !access.includes(commandRole) || access.includes(guildId) || new Set(access).size !== access.length ||
        url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
        !/^[a-f0-9]{64}$/.test(secret ?? '')) return null;
    origin = url.origin;
  } catch { return null; }
  const pilotUrl = pilotId => origin + '/operations-center/registration?pilot=' + pilotNumber(pilotId);

  async function request(operation, data, replay = false) {
    if (!['preview', 'confirm', 'claim', 'receipt'].includes(operation) ||
        (data.guildId !== undefined && data.guildId !== guildId)) throw new TrainingError(unavailable);
    const path = '/api/oc/v1/service/registration/' + operation;
    const body = JSON.stringify({ ...data, guildId });
    try {
      const response = await fetchImpl(new URL(path, origin), {
        method: 'POST', body, redirect: 'error', size: 16000, signal: AbortSignal.timeout(7500),
        headers: trainingHeaders(secret, path, body),
      });
      if ([403, 409, 422].includes(response.status)) {
        throw new TrainingError(response.status === 403 ? 'Check your staff role and linked Crew Center account.' :
          'The applicant or account link changed. Review Pending Pilots in Crew Center before continuing.');
      }
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (operation === 'receipt' && result?.ok !== true) throw new Error();
      if (operation === 'claim' && result?.job !== null && (!result?.job || typeof result.job !== 'object')) throw new Error();
      if (operation === 'preview' || operation === 'confirm') {
        if (result?.pilotId !== data.pilotId || result.url !== pilotUrl(data.pilotId) ||
            !['pending', 'active', 'incomplete'].includes(result.status) ||
            typeof result.name !== 'string' || !result.name.trim() || !/^[a-f0-9]{64}$/.test(result.revision) ||
            (result.discordId !== null && (typeof result.discordId !== 'string' || !/^\d{17,20}$/.test(result.discordId))) ||
            (operation === 'confirm' && (result.discordId !== data.discordId || result.status === 'pending'))) throw new Error();
      }
      return result;
    } catch (error) {
      if (error instanceof TrainingError) throw error;
      // Crew accepts only an exact sent receipt again under its original lease.
      // Re-sign the acknowledgment once, never repeat the Discord action.
      if (!replay && operation === 'receipt' && data.outcome === 'sent') return request(operation, data, true);
      throw new TrainingError(operation === 'confirm' ? uncertain : unavailable);
    }
  }
  const call = (operation, data = {}) => request(operation, data);
  return { call, guildId, channelId, commandRole, access, pilotUrl, dynoAccess: env.OC_REGISTRATION_DYNO_ACCESS };
}

module.exports = { createRegistrationBridge, legacy, unavailable };
