-- Migration: trace_id_harness_columns
--
-- Additive nullable observability columns for W3C trace_id and harness_id on
-- session_turns and gateway_request_logs.
set lock_timeout = '3s';
set statement_timeout = '30s';

ALTER TABLE kortix.session_turns
  ADD COLUMN IF NOT EXISTS trace_id text,
  ADD COLUMN IF NOT EXISTS harness_id text;

ALTER TABLE kortix.gateway_request_logs
  ADD COLUMN IF NOT EXISTS trace_id text,
  ADD COLUMN IF NOT EXISTS harness_id text;
