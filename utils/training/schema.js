const { TrainingError } = require('./validation');

async function hasGuards(db, statement, expected) {
  const [[row]] = await db.query(statement);
  const definition = row['Create Table'].replaceAll('`', '');
  return expected.every(([name, column]) => definition.includes(
    `CONSTRAINT ${name} FOREIGN KEY (${column}) REFERENCES vuscg_training_integrity_guard (allowed)`,
  ));
}

const QUALIFICATION_EVENTS = 'SHOW CREATE TABLE vuscg_training_qualification_events';
const revoke = ['fk_training_revoke_guard', 'revoke_reason_guard'];
const vipActor = ['fk_training_actor_guard_vip', 'actor_guard_vip'];

// The legacy 8.4 scripts can appear to install on 5.7 while silently dropping CHECK enforcement.
async function requireTrainingIntegrity(db, { qualifications = false, vip = false, lifecycle = false } = {}) {
  const [[session]] = await db.query(`SELECT VERSION() AS version,
    @@SESSION.foreign_key_checks AS fk_checks,
    FIND_IN_SET('STRICT_TRANS_TABLES', @@SESSION.sql_mode) OR
      FIND_IN_SET('STRICT_ALL_TABLES', @@SESSION.sql_mode) AS strict_mode`);
  if (lifecycle && (!/^(?:5\.7\.44(?:-|$)|8\.4\.)/.test(session.version) || /MariaDB/i.test(session.version) ||
      !Number(session.fk_checks) || !Number(session.strict_mode) ||
      !await hasGuards(db, 'SHOW CREATE TABLE vuscg_training_enrollments', [
        ['fk_training_enrollment_completion_guard', 'completion_guard'],
      ]))) {
    throw new TrainingError('Enrollment completion requires migration 010, strict SQL mode, and foreign-key checks.');
  }
  if (!/^5\.7\./.test(session.version)) {
    if (vip) {
      const [[guard]] = await db.query(`SELECT ENFORCED FROM information_schema.TABLE_CONSTRAINTS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='vuscg_training_qualification_events'
          AND CONSTRAINT_NAME='chk_training_qual_actor_vip' AND CONSTRAINT_TYPE='CHECK'`);
      const foreignKeys = Number(session.fk_checks) && Number(session.strict_mode);
      if (!foreignKeys || (guard?.ENFORCED !== 'YES' && !await hasGuards(db, QUALIFICATION_EVENTS, [revoke, vipActor]))) {
        throw new TrainingError('VIP requires migration 009 and enforced qualification constraints.');
      }
    }
    return;
  }

  try {
    const sessionReady = /^5\.7\.44(?:-|$)/.test(session.version) && Number(session.fk_checks) && Number(session.strict_mode);
    if (sessionReady && await hasGuards(db, 'SHOW CREATE TABLE vuscg_training_records', [
      ['fk_training_source_guard', 'source_guard'], ['fk_training_void_guard', 'void_audit_guard'],
    ])) {
      if (!qualifications) return;
      if (await hasGuards(db, QUALIFICATION_EVENTS, [revoke, vipActor]) ||
          (!vip && await hasGuards(db, QUALIFICATION_EVENTS, [revoke, ['fk_training_actor_guard', 'actor_guard']]))) return;
    }
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
  }
  throw new TrainingError('Training writes require the verified MySQL 5.7.44 migration path, foreign keys, and strict SQL mode.');
}

module.exports = { requireTrainingIntegrity };
