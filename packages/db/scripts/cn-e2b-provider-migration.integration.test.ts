import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { dockerAvailable } from './docker-available';

const container = `kortix-cn-e2b-provider-migration-${crypto.randomUUID().slice(0, 8)}`;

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
  CREATE TYPE kortix.sandbox_provider AS ENUM ('daytona', 'platinum', 'e2b');

  CREATE TABLE kortix.sandboxes (
    sandbox_id uuid PRIMARY KEY,
    provider kortix.sandbox_provider NOT NULL DEFAULT 'platinum'
  );

  CREATE TABLE kortix.project_sessions (
    session_id text PRIMARY KEY,
    sandbox_provider kortix.sandbox_provider NOT NULL DEFAULT 'platinum',
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb
  );

  CREATE TABLE kortix.session_sandboxes (
    sandbox_id uuid PRIMARY KEY,
    session_id text NOT NULL REFERENCES kortix.project_sessions(session_id),
    provider kortix.sandbox_provider NOT NULL DEFAULT 'platinum',
    external_id text,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb
  );
`;

describe.skipIf(!dockerAvailable)('cn-e2b provider enum migration — real PostgreSQL', () => {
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
        [
          'docker',
          'exec',
          container,
          'psql',
          '-h',
          '127.0.0.1',
          '-U',
          'postgres',
          '-d',
          'testdb',
          '-c',
          'SELECT 1',
        ],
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

      INSERT INTO kortix.sandboxes (sandbox_id, provider) VALUES
        ('00000000-0000-4000-a000-000000000011', 'daytona'),
        ('00000000-0000-4000-a000-000000000012', 'platinum');
      INSERT INTO kortix.project_sessions (session_id, sandbox_provider) VALUES
        ('daytona-session', 'daytona'),
        ('platinum-session', 'platinum');
      INSERT INTO kortix.session_sandboxes (sandbox_id, session_id, provider, external_id) VALUES
        ('00000000-0000-4000-a000-000000000001', 'daytona-session', 'daytona', 'daytona-ext'),
        ('00000000-0000-4000-a000-000000000002', 'platinum-session', 'platinum', 'platinum-ext');
    `);
  }, 30_000);

  afterAll(() => {
    Bun.spawnSync(['docker', 'rm', '-f', '-v', container], { stdout: 'ignore', stderr: 'ignore' });
  });

  test('adds cn-e2b idempotently while preserving existing rows and rejecting cn_e2b', async () => {
    const migrationsDir = resolve(import.meta.dir, '..', 'migrations');
    const files = Array.from(new Bun.Glob('*_add_cn_e2b_sandbox_provider.sql').scanSync(migrationsDir));
    expect(files.length).toBe(1);
    const migration = await Bun.file(resolve(migrationsDir, files[0]!)).text();

    dockerPsql(migration);
    // Re-running must be idempotent (ADD VALUE IF NOT EXISTS).
    dockerPsql(migration);

    const enumValues = dockerPsql(`
      SELECT string_agg(enumlabel, ',' ORDER BY enumsortorder)
        FROM pg_enum
       WHERE enumtypid = 'kortix.sandbox_provider'::regtype;
    `);
    expect(enumValues.output.trim()).toBe('daytona,platinum,e2b,cn-e2b');

    expect(
      dockerPsql(`
        SELECT sandbox_id || ':' || provider::text
          FROM kortix.sandboxes ORDER BY sandbox_id;
      `).output.trim(),
    ).toBe(
      '00000000-0000-4000-a000-000000000011:daytona\n' +
        '00000000-0000-4000-a000-000000000012:platinum',
    );

    dockerPsql(`
      INSERT INTO kortix.project_sessions (session_id, sandbox_provider) VALUES
        ('cn-e2b-session', 'cn-e2b');
      INSERT INTO kortix.session_sandboxes (sandbox_id, session_id, provider, external_id) VALUES
        ('00000000-0000-4000-a000-000000000003', 'cn-e2b-session', 'cn-e2b', 'cn-e2b-ext');
    `);

    expect(
      dockerPsql(`
        SELECT session_id || ':' || provider::text
          FROM kortix.session_sandboxes ORDER BY session_id;
      `).output.trim(),
    ).toBe('cn-e2b-session:cn-e2b\ndaytona-session:daytona\nplatinum-session:platinum');

    const invalid = dockerPsql(
      `
        \\set VERBOSITY verbose
        INSERT INTO kortix.project_sessions (session_id, sandbox_provider) VALUES
          ('bad-session', 'cn_e2b');
      `,
      true,
    );
    expect(invalid.exitCode).not.toBe(0);
    expect(invalid.output).toContain('22P02');
  });
});
