const { createHmac, randomBytes } = require('node:crypto');
const fetch = require('node-fetch');
const { TrainingError, OUTCOMES, snowflake, code, text, pilotNumber } = require('./validation');
const { vipAdmissionRequired } = require('./enrollmentAdmission');

const unavailable = 'Crew Center could not confirm this training action. Check the current enrollment or request before retrying.';
const uncertainConfirmation = 'No clear receipt came back. Check the current review or enrollment in Training Center. Do not sign off again.';
const rejected = 'Crew Center did not authorize this training action. Refresh the program or request and check your staff access.';
const versionPattern = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/;
const challengePattern = /^[a-f0-9]{12}$/;
const eventPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function trackReview(origin, changed = false) {
  let destination = 'Crew Center → Training Center → Manage training';
  try {
    const base = new URL(origin);
    if (base.protocol === 'https:' && !base.username && !base.password && !base.search && !base.hash && base.pathname === '/') {
      destination = '[Crew Center](' + base.origin + '/operations-center/training-center/manage?program=fw)';
    }
  } catch { /* Keep menu instructions if there is no trusted origin. */ }
  return (changed ? 'The published curriculum changed. Review the current version. ' : '') +
    'Open ' + destination + ', find the pilot and review Fixed Wing enrollment. Choose Mobile or Little Rock for Stage 3. ' +
    'Check the track, then use `/training confirm` with your own new private code. This request made no enrollment change.';
}

function refusal(operation, status, problem, origin) {
  if (operation !== 'program') {
    if (status === 403 && problem?.code === 'TRAINING_COMMAND_DENIED' && problem.type === 'urn:vuscg:problem:training-prerequisite') {
      return vipAdmissionRequired;
    }
    if (status === 422 && problem?.code === 'TRAINING_COMMAND_INVALID' && problem.type === 'urn:vuscg:problem:training-track-required') {
      return trackReview(origin);
    }
    if (status === 409 && problem?.code === 'TRAINING_COMMAND_CONFLICT' && problem.type === 'urn:vuscg:problem:training-track-changed') {
      return trackReview(origin, true);
    }
    if (status === 409 && problem?.code === 'TRAINING_COMMAND_EXPIRED' && operation === 'challenge') {
      return 'That code expired or does not match your account. Review the action in Crew Center and use your own new confirmation code.';
    }
    if (status === 409) return 'The training record changed. Refresh Crew Center and review its current state before confirming again.';
    if (status === 422) return 'Crew Center could not use this selection. Review the program, pilot and required fields in Training Center.';
  }
  if (status === 401 || status === 403) return rejected;
  return operation === 'challenge' ? uncertainConfirmation : unavailable;
}

function createManagedBridge({ origin, secret, guild, fetchImpl = fetch }) {
  let root;
  try {
    root = new URL(origin);
    snowflake(guild);
    if (root.protocol !== 'https:' || root.username || root.password || root.search || root.hash || root.pathname !== '/'
       || !/^[a-f0-9]{64}$/.test(secret ?? '')) return null;
  } catch {
    return null;
  }
  return async (operation, data) => {
    if (!['program', 'enrollment', 'challenge', 'progress'].includes(operation) || data.guildId !== guild) {
      throw new TrainingError(rejected);
    }
    // Request a read-only projection on the existing signed program route.
    const progress = operation === 'progress';
    const body = JSON.stringify(progress ? { ...data, projection: 'progress' } : data);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString('hex');
    const path = '/api/oc/v1/service/training/' + (progress ? 'program' : operation);
    const signature = createHmac('sha256', secret).update(['POST', path, timestamp, nonce, body].join('\n')).digest('hex');
    try {
      const response = await fetchImpl(new URL(path, root), {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(7500),
        size: progress ? 131072 : 16000,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json',
          'X-OC-Training-Timestamp': timestamp, 'X-OC-Training-Nonce': nonce, 'X-OC-Training-Signature': signature },
      });
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        const problem = typeof response.json === 'function' ? await response.json().catch(() => null) : null;
        throw new TrainingError(refusal(operation, response.status, problem, root.origin));
      }
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
      return result;
    } catch (error) {
      if (error instanceof TrainingError) throw error;
      throw new TrainingError(operation === 'challenge' ? uncertainConfirmation : unavailable);
    }
  };
}

function enabled() {
  return process.env.OC_TRAINING_MANAGED_BRIDGE_ENABLED === 'true';
}

function configuredBridge() {
  const bridge = createManagedBridge({
    origin: process.env.OC_TRAINING_MANAGED_BRIDGE_ORIGIN,
    secret: process.env.OC_TRAINING_MANAGED_BRIDGE_SECRET,
    guild: process.env.GUILD_ID,
  });
  if (!bridge) throw new TrainingError(unavailable);
  return bridge;
}

