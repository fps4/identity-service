/**
 * The one read of a person's email a service may make (maestro US-0283, ADR-0073 §1): given a human
 * principal's id, the email of the user it is bound to, and nothing else about them. work-service asks it
 * to find the person in Slack. The route is `routes/principal-routes.ts`; this is the rule.
 *
 * Why a reason is answered instead of an email: a principal that is not a person, one that was retired and one
 * whose user has no email each have a code the caller can act on; a suspended one has its own here, which the
 * route records in the audit entry but answers as `no_email`. An id this
 * realm never minted is answered as `no_email` — the narrowest reading of "unknown", which does not tell a
 * granted caller which ids exist. Nothing here writes: a read is not an act on the registry (ADR-0022), and
 * the audit entry is the route's.
 */
import type { Store } from '../db/index.js';

/** The scope that grants the read. Exactly this string: neither `admin` nor `admin:users` stands in for it. */
export const PRINCIPAL_EMAIL_SCOPE = 'principals:read_email';

export type EmailRefusal = 'not_human' | 'retired' | 'suspended' | 'no_email';

export type EmailRead = { email: string } | { reason: EmailRefusal };

/** The shape of an id this service mints (the spine's grammar); anything else is no principal of ours. */
export const PRINCIPAL_ID = /^prn-[haw]-[0-9a-z][0-9a-z._-]{0,62}$/;

export async function readPrincipalEmail(store: Store, principalId: string): Promise<EmailRead> {
  const principal = await store.principals.get(principalId);
  if (!principal) return { reason: 'no_email' };
  if (principal.kind !== 'human' || principal.subjectType !== 'user') return { reason: 'not_human' };
  if (principal.status === 'retired') return { reason: 'retired' };
  if (principal.status === 'suspended') return { reason: 'suspended' };
  const user = await store.users.get(principal.subjectId);
  if (!user || user.status === 'disabled' || !user.email) return { reason: 'no_email' };
  return { email: user.email };
}
