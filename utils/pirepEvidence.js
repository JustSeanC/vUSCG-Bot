const { validPirepId } = require('./pirepBridge');

const PIREP_STATE = { PENDING: 1, ACCEPTED: 2, DELETED: 4, REJECTED: 6 };

function reportUrl(id, base = process.env.PIREP_BASE_URL || 'https://crew.vuscg.com/pireps') {
  if (!validPirepId(id)) return null;
  try {
    const url = new URL(base);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    url.pathname = url.pathname.replace(/\/$/, '') + '/' + id;
    return url.href.length <= 512 ? url.href : null;
  } catch {
    return null;
  }
}

async function readReport(db, id, { lock = false, review = false } = {}) {
  if (!validPirepId(id)) return null;
  if (lock) {
    // Match the shared native write order without relying on join optimizer lock order.
    const [[report]] = await db.execute(`SELECT id, state, deleted_at, vuscg_filing_pending,
      ${review ? 'vuscg_review_revision,' : ''}
      CAST(user_id AS CHAR) AS user_id FROM pireps WHERE id = ? LOCK IN SHARE MODE`, [id]);
    if (report?.id !== id) return null;
    if (report.user_id === null) return { ...report, pilot_id: null, name: null };
    const [[pilot]] = await db.execute(`SELECT CAST(id AS CHAR) AS user_id,
      pilot_id, name FROM users WHERE id = ? LOCK IN SHARE MODE`, [report.user_id]);
    return { ...report, user_id: null, pilot_id: null, name: null, ...pilot };
  }
  const [rows] = await db.execute(`SELECT p.id, p.state, p.deleted_at, p.vuscg_filing_pending, CAST(u.id AS CHAR) AS user_id,
    u.pilot_id, u.name FROM pireps p LEFT JOIN users u ON u.id = p.user_id
    WHERE p.id = ?`, [id]);
  const report = rows[0];
  return report?.id === id ? report : null;
}

function reportState(report) {
  return report && report.deleted_at == null ? Number(report.state) : PIREP_STATE.DELETED;
}

module.exports = { PIREP_STATE, reportUrl, readReport, reportState };
