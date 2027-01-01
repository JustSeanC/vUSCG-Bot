const { trainingHeaders } = require('./headers');
const fetch = require('node-fetch');
const { TrainingError, OUTCOMES, snowflake, code, text, pilotNumber } = require('./validation');
const { vipAdmissionRequired } = require('./enrollmentAdmission');
const { instructorProgram, programNames } = require('./programPolicy');

const unavailable = 'Crew Center could not confirm this training action. Check the current enrollment or request before retrying.';
const uncertainConfirmation = 'No clear receipt came back. Check the current review or enrollment in Training Center. Do not sign off again.';
const rejected = 'Crew Center did not authorize this training action. Refresh the program or request and check your staff access.';
const pilotUnknown = 'Crew Center could not confirm your request. Check Your training requests in Training Center before trying again.';
const pilotUnavailable = 'Training requests are unavailable in Discord. Check available programs in Training Center.';
const pilotUnverified = 'Your membership could not be verified. Use the vUSCG server and check your linked Discord account.';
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

// A denial is rendered from local labels only. Never echo a backend title, trainee or review token.
function specialtyDenial(action, program, discordOnly = false) {
  if (!instructorProgram(program)) return null;
  const name = programNames[program];
  const article = program === 'mq9' ? 'an ' : 'a ';
  const choices = {
    review: 'review ' + name, evaluate: 'evaluate ' + name, enroll: 'enroll pilots in ' + name,
    qualify: 'approve ' + article + name + ' qualification', assign: 'assign ' + name + ' lessons', teach: 'teach ' + name,
  };
  if (!Object.hasOwn(choices, action)) return null;
  const denied = 'You’re not authorized to ' + choices[action];
  if (discordOnly) return denied + ' with this Discord command.';
  return denied + '. Ask ' + article + name + ' instructor or Command for help.';
}

class SpecialtyDenied extends TrainingError {
  constructor(message, program) {
    super(message);
    this.program = program;
  }
}

