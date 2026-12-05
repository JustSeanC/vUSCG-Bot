const { logFailure } = require('./interactionResponses');
const { createHmac, randomBytes, createHash } = require('node:crypto');
const fetch = require('node-fetch');

function createFlightCommandBridge({
  baseUrl = process.env.PIREP_BRIDGE_URL,
  manualSecret = process.env.DISCORD_MANUAL_PIREP_SECRET,
  moveSecret = process.env.DISCORD_MOVE_AIRCRAFT_SECRET,
  fetchImpl = fetch,
} = {}) {
  return async (operation, payload) => {
    const secret = { manual: manualSecret, move: moveSecret }[operation];
    let url;
    try {
      url = new URL(baseUrl);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
          !/^[a-f0-9]{64}$/.test(secret ?? '') || (secret === manualSecret && secret === moveSecret)) throw new Error();
    } catch {
      return { code: 'disabled' };
    }
    const root = url.pathname.replace(/\/$/, '') + '/api/vuscgcustom/discord-flight/' + operation;
    const body = JSON.stringify(payload);

    async function request(suffix) {
      url.pathname = root + suffix;
      const timestamp = String(Math.floor(Date.now() / 1000));
      const nonce = randomBytes(16).toString('hex');
      const signature = createHmac('sha256', secret)
        .update(['POST', url.pathname, timestamp, nonce, body].join('\n')).digest('hex');
      try {
        const response = await fetchImpl(url.toString(), {
          method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(5000), size: 4096,
          headers: {
            'Content-Type': 'application/json', Accept: 'application/json',
            'X-VUSCG-Timestamp': timestamp, 'X-VUSCG-Nonce': nonce, 'X-VUSCG-Signature': signature,
          },
        });
        if (response.status === 401) return { code: 'unauthorized' };
        const result = await response.json();
        if (result.request_id !== payload.request_id) return { code: 'uncertain' };
        if (response.ok && result.code === 'committed' && validOutcome(operation, result.outcome)) return result;
        if ([401, 403, 404, 409, 422, 503].includes(response.status) &&
            Object.hasOwn(failureMessages, result.code)) return result;
        return { code: 'uncertain' };
      } catch {
        return { code: 'uncertain' };
      }
    }

    const result = await request('');
    if (result.code !== 'uncertain') return result;
    const status = await request('/status');
    return status.code === 'committed' ? status : result;
  };
}

function validOutcome(operation, outcome) {
  if (!outcome || typeof outcome !== 'object') return false;
  const airport = value => typeof value === 'string' && /^[A-Z0-9]{2,5}$/.test(value);
  if (operation === 'move') {
    return (outcome.from === null || airport(outcome.from)) && airport(outcome.to) &&
      [outcome.status_before, outcome.status_after].every(status => typeof status === 'string' && /^[AMSRWC]$/.test(status));
  }
  const movement = ['moved', 'unchanged', 'held', 'pending', 'declined', 'rejected'];
  return typeof outcome.pirep_id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(outcome.pirep_id) &&
    typeof outcome.pilot_number === 'string' && /^[0-9]{1,15}$/.test(outcome.pilot_number) &&
    [1, 2, 6].includes(outcome.state) && outcome.credited === (outcome.state === 2) &&
    outcome.aircraft_status === 'A' &&
    (outcome.distance === null || (Number.isFinite(outcome.distance) && outcome.distance >= 0)) &&
    movement.includes(outcome.pilot_movement) && movement.includes(outcome.aircraft_movement);
}

const failureMessages = {
  disabled: 'This command is not enabled on Crew Center.',
  unauthorized: 'Your current permissions could not be verified.',
  identity: 'A unique, eligible Crew Center account link is required.',
  aircraft: 'The aircraft was not found, is unavailable, or is outside your filing permissions.',
  airport: 'A requested airport was not found or does not match the required departure location.',
  policy: 'Crew Center manual filing or training policy does not permit this submission.',
  duplicate: 'Native duplicate checking found a recently filed PIREP with the same flight details.',
  conflict: 'This request conflicts with an active flight or an existing submission.',
  invalid: 'Crew Center rejected one or more flight details.',
  not_found: 'No committed result was found.',
  unavailable: 'Crew Center could not verify this operation. Check the current report or aircraft before trying again.',
  uncertain: 'The result could not be confirmed. Check the current report or aircraft in Crew Center before submitting again.',
};

function commandFailure(result) {
  return '❌ ' + (failureMessages[result.code] ?? failureMessages.uncertain);
}

async function sendCommandNotice(client, channelId, interactionId, content) {
  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isTextBased()) return;
    const nonce = createHash('sha256').update('discord-flight:' + interactionId).digest('hex').slice(0, 25);
    const message = content.length > 1950 ? content.slice(0, 1949) + '…' : content;
    await channel.send({ content: message, nonce, enforceNonce: true, allowedMentions: { parse: [] } });
  } catch (error) {
    logFailure('Could not post a confirmed flight command notice:', error);
  }
}

module.exports = { createFlightCommandBridge, commandFailure, sendCommandNotice };
