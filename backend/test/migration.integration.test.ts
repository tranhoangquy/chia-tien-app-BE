import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { test } from 'node:test';
import pg from 'pg';
import { readConfig } from '../src/config.js';
import { createPool, isReady } from '../src/database.js';

const run = promisify(execFile);
const config = readConfig();
const adminUser = process.env.TRIPI_MIGRATION_ADMIN_USER;
if (!adminUser) throw new Error('TRIPI_MIGRATION_ADMIN_USER required for isolated migration integration test');
const databaseName = `tripi_test_n01_migration_${randomBytes(5).toString('hex')}`;
const admin = new pg.Pool({ host: config.pgHost, port: config.pgPort,
  database: 'postgres', user: adminUser, password: process.env.TRIPI_MIGRATION_PASSWORD,
  connectionTimeoutMillis: 3000 });
const migrationEnv = { ...process.env, TRIPI_ENV: 'test', TRIPI_PGHOST: config.pgHost,
  TRIPI_PGPORT: String(config.pgPort), TRIPI_PGUSER: adminUser, TRIPI_PGDATABASE: databaseName,
  ...(process.env.TRIPI_MIGRATION_PASSWORD ? { PGPASSWORD: process.env.TRIPI_MIGRATION_PASSWORD } : {}) };

function psqlArgs(extra: string[]): string[] {
  return ['-X', '-v', 'ON_ERROR_STOP=1', '-h', config.pgHost, '-p', String(config.pgPort),
    '-U', adminUser!, '-d', databaseName, ...extra];
}

async function psql(extra: string[]): Promise<string> {
  const result = await run('psql', psqlArgs(extra), { env: migrationEnv });
  return result.stdout;
}

async function rejected(command: string, args: string[], expected: RegExp): Promise<void> {
  await assert.rejects(run(command, args, { env: migrationEnv }), (error: unknown) => {
    const result = error as { stdout?: string; stderr?: string; code?: number };
    assert.notEqual(result.code, 0);
    assert.match(`${result.stdout ?? ''}\n${result.stderr ?? ''}`, expected);
    return true;
  });
}

test('N-01 migrations on fresh PostgreSQL 18, SQL guards, rollback and races', async (suite) => {
  assert.match(databaseName, /^tripi_test_n01_migration_[a-f0-9]{10}$/);
  await admin.query(`CREATE DATABASE ${databaseName}`);
  try {
    await suite.test('fresh database without migrations is not ready', async () => {
      const missingSchema = createPool({ ...config, pgDatabase: databaseName });
      try { assert.equal(await isReady(missingSchema), false); }
      finally { await missingSchema.end(); }
    });
    await suite.test('two concurrent migration runners serialize, then rerun is idempotent', async () => {
      const [first, second] = await Promise.all([
        run('bash', ['tool/migrate.sh'], { env: migrationEnv }),
        run('bash', ['tool/migrate.sh'], { env: migrationEnv }),
      ]);
      assert.match(first.stdout, /Migrations complete/);
      assert.match(second.stdout, /Migrations complete/);
      const rerun = await run('bash', ['tool/migrate.sh'], { env: migrationEnv });
      assert.match(rerun.stdout, /Already applied migration 8/);
      const rows = await psql(['-Atqc', 'SELECT string_agg(version::text,\',\' ORDER BY version) FROM schema_migrations']);
      assert.equal(rows.trim(), '1,2,3,4,5,6,7,8,9,10,11');
    });
    await suite.test('checksum mismatch denied and failed migration rolls back', async () => {
      await rejected('psql', psqlArgs(['-v', 'version=1', '-v', `checksum=${'f'.repeat(64)}`,
        '-v', 'migration_file=migrations/001_initial_schema.sql', '-f', 'tool/migrate_one.psql']), /checksum mismatch/i);
      await rejected('psql', psqlArgs(['-v', 'version=99', '-v', 'checksum=fixture',
        '-v', 'migration_file=test/migration_failure.sql', '-f', 'tool/migrate_one.psql']), /division by zero/i);
      await psql(['-f', 'test/migration_failure_assert.sql']);
    });
    await suite.test('PK/FK/check/deferred guards, PAID and whole-group delete', async () => {
      const output = await psql(['-f', 'test/schema_integration.sql']);
      assert.match(output, /ROLLBACK/);
    });
    await suite.test('two concurrent guest-slot claims yield exactly one commit and no orphan', async () => {
      await psql(['-f', 'test/quota_concurrency_setup.sql']);
      const attempts = await Promise.allSettled([
        psql(['-v', 'group_id=quota-race-a', '-f', 'test/quota_concurrency_attempt.sql']),
        psql(['-v', 'group_id=quota-race-b', '-f', 'test/quota_concurrency_attempt.sql']),
      ]);
      assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1);
      assert.equal(attempts.filter((result) => result.status === 'rejected').length, 1);
      await psql(['-f', 'test/quota_concurrency_assert.sql']);
    });
  } finally {
    await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await admin.end();
  }
});