function refusal(operation, status, problem, origin, data) {
  if (operation === 'question' && status === 409 && problem?.status === 409 &&
      problem.type === 'about:blank' && problem.code === 'TRAINING_COMMAND_CONFLICT') {
    throw new QuestionConflict();
  }
  if (status === 403 && problem?.code === 'TRAINING_COMMAND_DENIED' && typeof problem.type === 'string' &&
      ['instructor', 'enrollment', 'challenge', 'program'].includes(operation)) {
    const match = /^urn:vuscg:problem:training-instructor-scope:([a-z]+):([a-z0-9]+)$/.exec(problem.type);
    if (match && (!data.program || data.program === match[2])) {
      const denial = specialtyDenial(match[1], match[2]);
      if (denial) throw new SpecialtyDenied(denial, match[2]);
    }
  }
  if (operation === 'request') {
    if (status === 409) return 'You may already have a pending request. Check Your training requests in Training Center.';
    if (status === 403 || status === 422) {
      return 'You cannot request this program right now. Check your enrollment, available programs and linked account in Training Center.';
    }
    return pilotUnavailable;
  }
  if (operation === 'instructor') {
    if (status === 409) return 'This review expired or the record changed. Run /training manage again to check the current choices.';
    if (status === 422) return 'Check the pilot, program and original report in /training manage. No change was confirmed.';
    return status === 401 || status === 403 ? rejected : unavailable;
  }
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

// A review reference only preselects a flight or ground lesson for the same signed-in instructor.
// Never accept a URL from the response body or include the reference in serialized details.
const reviewLinks = new WeakMap();
const recordingReviewLink = result => reviewLinks.get(result);

function allowedQuestionAudience(result) {
  return result && typeof result === 'object' && !Array.isArray(result) &&
    Object.keys(result).length === 1 && Object.hasOwn(result, 'allowed') && result.allowed === true;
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
    const progress = operation === 'progress';
    const questionAudience = operation === 'questionAudience';
    const projection = progress || operation === 'teaching' || operation === 'reviewRoles' || questionAudience;
    if ((!projection && !['program', 'enrollment', 'challenge'].includes(operation) &&
        !(['instructor', 'request'].includes(operation) && instructorEnabled()) &&
        !(operation === 'question' && enabled() && process.env.OC_NOTICE_TRAINING_QUESTIONS_ENABLED === 'true') &&
        !(operation === 'award' && managedAwardsEnabled())) || data?.guildId !== guild) {
      throw new TrainingError(rejected);
    }
    if (questionAudience) {
      const validId = id => typeof id === 'string' && /^[1-9]\d{16,19}$/.test(id) && BigInt(id) <= 0xffffffffffffffffn;
      const { questionId, discordUserId, observerIds } = data;
      if (!enabled() || process.env.OC_NOTICE_TRAINING_QUESTIONS_ENABLED !== 'true' ||
          Object.keys(data).length !== 4 || !validId(guild) || !validId(discordUserId) || discordUserId === guild ||
          typeof questionId !== 'string' || !/^[a-f0-9]{32}$/.test(questionId) ||
          !Array.isArray(observerIds) || observerIds.length > 64 || new Set(observerIds).size !== observerIds.length ||
          [...observerIds].some(id => !validId(id) || id === guild || id === discordUserId)) {
        throw new TrainingError(rejected);
      }
      data = { guildId: guild, questionId, discordUserId, observerIds: [...observerIds] };
    }
    if (operation === 'reviewRoles') {
      // Match ReviewRoleRoster's exact, bounded list. Never round Discord IDs through Number.
      const validId = id => typeof id === 'string' && /^[1-9]\d{16,19}$/.test(id);
      const ids = data.instructorIds;
      if (Object.keys(data).length !== 2 || !validId(guild) || !Array.isArray(ids) || !ids.length || ids.length > 64 ||
          new Set(ids).size !== ids.length || [...ids].some(id => !validId(id) || id === guild)) {
        throw new TrainingError(rejected);
      }
      data = { guildId: guild, instructorIds: [...ids] };
    }
    // Request a read-only projection on the existing signed program route.
    const body = JSON.stringify(projection ? { ...data, projection: operation } : data);
    const path = '/api/oc/v1/service/training/' + (projection ? 'program' : operation);
    const lookup = operation === 'instructor' && data.action === 'lookup';
    try {
      const response = await fetchImpl(new URL(path, root), {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(operation === 'award' ? 3500 : 7500),
        // Up to 50 private display names, each at most 250 Unicode characters before JSON escaping.
        size: operation === 'instructor' && data.action === 'requests' ? 164000 : progress ? 131072 : 16000,
        headers: { ...trainingHeaders(secret, path, body), ...(lookup && { 'X-OC-Review-Selection': '1' }) },
      });
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        const problem = typeof response.json === 'function' ? await response.json().catch(() => null) : null;
        if (operation === 'instructor' && data.requestId && response.status === 409) {
          throw new TrainingError('This request changed. Reopen /training requests to review the current list.');
        }
        throw new TrainingError(refusal(operation, response.status, problem, root.origin, data));
      }
      if (operation === 'request' && response.status === 429) throw new TrainingError(pilotUnknown);
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
      if (questionAudience && !allowedQuestionAudience(result)) throw new TrainingError(rejected);
      const selection = lookup && response.headers?.get?.('X-OC-Review-Selection');
      if (typeof selection === 'string' && selection.length === 32 && /^[a-f0-9]+$/.test(selection)) {
        reviewLinks.set(result, root.origin + '/operations-center/training-center/review#selection=' + selection);
      }
      return result;
    } catch (error) {
      if (error instanceof TrainingError) throw error;
      if (operation === 'request') throw new UncertainPilotRequest(pilotUnknown);
      if (operation === 'instructor' && data.action === 'review') throw new PreviewUnavailable(unavailable);
      if (operation === 'instructor' && ['confirm', 'enrollment'].includes(data.action)) throw new UncertainReview(unavailable);
      throw new TrainingError(operation === 'challenge' ? uncertainConfirmation : unavailable);
    }
  };
}

