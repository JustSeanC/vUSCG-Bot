const { validReviewRevision } = require('./pirepBridge');
const { PIREP_STATE } = require('./pirepEvidence');
const { reviewHandoff } = require('./training/coveredReview');
const { TrainingError } = require('./training/validation');

const reasons = new Set(['ordinary', 'manual', 'manual_rank', 'acars_rank', 'source', 'evaluation_required', 'evaluation_recorded',
  'managed_review', 'qualification_discrepancy', 'revoked', 'unknown']);

function revisionOf(record) {
  return record.vuscg_review_revision === null ? 'legacy' : record.vuscg_review_revision;
}

function parseRevision(token) {
  if (token === 'legacy') return token;
  if (!/^[A-Za-z0-9_-]{22}$/.test(token ?? '')) return null;
  const bytes = Buffer.from(token, 'base64url');
  return bytes.toString('base64url') === token ? bytes.toString('hex') : null;
}

// An old status endpoint, absent classification or interrupted read is never proof of training.
async function reviewStatus(bridge, id) {
  const result = await bridge.status(id);
  if (result.code !== 'status' || result.pirep_id !== id || !validReviewRevision(result.revision)) return null;
  return {
    state: result.state,
    revision: result.revision,
    reason: reasons.has(result.review) ? result.review : 'unknown',
    training: result.training,
  };
}

function correctionLink(user) {
  if (!/^[1-9]\d{0,19}$/.test(String(user))) return '';
  try {
    const site = new URL(process.env.PIREP_BRIDGE_URL || process.env.PIREP_BASE_URL || 'https://crew.vuscg.com');
    if (site.protocol !== 'https:' || site.username || site.password || site.search || site.hash) return '';
    const link = new URL('/operations-center/training-center/legacy', site);
    link.searchParams.set('pilot', user);
    return ' Administrators can [review the qualification evidence](<' + link.href + '>).';
  } catch {
    return '';
  }
}

// Only show these details privately, after a fresh reviewer role check.
function guidance(record, reason) {
  switch (reason) {
    case 'manual':
      return 'The filing workflow requested staff review. Review the original report normally. No training evaluation is required.';
    case 'manual_rank':
      return 'The pilot’s rank requires review of manual reports. Check the original report normally. No training evaluation is required.';
    case 'acars_rank':
      return 'The pilot’s rank requires review of ACARS reports. Check the original report normally. No training evaluation is required.';
    case 'source':
      return 'This filing source requires staff review. Review the original report normally. No training evaluation is required.';
    case 'ordinary':
      return 'Crew Center has no training hold for this report. Review the original flight and decide normally. Check the native PIREP for any other approval requirements.';
    case 'evaluation_required':
      return 'Crew Center requires a completed evaluation for this report. An authorized instructor can use Record Training for the actual lesson. After saving the evaluation, review the report and click Approve again.';
    case 'evaluation_recorded':
      return 'An evaluation is already recorded. Check the lesson result and review the original report. Do not add another evaluation to clear a hold.';
    case 'managed_review':
      return reviewHandoff(record.pirep_id);
    case 'qualification_discrepancy':
      return 'Crew Center could not confirm the pilot’s qualification at filing. Ask an administrator to compare the original evidence. Do not create an evaluation to clear this hold. Review this same report after correction.' + correctionLink(record.user_id);
    case 'revoked':
      return 'A qualification was revoked. Ask an administrator to check the track and effective dates. A new award does not clear an earlier hold.' + correctionLink(record.user_id);
    default:
      return 'The review reason is unavailable. Open the original PIREP in the native phpVMS admin interface. Check the review requirements before recording any evaluation.';
  }
}

// A staff member can still link an independently accepted report to a real lesson through
// the explicit training command. An old review card can never start that workflow.
async function signoffReview(bridge, id, expected) {
  const status = await reviewStatus(bridge, id);
  if (!status || (expected && (status.revision !== expected.revision || status.state !== expected.state))) {
    throw new TrainingError('The report changed or its review could not be verified. Open the latest review in Crew Center. No evaluation was saved.');
  }
  if (status.state === PIREP_STATE.PENDING && status.reason !== 'evaluation_required') {
    throw new TrainingError(guidance({ pirep_id: id }, status.reason) + ' No evaluation was saved.');
  }
  if (![PIREP_STATE.PENDING, PIREP_STATE.ACCEPTED].includes(status.state)) {
    throw new TrainingError('Only a submitted report can be linked to a lesson. Check its status in Crew Center.');
  }
  return { state: status.state, revision: status.revision };
}

module.exports = { revisionOf, parseRevision, guidance, reviewStatus, signoffReview };
