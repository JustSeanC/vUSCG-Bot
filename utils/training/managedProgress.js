const managed = require('./managed');
const { OUTCOMES, code, recordId } = require('./validation');
const { validPirepId } = require('../pirepBridge');

// Enrollment state stays native. Only an explicit legacy answer permits the
// native lesson list and history to supply progress when the bridge is on.
function enrollment({ id, name, active, status, completionQualificationEventId }) {
  return { id, name, active, status, completionQualificationEventId, completed: [], remaining: [] };
}

const unavailable = item => ({ ...enrollment(item), unavailable: true });
const label = value => typeof value === 'string' && value.trim() && value.length <= 510 && !/[\u0000-\u001f\u007f]/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;

function project(item, pin) {
  if (!positive(pin.run) || !positive(pin.revision) || (pin.pathway !== null && !label(pin.pathway)) ||
      (pin.trackPending !== undefined && typeof pin.trackPending !== 'boolean') ||
      (pin.trackPending && (item.id !== 'fw' || !pin.pathway)) ||
      !Number.isSafeInteger(pin.waived) || pin.waived < 0 || !Array.isArray(pin.lessons) || !pin.lessons.length) {
    return unavailable(item);
  }
  // Crew Center can verify the shared Fixed Wing flights before a Stage 3
  // pathway exists. Finishing that prefix does not finish the program.
  const track = { ...enrollment(item), curriculumComplete: !pin.trackPending, trackPending: pin.trackPending === true,
    run: pin.run, revision: pin.revision,
    pathway: pin.pathway, waived: pin.waived, lessons: [] };
  const seen = new Set();
  const records = new Set();
  for (const lesson of pin.lessons) {
    const { id, name, outcome, instructor, date, source, pirepId, signedAt } = lesson;
    if (seen.has(id) || !label(name) || (outcome !== null && (typeof outcome !== 'string' || !Object.hasOwn(OUTCOMES, outcome)))) {
      return unavailable(item);
    }
    seen.add(id);
    const entry = { id: code(id, 'lesson'), name, passed: outcome === 'passed' };
    // A verified earlier credit can have no current attempt. Never supply a
    // made-up instructor or use the latest native record from a different run.
    if (source === null) {
      if ((outcome !== null && !entry.passed) || [instructor, date, pirepId, signedAt, lesson.recordId].some(x => x !== null)) {
        return unavailable(item);
      }
    } else {
      if (!outcome || !['pirep', 'manual'].includes(source) || ![instructor, date, signedAt].every(x => typeof x === 'string') ||
          !/^[1-9]\d{0,14}$/.test(instructor) ||
          !/^\d{4}-\d\d-\d\d$/.test(date) || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{6})?$/.test(signedAt) ||
          (source === 'pirep' ? !validPirepId(pirepId) : pirepId !== null) || records.has(lesson.recordId)) {
        return unavailable(item);
      }
      records.add(recordId(lesson.recordId));
      entry.latest = { outcome, instructor, date, source, pirepId };
      if (!track.lastSignoffDate || signedAt > track.lastSignoffDate ||
          (signedAt === track.lastSignoffDate && lesson.recordId > track.lastRecordId)) {
        Object.assign(track, { lastSignoffDate: signedAt, lastLesson: name, lastOutcome: outcome,
          lastInstructor: instructor, lastSource: source, lastRecordId: lesson.recordId, lastPirepId: pirepId,
          lastSignoffTrainingDate: date });
      }
      if (!track.lastTrainingDate || date > track.lastTrainingDate) track.lastTrainingDate = date;
    }
    track.lessons.push(entry);
    (entry.passed ? track.completed : track.remaining).push(entry);
  }
  if (pin.assignedLesson !== null && !seen.has(pin.assignedLesson)) return unavailable(item);
  track.assignment = track.lessons.find(lesson => lesson.id === pin.assignedLesson)?.name;
  return track;
}

async function withManagedProgress(userId, native) {
  if (!native.length || !managed.enabled()) return native;
  try {
    const pilotId = String(userId);
    const programs = native.map(item => item.id);
    if (!/^[1-9]\d{0,19}$/.test(pilotId) || programs.length > 32) return native.map(unavailable);
    const view = await managed.configuredBridge()('progress', { guildId: process.env.GUILD_ID, pilotId, programs });
    if (view.pilotId !== pilotId || ![view.tracks, view.legacy, view.unavailable].every(Array.isArray)) {
      return native.map(unavailable);
    }
    const pins = view.tracks.map(pin => pin.program);
    const keys = [...pins, ...view.legacy, ...view.unavailable];
    if (keys.length !== programs.length || new Set(keys).size !== programs.length ||
        keys.some(key => !programs.includes(key))) return native.map(unavailable);
    return native.map(item => {
      if (view.legacy.includes(item.id)) return item;
      const pin = view.tracks.find(row => row.program === item.id);
      if (!pin) return unavailable(item);
      try { return project(item, pin); } catch { return unavailable(item); }
    });
  } catch {
    // Staff may still view history, enrollment and existing qualifications.
    // Never substitute stale native counts or report a successful write as failed.
    return native.map(unavailable);
  }
}

module.exports = { withManagedProgress };
