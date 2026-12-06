-- Migration: add_cn_e2b_sandbox_provider
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '5s';
set statement_timeout = '30s';

-- enum-value-checked: additive value for cn-e2b domestic provider; existing platinum/daytona/e2b rows unaffected; IF NOT EXISTS keeps faked/re-baselined environments idempotent; old API replicas ignore until ALLOWED_SANDBOX_PROVIDERS enables cn-e2b.
ALTER TYPE "kortix"."sandbox_provider" ADD VALUE IF NOT EXISTS 'cn-e2b';
