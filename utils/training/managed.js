const { createHmac, randomBytes } = require('node:crypto');
const fetch = require('node-fetch');
const { TrainingError, snowflake, code, text, pilotNumber } = require('./validation');
const { vipAdmissionRequired } = require('./enrollmentAdmission');

const unavailable = 'Crew Center could not confirm this training action. Check the current enrollment or request before retrying.';
const rejected = 'Crew Center did not authorize this training action. Refresh the program or request and check your staff access.';
const versionPattern = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/;
const challengePattern = /^[a-f0-9]{12}$/;
const eventPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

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
    if (!['program', 'enrollment', 'challenge'].includes(operation) || data.guildId !== guild) {
      throw new TrainingError(rejected);
    }
    const body = JSON.stringify(data);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString('hex');
    const path = '/api/oc/v1/service/training/' + operation;
    const signature = createHmac('sha256', secret).update(['POST', path, timestamp, nonce, body].join('\n')).digest('hex');
    try {
      const response = await fetchImpl(new URL(path, root), {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(7500), size: 16000,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json',
          'X-OC-Training-Timestamp': timestamp, 'X-OC-Training-Nonce': nonce, 'X-OC-Training-Signature': signature },
      });
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        if (response.status === 403 && operation !== 'program' && typeof response.json === 'function') {
          const problem = await response.json().catch(() => null);
          if (problem?.code === 'TRAINING_COMMAND_DENIED' && problem.type === 'urn:vuscg:problem:training-prerequisite') {
            throw new TrainingError(vipAdmissionRequired);
          }
        }
        throw new TrainingError(rejected);
      }
      if (!response.ok) throw new TrainingError(unavailable);
      const result = await response.json();
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new TrainingError(unavailable);
      return result;
    } catch (error) {
      if (error instanceof TrainingError) throw error;
      throw new TrainingError(unavailable);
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

async function isManaged(interaction, program, bridge = configuredBridge()) {
  const result = await bridge('program', { program: code(program, 'program'), ...await freshRoleProof(interaction) });
  if (typeof result.managed !== 'boolean') throw new TrainingError(unavailable);
  return result.managed;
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
  if (result.success !== true && !['applied', 'unchanged', 'confirmed', 'assigned', 'held'].includes(result.status)) {
    throw new TrainingError(unavailable);
  }
  return result;
}

module.exports = { enabled, createManagedBridge, freshRoleProof, findManagedPilot, isManaged, changeEnrollment, confirmChallenge };
