# Bot integration and release checklist

Use the [shared development register](https://github.com/JustSeanC/vUSCG-Operations-Center/issues/2) for the current scope, ownership and approvals. Harbormaster records the paired commit IDs and evidence there. Keep operational credentials and real user data out of receipts.

## Where changes go

| Repository | Shared development | Deployed source |
| --- | --- | --- |
| Operations Center | `dev` | `production` |
| Discord bot | `dev-0.7.0` until a qualified transition to `dev` | `main` after deployment history and automation are reconciled |

The target is one integrated development branch and one deployed branch per repository. For now, retain bot `dev-0.6.0` as the deployed-compatible maintenance reference. Verify the running commit independently. Neither the default branch nor a branch name proves what is running. The legacy [deploy script](../deploy.sh) checks out and pulls `main`. Never run it to inspect a ref.

### Bot branch transition

- [ ] Inventory incoming PRs and fork bases, rules, CI filters, service hooks, deployment scripts, external runners, paired references, contributor checkouts and recovery anchors. Confirm branch updates cannot trigger an unintended deployment. The [training workflow](../.github/workflows/training-system.yml) filters pushes to `main` and historical training branches and PRs into `main`. Neither development name currently starts that workflow.
- [ ] After consumers are ready, verify the shared tip again. Qualify `dev` at that exact source, migrate PR bases, tracking branches, procedures and validation inputs, and verify the same tree and checks before retiring the old name. Stop on divergent source or a remaining dependency. Keep the prior source recoverable through the switch.
- [ ] Reconcile `main` separately with Sean's approval. Preserve deployment history, the exact accepted deployed tree, the previous rollback target and worker safety. Retire the maintenance exception only after confirming all consumers have migrated.

## Contributor handoff

Include the issue, exact base and tip, evidence, unrun checks and one declaration in every PR.

- **Clear after integration** — name the ref and tip. Confirm no local work, automation or qualification depends on this branch.
- **Retain temporarily** — give the exact dependency, owner, replacement evidence or handoff required, and when it can be cleared.

Harbormaster coordinates both developers and integrates qualified work promptly, preserving authorship. Before removing a remote ref, recheck the exact tip and retained ancestry or approved immutable archive, open and stacked PRs, both developers' unpublished work, checkouts, upstreams, jobs, automation, deployments, qualification evidence and restoration by commit. Migrate consumers to the shared branch, an immutable reference, detached checkout or archived receipt. Only then retire the unchanged remote tip using an expected-head check and verify the result. Preserve local worktrees. Pause that retirement if a check fails and record how to clear it. Outstanding human acceptance may continue from preserved evidence. Never merge obsolete code for housekeeping.

## Before final qualification

- [ ] Account for every in-scope workstream and explicitly resolve deferrals with the owner. Integrate all release-bound code into the shared pair. Reconcile migrations, grants, role checks, signed contracts, configuration, retries, worker compatibility and documentation. Verify no required change exists only on a temporary ref.
- [ ] Preserve contributor history, qualification receipts and rollback anchors. Retire redundant remote refs after the checks above. Record each remaining active dependency or owner-approved exception.
- [ ] Qualify the exact clean integrated pair. Record source, dependency pins, tests, original failures, repairs and skips. Include disposable database and signed application fixtures where affected. Record installed, operational and human checks separately. Requalify affected checks after any code change.

## Before release

- [ ] After all required engineering, installed, operational and owner acceptance passes, freeze the exact pair, preserve immutable release references and evidence, and obtain Sean's release authorization.
- [ ] Follow the approved version-specific deployment procedure. Preserve protected backups, the prior source, one active worker, feature state and rollback capability. Verify installed source and published artifacts. Promote only the accepted qualified source under explicit branch approval. Do not introduce functional changes during promotion.
- [ ] Record the actual deployment, activation boundaries and rollback reference. Reconcile development before starting the next cycle. Command registration, live sends, award delivery and feature activation require their own authorization.
