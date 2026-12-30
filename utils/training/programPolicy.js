const programNames = Object.freeze({
  rw: 'Rotary Wing', fw: 'Fixed Wing', 'stage-zero': 'Stage Zero',
  dlq: 'DLQ', hitron: 'HITRON', blackjack: 'Blackjack', mq9: 'MQ-9', vip: 'VIP',
});
const flightTracks = ['rw', 'fw'];
const specialties = ['dlq', 'hitron', 'blackjack', 'mq9', 'vip'];
const approvedPrograms = [...flightTracks, ...specialties];
const isTrack = program => flightTracks.includes(program);
const instructorProgram = program => approvedPrograms.includes(program);

function qualificationForProgram(program) {
  if (isTrack(program)) return { id: 'mr', scope: program };
  return specialties.includes(program) ? { id: program, scope: '' } : null;
}

function programForQualification(id, scope) {
  const program = id === 'mr' ? scope : id;
  const award = qualificationForProgram(program);
  return award && award.id === id && award.scope === scope ? program : null;
}

// Call with repository-defined SQL aliases. Values come only from the policy above.
const sqlList = values => values.map(value => "'" + value + "'").join(', ');
const mappedProgram = column => `${column} IN (${sqlList(approvedPrograms)})`;
const unscopedQualification = award => `(${award}.program_id = '' AND ${award}.qualification_id NOT IN (${sqlList(specialties)}))`;
function matchesQualification(program, award) {
  const flight = `${program} IN (${sqlList(flightTracks)})`;
  return `((${flight} AND ${award}.qualification_id = 'mr' AND ${award}.program_id = ${program})
    OR (${program} IN (${sqlList(specialties)}) AND ${award}.qualification_id = ${program} AND ${award}.program_id = ''))`;
}

function enrollmentStatus(row) {
  if (row.completion_qualification_event_id) return 'completed';
  if (row.active == null) return 'not_enrolled';
  return row.active && (row.enabled ?? true) ? 'active' : 'paused';
}

const statusLabels = { active: 'Active', paused: 'Paused', completed: 'Completed', not_enrolled: 'Not Enrolled' };

module.exports = {
  instructorPrograms: Object.freeze(approvedPrograms), programNames, isTrack, instructorProgram, qualificationForProgram, programForQualification, mappedProgram, matchesQualification, unscopedQualification,
  enrollmentStatus, statusLabels,
};
