-- Migration: project_sessions_harness
--
-- Expand-only: adds immutable harness selection columns (`harness`, `harness_options`)
-- with safe defaults and a NOT VALID check constraint (validated in the next
-- migration without blocking concurrent writes).
set lock_timeout = '3s';
set statement_timeout = '30s';

ALTER TABLE kortix.project_sessions
  ADD COLUMN IF NOT EXISTS harness text NOT NULL DEFAULT 'pi',
  ADD COLUMN IF NOT EXISTS harness_options jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE kortix.project_sessions
  ADD CONSTRAINT project_sessions_harness_check
  CHECK (harness IN ('pi', 'pi-minimal', 'claude-code', 'codex', 'deepseek-harness', 'hermes'))
  NOT VALID;
