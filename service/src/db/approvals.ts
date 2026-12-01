/**
 * Approval requests (maestro ADR-0063): `realm#approval` / `<apr-…>`. `gsi1` lists an approver's requests
 * (`realm#approval#approver#<prn>` / `<state>#<createdAt>#<id>`), so "the pending ones, newest first" is
 * one reverse key query; a move of state rewrites the index key in the same conditional write.
 *
 * The acts are one JSON string in the item (`actsJson`), as asked — nothing about an act's `params`
 * passes through a document mapper, so the hash a request names is the hash of what is kept.
 *
 * A request moves once. `transition` is the conditional write: it holds only while the item is still
 * `pending` — and, for an answer, still before its expiry; for an expiry, already past it — so two answers
 * at the same moment, or an answer racing the expiry, commit one of them and fail the other.
 */
import type { ApprovalAct, ApprovalDocument, ApprovalState } from '../models/index.js';
import { fromItem, toAttributes } from './codec.js';
import { realm, realmPartition, type Key } from './keys.js';
import { batchGet, getItem, queryRaw, type Db } from './ops.js';
import type { Transaction } from './transaction.js';

const KIND = 'approval';
export const approvalKey = (id: string): Key => realm(KIND, id);
const byApprover = (principalId: string): string => `${realmPartition(KIND)}#approver#${principalId}`;
const listKey = (state: ApprovalState, doc: Pick<ApprovalDocument, '_id' | 'createdAt'>): string =>
  `${state}#${doc.createdAt.toISOString()}#${doc._id}`;

const NOT_EXISTS = { condition: 'attribute_not_exists(#pk)', names: { '#pk': 'pk' } };

/** What moves a request out of `pending`. */
export type Transition =
  | { to: 'approved' | 'refused'; by: string; at: Date }
  | { to: 'expired'; at: Date };

function item(doc: ApprovalDocument): Record<string, unknown> {
  const { acts, ...rest } = doc;
  return {
    ...approvalKey(doc._id),
    kind: KIND,
    gsi1pk: byApprover(doc.approver.principalId),
    gsi1sk: listKey(doc.state, doc),
    ...(toAttributes(rest) as object),
    actsJson: JSON.stringify(acts)
  };
}

function decode(raw: Record<string, unknown>): ApprovalDocument {
  const { actsJson, ...rest } = raw;
  const doc = fromItem<Omit<ApprovalDocument, 'acts'>>(rest) as Omit<ApprovalDocument, 'acts'>;
  return { ...doc, acts: JSON.parse(String(actsJson)) as ApprovalAct[] };
}

export function approvals(db: Db) {
  return {
    /** One request, read consistently. */
    get: (id: string) => getItem<ApprovalDocument>(db, approvalKey(id), decode),

    /** Insert inside the act's transaction; the id must be free (`ConditionFailed('approval')`). */
    put(tx: Transaction, doc: ApprovalDocument): void {
      tx.put(item(doc), { ...NOT_EXISTS, label: 'approval' });
    },

    /**
     * Move a pending request, inside the act's transaction. Fails with `ConditionFailed('approval_state')`
     * when it is no longer pending — or, for an answer, no longer before its expiry — which is the
     * caller's answer (409), never a retry. The write goes first in the transaction, so a failed state is
     * what the cancellation names even when the record's counters moved as well.
     */
    transition(tx: Transaction, doc: Pick<ApprovalDocument, '_id' | 'createdAt'>, change: Transition): void {
      const live = change.to !== 'expired';
      tx.update(approvalKey(doc._id), {
        set: {
          state: change.to,
          gsi1sk: listKey(change.to, doc),
          ...(change.to === 'expired' ? { expiredAt: change.at } : { answeredBy: change.by, answeredAt: change.at })
        }
      }, {
        condition: `#state = :pending AND #expiresAt ${live ? '>' : '<='} :at`,
        names: { '#state': 'state', '#expiresAt': 'expiresAt' },
        values: { ':pending': 'pending', ':at': change.at.toISOString() },
        label: 'approval_state'
      });
    },

    /**
     * An approver's requests in a state, newest first, at most `limit`. The index is eventually
     * consistent, so each is read again from the table and the caller reads the state it holds there.
     */
    async listByApprover(principalId: string, state: ApprovalState, limit: number): Promise<ApprovalDocument[]> {
      const rows = await queryRaw(db, {
        index: 'gsi1',
        keyCondition: '#pk = :pk AND begins_with(#sk, :state)',
        values: { ':pk': byApprover(principalId), ':state': `${state}#` },
        forward: false,
        limit
      });
      const ids = rows.map((row) => decode(row)._id);
      const fresh = new Map((await batchGet<ApprovalDocument>(db, ids.map(approvalKey), decode)).map((doc) => [doc._id, doc]));
      return ids.flatMap((id) => (fresh.has(id) ? [fresh.get(id) as ApprovalDocument] : []));
    }
  };
}
