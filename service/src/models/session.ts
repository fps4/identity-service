/**
 * A session: the absolute lifetime a user's refresh tokens are bounded by (RQ-0001), or a legacy
 * `/v1/sessions` session. Stored as `realm#session` / `<_id>`; the table's TTL removes it at `expiresAt`. An
 * OAuth session also sits on `gsi1` under its person (`contactId`) and client, so it is found by both.
 */
export interface SessionDocument {
  _id: string;
  visitorId?: string | null;
  contactId?: string | null;
  /**
   * The client an OAuth sign-in was made on — what `revoke_sessions` ends a person's sessions by. Absent on
   * a legacy `/v1/sessions` session, and on an OAuth session made before it was recorded (which are found
   * through their refresh tokens until they have expired: `db/sessions.ts`).
   */
  clientId?: string | null;
  context?: Record<string, unknown> | null;
  status: 'active' | 'revoked';
  expiresAt: Date;
  createdAt?: Date;
  updatedAt?: Date;
}
