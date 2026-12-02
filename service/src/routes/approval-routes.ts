/**
 * Approval requests (maestro ADR-0063): `/v1/approvals`. A machine credential asks a named person to
 * authorise acts; the person lists, reads, approves or refuses with their own token. Mounted before the
 * legacy `/v1` router, as `/v1/me` is. The token is one this service issued, verified against its own keys
 * (`verifyOwnToken`); a token of any audience it issued is accepted — specs-service passes the agent's own
 * token on when it asks — and what the token names decides what the caller may do:
 *
 *   POST /                machine only — makes a request            201 · 400 · 401 · 403
 *   GET  /?state=pending  person only — the requests naming them    200 · 400 · 401 · 403
 *   GET  /:id             the requester or the approver             200 · 401 · 403 · 404 (anyone else)
 *   POST /:id/approve     the approver only, from the console       200 · 401 · 403 · 404 · 409
 *   POST /:id/refuse      the approver only, from the console       200 · 401 · 403 · 404 · 409
 *
 * "From the console" is the approver's own token, issued to a client named in `APPROVAL_ANSWER_CLIENTS`
 * (the token's `azp`): a token of another client, one that names no client, a machine token, or no client
 * configured at all is 403 and nothing is written. Reading and listing take a person's token of any client.
 *
 * The rules are `services/approvals.ts`; this file only reads the token, calls them and maps a refusal to
 * its status. Every answer is `Cache-Control: no-store`.
 */
import express, { type Request, type Response } from 'express';
import type { JWTPayload } from 'jose';
import type { Store } from '../db/index.js';
import { bearerToken } from '../core/own-token.js';
import { ActRefused, type RecordConfig } from '../record/index.js';
import { ApprovalError, createApprovalService, type ApprovalService, type Caller } from '../services/approvals.js';
import logger from '../utils/logger.js';

export interface ApprovalRouterDependencies {
  store: Store;
  verifyToken: (token: string) => Promise<JWTPayload>;
  /** maestro's record (ADR-0022): every move of a request is an event. */
  record: RecordConfig;
  /** The clients whose person's tokens answer a request; `APPROVAL_ANSWER_CLIENTS` when absent. */
  answerClients?: readonly string[];
  now?: () => Date;
  /** Built from `store` and `record` when absent. */
  service?: ApprovalService;
}

/** An id this service mints: `apr-` and the lower-case base32 after it. Anything else is no request. */
const APPROVAL_ID = /^apr-[0-9a-z]{1,64}$/;

export function createApprovalRouter(deps: ApprovalRouterDependencies) {
  const router = express.Router();
  const service = deps.service ?? createApprovalService({ store: deps.store, record: deps.record, answerClients: deps.answerClients, now: deps.now, logger });

  /** The caller the bearer token names; 401 for no token or one this service cannot verify, 403 for one that names nobody who may use this surface. */
  async function caller(req: Request): Promise<Caller> {
    const token = bearerToken(req.headers.authorization);
    if (!token) throw new ApprovalError('Bearer token required', 401, 'unauthorized');
    let claims: JWTPayload;
    try {
      claims = await deps.verifyToken(token);
    } catch (err) {
      logger.warn({ err }, 'approvals: token verification failed');
      throw new ApprovalError('Invalid or expired token', 401, 'unauthorized');
    }
    return service.resolveCaller(claims as Record<string, unknown>);
  }

  /** Run a handler, answering its result as JSON or its refusal as `{ error, error_description }`. */
  const handle = (run: (req: Request, who: Caller) => Promise<{ status: number; body: unknown }>) =>
    async (req: Request, res: Response) => {
      res.set('Cache-Control', 'no-store');
      try {
        const out = await run(req, await caller(req));
        return res.status(out.status).json(out.body);
      } catch (err) {
        if (err instanceof ApprovalError) return res.status(err.status).json({ error: err.code, error_description: err.message });
        // A machine acting with no human configured as answerable for it: the same refusal as elsewhere.
        if (err instanceof ActRefused) return res.status(err.status).json({ error: err.code, error_description: err.message });
        logger.error({ err, path: req.path }, 'approvals: request failed');
        return res.status(500).json({ error: 'server_error', error_description: 'Internal Server Error' });
      }
    };

  /** A request by id, or the refusal that says there is none. */
  const idOf = (req: Request): string => {
    const id = req.params.id ?? '';
    if (!APPROVAL_ID.test(id)) throw new ApprovalError('No such approval request', 404, 'not_found');
    return id;
  };

  router.post('/', handle(async (req, who) => {
    const created = await service.request(who, req.is('application/json') ? req.body : undefined);
    return { status: 201, body: { id: created.id, state: created.state, created_at: created.created_at, expires_at: created.expires_at } };
  }));

  router.get('/', handle(async (req, who) => {
    const state = req.query.state ?? 'pending';
    if (state !== 'pending') throw new ApprovalError('state is pending: the list is the requests still waiting for the approver', 400, 'invalid_request');
    return { status: 200, body: { approvals: await service.listPending(who) } };
  }));

  router.get('/:id', handle(async (req, who) => ({ status: 200, body: await service.get(who, idOf(req)) })));

  router.post('/:id/approve', handle(async (req, who) => ({ status: 200, body: await service.approve(who, idOf(req)) })));

  router.post('/:id/refuse', handle(async (req, who) => ({ status: 200, body: await service.refuse(who, idOf(req)) })));

  return router;
}
