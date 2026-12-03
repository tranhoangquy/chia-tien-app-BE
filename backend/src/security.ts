import { createHash, randomBytes, randomUUID } from 'node:crypto';
import argon2 from 'argon2';
import type { PoolClient } from 'pg';
import type { Database } from './database.js';

const ARGON_OPTIONS = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;
const dummyHash = argon2.hash('tripi-n01-dummy-credential', ARGON_OPTIONS);

export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

export function makeToken(): string {
  return randomBytes(32).toString('base64url');
}

export function makeUid(): string {
  return randomUUID();
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, ARGON_OPTIONS);
}

export async function verifyPassword(hash: string | null, password: string): Promise<boolean> {
  return argon2.verify(hash ?? await dummyHash, password);
}

export type SessionTokens = {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
};

export async function createSession(client: PoolClient, uid: string): Promise<SessionTokens> {
  const accessToken = makeToken();
  const refreshToken = makeToken();
  const inserted = await client.query<{ expires_at: Date }>(
    `INSERT INTO sessions (id,account_uid,access_hash,refresh_hash,issued_at,expires_at,refresh_expires_at)
     VALUES ($1,$2,$3,$4,now(),now()+interval '15 minutes',now()+interval '30 days')
     RETURNING expires_at`,
    [randomUUID(), uid, hashToken(accessToken), hashToken(refreshToken)],
  );
  return { accessToken, refreshToken, expiresAt: inserted.rows[0]!.expires_at.toISOString() };
}

export async function checkRateLimit(pool: Database, scope: string, identity: string, limit: number): Promise<boolean> {
  const keyHash = hashToken(`${scope}:${identity}`);
  const result = await pool.query<{ attempts: number }>(
    `INSERT INTO auth_rate_limits (key_hash,window_started_at,attempts) VALUES ($1,now(),1)
     ON CONFLICT (key_hash) DO UPDATE SET
       attempts = CASE WHEN auth_rate_limits.window_started_at <= now() - interval '15 minutes'
                       THEN 1 ELSE LEAST(auth_rate_limits.attempts, $2 - 1) + 1 END,
       window_started_at = CASE WHEN auth_rate_limits.window_started_at <= now() - interval '15 minutes'
                                THEN now() ELSE auth_rate_limits.window_started_at END
     RETURNING attempts`,
    [keyHash, limit + 1],
  );
  return (result.rows[0]?.attempts ?? limit + 1) <= limit;
}
