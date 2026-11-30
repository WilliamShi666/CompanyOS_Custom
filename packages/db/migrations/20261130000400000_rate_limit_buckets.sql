-- Migration: rate_limit_buckets
--
-- Cross-replica tiered rate limiter L2 UNLOGGED tables (ADR-6).
-- UNLOGGED avoids WAL overhead on high-churn rate-limit counters and leases;
-- tables are empty on creation, RLS is enabled with no policies, and
-- anon/authenticated privileges are revoked so only privileged connections access them.
set lock_timeout = '2s';
set statement_timeout = '30s';

CREATE UNLOGGED TABLE IF NOT EXISTS "kortix"."rate_limit_buckets" (
  "bucket_key" text PRIMARY KEY NOT NULL,
  "window_start" timestamp with time zone NOT NULL,
  "window_ms" integer NOT NULL,
  "tokens_used" integer NOT NULL DEFAULT 0,
  "expires_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

ALTER TABLE "kortix"."rate_limit_buckets" ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS "idx_rate_limit_buckets_expires_at"
  ON "kortix"."rate_limit_buckets" USING btree ("expires_at");

REVOKE ALL ON TABLE "kortix"."rate_limit_buckets" FROM anon, authenticated;

CREATE UNLOGGED TABLE IF NOT EXISTS "kortix"."rate_limit_leases" (
  "lease_key" text NOT NULL,
  "owner_id" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "rate_limit_leases_pkey" PRIMARY KEY ("lease_key", "owner_id")
);

ALTER TABLE "kortix"."rate_limit_leases" ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS "idx_rate_limit_leases_expires_at"
  ON "kortix"."rate_limit_leases" USING btree ("expires_at");

REVOKE ALL ON TABLE "kortix"."rate_limit_leases" FROM anon, authenticated;
