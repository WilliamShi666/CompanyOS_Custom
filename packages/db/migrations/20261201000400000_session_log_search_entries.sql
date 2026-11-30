-- Migration: session_log_search_entries
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Reviewed: new empty projection table `kortix.session_log_search_entries`
-- for async cross-harness full-text search (ADR-5). Indexes are created on
-- the new empty table; RLS enabled with no policies and anon/authenticated
-- revoked so only the API's privileged connection accesses it.

CREATE OR REPLACE FUNCTION "kortix"."immutable_text_array_to_string"(arr text[], sep text)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  SELECT pg_catalog.array_to_string(arr, sep);
$$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kortix"."session_log_search_entries" (
	"session_id" text NOT NULL,
	"message_id" text NOT NULL,
	"account_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"thread_id" text NOT NULL,
	"seq" integer NOT NULL,
	"harness" text NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"title_text" text DEFAULT '' NOT NULL,
	"body_text" text DEFAULT '' NOT NULL,
	"file_paths" text[] DEFAULT '{}'::text[] NOT NULL,
	"tool_names" text[] DEFAULT '{}'::text[] NOT NULL,
	"search" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('simple'::regconfig, regexp_replace(title_text, '[^[:alnum:]]+', ' ', 'g')), 'A') || setweight(to_tsvector('simple'::regconfig, regexp_replace(kortix.immutable_text_array_to_string(file_paths, ' '), '[^[:alnum:]]+', ' ', 'g')), 'B') || setweight(to_tsvector('simple'::regconfig, regexp_replace(body_text, '[^[:alnum:]]+', ' ', 'g')), 'D')) STORED,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_log_search_entries_pkey" PRIMARY KEY("session_id","message_id"),
	CONSTRAINT "session_log_search_entries_role_check" CHECK ("kortix"."session_log_search_entries"."role" IN ('user', 'assistant', 'system'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."session_log_search_entries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."session_log_search_entries" ADD CONSTRAINT "session_log_search_entries_session_fk" FOREIGN KEY ("session_id") REFERENCES "kortix"."project_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_session_log_search_project_gin" ON "kortix"."session_log_search_entries" USING gin ("search") WITH (gin_pending_list_limit=4096);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_session_log_search_project_scope" ON "kortix"."session_log_search_entries" USING btree ("account_id","project_id","harness","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_session_log_search_file_paths_gin" ON "kortix"."session_log_search_entries" USING gin ("file_paths");--> statement-breakpoint
REVOKE ALL ON TABLE "kortix"."session_log_search_entries" FROM anon, authenticated;
