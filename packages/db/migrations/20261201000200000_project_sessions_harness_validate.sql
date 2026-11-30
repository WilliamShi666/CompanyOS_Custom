-- Migration: project_sessions_harness_validate
--
-- Validate separately: ShareUpdateExclusive lock does not block reads or writes.
set lock_timeout = '3s';
set statement_timeout = '30min';

-- squawk-ignore constraint-missing-not-valid
ALTER TABLE kortix.project_sessions
  VALIDATE CONSTRAINT project_sessions_harness_check;