function enabled() {
  return process.env.OC_TRAINING_MANAGED_BRIDGE_ENABLED === 'true';
}

class PreviewUnavailable extends TrainingError {}
class QuestionConflict extends TrainingError {}
class UncertainReview extends TrainingError {}
class UncertainPilotRequest extends TrainingError {}

function instructorEnabled() {
  return enabled() && process.env.OC_TRAINING_INSTRUCTOR_ACTIONS === 'true';
}

function managedAwardsEnabled() {
  return instructorEnabled() && process.env.OC_TRAINING_MANAGED_AWARDS === 'true';
}

async function instructorRequest(interaction, fields, bridge = configuredBridge()) {
  if (!instructorEnabled()) throw new TrainingError(rejected);
  const proof = await freshRoleProof(interaction);
  if (!instructorEnabled()) throw new TrainingError(rejected);
  return bridge('instructor', { ...fields, interactionId: snowflake(interaction.id), ...proof });
}

// Self-service only. The original interaction identifies one request at Crew Center.
// Retry a lost reply once, with a new signature but exactly the same identity and input.
async function pilotRequest(interaction, program, bridge = configuredBridge()) {
  if (!instructorEnabled()) throw new TrainingError(pilotUnavailable);
  if (!instructorProgram(program)) throw new TrainingError('Choose a listed training program.');
  const interactionId = snowflake(interaction.id);
  const proof = async () => {
    const member = await freshRoleProof(interaction).catch(() => null);
    if (!member) throw new TrainingError(pilotUnverified);
    if (!instructorEnabled()) throw new TrainingError(pilotUnavailable);
    return { ...member, interactionId, program };
  };
  const data = await proof();
  let result;
  try {
    result = await bridge('request', data);
  } catch (error) {
    if (!(error instanceof UncertainPilotRequest)) throw error;
    const checked = await proof().catch(() => null);
    if (JSON.stringify(checked) !== JSON.stringify(data)) throw new TrainingError(pilotUnknown);
    try {
      result = await bridge('request', data);
    } catch {
      throw new TrainingError(pilotUnknown);
    }
  }
  if (typeof result?.message !== 'string' || !result.message.trim() || result.message.length > 500 ||
      /[\u0000-\u001f\u007f@<>]|https?:\/\//i.test(result.message) || Object.keys(result).length !== 1) {
    throw new TrainingError(pilotUnknown);
  }
  return result.message;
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

async function freshMember(interaction) {
  if (!interaction.inGuild() || interaction.guildId !== process.env.GUILD_ID) throw new TrainingError(rejected);
  const guildId = snowflake(interaction.guildId);
  const discordUserId = snowflake(interaction.user.id);
  const member = await interaction.guild.members.fetch({ user: discordUserId, force: true }).catch(() => null);
  if (!member || member.id !== discordUserId || member.guild?.id !== guildId) throw new TrainingError(rejected);
  return { member, guildId, discordUserId };
}

function roleProof({ member, guildId, discordUserId }) {
  const roleIds = Array.from(member.roles.cache.keys()).filter(id => id !== guildId).map(snowflake).sort();
  if (roleIds.length > 100) throw new TrainingError(rejected);
  return { guildId, discordUserId, roleIds };
}

async function freshRoleProof(interaction) {
  return roleProof(await freshMember(interaction));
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
  if (result?.managed !== true || (result.success !== undefined && result.success !== true) ||
      !['applied', 'unchanged'].includes(result.status) ||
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

module.exports = { enabled, specialtyDenial, SpecialtyDenied, createManagedBridge, allowedQuestionAudience, freshMember, roleProof, freshRoleProof,
  findManagedPilot, enrollmentRoute, requireEntryReview,
  changeEnrollment, confirmChallenge, instructorEnabled, instructorRequest, recordingReviewLink, PreviewUnavailable, UncertainReview,
  managedAwardsEnabled, configuredBridge, pilotRequest, QuestionConflict };
