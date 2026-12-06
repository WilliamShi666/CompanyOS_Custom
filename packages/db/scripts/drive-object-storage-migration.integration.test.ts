import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { dockerAvailable } from './docker-available';

const container = `kortix-drive-object-storage-migration-${crypto.randomUUID().slice(0, 8)}`;

function dockerPsql(sql: string, allowFailure = false) {
  const result = Bun.spawnSync(
    [
      'docker',
      'exec',
      '-i',
      container,
      'psql',
      '-U',
      'postgres',
      '-d',
      'testdb',
      '-v',
      'ON_ERROR_STOP=1',
      '-t',
      '-A',
    ],
    { stdin: Buffer.from(sql), stdout: 'pipe', stderr: 'pipe' },
  );
  const output = `${result.stdout.toString()}${result.stderr.toString()}`;
  if (!allowFailure && result.exitCode !== 0) throw new Error(output);
  return { exitCode: result.exitCode, output };
}

const PRE_MIGRATION_SCHEMA = `
  CREATE SCHEMA kortix;
  CREATE TABLE kortix.accounts (
    account_id uuid PRIMARY KEY
  );
  CREATE TABLE kortix.projects (
    project_id uuid PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES kortix.accounts(account_id) ON DELETE CASCADE
  );
  CREATE TABLE kortix.drives (
    drive_id uuid PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES kortix.accounts(account_id) ON DELETE CASCADE,
    kind text NOT NULL,
    name text NOT NULL,
    owner_user_id uuid,
    project_id uuid REFERENCES kortix.projects(project_id) ON DELETE CASCADE,
    agent_name text,
    is_default boolean NOT NULL DEFAULT false,
    platinum_volume_id text,
    platinum_volume_name text NOT NULL UNIQUE,
    platinum_volume_region text,
    platinum_volume_move jsonb,
    conflict_scan_head text,
    index_head text,
    index_checked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
`;

describe.skipIf(!dockerAvailable)('drive object storage migration — real PostgreSQL', () => {
  beforeAll(async () => {
    const started = Bun.spawnSync([
      'docker',
      'run',
      '--rm',
      '-d',
      '--name',
      container,
      '-e',
      'POSTGRES_PASSWORD=test',
      '-e',
      'POSTGRES_DB=testdb',
      'postgres:16-alpine',
    ]);
    if (started.exitCode !== 0) throw new Error(started.stderr.toString());

    let ready = false;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const probe = Bun.spawnSync(
        ['docker', 'exec', container, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'testdb', '-c', 'SELECT 1'],
        { stdout: 'ignore', stderr: 'ignore' },
      );
      if (probe.exitCode === 0) {
        ready = true;
        break;
      }
      await Bun.sleep(250);
    }
    if (!ready) throw new Error('Disposable PostgreSQL did not become ready');

    dockerPsql(`
      ${PRE_MIGRATION_SCHEMA}
      INSERT INTO kortix.accounts (account_id) VALUES ('00000000-0000-4000-a000-000000000001');
      INSERT INTO kortix.projects (project_id, account_id) VALUES ('00000000-0000-4000-a000-000000000002', '00000000-0000-4000-a000-000000000001');
      INSERT INTO kortix.drives (drive_id, account_id, kind, name, project_id, platinum_volume_name)
      VALUES ('00000000-0000-4000-a000-000000000003', '00000000-0000-4000-a000-000000000001', 'project', 'Files', '00000000-0000-4000-a000-000000000002', 'kd-legacy001');
    `);
  }, 30_000);

  afterAll(() => {
    Bun.spawnSync(['docker', 'rm', '-f', '-v', container], { stdout: 'ignore', stderr: 'ignore' });
  });

  test('adds drives.storage_backend (nullable) and 4 drive_* tables with RLS and indexes while preserving existing rows', async () => {
    const migrationsDir = resolve(import.meta.dir, '..', 'migrations');
    const files = Array.from(new Bun.Glob('*_add_object_drive_storage.sql').scanSync(migrationsDir));
    expect(files.length).toBe(1);
    const migration = await Bun.file(resolve(migrationsDir, files[0]!)).text();
    // Strip drizzle-kit statement-breakpoint markers only if needed? psql ignores SQL comments, so run directly.
    dockerPsql(migration);

    // Existing row stays storage_backend IS NULL (routes to Platinum).
    expect(
      dockerPsql(`SELECT coalesce(storage_backend, '<NULL>') FROM kortix.drives WHERE drive_id = '00000000-0000-4000-a000-000000000003';`).output.trim(),
    ).toBe('<NULL>');

    // All 4 tables exist with RLS enabled.
    expect(
      dockerPsql(`
        SELECT relname || ':' || relrowsecurity::text
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'kortix'
           AND relname IN ('drive_entries', 'drive_commits', 'drive_entry_versions', 'drive_uploads')
         ORDER BY relname;
      `).output.trim(),
    ).toBe('drive_commits:true\ndrive_entries:true\ndrive_entry_versions:true\ndrive_uploads:true');

    // idx_drive_entries_drive_parent exists.
    expect(
      dockerPsql(`
        SELECT indexname
          FROM pg_indexes
         WHERE schemaname = 'kortix' AND tablename = 'drive_entries'
         ORDER BY indexname;
      `).output.trim(),
    ).toContain('idx_drive_entries_drive_parent');

    // Insert an object drive and exercise FKs + cascade delete.
    dockerPsql(`
      INSERT INTO kortix.drives (drive_id, account_id, kind, name, platinum_volume_name, storage_backend)
      VALUES ('00000000-0000-4000-a000-000000000004', '00000000-0000-4000-a000-000000000001', 'project', 'Files', 'kd-object001', 'object');

      WITH c AS (
        INSERT INTO kortix.drive_commits (drive_id, kind)
        VALUES ('00000000-0000-4000-a000-000000000004', 'api_write')
        RETURNING commit_id
      )
      INSERT INTO kortix.drive_entry_versions (commit_id, drive_id, path, op, entry_type, size_bytes, mtime_ms)
      SELECT commit_id, '00000000-0000-4000-a000-000000000004', '/hello.txt', 'put', 'file', 5, 1000 FROM c;

      INSERT INTO kortix.drive_entries (drive_id, path, parent_dir, entry_type, size_bytes, etag, mtime_ms)
      VALUES ('00000000-0000-4000-a000-000000000004', '/hello.txt', '/', 'file', 5, '"e1"', 1000);

      INSERT INTO kortix.drive_uploads (upload_id, drive_id, plan_json, expires_at)
      VALUES ('obj-1', '00000000-0000-4000-a000-000000000004', '{"files":[],"overwrite":true}'::jsonb, now() + interval '1 hour');

      DELETE FROM kortix.drives WHERE drive_id = '00000000-0000-4000-a000-000000000004';
    `);

    expect(
      dockerPsql(`
        SELECT
          (SELECT count(*) FROM kortix.drive_entries WHERE drive_id = '00000000-0000-4000-a000-000000000004') +
          (SELECT count(*) FROM kortix.drive_commits WHERE drive_id = '00000000-0000-4000-a000-000000000004') +
          (SELECT count(*) FROM kortix.drive_entry_versions WHERE drive_id = '00000000-0000-4000-a000-000000000004') +
          (SELECT count(*) FROM kortix.drive_uploads WHERE drive_id = '00000000-0000-4000-a000-000000000004');
      `).output.trim(),
    ).toBe('0');
  });
});
