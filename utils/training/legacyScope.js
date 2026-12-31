const managed = require('./managed');
const { TrainingError } = require('./validation');
const { instructorProgram, instructorPrograms } = require('./programPolicy');

const unavailable = 'I couldn’t verify your instructor access with Crew Center. Check Training Center before trying again.';
const limited = 'This view includes other training programs. Use /training manage to select a rating you teach, or ask Command for help.';

// This can narrow an existing legacy command permission only. It cannot authorize
// a managed write, award, enrollment or native report decision on its own.
async function requireSpecialty({ interaction, roles }, action, program, actorRole) {
  // A standalone legacy bot has no managed rosters. A configured but unavailable
  // bridge must never fall back to Discord-only permission.
  if (!managed.enabled() && !process.env.OC_TRAINING_MANAGED_BRIDGE_ORIGIN && !process.env.OC_TRAINING_MANAGED_BRIDGE_SECRET) return;
  const live = await managed.freshMember(interaction).catch(() => null);
  if (!live) throw new TrainingError('I couldn’t verify your server membership. Try again in the vUSCG server.');
  const command = roles?.COMMAND_STAFF_ROLE_ID;
  const ip = roles?.INSTRUCTOR_PILOT_ROLE_ID;
  const has = role => role && role !== live.guildId && live.member.roles.cache.has(role);
  if (command !== ip && has(command)
      && (!actorRole || actorRole === 'command_staff')) return;
  if (command === ip || !has(ip) || actorRole === 'command_staff') {
    throw new TrainingError('Your training staff permissions could not be confirmed. Ask Command to check your access.');
  }
  if (!managed.enabled()) throw new TrainingError(unavailable);
  let result;
  try {
    result = await managed.configuredBridge()('teaching', managed.roleProof(live));
  } catch {
    throw new TrainingError(unavailable);
  }
  const programs = result?.teaching;
  if (!Array.isArray(programs) || Object.keys(result).length !== 1 || !programs.every(instructorProgram)
      || new Set(programs).size !== programs.length) throw new TrainingError(unavailable);
  if (!programs.length) {
    // The IP projection says nothing about independent chief instructor rights.
    const denial = managed.specialtyDenial(action, program, true) ?? (action === 'review'
      ? 'You’re not authorized to view this training history with this Discord command.'
      : 'Your instructor assignment doesn’t allow this Discord command.');
    throw new TrainingError(denial + ' Check your access in Crew Center → Training Center → Manage training.');
  }
  if (program != null) {
    if (!instructorProgram(program)) throw new TrainingError('Select a rating you teach in /training manage.');
    if (!programs.includes(program)) throw new TrainingError(managed.specialtyDenial(action, program));
    return;
  }
  // Mixed histories and dashboards cannot safely be shown to a scoped instructor.
  if (!instructorPrograms.every(code => programs.includes(code))) throw new TrainingError(limited);
}

module.exports = { requireSpecialty };
