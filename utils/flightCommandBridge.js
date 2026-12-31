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
    const secret = { manual: manualSecret, move: moveSecret, location: manualSecret }[operation];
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
        if (operation === 'location' && response.ok && result.code === 'observed' &&
            validLocations(payload.registrations, result.outcome?.aircraft)) return result;
        if (response.ok && result.code === 'committed' && validOutcome(operation, result.outcome, payload.registration)) return result;
        if ([401, 403, 404, 409, 422, 503].includes(response.status) &&
            Object.hasOwn(failureMessages, result.code)) return result;
        return { code: 'uncertain' };
      } catch {
        return { code: 'uncertain' };
      }
    }

    const result = await request('');
    if (result.code !== 'uncertain' || operation === 'location') return result;
    const status = await request('/status');
    return status.code === 'committed' ? status : result;
  };
}

function validLocations(registrations, rows) {
  return Array.isArray(registrations) && Array.isArray(rows) && rows.length <= registrations.length &&
    new Set(rows.map(row => row?.registration)).size === rows.length && rows.every(row =>
      row && registrations.includes(row.registration) && typeof row.availability === 'string' &&
      /^(?:Available|Unavailable|In use|Availability unknown|Reserved(?: by [A-Z0-9-]{1,24})?(?: \((?:interrupted|awaiting filing|staff review needed)\))?)$/.test(row.availability));
}

// Exact first. Keep zeros, suffixes and custom registrations intact. Only Crew Center resolves writes.
function registrationCandidates(registration) {
  if (/^[0-9]{1,15}$/.test(registration)) return [registration, 'C' + registration];
  if (/^C[0-9]{1,15}$/.test(registration)) return [registration, registration.slice(1)];
  return [registration];
}

function validOutcome(operation, outcome, requested) {
  if (!outcome || typeof outcome !== 'object') return false;
  // Older committed receipts omit the registration. When supplied it must match this request.
  if (Object.hasOwn(outcome, 'registration')) {
    if (typeof outcome.registration !== 'string' || !/^[A-Z0-9-]{1,16}$/.test(outcome.registration) ||
        typeof requested !== 'string' || !registrationCandidates(requested).includes(outcome.registration)) return false;
  }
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
  aircraft: 'Check the tail in /location (6608 or C6608). Keep any leading zeros. If the aircraft is listed, check its availability and your permissions.',
  airport: 'Crew Center could not find a requested airport.',
  policy: 'Crew Center manual filing or training policy does not permit this submission.',
  duplicate: 'Native duplicate checking found a recently filed PIREP with the same flight details.',
  conflict: 'This request conflicts with an active flight or an existing submission.',
  invalid: 'Crew Center rejected one or more flight details.',
  not_found: 'No committed result was found.',
  unavailable: 'Crew Center could not verify this operation. Check the current report or aircraft before trying again.',
  uncertain: 'The result could not be confirmed. Check the current report or aircraft in Crew Center before submitting again.',
};

function commandFailure(result) {
  if (result.code === 'conflict') {
    if (result.reason === 'pilot_busy') return '❌ Finish, cancel or recover your current flight before filing another.';
    if (result.reason === 'aircraft_reserved') return '❌ This aircraft is reserved. Choose another aircraft or contact staff to review the reservation.';
  }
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

module.exports = { createFlightCommandBridge, commandFailure, sendCommandNotice, registrationCandidates };
