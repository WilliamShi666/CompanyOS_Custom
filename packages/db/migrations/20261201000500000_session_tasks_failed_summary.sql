-- Migration: session_tasks_failed_summary
--
-- Expand-only: adds nullable `summary` column and widens `session_tasks_status_check`
-- to include `'failed'` using NOT VALID (validated in the next migration without
-- blocking concurrent reads or writes).
-- mixed-version-safe: widens session_tasks_status_check to add 'failed' while retaining all existing statuses ('pending', 'in_progress', 'completed') and adds nullable summary column.
set lock_timeout = '3s';
set statement_timeout = '30s';

ALTER TABLE "kortix"."session_tasks"
  ADD COLUMN IF NOT EXISTS "summary" text;

ALTER TABLE "kortix"."session_tasks"
  DROP CONSTRAINT IF EXISTS "session_tasks_status_check";

ALTER TABLE "kortix"."session_tasks"
  ADD CONSTRAINT "session_tasks_status_check"
  CHECK ("status" IN ('pending', 'in_progress', 'completed', 'failed'))
  NOT VALID;
