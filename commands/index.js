const { cgastour, bases, mybases, baseleaderboard } = require('./aviationTours');

module.exports = {
  forceranksync: require('./forceranksync'),
  activate: require('./activate'),
  location: require('./location'),
  mission: require('./mission'),
  moveaircraft: require('./moveaircraft'),
  manualpirep: require('./manualpirep'),
  activity90: require('./activity90'),
  myactivity: require('./myactivity'),
  myairports: require('./myairports'),
  mycgas: require('./mycgas'),
  cgasleaderboard: require('./cgasleaderboard'),
  cgastour,
  bases,
  mybases,
  baseleaderboard,
  help: require('./help'),
  training: require('./training'),
  'training-config': require('./trainingConfig'),
  qualification: require('./qualification'),
  pilot: require('./pilot'),
};
