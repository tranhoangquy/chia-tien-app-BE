import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import pg, { type PoolClient } from 'pg';
import type { AppConfig } from './config.js';

export type Database = pg.Pool;

export function createPool(config: AppConfig): Database {
  const pool = new pg.Pool({
    host: config.pgHost,
    port: config.pgPort,
    database: config.pgDatabase,
    user: config.pgUser,
    password: config.pgPassword,
    max: 10,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 10000,
    statement_timeout: 10000,
    query_timeout: 12000,
    application_name: 'tripi_n03',
  });
  // pg emits an error on the Pool when an idle socket is lost. Without a
  // listener Node would treat that as an uncaught exception and exit.
  pool.on('error', (error: Error & { code?: string }) => {
    process.stderr.write(`${JSON.stringify({ level: 'error', component: 'postgres_pool',
      code: error.code ?? 'connection_lost' })}\n`);
  });
  return pool;
}

export async function transaction<T>(pool: Database, task: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await task(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

type AssetManifest = { assets: Record<string, string> };
const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'test/fixtures/preserved-assets.v1.json'), 'utf8')) as AssetManifest;
const expectedMigrations = [1, 2, 3].map((version) => {
  const key = Object.keys(manifest.assets).find((name) => name.startsWith(`migrations/00${version}_`));
  if (!key) throw new Error('Migration checksum manifest incomplete');
  return { version, checksum: manifest.assets[key] };
});
expectedMigrations.push({ version: 4, checksum: createHash('sha256').update(readFileSync(
  resolve(process.cwd(), 'migrations/004_idempotency_records.sql'))).digest('hex') });
expectedMigrations.push({ version: 5, checksum: createHash('sha256').update(readFileSync(
  resolve(process.cwd(), 'migrations/005_outbox_delivery.sql'))).digest('hex') });
expectedMigrations.push({ version: 6, checksum: createHash('sha256').update(readFileSync(
  resolve(process.cwd(), 'migrations/006_legacy_identity_migration.sql'))).digest('hex') });
expectedMigrations.push({ version: 7, checksum: createHash('sha256').update(readFileSync(
  resolve(process.cwd(), 'migrations/007_transfer_recovery.sql'))).digest('hex') });
expectedMigrations.push({ version: 8, checksum: createHash('sha256').update(readFileSync(
  resolve(process.cwd(), 'migrations/008_legacy_mail_outbox.sql'))).digest('hex') });
expectedMigrations.push({ version: 9, checksum: createHash('sha256').update(readFileSync(
  resolve(process.cwd(), 'migrations/009_active_password_reset.sql'))).digest('hex') });
expectedMigrations.push({ version: 10, checksum: createHash('sha256').update(readFileSync(
  resolve(process.cwd(), 'migrations/010_identity_verification_foundation.sql'))).digest('hex') });
expectedMigrations.push({ version: 11, checksum: createHash('sha256').update(readFileSync(
  resolve(process.cwd(), 'migrations/011_google_transfer_challenges.sql'))).digest('hex') });

export async function isReady(pool: Database): Promise<boolean> {
  try {
    const role = await pool.query<{ rolsuper: boolean; database: string }>(
      'SELECT r.rolsuper, current_database() AS database FROM pg_roles r WHERE r.rolname = current_user',
    );
    if (role.rowCount !== 1 || role.rows[0]?.rolsuper !== false || !role.rows[0].database.startsWith('tripi_')) {
      return false;
    }
    const migrations = await pool.query<{ version: number; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations ORDER BY version',
    );
    return migrations.rows.length === expectedMigrations.length && expectedMigrations.every((expected, index) =>
      migrations.rows[index]?.version === expected.version && migrations.rows[index]?.checksum === expected.checksum);
  } catch {
    return false;
  }
}
