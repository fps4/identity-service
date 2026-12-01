/**
 * An approval request (maestro ADR-0063 §1): a machine credential — an agent's or a workload's — asks a
 * named person to authorise one or more ACTS, and the person says yes or no while signed in as themselves.
 * `apr-…` is its id. The request moves once, from `pending` to exactly one of `approved`, `refused` or
 * `expired`, by a conditional write; every move is an entry in the audit log and an event through the
 * outbox, written in the same transaction as the move.
 *
 * An act names the service that will run it (`audience`), the action (`decide`, `confirm_facets`, …), its
 * `subject` and `params` — which this service keeps whole and never reads — and the `description`, the
 * sentence the person reads. `paramsSha256` is the SHA-256 of `params` as canonical JSON (RFC 8785), so a
 * grant can name an act briefly and the service that runs it can check it byte for byte.
 *
 * Stored as `realm#approval` / `<id>`; an approver's requests are listed through `gsi1` (ADR-0023). The
 * acts are one JSON string in the item (`actsJson`): what was asked is kept as it was asked, whatever
 * nesting or number its params hold.
 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type ApprovalState = 'pending' | 'approved' | 'refused' | 'expired';

export interface ApprovalAct {
  audience: string;
  action: string;
  /** Tokens naming what the act is about — an artifact, an ordinal and a digest; a field and a revision. Opaque here. */
  subject: { [key: string]: JsonValue };
  /** The act's parameters — an outcome, a reason, a field's body. Opaque here. */
  params: JsonValue;
  /** The sentence a person reads. */
  description: string;
  /** Lower-case hex SHA-256 of `params` as canonical JSON. */
  paramsSha256: string;
}

export interface ApprovalDocument {
  _id: string;                       // apr-…
  requester: {
    principalId: string;             // the machine's maestro principal id (prn-a-… | prn-w-…)
    clientId: string;                // the credential it asked with
    clientName: string;              // the credential's name when it asked
  };
  approver: {
    principalId: string;             // the person's maestro principal id (prn-h-…)
    userId: string;                  // their user in this realm
  };
  acts: ApprovalAct[];
  state: ApprovalState;
  createdAt: Date;
  expiresAt: Date;
  /** Who answered (a principal id) and when — set with `approved` and `refused`. */
  answeredBy?: string;
  answeredAt?: Date;
  /** When the expiry was recorded — set with `expired`, once. */
  expiredAt?: Date;
}
