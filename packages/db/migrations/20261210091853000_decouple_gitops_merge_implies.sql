-- Decouple `project.gitops.merge` (merging an existing change request in /review)
-- from direct git push (`project.gitops.push`) and Customize/Secrets/Files/Triggers
-- writes. Previously `project.gitops.merge` carried the same `implies` array as
-- `project.gitops.push`, expanding a CR-reviewer custom role to 26/55
-- capabilities including `project.secret.read`, `project.secret.write`, and
-- `project.settings.write`.
--
-- A CR merge still enforces manifest section capabilities at merge time
-- (`MANIFEST_SECTION_ACTIONS`), while secrets and workspace settings stay
-- denied unless explicitly granted.
--
-- mixed-version-safe: single-row catalog UPDATE on `kortix.permissions`;
-- idempotent, no schema DDL.
-- backfill-safe: kortix.permissions is a static ~70-row catalog table with no runtime writers; PK lookup updates at most 1 row with no DDL lock.

UPDATE kortix.permissions
   SET implies = ARRAY['project.gitops.read', 'project.review.read']::text[]
 WHERE action IN ('project.gitops.merge', 'workspace.gitops.merge');
