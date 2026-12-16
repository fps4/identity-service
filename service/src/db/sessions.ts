/**
 * Sessions: `realm#session` / `<id>`; the table's TTL removes one at `expiresAt`. An OAuth session
 * (one that names the `clientId` it was made on and the person's subject) is also on `gsi1`, under
 * `realm#session#person#<subject>` / `<clientId>#<id>`: a person's sessions, all of them or one client's,
 * are one key condition, never a scan (ADR-0023). A legacy `/v1/sessions` session has neither and is not on it.
 */
import type { SessionDocument } from '../models/index.js';
import { epochSeconds, toAttributes } from './codec.js';
import { realm, realmPartition, type Key } from './keys.js';
import { getItem, putItem, queryAll, updateItem, type Db } from './ops.js';
import type { Transaction } from './transaction.js';

const KIND = 'session';
export const sessionKey = (id: string): Key => realm(KIND, id);
const byPerson = (subject: string): string => `${realmPartition(KIND)}#person#${subject}`;

export function sessions(db: Db) {
  return {
    get: (id: string) => getItem<SessionDocument>(db, sessionKey(id)),

    create: (doc: SessionDocument) => putItem(db, {
      ...sessionKey(doc._id), kind: KIND, expires_at: epochSeconds(doc.expiresAt),
      ...(doc.contactId && doc.clientId ? { gsi1pk: byPerson(doc.contactId), gsi1sk: `${doc.clientId}#${doc._id}` } : {}),
      ...(toAttributes(doc) as object)
    }, { condition: 'attribute_not_exists(#pk)', names: { '#pk': 'pk' }, label: 'session' }),

    /** Set fields on an existing session; null if there is none. */
    update: (id: string, set: Partial<Omit<SessionDocument, '_id'>>) =>
      updateItem<SessionDocument>(db, sessionKey(id), { set: toAttributes(set) as Record<string, unknown> }),

    /**
     * The sessions a person (one token `sub`) has on a client, or on every client, found through `gsi1`:
     * one query, as many items as the person has sessions in the 30 days the table keeps them. An index
     * is read eventually consistently, so a session made in the last moment may not be in it yet.
     */
    listByPerson: async (subject: string, clientId?: string): Promise<SessionDocument[]> => {
      const rows = await queryAll<SessionDocument>(db, {
        index: 'gsi1',
        keyCondition: clientId ? '#pk = :pk AND begins_with(#sk, :client)' : '#pk = :pk',
        values: { ':pk': byPerson(subject), ...(clientId ? { ':client': `${clientId}#` } : {}) }
      });
      // `begins_with` on `<client>#` also matches a client whose id continues with a `#`; the document says which it is.
      return clientId ? rows.filter((row) => row.clientId === clientId) : rows;
    },

    /** End a session inside the act's transaction. */
    endIn(tx: Transaction, id: string, at: Date): void {
      tx.update(sessionKey(id), { set: { status: 'revoked', updatedAt: at } }, { condition: 'attribute_exists(#pk)', names: { '#pk': 'pk' }, label: 'session' });
    }
  };
}
