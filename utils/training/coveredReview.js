const { validPirepId } = require('../pirepBridge');
const { TrainingError } = require('./validation');

const FENCE_MESSAGE = 'Managed training evaluation requires Crew Center';

function trainingReviewUrl(report, base = process.env.OC_TRAINING_MANAGED_BRIDGE_ORIGIN ||
  process.env.PIREP_BASE_URL || process.env.PIREP_BRIDGE_URL || 'https://crew.vuscg.com') {
  if (!validPirepId(report)) return null;
  try {
    const origin = new URL(base);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash) return null;
    const url = new URL('/operations-center/training-center/review', origin);
    url.searchParams.set('report', report);
    return url.href.length <= 512 ? url.href : null;
  } catch {
    return null;
  }
}

function reviewHandoff(report) {
  const url = trainingReviewUrl(report);
  return url
    ? 'Open [Training Center review](<' + url + '>) for this report. Review the pinned lesson and recording, then confirm the requested action there.'
    : 'Open Training Center in Crew Center and locate this report to review its pinned lesson and recording.';
}

function managedEvaluationError(report) {
  return new TrainingError('This evaluation is protected by Training Center. ' + reviewHandoff(report));
}

function isManagedEvaluationFence(error) {
  return error?.code === 'ER_SIGNAL_EXCEPTION' && error.sqlState === '45000' && error.sqlMessage === FENCE_MESSAGE;
}

module.exports = { trainingReviewUrl, reviewHandoff, managedEvaluationError, isManagedEvaluationFence };
