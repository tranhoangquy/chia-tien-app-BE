import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../../src/database.js';
import { registrationToken } from '../../src/legacy_mail.js';

export const registrationTestMailKey = Buffer.alloc(32, 73);

/** Local fixture mailbox: exercises both HTTP steps without exposing tokens in API responses. */
export async function registerGuestFixture(app: FastifyInstance, db: Database, mailKey: Buffer,
  accessToken: string, input: { email: string; password: string; myName: string },
  remoteAddress?: string) {
  const headers = { authorization: `Bearer ${accessToken}` };
  const me = await app.inject({ method: 'GET', url: '/v1/me', headers });
  assert.equal(me.statusCode, 200, me.body);
  const uid = me.json<{ uid: string }>().uid;
  const requested = await app.inject({ method: 'POST', url: '/v1/auth/register', headers,
    payload: input, ...(remoteAddress ? { remoteAddress } : {}) });
  assert.equal(requested.statusCode, 202, requested.body);
  const verification = await db.query<{ id: string }>(
    `SELECT id FROM registration_verifications WHERE account_uid=$1 AND consumed_at IS NULL
     ORDER BY created_at DESC,id DESC LIMIT 1`, [uid]);
  assert.equal(verification.rowCount, 1, 'fixture registration must create a pending email token');
  return app.inject({ method: 'POST', url: '/v1/auth/register/complete', headers,
    payload: { token: registrationToken(mailKey, verification.rows[0]!.id) },
    ...(remoteAddress ? { remoteAddress } : {}) });
}
