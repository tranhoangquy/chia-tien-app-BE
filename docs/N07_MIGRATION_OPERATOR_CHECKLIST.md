# N-07 migration handoff — no live-data authorization

Status: synthetic rehearsal only (2026-11-16). This is a checklist for the Product Owner and a future approved migration run, **not** a command to access Firebase or production PostgreSQL.

## What the current tooling proves

- `backend/src/legacy_import.ts` accepts only a version-1 `synthetic-firebase` manifest with a SHA-256 checksum. It validates account/Group/Member/Membership/Expense/Settlement/invite relationships and exact integer VND; quarantine prevents partial import.
- Import runs in one PostgreSQL transaction, records a manifest mapping, detects UID/group collisions, and is idempotent for the same checksum. Re-import returning `alreadyApplied` is **not** a reconciliation result: call `reconcileLegacyFixture` separately.
- Reconciliation compares account profile/identity, Group display/owner/revision, historical and active Members, Membership links, quota slot, Expense values and ordered participants, balances, PAID snapshots, PENDING and invites. The PostgreSQL integration test deliberately tampers with values and requires a discrepancy.
- `backend/test/legacy_import.integration.test.ts` and `cutover_rehearsal.integration.test.ts` use fake data only. Rollback after the first Node production write is deliberately denied without delta reconciliation/forward fix.

## Product Owner prerequisites for a real rehearsal

1. Designate the exact **test** Firebase project and approve read-only access. Identify an authorized operator; do not reuse a production project by inference.
2. Define source backup/export scope and a write-fence/snapshot-consistency method, including Auth UID/provider metadata, users, memberships, groups and all subcollections, invites, ownership/quota, transfer records and PAID snapshots. Preserve source backup and its checksum independently.
3. Approve a Firestore/Auth-export-to-versioned-manifest adapter and mapping review. The current importer does **not** parse a raw Firebase export and must not be pointed at one. Quarantine ambiguous owners, duplicate identities, missing Member links and unsupported credentials; never infer identity from a name/email.
4. Provision a new isolated PostgreSQL test database and separate non-superuser runtime role. Verify database name, migration checksums 001–011, backup/restore and available capacity before any import. Never use shared or production PostgreSQL for rehearsal.
5. Run dry-run and review every quarantine item. Import only an immutable, checksummed snapshot whose mapping was approved. Preserve all legacy UID, Group/Member/Expense/Settlement IDs, accounting revision, VND BIGINT, PAID timestamps/names, PENDING and access.
6. Run reconciliation after import **and again after any retry**. Compare per-entity counts, exact values, permissions, quota/ownership and accounting golden outcomes. Zero unexplained differences is required; do not force-apply a conflicting manifest.
7. Rehearse interruption, same-manifest retry, changed-checksum rejection and restore into another fresh test database. Keep source read-only. Document a rollback decision point: after Node accepts real writes, switching the app endpoint back alone is not rollback.

## Stop conditions

Stop on checksum mismatch, nonzero quarantine, UID/group collision, missing historical Member or PAID data, accounting mismatch, unclear source snapshot, unsafe credential mapping, failed restore or any unapproved real-data access. Do not delete cloud data. Production cutover, credential migration, write fence and rollback after first real Node write require separate owner approval.