async function freshRoleProof(interaction) {
  if (!interaction.inGuild() || interaction.guildId !== process.env.GUILD_ID) throw new TrainingError(rejected);
  const guildId = snowflake(interaction.guildId);
  const discordUserId = snowflake(interaction.user.id);
  const member = await interaction.guild.members.fetch({ user: discordUserId, force: true }).catch(() => null);
  if (!member || member.id !== discordUserId || member.guild?.id !== guildId) throw new TrainingError(rejected);
  const roleIds = Array.from(member.roles.cache.keys()).filter(id => id !== guildId).map(snowflake).sort();
  if (roleIds.length > 100) throw new TrainingError(rejected);
  return { guildId, discordUserId, roleIds };
}

async function findManagedPilot(db, value) {
  const [rows] = await db.execute('SELECT CAST(id AS CHAR) AS id, pilot_id, name FROM users WHERE pilot_id=? AND deleted_at IS NULL LIMIT 2',
    [pilotNumber(value)]);
  if (rows.length !== 1) throw new TrainingError('Select a pilot with one current phpVMS account.');
  return rows[0];
}

async function enrollmentRoute(interaction, program, bridge = configuredBridge()) {
  const result = await bridge('program', { program: code(program, 'program'), ...await freshRoleProof(interaction) });
  if (typeof result?.managed !== 'boolean' || (result.requiresTrackReview !== undefined &&
      (typeof result.requiresTrackReview !== 'boolean' || !result.managed || program !== 'fw'))) throw new TrainingError(unavailable);
  if (!result.managed) return 'legacy';
  return result.requiresTrackReview ? 'review' : 'managed';
}

function requireEntryReview(route, action, existing) {
  if (route === 'review' && (action === 'reopen' || (action === 'enroll' && !existing))) {
    throw new TrainingError(trackReview(process.env.OC_TRAINING_MANAGED_BRIDGE_ORIGIN));
  }
}

async function changeEnrollment(interaction, input, bridge = configuredBridge()) {
  const { action, pilot, program, expected, traineeDiscordId, completionEvent, reason, note, repeat = false } = input;
  if (!['enroll', 'resume', 'pause', 'reopen'].includes(action) || !/^[1-9]\d{0,19}$/.test(String(pilot.id)) ||
      (expected !== null && !versionPattern.test(expected ?? '')) ||
      (action === 'reopen' && (!eventPattern.test(completionEvent ?? '') || expected === null))) {
    throw new TrainingError('Review the current enrollment in Crew Center before confirming this change.');
  }
  const interactionId = snowflake(interaction.id);
  const result = await bridge('enrollment', {
    action, pilotId: String(pilot.id), program: code(program, 'program'), expected, operationId: interactionId, interactionId,
    ...await freshRoleProof(interaction),
    ...(pilot.pilot_id == null ? {} : { publicPilotId: Number(pilotNumber(pilot.pilot_id)) }),
    ...(traineeDiscordId ? { traineeDiscordId: snowflake(traineeDiscordId) } : {}),
    ...(completionEvent ? { completionEvent } : {}),
    ...(reason ? { reason: text(reason, 'Reason', true) } : {}),
    ...(note ? { note: text(note, 'Instructor note') } : {}),
    ...(repeat ? { repeat: true } : {}),
  });
  if (result.managed !== true || !['applied', 'unchanged'].includes(result.status) ||
      (result.enrollmentVersion != null && !versionPattern.test(result.enrollmentVersion)) ||
      (result.eventId != null && !eventPattern.test(result.eventId))) throw new TrainingError(unavailable);
  return result;
}

async function confirmChallenge(interaction, value, bridge = configuredBridge()) {
  const code = (value ?? '').trim().toLowerCase();
  if (!challengePattern.test(code)) throw new TrainingError('Use the 12-character confirmation code shown in your Training Center.');
  const result = await bridge('challenge', { code, interactionId: snowflake(interaction.id), ...await freshRoleProof(interaction) });
  // A lesson result and a native report decision are independent of the receipt.
  // Display text alone (including an older server's review) cannot confirm a write.
  if (result?.receipt !== undefined || result?.outcome !== undefined) {
    const evaluation = result.receipt === 'evaluation_saved' && typeof result.outcome === 'string'
      && Object.hasOwn(OUTCOMES, result.outcome) && result.expected > 0;
    const association = result.receipt === 'association_saved' && result.outcome === null;
    if (result.success !== true || (!evaluation && !association) || result.status !== undefined ||
        !Number.isSafeInteger(result.expected) || result.expected < 0 || ![1, 2, 6].includes(result.nativeState)) {
      throw new TrainingError(uncertainConfirmation);
    }
  } else if ((result?.success !== undefined && result.success !== true) ||
      !['applied', 'unchanged', 'confirmed', 'assigned', 'held'].includes(result?.status)) {
    throw new TrainingError(uncertainConfirmation);
  }
  return result;
}

module.exports = { enabled, configuredBridge, createManagedBridge, freshRoleProof, findManagedPilot, enrollmentRoute, requireEntryReview, changeEnrollment, confirmChallenge };
