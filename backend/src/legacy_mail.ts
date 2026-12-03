import { createHmac, randomUUID } from 'node:crypto';
import type { Database } from './database.js';
import { transaction } from './database.js';

export type LegacyMailSink = (message: { to: string; token: string; expiresAt: string }) => Promise<void>;

export function assertMailKey(key: Buffer): void {
  if (key.length < 32) throw new Error('Legacy mail token key must contain at least 32 bytes');
}

export function passwordResetToken(key: Buffer, verificationId: string): string {
  assertMailKey(key);
  return createHmac('sha256', key).update('tripi-password-reset-v1:').update(verificationId).digest('base64url');
}

export function registrationToken(key: Buffer, verificationId: string): string {
  assertMailKey(key);
  return createHmac('sha256', key).update('tripi-registration-v1:').update(verificationId).digest('base64url');
}

type Claimed = { id: string; lease_id: string; verification_id: string; recipient_email: string;
  expires_at: Date; consumed_at: Date | null };

/** Delivers only a committed, still-valid reset intent through the injected local/test sink. */
export async function deliverPasswordResetMailOnce(db: Database, key: Buffer,
  sink: LegacyMailSink): Promise<boolean> {
  assertMailKey(key);
  const leaseId = randomUUID();
  const row = await transaction(db, async (client) => {
    const claimed = await client.query<Claimed>(
      `WITH picked AS (
         SELECT id FROM password_reset_mail_outbox WHERE status='pending' AND available_at<=now()
           AND (lease_until IS NULL OR lease_until<=now())
         ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1
       )
       UPDATE password_reset_mail_outbox o SET lease_id=$1,lease_until=now()+interval '30 seconds',
         attempts=attempts+1 FROM picked p,password_reset_verifications v
       WHERE o.id=p.id AND v.id=o.verification_id
       RETURNING o.id,o.lease_id,o.verification_id,o.recipient_email,v.expires_at,v.consumed_at`,
      [leaseId],
    );
    return claimed.rows[0];
  });
  if (!row) return false;
  const valid = await db.query<{ valid: boolean }>(
    `SELECT consumed_at IS NULL AND expires_at>now() AS valid
     FROM password_reset_verifications WHERE id=$1`, [row.verification_id]);
  if (valid.rows[0]?.valid !== true) {
    await db.query(`UPDATE password_reset_mail_outbox SET status='suppressed',completed_at=now(),
      lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2`, [row.id, leaseId]);
    return true;
  }
  try {
    await sink({ to: row.recipient_email, token: passwordResetToken(key, row.verification_id),
      expiresAt: row.expires_at.toISOString() });
    await db.query(`UPDATE password_reset_mail_outbox SET status='sent',completed_at=now(),
      lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2`, [row.id, leaseId]);
  } catch {
    await db.query(`UPDATE password_reset_mail_outbox SET available_at=now()+interval '1 second',
      lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2`, [row.id, leaseId]);
    throw new Error('password_reset_delivery_failed');
  }
  return true;
}

/** Delivers only committed, current registration verification intents. */
export async function deliverRegistrationMailOnce(db: Database, key: Buffer,
  sink: LegacyMailSink): Promise<boolean> {
  assertMailKey(key);
  const leaseId = randomUUID();
  const row = await transaction(db, async (client) => {
    const claimed = await client.query<Claimed>(
      `WITH picked AS (
         SELECT id FROM registration_mail_outbox WHERE status='pending' AND available_at<=now()
           AND (lease_until IS NULL OR lease_until<=now())
         ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1
       )
       UPDATE registration_mail_outbox o SET lease_id=$1,lease_until=now()+interval '30 seconds',
         attempts=attempts+1 FROM picked p,registration_verifications v
       WHERE o.id=p.id AND v.id=o.verification_id
       RETURNING o.id,o.lease_id,o.verification_id,o.recipient_email,v.expires_at,v.consumed_at`,
      [leaseId],
    );
    return claimed.rows[0];
  });
  if (!row) return false;
  const valid = await db.query<{ valid: boolean }>(
    `SELECT consumed_at IS NULL AND expires_at>now() AS valid
     FROM registration_verifications WHERE id=$1`, [row.verification_id]);
  if (valid.rows[0]?.valid !== true) {
    await db.query(`UPDATE registration_mail_outbox SET status='suppressed',completed_at=now(),
      lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2`, [row.id, leaseId]);
    return true;
  }
  try {
    await sink({ to: row.recipient_email, token: registrationToken(key, row.verification_id),
      expiresAt: row.expires_at.toISOString() });
    await db.query(`UPDATE registration_mail_outbox SET status='sent',completed_at=now(),
      lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2`, [row.id, leaseId]);
  } catch {
    await db.query(`UPDATE registration_mail_outbox SET available_at=now()+interval '1 second',
      lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2`, [row.id, leaseId]);
    throw new Error('registration_mail_delivery_failed');
  }
  return true;
}
