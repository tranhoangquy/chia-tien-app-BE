import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import pg from 'pg';
import { readConfig } from '../src/config.js';
import { createPool } from '../src/database.js';
import { buildApp } from '../src/http.js';

const run = promisify(execFile);
const config = readConfig();
const adminUser = process.env.TRIPI_MIGRATION_ADMIN_USER;
if (!adminUser) throw new Error('N-03 backup drill requires test migration admin');
const suffix = randomBytes(5).toString('hex');
const sourceName = `tripi_test_n03_backup_${suffix}`;
const targetName = `tripi_test_n03_restore_${suffix}`;
const env = { ...process.env, PGPASSWORD: process.env.TRIPI_MIGRATION_PASSWORD ?? '',
  TRIPI_ENV: 'test', TRIPI_PGHOST: config.pgHost, TRIPI_PGPORT: String(config.pgPort),
  TRIPI_PGUSER: adminUser, TRIPI_PGDATABASE: sourceName };
const admin = new pg.Pool({ host: config.pgHost, port: config.pgPort, database: 'postgres',
  user: adminUser, password: process.env.TRIPI_MIGRATION_PASSWORD });

test('N-03 pg_dump concurrent-write snapshot and fake-data restore drill', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'tripi-n03-backup-'));
  const dump = join(temporary, 'snapshot.dump');
  let source: pg.Pool | undefined;
  let target: pg.Pool | undefined;
  let app: ReturnType<typeof buildApp> | undefined;
  let sourceCreated = false;
  let targetCreated = false;
  try {
    await admin.query(`CREATE DATABASE ${sourceName}`);
    sourceCreated = true;
    await run('bash', ['tool/migrate.sh'], { env });
    await run('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-h', config.pgHost,
      '-p', String(config.pgPort), '-U', adminUser, '-d', sourceName,
      '-v', `app_password=${process.env.TRIPI_PGPASSWORD ?? ''}`,
      '-f', 'tool/setup_test_runtime_role.sql'], { env });
    source = createPool({ ...config, pgDatabase: sourceName });
    app = buildApp(config, source);
    const guest = await app.inject({ method: 'POST', url: '/v1/auth/guest', payload: {},
      remoteAddress: `2001:db8:${randomUUID().slice(0, 4)}::1` });
    assert.equal(guest.statusCode, 201, guest.body);
    const headers = { authorization: `Bearer ${guest.json<any>().session.accessToken}` };
    const group = await app.inject({ method: 'POST', url: '/v1/groups',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      payload: { name: 'Backup drill', icon: '🏕️', firstMemberName: 'Owner' } });
    assert.equal(group.statusCode, 201, group.body);
    const groupId = group.json<any>().group.id as string;
    const payerId = group.json<any>().members[0].id as string;
    const other = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/members`,
      headers, payload: { name: 'Other' } });
    assert.equal(other.statusCode, 201, other.body);
    const expense = await app.inject({ method: 'POST', url: `/v1/groups/${groupId}/expenses`,
      headers: { ...headers, 'idempotency-key': randomUUID(), 'if-match': '1' },
      payload: { title: 'Shared ride', amount: '9007199254740993', paidByMemberId: payerId,
        participants: [{ memberId: payerId, included: true },
          { memberId: other.json<any>().id, included: true }] } });
    assert.equal(expense.statusCode, 201, expense.body);
    const pending = expense.json<any>().settlements[0];
    const paid = await app.inject({ method: 'POST',
      url: `/v1/groups/${groupId}/settlements/${pending.id}/mark-paid`, headers });
    assert.equal(paid.statusCode, 200, paid.body);
    const paidAt = paid.json<any>().paidAt as string;

    // Updates on a separate connection overlap the logical backup window.
    const writer = (async () => {
      const client = await source!.connect();
      try {
        for (let index = 0; index < 20; index++) {
          await client.query('UPDATE groups SET name=$2 WHERE id=$1', [groupId, `Backup drill ${index}`]);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally { client.release(); }
    })();
    const backupStart = performance.now();
    await run('pg_dump', ['-Fc', '-h', config.pgHost, '-p', String(config.pgPort), '-U', adminUser,
      '-d', sourceName, '-f', dump], { env });
    const backupMs = Math.round(performance.now() - backupStart);
    await writer;
    const bytes = (await readFile(dump)).length;
    assert.ok(bytes > 1000);

    await admin.query(`CREATE DATABASE ${targetName}`);
    targetCreated = true;
    const restoreStart = performance.now();
    await run('pg_restore', ['--no-owner', '--no-acl', '-h', config.pgHost, '-p', String(config.pgPort),
      '-U', adminUser, '-d', targetName, dump], { env });
    const restoreMs = Math.round(performance.now() - restoreStart);
    target = new pg.Pool({ host: config.pgHost, port: config.pgPort, database: targetName,
      user: adminUser, password: process.env.TRIPI_MIGRATION_PASSWORD });
    const migrations = await target.query<{ versions: string }>(
      "SELECT string_agg(version::text,',' ORDER BY version) AS versions FROM schema_migrations");
    assert.equal(migrations.rows[0]!.versions, '1,2,3,4,5,6,7,8,9,10,11');
    const restored = await target.query<{ amount: string; paid_at: Date; from_member_name: string;
      to_member_name: string; status: string }>(
      'SELECT amount,paid_at,from_member_name,to_member_name,status FROM settlements WHERE group_id=$1 AND id=$2',
      [groupId, pending.id]);
    assert.equal(restored.rows[0]?.status, 'paid');
    assert.equal(restored.rows[0]?.amount, pending.amount);
    assert.equal(restored.rows[0]?.paid_at.toISOString(), paidAt);
    assert.equal(restored.rows[0]?.from_member_name, pending.fromMemberName);
    assert.equal(restored.rows[0]?.to_member_name, pending.toMemberName);
    const counts = await target.query<{ expenses: number; members: number; events: number }>(
      `SELECT (SELECT count(*)::int FROM expenses WHERE group_id=$1) AS expenses,
        (SELECT count(*)::int FROM active_members WHERE group_id=$1) AS members,
        (SELECT count(*)::int FROM outbox_events WHERE group_id=$1) AS events`, [groupId]);
    assert.equal(counts.rows[0]?.expenses, 1);
    assert.equal(counts.rows[0]?.members, 2);
    assert.ok(counts.rows[0]!.events >= 4);

    const corrupted = join(temporary, 'truncated.dump');
    const content = await readFile(dump);
    await writeFile(corrupted, content.subarray(0, 64));
    await assert.rejects(run('pg_restore', ['-l', corrupted], { env }));
    process.stdout.write(`N03_BACKUP_DRILL backup_ms=${backupMs} restore_ms=${restoreMs} bytes=${bytes}\n`);
  } finally {
    if (app) await app.close();
    if (source) await source.end();
    if (target) await target.end();
    if (targetCreated) await admin.query(`DROP DATABASE ${targetName} WITH (FORCE)`);
    if (sourceCreated) await admin.query(`DROP DATABASE ${sourceName} WITH (FORCE)`);
    await admin.end();
    await rm(temporary, { recursive: true, force: true });
  }
});
