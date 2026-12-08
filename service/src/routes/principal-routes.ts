/**
 * `GET /principals/{prn}/email` (maestro US-0283): a service granted the scope `principals:read_email` reads
 * one human principal's email, and nothing else about them. Not the management plane: `admin` and
 * `admin:users` do not stand in for the scope, and a person's token never reads it.
 *
 *   200  { email }                                   the principal is a human bound to a user with an email
 *   401  unauthorized                                no bearer token, or one this service cannot verify
 *   403  forbidden                                   a person's token, or a machine token without the scope
 *   404  not_human | retired | suspended | no_email  and no other data (an id never minted is `no_email`)
 *   429  slow_down                                   per IP and deployment-wide before the token check, per client after
 *   500  server_error                                the audit entry could not be written: no email is answered
 *
 * Every answered read (200 and 404) is one audit entry, written before the answer: the asking client and its
 * principal, the principal asked about, the status — never the email. Every answer is `Cache-Control: no-store`.
 * The refusals name no principal.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import type { JWTPayload } from 'jose';
import type { Store } from '../db/index.js';
import { bearerToken } from '../core/own-token.js';
import { CONFIG } from '../config.js';
import { PRINCIPAL_EMAIL_SCOPE, PRINCIPAL_ID, readPrincipalEmail } from '../services/principal-email.js';
import { createRateLimiter } from '../utils/rate-limit.js';
import logger from '../utils/logger.js';

export interface PrincipalRouterDependencies {
  store: Store;
  verifyToken: (token: string) => Promise<JWTPayload>;
  now?: () => Date;
  /** Defaults to `CONFIG.principals.rateLimit`. */
  rateLimit?: { perIpPerMinute: number; globalPerMinute: number; perClientPerMinute: number };
}

const REASON_TEXT = {
  not_human: 'The principal is not a person',
  retired: 'The principal is retired',
  suspended: 'The principal is suspended',
  no_email: 'No email is held for the principal'
} as const;

function scopesOf(claim: unknown): string[] {
  if (typeof claim === 'string') return claim.split(' ').filter(Boolean);
  if (Array.isArray(claim)) return claim.filter((s): s is string => typeof s === 'string');
  return [];
}

export function createPrincipalRouter(deps: PrincipalRouterDependencies) {
  const router = express.Router();
  const now = deps.now ?? (() => new Date());
  const limits = deps.rateLimit ?? CONFIG.principals.rateLimit;

  // Before the token check, as the management plane's is: the signature check is the cost worth bounding.
  router.use(createRateLimiter({ limit: limits.perIpPerMinute, globalLimit: limits.globalPerMinute }));

  const refuse = (res: Response, status: 401 | 403, error: 'unauthorized' | 'forbidden', description: string) =>
    res.status(status).json({ error, error_description: description });

  /** The asking client, from a token this service issued to a client holding the scope — now, not only when the token was minted. */
  async function authenticate(req: Request, res: Response, next: NextFunction): Promise<void> {
    res.set('Cache-Control', 'no-store');
    try {
      const token = bearerToken(req.headers.authorization);
      if (!token) return void refuse(res, 401, 'unauthorized', 'Bearer token required');
      let claims: JWTPayload;
      try {
        claims = await deps.verifyToken(token);
      } catch (err) {
        logger.warn({ err }, 'principals: token verification failed');
        return void refuse(res, 401, 'unauthorized', 'Invalid or expired token');
      }
      // A machine token names its client (`cid`); a person's token never does.
      const cid = typeof claims.cid === 'string' ? claims.cid : undefined;
      const denied = () => refuse(res, 403, 'forbidden', `Requires a client-credentials token with scope '${PRINCIPAL_EMAIL_SCOPE}'`);
      if (!cid || !scopesOf(claims.scope).includes(PRINCIPAL_EMAIL_SCOPE)) return void denied();
      const client = await deps.store.clients.get(cid);
      if (!client || !(client.scopes ?? []).includes(PRINCIPAL_EMAIL_SCOPE)) return void denied();
      res.locals.askingClient = cid;
      res.locals.askingPrincipal = typeof claims.prn === 'string' ? claims.prn : undefined;
      next();
    } catch (err) {
      logger.error({ err }, 'principals: authentication failed');
      res.status(500).json({ error: 'server_error', error_description: 'Internal Server Error' });
    }
  }

  const perClient = createRateLimiter({
    limit: limits.perClientPerMinute,
    globalLimit: Number.MAX_SAFE_INTEGER,
    key: (_req, res) => String(res.locals.askingClient)
  });

  router.get('/:prn/email', authenticate, perClient, async (req: Request, res: Response) => {
    const prn = req.params.prn ?? '';
    const valid = PRINCIPAL_ID.test(prn);
    try {
      const read = valid ? await readPrincipalEmail(deps.store, prn) : { reason: 'no_email' as const };
      const status = 'email' in read ? 200 : 404;
      // Recorded before it is answered: no entry, no email. By principal ids, never the email.
      await deps.store.audit.create({
        at: now(),
        principalClientId: res.locals.askingClient,
        action: 'principal.readEmail',
        method: req.method,
        path: `${req.baseUrl}/:prn/email`,
        targetType: 'principal',
        targetId: valid ? prn : undefined,
        status,
        meta: { askedBy: res.locals.askingPrincipal, ...('reason' in read ? { reason: read.reason } : {}) }
      });
      if ('email' in read) return res.status(200).json({ email: read.email });
      return res.status(404).json({ error: read.reason, error_description: REASON_TEXT[read.reason] });
    } catch (err) {
      logger.error({ err }, 'principals: read failed');
      return res.status(500).json({ error: 'server_error', error_description: 'Internal Server Error' });
    }
  });

  return router;
}
