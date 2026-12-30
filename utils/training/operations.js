const training = require('./service');
const { saveInstruction, instruction } = require('./instructions');
const { instructorProgram, enrollmentStatus, qualificationForProgram } = require('./programPolicy');
const { category } = require('./materials');
const qualifications = require('./qualifications');
const { followupDays, followupStatus } = require('./dashboard');
const { TrainingError, recordId, text, pilotNumber, code } = require('./validation');

// Actor roles and identities come from a trusted server-side authentication adapter.
function assertStaff(actor, commandOnly = false) {
  if (actor?.role === 'command_staff' || (!commandOnly && actor?.role === 'instructor_pilot')) return;
  throw new TrainingError(commandOnly ? 'Only Command Staff can perform this action.' : 'Instructor Pilot or Command Staff permissions are required.');
}

async function samePilot(db, expected) {
  const current = await training.findPilot(db, expected.pilot_id);
  if (current.id !== expected.id) throw new TrainingError('The pilot mapping changed. Open the pilot dashboard again.');
  return current;
}

async function commitEvaluation(db, actor, requestId, { pilot, data, review, repeat = false }) {
  assertStaff(actor);
  if (data.pirepId && repeat) throw new TrainingError('Linked evaluations allow one active record per lesson and outcome.');
  if (!data.pirepId) await samePilot(db, pilot);
  const record = training.prepareRecord(pilot, data, {
    source: data.pirepId ? 'pirep' : 'manual', actor, interactionId: requestId,
  });
  if (review) record.review = review;
  return training.createRecord(db, record, { allowRepeat: repeat });
}

async function enrollments(db, userId) {
  const [rows] = await db.execute(`SELECT p.program_id AS id, p.name, p.enabled, e.active, e.completion_qualification_event_id,
    DATE_FORMAT(e.updated_at, '%Y-%m-%d %H:%i:%s.%f') AS version
    FROM vuscg_training_programs p LEFT JOIN vuscg_training_enrollments e
    ON e.program_id=p.program_id AND e.user_id=?
    WHERE p.enabled OR e.user_id IS NOT NULL ORDER BY p.name, p.program_id`, [userId]);
  return rows.map(row => ({ ...row, status: enrollmentStatus(row) }));
}

async function resourceCategories(db) {
  const [rows] = await db.execute(`SELECT c.category_id AS id, c.name,
    EXISTS (SELECT 1 FROM vuscg_training_resources r WHERE r.category_id=c.category_id AND r.active) AS has_links
    FROM vuscg_training_resource_categories c WHERE c.active ORDER BY c.name,c.category_id`);
  return rows;
}

async function programCatalog(db) {
  const [rows] = await db.execute('SELECT program_id AS id, name FROM vuscg_training_programs ORDER BY name, program_id');
  return rows;
}

function checkInstruction(actor, input) {
  if (input.source === 'enrollment') {
    code(input.programId, 'program');
    if (input.active !== undefined && typeof input.active !== 'boolean') throw new TrainingError('Select a valid enrollment status.');
    if (input.repeat !== undefined && typeof input.repeat !== 'boolean') throw new TrainingError('Select a valid instruction option.');
    assertStaff(actor, input.active === false || !instructorProgram(input.programId));
  } else if (input.source === 'materials') {
    assertStaff(actor);
  } else {
    throw new TrainingError('Invalid training operation.');
  }
}

async function commitInstruction(db, actor, input) {
  checkInstruction(actor, input);
  return saveInstruction(db, { ...input, actor });
}

async function instructionGroup(db, actor, input) {
  checkInstruction(actor, input);
  return input.source === 'enrollment'
    ? training.getProgram(db, input.programId)
    : category(db, input.categoryId);
}

async function pilotInstruction(db, actor, pilot, guildId, id) {
  assertStaff(actor, true);
  const event = await instruction(db, recordId(id));
  if (!event || event.guild_id !== guildId || String(event.user_id) !== pilot.id ||
      String(event.public_pilot_id) !== String(pilot.pilot_id)) {
    throw new TrainingError('No instruction with this ID was found for this pilot and server.');
  }
  return event;
}

