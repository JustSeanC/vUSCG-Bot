# Historical training migration and annual audit export

## Download an audit

Command Staff can open **/pilot roster → Export Training Records** or **/pilot manage → Administration → Export Training Records**. Choose the report scope, then **Generate Private Export**. The ZIP is attached to an ephemeral Discord response. Handle the downloaded report as a private auditor document and send it only through the organization's approved channel.

Enter a calendar year such as `2026`, an inclusive range such as `2026-01-01..2026-06-30`, or `all`. Each of the other fields accepts `all` or a program code, a public pilot CID, or an enrollment status (`active`, `paused`, or `completed`). Leaving those fields blank includes all. Program and enrollment status describe the current database snapshot. Use all statuses to include organization-level qualifications or claims without enrollments. The five CSV worksheets open in Excel with UTF-8 support.

| Worksheet | Scope |
| --- | --- |
| Pilot Training Summary | One row per scoped enrollment plus qualifying current awards without a matching enrollment row. Includes current configured lesson counts, current credit, documented first/last dates, period duration, reviewer, and completion event. |
| Detailed Training Signoffs | Each recorded attempt inside the effective-date range, including repeats and voids. Earlier matching program signoffs supporting a grant by period end are labeled as prior evidence. Includes original PIREP reference and minutes from the currently accepted, matching report in separate fields. |
| Qualification History | Grants and revocations through period end, including earlier history and any current award granted after the period. Current status is the state at export time. |
| Exceptions and Missing Evidence | Unknown duration or unresolved identities, missing or changed PIREP evidence, qualification events without matching detailed signoffs, and archived tracker exceptions. Unknown dates are retained when scope permits. |
| Report Metadata | Export identity, UTC timestamp, scope, counts, and definitions. |

Training totals add only explicit minutes on nonvoided signoffs inside the period. They use corrections and voids recorded through export time. An unknown duration stays blank in numeric columns. The report distinguishes the effective flight/training date, UTC entry timestamp, and snapshot archive timestamp. The summary's earliest recorded date is documentary evidence and can differ from the date the enrollment row was created. A reopened enrollment can still show its latest completed event. PIREP flight time is read from phpVMS for context. Curriculum hours, legacy notes, prior-period signoffs, and PIREP flight time are excluded from the period training total. Report content is evidence for review and does not establish compliance with an external audit standard.

The export records scope, reviewer, status, and aggregate counts in `vuscg_training_audit_exports`. Recheck of Command Staff access happens before upload. The bot generates in memory with no persistent temporary files. Each query has a five-second database execution limit. Reports are capped at 15,000 data rows per worksheet and an 8 MiB ZIP, subject to Discord's actual upload limit. Oversized or timed-out requests fail without a partial attachment. Reduce the scope by pilot, program, or effective date. Instructor comments and raw workbook content are excluded from the download.

## Record or correct duration

Use **Add Details → Recorded training minutes** in the interactive evaluation or `/training record minutes:` with the other required options. Enter 1–1440 whole minutes only when documented or independently supported. Leaving the field blank keeps duration unknown, including on linked PIREPs.

Command Staff can use `/training duration record_id:<uuid> reason:<verified-source-or-correction> minutes:<number>`. Omit `minutes` to clear an unsupported value. Confirmation identifies the old and new values. The correction history retains both values, UTC timestamp, reviewer ID, and reason. A stale confirmation is rejected. Voided attempts retain their previous evidence and are excluded from totals.

## Review a frozen tracker snapshot

Use an approved local XLSX or UTF-8 CSV exported from **LOG**. CSV exports should include worksheet rows above the headers so source row numbers match the original tab. The importer identifies columns A–AB by the documented headers and leaves other tabs alone. Freeze the file and keep it private. The importer accepts files up to 2 MiB and checks XLSX expansion and worksheet bounds. The SHA-256 and physical LOG row and field identify each source item.

Inventory the file without a database connection.

```bash
umask 077
node scripts/import-training-tracker.js --inventory "$TRACKER_SNAPSHOT"
```

Then configure explicit `DB_HOST`, `DB_PORT` (default 3306), `DB_NAME`, `DB_USER`, and the existing protected database credential for the authorized target. Use a read-only account for the first pass. The report keeps a database-instance identifier for later approval.

```bash
node scripts/import-training-tracker.js --dataset tracker-2026-v1 "$TRACKER_SNAPSHOT" > tracker-review.json
```

Review exceptions before selecting rows. Expected categories include missing or malformed dates, unresolved or shortened instructor IDs, missing instructors, ambiguous tracks, unresolved pilots, no existing enrollment, unavailable lessons, repeated or conflicting attempts, and qualification evidence awaiting review. Legacy activity `YES` is archived as source evidence. It never changes enrollment. As the tracker has no verified duration field, its historical durations stay unknown.

