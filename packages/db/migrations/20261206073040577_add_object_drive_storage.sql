-- Migration: add_object_drive_storage
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- REVIEW THE GENERATED SQL BELOW. drizzle-kit writes it from the diff between
-- kortix.ts and the snapshot; it knows the target shape, not how to reach it
-- without downtime. Check the same list `migrate:create` prints:
--   [ ] Bare NOT NULL added to an existing populated table (needs a backfill first).
--   [ ] Plain CREATE INDEX / DROP INDEX on an EXISTING table -- move it to
--       `pnpm migrate:create <slug> --concurrent`; it blocks writes here.
--   [ ] New FK/constraint on an existing table -- add NOT VALID, VALIDATE after.
--   [ ] A DROP/RENAME/ALTER ... TYPE the generator proposed from a STALE
--       snapshot. Delete anything already applied by an earlier migration.
--   [ ] Any DROP/RENAME/ALTER ... TYPE/DROP NOT NULL needs the enforced line:
-- mixed-version-safe: <why old code tolerates this change, or why it cannot still be running>
--   [ ] Any ALTER TYPE ... ADD VALUE needs:
-- enum-value-checked: <how you verified every env, including any faked baseline, has this value>

CREATE TABLE "kortix"."drive_commits" (
	"commit_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"drive_id" uuid NOT NULL,
	"parent_id" uuid,
	"kind" text DEFAULT 'api_write' NOT NULL,
	"author_kind" text DEFAULT 'system' NOT NULL,
	"author_id" text,
	"changed_paths" integer DEFAULT 0 NOT NULL,
	"deleted_paths" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "kortix"."drive_commits" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."drive_entries" (
	"drive_id" uuid NOT NULL,
	"path" text NOT NULL,
	"parent_dir" text NOT NULL,
	"entry_type" text NOT NULL,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"blob_key" text,
	"content_sha256" text,
	"etag" text NOT NULL,
	"mode" integer DEFAULT 420 NOT NULL,
	"mtime_ms" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "drive_entries_drive_id_path_pk" PRIMARY KEY("drive_id","path"),
	CONSTRAINT "drive_entries_type" CHECK ("kortix"."drive_entries"."entry_type" in ('file', 'dir'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."drive_entries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."drive_entry_versions" (
	"commit_id" uuid NOT NULL,
	"drive_id" uuid NOT NULL,
	"path" text NOT NULL,
	"op" text NOT NULL,
	"entry_type" text NOT NULL,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"blob_key" text,
	"content_sha256" text,
	"etag" text,
	"mode" integer DEFAULT 420 NOT NULL,
	"mtime_ms" bigint NOT NULL,
	CONSTRAINT "drive_entry_versions_commit_id_path_pk" PRIMARY KEY("commit_id","path"),
	CONSTRAINT "drive_entry_versions_op" CHECK ("kortix"."drive_entry_versions"."op" in ('put', 'delete', 'mkdir'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."drive_entry_versions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."drive_uploads" (
	"upload_id" text PRIMARY KEY NOT NULL,
	"drive_id" uuid NOT NULL,
	"plan_json" jsonb NOT NULL,
	"received_blocks" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "kortix"."drive_uploads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."drives" ADD COLUMN "storage_backend" text;--> statement-breakpoint
ALTER TABLE "kortix"."drive_commits" ADD CONSTRAINT "drive_commits_drive_id_drives_drive_id_fk" FOREIGN KEY ("drive_id") REFERENCES "kortix"."drives"("drive_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."drive_entries" ADD CONSTRAINT "drive_entries_drive_id_drives_drive_id_fk" FOREIGN KEY ("drive_id") REFERENCES "kortix"."drives"("drive_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."drive_entry_versions" ADD CONSTRAINT "drive_entry_versions_commit_id_drive_commits_commit_id_fk" FOREIGN KEY ("commit_id") REFERENCES "kortix"."drive_commits"("commit_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."drive_entry_versions" ADD CONSTRAINT "drive_entry_versions_drive_id_drives_drive_id_fk" FOREIGN KEY ("drive_id") REFERENCES "kortix"."drives"("drive_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."drive_uploads" ADD CONSTRAINT "drive_uploads_drive_id_drives_drive_id_fk" FOREIGN KEY ("drive_id") REFERENCES "kortix"."drives"("drive_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_drive_commits_drive_created" ON "kortix"."drive_commits" USING btree ("drive_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_drive_entries_drive_parent" ON "kortix"."drive_entries" USING btree ("drive_id","parent_dir","path");--> statement-breakpoint
CREATE INDEX "idx_drive_entries_drive_prefix" ON "kortix"."drive_entries" USING btree ("drive_id","path");--> statement-breakpoint
CREATE INDEX "idx_drive_entry_versions_drive_path" ON "kortix"."drive_entry_versions" USING btree ("drive_id","path");--> statement-breakpoint
CREATE INDEX "idx_drive_uploads_drive" ON "kortix"."drive_uploads" USING btree ("drive_id");--> statement-breakpoint
CREATE INDEX "idx_drive_uploads_expires" ON "kortix"."drive_uploads" USING btree ("expires_at");