async function recentInstructions(db, actor, pilot, guildId, limit, offset) {
  assertStaff(actor, true);
  const [rows] = await db.query(`SELECT event_id, label, kind, DATE_FORMAT(created_at, '%Y-%m-%d') AS date
    FROM vuscg_training_instruction_events WHERE user_id=? AND public_pilot_id=? AND guild_id=?
    ORDER BY event_seq DESC LIMIT ? OFFSET ?`, [pilot.id, pilot.pilot_id, guildId, limit, offset]);
  return rows;
}

async function correction(db, actor, pilot, id, reason) {
  assertStaff(actor, true);
  const target = await training.getRecord(db, id);
  if (target.user_id !== pilot.id || String(target.public_pilot_id) !== String(pilot.pilot_id)) {
    throw new TrainingError('No record with this ID was found for this pilot.');
  }
  if (target.voided_at) throw new TrainingError('This evaluation has already been voided.');
  return { target, reason: text(reason, 'Correction reason', true) };
}

async function commitCorrection(db, actor, pilot, requestId, { target, reason }) {
  assertStaff(actor, true);
  await samePilot(db, pilot);
  await correction(db, actor, pilot, target.record_id, reason);
  return training.voidRecord(db, { id: target.record_id, reason, actor, interactionId: requestId });
}

async function searchPilots(db, input, limit, offset) {
  const value = String(input ?? '').trim();
  if (!value || value.length > 80) throw new TrainingError('Enter a pilot number or up to 80 characters of a pilot name.');
  const exact = /^(?:C)?\d+$/i.test(value);
  const [rows] = await db.query(`SELECT CAST(id AS CHAR) AS id,pilot_id,name FROM users
    WHERE ${exact ? 'pilot_id = ?' : "name LIKE ? ESCAPE '!'"} AND pilot_id > 0
    ORDER BY ${exact ? 'pilot_id, id' : 'name, pilot_id, id'} LIMIT ? OFFSET ?`,
  [exact ? pilotNumber(value) : value.replace(/[!%_]/g, '!$&') + '%', limit, offset]);
  return rows;
}

async function pilotRank(db, userId) {
  try {
    return (await training.first(db, 'SELECT r.name FROM users u LEFT JOIN ranks r ON r.id=u.rank_id WHERE u.id=?', [userId]))?.name;
  } catch (error) {
    if (!['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(error.code)) throw error;
    return null;
  }
}

async function pilotProfile(db, actor, pilot) {
  assertStaff(actor);
  const [tracks, awards, rank, discordId] = await Promise.all([
    training.progress(db, pilot.id), qualifications.activeAwards(db, pilot.id),
    pilotRank(db, pilot.id), training.linkedDiscordForPilot(db, pilot.pilot_id),
  ]);
  const days = followupDays();
  return {
    tracks: tracks.map(track => {
      const award = qualificationForProgram(track.id);
      return { ...track, followup: track.unavailable ? null : followupStatus(track, days),
        reviewPending: track.active && !track.trackPending && Boolean(award) && track.completed.length > 0 && track.remaining.length === 0 &&
          !awards.some(item => item.qualification_id === award.id && item.program_id === award.scope),
      };
    }),
    awards, rank, discordId,
    latestEvaluation: tracks.filter(track => track.lastSignoffDate)
      .sort((a, b) => b.lastSignoffDate.localeCompare(a.lastSignoffDate))[0],
    latestActivity: tracks.map(track => track.lastTrainingDate).filter(Boolean).sort().at(-1),
  };
}

module.exports = {
  assertStaff, samePilot, commitEvaluation, enrollments, resourceCategories, programCatalog, instructionGroup,
  commitInstruction, pilotInstruction, recentInstructions, correction, commitCorrection, searchPilots, pilotRank, pilotProfile,
};
