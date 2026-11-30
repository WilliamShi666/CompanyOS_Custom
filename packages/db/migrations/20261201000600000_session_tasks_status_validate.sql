-- Migration: session_tasks_status_validate
--
-- Validate separately: ShareUpdateExclusive lock does not block reads or writes.
set lock_timeout = '3s';
set statement_timeout = '30min';

-- squawk-ignore constraint-missing-not-valid
ALTER TABLE "kortix"."session_tasks"
  VALIDATE CONSTRAINT "session_tasks_status_check";