For a row needing verification, build a protected mapping file keyed by the `sourceId` in the report. Example values below are illustrative. Use an actual approved public CID, scope and evidence reference for each decision.

```json
{
  "LOG:3:flight-2": {
    "program": "rw",
    "instructor": "C9001",
    "evidence": "Approved cross-reference to original signoff and instructor roster"
  },
  "LOG:3:mr": {
    "program": "fw",
    "date": "2026-03-08",
    "evidence": "Verified staff qualification approval"
  }
}
```

An instructor mapping is required for shorthand such as `C03`. A full CID must resolve to one phpVMS user. An RW/FW row needs a decision per flight. Missing, comment-like, and ambiguous multi-date cells are retained as exceptions and do not become evaluations. A positive legacy qualification flag needs separate evidence and an effective date. MR additionally requires explicit RW or FW scope. Existing active qualifications are recognized. Approval of a claim for staging makes it available in the existing `/qualification import` review workflow. Command Staff and instructor restrictions on qualification grants still apply there.

Run again with approved mappings.

```bash
node scripts/import-training-tracker.js --dataset tracker-2026-v1 --mappings tracker-mappings.json \
  "$TRACKER_SNAPSHOT" > tracker-review.json
```

Create `tracker-approval.json` with the unchanged `target`, `dataset`, and `snapshot_sha256` from the reviewed report, a nonempty `review_ref`, and a `selected` object. For each reviewed `ready` or `claim_ready` row, copy its `sourceId` as the key and its exact `approval` token as the value. Keep unapproved candidates out of `selected`. Tokens bind the snapshot, reviewed attribution and the resolved database identity. Keep the review and approval files private and outside the checkout.

After explicit approval, switch to the authorized writing account on the same server/schema and run the separate apply command.

```bash
node scripts/import-training-tracker.js --dataset tracker-2026-v1 --mappings tracker-mappings.json \
  --apply tracker-approval.json "$TRACKER_SNAPSHOT" > tracker-results.json
```

Apply stores the original bytes in the protected SQL archive. Each selected training record and its disposition commit together. If the batch stops, retry with the same snapshot, mappings and approval. A later review may approve more rows for the same dataset. The importer rechecks each identity, enrollment and matching attempt. Use the existing enrollment record even for paused or completed training. Missing enrollments are exceptions for staff review, and the command never creates an enrollment or restarts a graduate. A matching existing evaluation is preserved. Different rows for the same lesson and day, including voided prior attempts, require review. A staged claim cannot itself grant a qualification. Inspect `counts`, `rows` and `stopped`, compare dashboards and qualification history, and keep the original sheet as a read-only historical reference after authorized reconciliation.

## Future production deployment

1. Record the currently deployed bot commit and command definitions. Back up the phpVMS database and existing installation. Verify the selected database, strict SQL mode and FK enforcement. Pause training writers during schema changes.
2. Confirm migrations through 010 are applied. Run the same migration 011 on MySQL 5.7.44 or 8.4, using a client that stops on errors.

   ```bash
   mysql --login-path="$MIGRATION_LOGIN_PATH" --skip-reconnect \
     --init-command="SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION'" \
     "$APP_DB" < migrations/011_training_audit_and_import.sql
   ```

3. Verify `vuscg_training_records.duration_minutes` is nullable and protected by `fk_training_duration_guard`. Check that the duration-change audit, snapshot archive, tracker review and export audit tables exist. The duration guard may require a table rebuild. Preserve existing data and permission settings. Restrict raw archive reads and exports to the authorized database and Command Staff workflows.
4. Use the [dedicated bot account session](integration-and-release.md#bot-service-context). With the bot verified stopped, update to the exact approved SHA. Use the pinned Node 24 runtime for `npm ci`, `npm run check` and `node deploy-commands.js --print`. Register with `node deploy-commands.js` only under separate guild approval. Use the checked restart only when authorized. Retain native synchronization and PIREP activation settings.
5. Verify Command Staff can download a small scoped export privately and Instructor Pilots cannot request one. Confirm the export audit row, worksheet counts and a sample known duration. Keep historical import as the separate approval process above. This deployment does not schedule any tracker imports.
6. For rollback, stop the revised bot, restore the prior reviewed bot files and guild command definitions, then restart its existing process. Retain migration 011 and its data. Avoid dropping audit records or restoring old backups over newer operational training data.

Check the full disposable test matrix with `bash scripts/test-training-release.sh` and run live integration checks only in an approved environment.
