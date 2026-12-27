# FB-057 · CGAS Grand Tour and Grand Base Tour

The v0.7.0 candidate uses one [aviation-base catalog](../config/aviationTours.js). The CGAS Grand Tour requires 23 destinations and retains native award 16. The Grand Base Tour requires 26 destinations and has its own achievement. DCA counts toward both. HITRON Jacksonville (VQQ), ATC Mobile (MOB) and retired San Diego (LDR) count toward Base only. The directory explains status and tour membership.

| Definition | Stored version | Requirement SHA-256 |
| --- | --- | --- |
| Original 26-stop CGAS | `2026.1` | `dda8c0ef037b06ed6d6b39e8a249dcff8490dfc5e17ac95ac90b7d4a690d0519` |
| Current 23-stop CGAS | `cgas-grand-tour:2026.2` | `387bfa95c1a794b3561bf61f6de1e59160fc337ee65964f216cdbd11573ac8df` |
| Grand Base | `grand-base-tour:2026.1` | `1525a21047504a881b0b232c17a9c58f03c86a1e4ed140d4f984cbf3e815ac48` |

The existing `/mycgas` and `/cgasleaderboard` retain their access rules. The candidate adds `/cgastour` and `/bases` for destination lists, `/mybases` for Base progress and `/baseleaderboard` for staff. Personal and staff results are private Discord responses. Staff target lookup, leaderboard access and page ownership are checked independently. Public completion notices use first name, last initial and public pilot number with mentions disabled. [FB-057](https://github.com/JustSeanC/vUSCG-Bot/issues/32)

Accepted, non-deleted phpVMS PIREP arrivals credit each matching station once across its aliases. Each tour records the first qualifying arrival for the final destination. Departures, administrative moves and jumpseats do not supply evidence. A pilot can earn both independent achievements and keep two different completion dates.

## Reviewed transition

[Sean’s recognition policy](https://github.com/JustSeanC/vUSCG-Bot/issues/32#issuecomment-7576059438) supersedes silent-only recognition. Count accepted historical visits independently for both tours. Record the baseline without sending messages, then review and release earned awards and retrospective notices separately. Never require a repeat visit or revoke an existing award.

1. On an authorized restore with read-only credentials, run `node scripts/review-tour-history.js inventory`. Check legacy versions, orphans, eligibility, prior delivery and native pivot counts. Verify the installed rows with `SELECT id, name FROM awards WHERE id IN (16,22) ORDER BY id`. Expect **16 CGAS Grand Tour** and **22 Grand Base Tour**. Stop on missing, conflicting or ambiguous mappings. Use `CGAS_TOUR_AWARD_ID=16` and `BASE_TOUR_AWARD_ID=22` in the isolated operator environment. Both remain unset by default. Verify installation-specific IDs and names again before any separately approved live change.
2. Rehearse the [additive SQL proposal](../migrations/proposals/fb057-aviation-tours.sql) on an isolated copy with the legacy ledger intact. Keep the legacy and dual workers stopped during the transition. Run `initializeAviationTours(pool)` explicitly. This transaction locks the checker, preserves the earliest old CGAS receipt and freezes both roster hashes. Rerunning an unchanged baseline adds nothing. Old CGAS dates, award, role and message receipts remain in the original tables. A copied CGAS achievement keeps its original 26-stop rule. Base requires its own verified arrivals.
3. Review the restored tables, prior legacy jobs and read-only previews below before any separate approval of worker handoff, registration or delivery. The migration principal alone creates tables and initializes versions. The reviewer needs SELECT on users, eligible reports, awards, the native pivot, versions and completion receipts. The authorized approval principal also needs SELECT and INSERT on `bot_aviation_tour_approvals` and UPDATE on the dual completion table. Keep approval INSERT out of the worker. The worker needs SELECT on approvals and versions, existing legacy and native access, and SELECT, INSERT and UPDATE on the dual completion table. Restrict command-line access and retain the approval reason, operator name and database actor. No new Discord staff permission or role is implied.

## Private campaign review

The following commands are for **isolated rehearsal only** until separate operational approval. Restrict the output to authorized staff. It includes internal user IDs, dates and destination mappings. No command below starts a Discord client or grants a native award.

```sh
node scripts/review-tour-history.js preview cgas-grand-tour award 0
node scripts/review-tour-history.js preview grand-base-tour award 0
node scripts/review-tour-history.js preview cgas-grand-tour announcement 0
node scripts/review-tour-history.js preview grand-base-tour announcement 0
```

Use each returned `next` cursor in place of 0 until null. Each page covers at most ten baseline achievements, including late acceptances detected by a subsequent scan. Check both outcomes and the target. Only `jobs` are eligible for approval. They identify the receipt, user, original rule version, UTC completion date and evidence fingerprint. A null digest means there is nothing to approve on this page. Revisit earlier pages after a late acceptance or manual review.

- Keep prior awards, confirmed notices and already queued legacy deliveries. Resolve a missing pivot with an awarded receipt, conflicting dates, inactive pilots, missing timestamps or report IDs, and missing or uncertain evidence through staff review. Do not construct a date or clear a receipt. An unidentified native award is never evidence of a complete tour by itself.
- Verify that the worker can see exactly one award table, `user_awards` or `award_user`. Legacy, current and reviewed award jobs require exactly one matching pilot and award row before recording success. If the row is missing or duplicated, review the failed job and native records privately. Preserve existing rows and receipts.
- Compare native awards without an achievement on the restored copy. Use the verified pivot table name (`user_awards` or `award_user`) in this read-only query. Preserve all such awards and review the evidence separately.

```sql
SELECT a.user_id, a.award_id
FROM user_awards a
LEFT JOIN bot_aviation_tour_completions c ON c.user_id=a.user_id
 AND c.tour_id=CASE a.award_id WHEN 16 THEN 'cgas-grand-tour' WHEN 22 THEN 'grand-base-tour' END
WHERE a.award_id IN (16,22) AND c.id IS NULL
ORDER BY a.user_id, a.award_id;
```

After reviewing one exact page, use the same tour, delivery type and cursor, the returned SHA-256, the operator identity and a reason. For example, a synthetic Base award batch uses this command.

```sh
node scripts/review-tour-history.js approve grand-base-tour award 0 --confirm "$DIGEST" "Fixture operator" "Verified restored award inventory"
```

The shared checker lock, a fresh selection and one transaction protect approval. The digest binds the exact approved target, evidence and job identities. Changing any selected evidence or mapping invalidates approval. Replaying the same digest queues nothing. Approval persists the audit and marks only those jobs pending. No retrospective roles are assigned.

**Release one batch at a time.** The dual worker requires `AVIATION_DUAL_TOURS_ENABLED=true`. Normal scans exclude retrospective jobs. Only separately enabling the reviewed SHA-256 in `AVIATION_TOUR_HISTORY_BATCH` on that worker allows that batch to drain. The worker rechecks its destination, roster, active pilot and arrival evidence. Re-run the page preview to verify results. A missing or changed target, review hold, exhausted retries or uncertain send requires staff investigation. Never reset an ambiguous send to pending. To pause, remove the batch variable and restart the worker after the current tick finishes. This leaves normal, newly earned recognition running. To resume, restore only the same reviewed digest after reconciling receipts. Retain the approved digest securely until verification is complete.

**Cutover and rollback.** Independently confirm `GUILD_ID`, `CGAS_TOUR_CHANNEL_ID`, `BASE_TOUR_CHANNEL_ID`, guild access and optional `CGAS_TOUR_ROLE_ID` and `BASE_TOUR_ROLE_ID`. Roles and channel approvals are separate from award mapping. Keep one worker and verify explicitly queued prior legacy jobs before restarting. For rollback, pause and drain in-flight work, disable the dual worker and retain all three additive tables, native awards and legacy receipts. Keep the compatible legacy intake guard in place. Do not start a pre-amendment dual worker against pending historical rows, as it does not recognize the batch filter. An older legacy-only build must keep its checker stopped. Never rewind a database over subsequent pilot activity.

## Announcement recovery

The candidate recognizes the original `CGAS Tour Complete!` title and [PR #30’s](https://github.com/JustSeanC/vUSCG-Bot/pull/30) `Base Tour Complete!` title for legacy 2026.1 only. A CGAS receipt never suppresses a separate Grand Base notice. Modern notices have distinct titles. Retrospective notices label recognition explicitly and display the original date. Recovery checks the bot author, pilot number, final stop and completion timestamp. Ambiguous delivery stays protected. A lost database acknowledgment can recover the original message receipt without reposting.

## Qualification and outstanding gates

Exact source `06f70f2738b309941954734ce4d07588f417e5c4` on the existing draft PR. Node 22.15.0, lockfile install offline, changed JavaScript syntax and Git diff checks passed. The targeted tour suite passed 37 tests with one database fixture skipped. The broader Node run passed 186 tests with zero failures and three gated skips (tour MySQL, unrelated training MySQL and PHP staff renderer). Local full receipt SHA-256 `d1038793b20a7889a688d0e69c88656ce2efdef25eef08ee018a9c492043d46a`. The original PR evidence remains specific to its earlier source.

P19B job `69ad9daa6601417199b3382c146781c4` independently exercised the same source on Node 22.23.5 and disposable MySQL **5.7.44 and 8.4.13**. Both passed all six tour tests with zero failures and skips. These include additive migration replay, failed initialization rollback, concurrent scans, late acceptance, interrupted sends, stale mapping rejection, paused batches, changed evidence holds, explicit release, independent awards, replay and immutable legacy history. Worker log SHA-256 `4848c462d80fdad8f1901e5925231e09cbaf896e0c50c95b4085f833fdeec04e`. Discord was simulated.

Installed inventory, backup restoration, least-privilege approval access, worker handover, native award names and IDs, guild and command permissions, chosen destinations, optional roles, approved campaign batches and actual Discord recovery remain separate gates. No live inventory, migration, configuration, registration, award grant, announcement or rollout is authorized by the proposal.
