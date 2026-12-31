module.exports = {
  myactivity: { category: 'Personal Activity', description: 'Show your 90-day activity and accepted-flight statistics. Staff may target another pilot.', usage: '/myactivity', access: 'member' },
  myairports: { category: 'Personal Activity', description: 'List airports visited by accepted PIREP arrival. Staff may target another pilot.', usage: '/myairports', access: 'member' },
  mycgas: { category: 'Personal Activity', description: 'Show your CGAS Grand Tour progress. Staff may target another pilot.', usage: '/mycgas', access: 'member' },
  mybases: { category: 'Personal Activity', description: 'Show your Grand Base Tour progress. Staff may target another pilot.', usage: '/mybases', access: 'member' },
  cgastour: { category: 'Personal Activity', description: 'List CGAS Grand Tour destinations and airport aliases.', usage: '/cgastour', access: 'member' },
  bases: { category: 'Personal Activity', description: 'List aviation bases with status, airport aliases and tour membership.', usage: '/bases', access: 'member' },
  cgasleaderboard: { category: 'Staff Tools', description: 'Rank active pilots by CGAS Grand Tour progress.', usage: '/cgasleaderboard', access: 'staffOrInstructor' },
  baseleaderboard: { category: 'Staff Tools', description: 'Rank active pilots by Grand Base Tour progress.', usage: '/baseleaderboard', access: 'staffOrInstructor' },
  training: { category: 'Personal Activity', description: 'View private training progress or history. Staff can record evaluations and look up pilots.', usage: '/training progress', access: 'member' },
  'training-config': { category: 'Staff Tools', description: 'View training resources. Command Staff can configure links.', usage: '/training-config links category:rw', access: 'staffOrInstructor' },
  qualification: { category: 'Staff Tools', description: 'View pilot qualifications and review qualification changes.', usage: '/qualification list pilot_id:3250', access: 'staffOrInstructor' },
  pilot: { category: 'Staff Tools', description: 'Manage a pilot’s training, or open the private training roster and reports.', usage: '/pilot manage pilot_id:3250 · /pilot roster', access: 'staffOrInstructor' },
  help: { category: 'Personal Activity', description: 'Show commands available to you.', usage: '/help', access: 'member' },
  location: { category: 'Flight Operations', description: 'Find aircraft by registration (6608 or C6608), type, or airport.', usage: '/location search:C6608', access: 'member' },
  mission: { category: 'Flight Operations', description: 'Generate a mission and available aircraft.', usage: '/mission type:SAR aircraft:H60', access: 'member' },
  manualpirep: { category: 'Flight Operations', description: 'File a manual PIREP using 6608 or C6608. Command Staff can specify a pilot ID.', usage: '/manualpirep registration:6608 dep:KPIE arr:KEYW time:1:30', access: 'member' },
  activate: { category: 'Staff Tools', description: 'Activate a member and open a training thread.', usage: '/activate pilot_id:1234 user:@member', access: 'command' },
  moveaircraft: { category: 'Staff Tools', description: 'Move an aircraft by registration (6608 or C6608).', usage: '/moveaircraft registration:C6608 airport:KPIE reason:Ferry', access: 'staffOrInstructor' },
  activity90: { category: 'Staff Tools', description: 'Force-run the submitted-PIREP 90-day report.', usage: '/activity90', access: 'command' },
  forceranksync: { category: 'Staff Tools', description: 'Force recalculation of pilot ranks.', usage: '/forceranksync', access: 'command' },
};

function canView(access, hasRole, roles) {
  if (access === 'member') return true;
  const command = hasRole(roles.COMMAND_STAFF_ROLE_ID);
  const instructor = hasRole(roles.INSTRUCTOR_PILOT_ROLE_ID);
  return access === 'command' ? command : command || instructor;
}

function accessLabel(access) {
  return access === 'command' ? ' — *Command Staff only*' : access === 'staffOrInstructor' ? ' — *Command Staff / Instructor Pilots*' : '';
}

module.exports.canView = canView;
module.exports.accessLabel = accessLabel;
