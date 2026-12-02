import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash, generateKeyPairSync, createPublicKey, createPrivateKey } from 'crypto';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import express from 'express';
import { SignJWT } from 'jose';

// Tokens are verified against the service's own JWKS: mock the key store with a known test key.
const { privateKey: testPrivateKeyPem, publicKey: testPublicKeyPem } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
const testJwk = createPublicKey(testPublicKeyPem).export({ format: 'jwk' }) as Record<string, string>;

vi.mock('../src/utils/key-store.js', () => ({
  listPublicKeys: vi.fn(async () => [{ kid: 'test-kid', kty: 'RSA', alg: 'RS256', use: 'sig', n: testJwk.n, e: testJwk.e }])
}));

import { CONFIG } from '../src/config.js';
import { verifyOwnToken } from '../src/core/own-token.js';
import { createApprovalRouter } from '../src/routes/approval-routes.js';
import { createApprovalService, paramsSha256, warnIfNoAnswerClients } from '../src/services/approvals.js';
import { ensureClientPrincipal, ensureUserPrincipal, type RecordConfig } from '../src/record/index.js';
import type { SpineEvent } from '@fps4/maestro-spine';
import { fixtures } from './helpers/fixtures.js';
import { testStore, type TestStore } from './helpers/store.js';

/**
 * Approval requests (maestro ADR-0063, US-0120): a machine credential asks a named person to authorise
 * acts; the person lists, reads, approves or refuses with their own token; an unanswered request expires;
 * every move is in the audit log and goes through the outbox, in the move's own transaction.
 */
describe('/v1/approvals', () => {
  const workspaceId = 'ws-identity-test';
  const T0 = new Date('2030-01-01T10:00:00.000Z');
  const minutes = (n: number) => new Date(T0.getTime() + n * 60_000);

  let db: TestStore;
  let server: Server;
  let base: string;
  let clock: Date;
  let record: RecordConfig;
  let ada: string;   // the approver's principal id
  let bo: string;    // another person's
  let agent: string; // the requesting agent's

  const sign = (claims: Record<string, unknown>, issuer = CONFIG.auth.jwtIssuer) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'test-kid', typ: 'JWT' })
      .setIssuer(issuer)
      .setAudience('demo-specs')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(createPrivateKey(testPrivateKeyPem));

  const asAgent = (cid = 'agent-1') => sign({ cid, sub: cid });
  /** A person's access token, issued to a client (`azp`): the console's unless said otherwise. */
  const CONSOLE = 'console-web';
  const asPerson = (sub: string, azp: string | undefined = CONSOLE) => sign({ sub, ...(azp ? { azp } : {}) });

  const call = (method: 'GET' | 'POST', path: string, token?: string, body?: unknown, contentType = 'application/json') =>
    fetch(`${base}/v1/approvals${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': contentType } : {})
      },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {})
    });

  const act = (over: Record<string, unknown> = {}) => ({
    audience: 'demo-specs',
    action: 'decide',
    subject: { artifact: 'art-demo1', ordinal: 2, digest: 'sha256:abc123' },
    params: { outcome: 'accept', reason: 'meets the criteria' },
    description: 'Accept version 2 of the demo decision at its Adoption gate',
    ...over
  });
  const ask = (over: Record<string, unknown> = {}) => ({ approver: ada, acts: [act()], ...over });

  /** Make a request as the agent; returns its id. */
  async function make(over: Record<string, unknown> = {}, token?: string): Promise<string> {
    const res = await call('POST', '/', token ?? (await asAgent()), ask(over));
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  const events = async () => (await db.store.outbox.list()) as unknown as SpineEvent[];
  const audits = async () => (await db.store.audit.latest(200)).reverse();
  // The audit log's `at` is not a revived date field (it does not end in `At`), so it reads back as the ISO string it was written as.
  const isoOf = (entry: { at: unknown }) => new Date(entry.at as string | Date).toISOString();
  const stateOf = async (id: string) => (await db.store.approvals.get(id))!.state;

  beforeEach(async () => {
    clock = new Date(T0);
    db = await testStore(workspaceId);
    const { store } = db;
    await fixtures.application(store, { _id: 'specs', name: 'specs', audience: 'demo-specs', resources: ['https://specs.example.test/mcp'] });
    await fixtures.application(store, { _id: 'agents', name: 'agents' });
    await fixtures.client(store, { _id: 'agent-1', applicationId: 'agents', name: 'Demo agent', isConfidential: true, grantTypes: ['client_credentials'], claims: { principal_kind: 'agent' } });
    await fixtures.client(store, { _id: 'agent-2', applicationId: 'agents', name: 'Other agent', isConfidential: true, grantTypes: ['client_credentials'], claims: { principal_kind: 'agent' } });
    await fixtures.client(store, { _id: 'worker-1', applicationId: 'agents', name: 'Demo worker', isConfidential: true, grantTypes: ['client_credentials'] });
    await fixtures.client(store, { _id: 'web-1', applicationId: 'specs', name: 'Demo web', grantTypes: ['password'] });
    const owner = await fixtures.user(store, { _id: 'user-owner', email: 'owner@x.test' });
    await fixtures.user(store, { _id: 'user-ada', email: 'ada@x.test' });
    await fixtures.user(store, { _id: 'user-bo', email: 'bo@x.test' });
    await fixtures.user(store, { _id: 'user-off', email: 'off@x.test', status: 'disabled' });
    record = { workspaceId, consequenceClass: 'c1', accountable: (await ensureUserPrincipal(store, owner)).id };
    ada = (await ensureUserPrincipal(store, (await store.users.get('user-ada'))!)).id;
    bo = (await ensureUserPrincipal(store, (await store.users.get('user-bo'))!)).id;
    agent = (await ensureClientPrincipal(store, (await store.clients.get('agent-1'))!))!.id;

    const app = express();
    app.use(express.json({ limit: '512kb' }));
    app.use('/v1/approvals', createApprovalRouter({ store, verifyToken: verifyOwnToken, record, answerClients: [CONSOLE], now: () => clock }));
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.drop();
  });

  // ---------------------------------------------------------------------------------------------
  it('AC-1: a machine token makes a request: pending, by that principal, 15 minutes unless it asks for another time, never over 24 hours', async () => {
    const res = await call('POST', '/', await asAgent(), ask());
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const made = (await res.json()) as { id: string; state: string; created_at: string; expires_at: string };
    expect(made.id).toMatch(/^apr-[0-9a-z]{20}$/);
    expect(made.state).toBe('pending');
    expect(made.created_at).toBe(T0.toISOString());
    expect(made.expires_at).toBe(minutes(15).toISOString());

    const stored = (await db.store.approvals.get(made.id))!;
    expect(stored.requester).toEqual({ principalId: agent, clientId: 'agent-1', clientName: 'Demo agent' });
    expect(stored.approver.principalId).toBe(ada);
    expect(stored.state).toBe('pending');

    // The time asked, in whole seconds; a workload asks as well as an agent.
    const hour = await call('POST', '/', await asAgent('worker-1'), ask({ expires_in: 3600 }));
    expect(hour.status).toBe(201);
    expect(((await hour.json()) as { expires_at: string }).expires_at).toBe(minutes(60).toISOString());
    const day = await call('POST', '/', await asAgent(), ask({ expires_in: 86_400 }));
    expect(day.status).toBe(201);

    for (const bad of [86_401, 0, -5, 1.5, '3600', null, [], {}]) {
      const refused = await call('POST', '/', await asAgent(), ask({ expires_in: bad }));
      expect(refused.status, JSON.stringify(bad)).toBe(400);
      expect(((await refused.json()) as { error_description: string }).error_description).toContain('expires_in');
    }
  });

  it('AC-2: an act without its audience, action, subject, parameters or sentence, no acts or more than 50, an unknown service or an approver who is not an active person is 400, naming what is wrong, and nothing is kept', async () => {
    const token = await asAgent();
    const refusedBodies: Array<[string, unknown, string]> = [
      ['no audience', ask({ acts: [act({ audience: undefined })] }), 'acts[0].audience is missing'],
      ['audience this realm does not know', ask({ acts: [act({ audience: 'nobody' })] }), "acts[0].audience 'nobody' is not a service this realm knows"],
      ['no action', ask({ acts: [act({ action: undefined })] }), 'acts[0].action is missing'],
      ['an action that is not a token', ask({ acts: [act({ action: 'Decide it' })] }), 'acts[0].action'],
      ['no subject', ask({ acts: [act({ subject: undefined })] }), 'acts[0].subject is missing'],
      ['an empty subject', ask({ acts: [act({ subject: {} })] }), 'acts[0].subject'],
      ['a subject that is not an object', ask({ acts: [act({ subject: 'art-demo1' })] }), 'acts[0].subject'],
      ['no params', ask({ acts: [act({ params: undefined })] }), 'acts[0].params is missing'],
      ['null params', ask({ acts: [act({ params: null })] }), 'acts[0].params is missing'],
      ['params nested too deep', ask({ acts: [act({ params: JSON.parse('['.repeat(40) + ']'.repeat(40)) })] }), 'acts[0].params nests deeper'],
      ['no sentence', ask({ acts: [act({ description: undefined })] }), 'acts[0].description is missing'],
      ['a blank sentence', ask({ acts: [act({ description: '   ' })] }), 'acts[0].description is missing'],
      ['a sentence with a newline', ask({ acts: [act({ description: 'Accept it\nand delete it' })] }), 'acts[0].description'],
      ['a sentence with a bidi override', ask({ acts: [act({ description: 'Accept ‮ti' })] }), 'acts[0].description'],
      ['a sentence too long', ask({ acts: [act({ description: 'x'.repeat(CONFIG.approvals.maxDescriptionLength + 1) })] }), 'acts[0].description'],
      ['the second act wrong', ask({ acts: [act(), act({ audience: undefined })] }), 'acts[1].audience is missing'],
      ['no acts', ask({ acts: [] }), 'acts is a list of at least one act'],
      ['acts not a list', ask({ acts: act() }), 'acts is a list'],
      ['51 acts', ask({ acts: Array.from({ length: 51 }, () => act()) }), 'at most 50'],
      ['no approver', { acts: [act()] }, 'approver'],
      ['an approver that is not a principal id', ask({ approver: 'ada@x.test' }), 'approver'],
      ['an approver the realm does not know', ask({ approver: 'prn-h-nobodyhere' }), 'approver is not an active person'],
      ['a machine as approver', ask({ approver: agent }), 'approver'],
      ['a disabled person as approver', ask({ approver: (await ensureUserPrincipal(db.store, (await db.store.users.get('user-off'))!)).id }), 'approver is not an active person'],
      ['a body that is not an object', [ask()], 'JSON object']
    ];
    for (const [what, body, said] of refusedBodies) {
      const res = await call('POST', '/', token, body);
      expect(res.status, what).toBe(400);
      expect(((await res.json()) as { error_description: string }).error_description, what).toContain(said);
    }
    // Not JSON at all.
    expect((await call('POST', '/', token, 'approver=x', 'application/x-www-form-urlencoded')).status).toBe(400);

    // 50 acts are fine, and an audience may be an application's resource as well as its audience.
    const fifty = await call('POST', '/', token, ask({ acts: Array.from({ length: 50 }, () => act({ audience: 'https://specs.example.test/mcp' })) }));
    expect(fifty.status).toBe(201);

    // Nothing was kept for any refusal: one request, one audit entry, one event — the fifty-act request's.
    expect(await audits()).toHaveLength(1);
    expect(await events()).toHaveLength(1);
    expect(await db.store.approvals.listByApprover(ada, 'pending', 100)).toHaveLength(1);
  });

  it('AC-2: a subject or params with a __proto__, constructor or prototype key, or an empty key, at any depth, is 400 naming the key — the audit log can never name a subject the request does not hold', async () => {
    const token = await asAgent();
    // Raw JSON text: an object literal cannot carry an own `__proto__` key, JSON.parse can.
    const raw = (subject: string, params: string) =>
      `{"approver":"${ada}","acts":[{"audience":"demo-specs","action":"decide","subject":${subject},"params":${params},"description":"Accept it"}]}`;
    const cases: Array<[string, string, string, string]> = [
      ['__proto__ in the subject', '{"__proto__":{"z":1},"k":1}', '{}', "'__proto__'"],
      ['__proto__ nested in the subject', '{"k":[{"a":{"__proto__":1}}]}', '{}', "'__proto__'"],
      ['__proto__ in params', '{"k":1}', '{"__proto__":{"z":1}}', "'__proto__'"],
      ['__proto__ nested in params', '{"k":1}', '{"a":[{"__proto__":null}]}', "'__proto__'"],
      ['constructor in the subject', '{"constructor":"x"}', '{}', "'constructor'"],
      ['prototype in params', '{"k":1}', '{"a":{"prototype":"x"}}', "'prototype'"],
      ['an empty key in the subject', '{"":"x","k":1}', '{}', 'empty key'],
      ['an empty key in params', '{"k":1}', '{"a":{"":1}}', 'empty key']
    ];
    for (const [what, subject, params, said] of cases) {
      const res = await call('POST', '/', token, raw(subject, params));
      expect(res.status, what).toBe(400);
      expect(((await res.json()) as { error_description: string }).error_description, what).toContain(said);
    }
    // Nothing was kept: no request, no audit entry, no event.
    expect(await db.store.approvals.listByApprover(ada, 'pending', 100)).toEqual([]);
    expect(await audits()).toEqual([]);
    expect(await events()).toEqual([]);
    // Ordinary keys that merely look alike are fine.
    expect((await call('POST', '/', token, raw('{"proto":1,"constructors":2,"_proto_":3}', '{}'))).status).toBe(201);
  });

  it('AC-2: a number the store cannot keep — beyond 2^53, or too small — is 400 naming it, not a 500', async () => {
    const token = await asAgent();
    const raw = (subject: string, params: string) =>
      `{"approver":"${ada}","acts":[{"audience":"demo-specs","action":"decide","subject":${subject},"params":${params},"description":"Accept it"}]}`;
    const cases: Array<[string, string, string]> = [
      ['1e200 in the subject', '{"n":1e200}', '{}'],
      ['an integer above 2^53 in the subject', '{"n":9007199254740993}', '{}'],
      ['a negative integer below -2^53 in the subject', '{"n":-9007199254740993}', '{}'],
      ['1e200 in params', '{"k":1}', '{"n":1e200}'],
      ['an integer above 2^53 in nested params', '{"k":1}', '{"a":[{"n":123456789012345678901234567890}]}'],
      ['1e-200 in params', '{"k":1}', '{"n":1e-200}'],
      ['a number that overflows to infinity', '{"k":1}', '{"n":1e999}']
    ];
    for (const [what, subject, params] of cases) {
      const res = await call('POST', '/', token, raw(subject, params));
      expect(res.status, what).toBe(400);
      expect(((await res.json()) as { error_description: string }).error_description, what).toMatch(/number/);
    }
    expect(await audits()).toEqual([]);
    // The edges that are kept: 2^53 - 1, zero, a negative fraction.
    expect((await call('POST', '/', token, raw('{"n":9007199254740991,"z":0,"f":-0.25}', '{"n":-9007199254740991,"t":1e-100}'))).status).toBe(201);
  });

  it('AC-2: a person\'s own token makes no request (403); no token or a bad one is 401; a credential that is no machine principal is 403', async () => {
    const body = ask();
    expect((await call('POST', '/', await asPerson('user-ada'), body)).status).toBe(403);
    expect((await call('POST', '/', await asPerson('user-bo'), body)).status).toBe(403);
    expect((await call('POST', '/', undefined, body)).status).toBe(401);
    expect((await call('POST', '/', await sign({ cid: 'agent-1', sub: 'agent-1' }, 'https://someone-else.test'), body)).status).toBe(401);
    expect((await call('POST', '/', 'not.a.token', body)).status).toBe(401);
    expect((await call('POST', '/', await asAgent('web-1'), body)).status).toBe(403);     // a user-login credential
    expect((await call('POST', '/', await asAgent('gone'), body)).status).toBe(403);      // deleted since the token was issued
    expect(await audits()).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it('AC-2: a refusal is the person\'s 403 even when the body is wrong; the person never learns anything from the body', async () => {
    expect((await call('POST', '/', await asPerson('user-ada'), { nonsense: true })).status).toBe(403);
    expect((await call('POST', '/', await asPerson('user-off'), ask())).status).toBe(403);
  });

  // ---------------------------------------------------------------------------------------------
  it('AC-3: the requester and the approver read the request whole; anyone else — a person, another machine, an unknown id — is 404', async () => {
    const id = await make({ acts: [act(), act({ action: 'save_field', subject: { field: 'fld-demo', revision: 7 }, params: { body: { b: 2, a: 1 } }, description: 'Save the demo field at revision 7' })] });
    const expectedWhole = {
      id,
      state: 'pending',
      created_at: T0.toISOString(),
      expires_at: minutes(15).toISOString(),
      requester: { principal: agent, client_id: 'agent-1', client_name: 'Demo agent' },
      approver: { principal: ada, user_id: 'user-ada' },
      acts: [
        {
          audience: 'demo-specs', action: 'decide',
          subject: { artifact: 'art-demo1', ordinal: 2, digest: 'sha256:abc123' },
          params: { outcome: 'accept', reason: 'meets the criteria' },
          params_sha256: createHash('sha256').update('{"outcome":"accept","reason":"meets the criteria"}').digest('hex'),
          description: 'Accept version 2 of the demo decision at its Adoption gate'
        },
        {
          audience: 'demo-specs', action: 'save_field',
          subject: { field: 'fld-demo', revision: 7 },
          params: { body: { b: 2, a: 1 } },
          params_sha256: createHash('sha256').update('{"body":{"a":1,"b":2}}').digest('hex'),
          description: 'Save the demo field at revision 7'
        }
      ],
      answered: null
    };
    for (const token of [await asAgent(), await asPerson('user-ada')]) {
      const res = await call('GET', `/${id}`, token);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual(expectedWhole);
    }
    for (const token of [await asPerson('user-bo'), await asPerson('user-owner'), await asAgent('agent-2'), await asAgent('worker-1')]) {
      expect((await call('GET', `/${id}`, token)).status).toBe(404);
    }
    expect((await call('GET', '/apr-doesnotexist', await asAgent())).status).toBe(404);
    expect((await call('GET', '/not-an-id', await asPerson('user-ada'))).status).toBe(404);
    expect((await call('GET', `/${id}`)).status).toBe(401);
  });

  it('AC-3: once answered, the request says who answered and when', async () => {
    const id = await make();
    clock = minutes(3);
    expect((await call('POST', `/${id}/approve`, await asPerson('user-ada'))).status).toBe(200);
    const read = (await (await call('GET', `/${id}`, await asAgent())).json()) as { state: string; answered: unknown };
    expect(read.state).toBe('approved');
    expect(read.answered).toEqual({ by: ada, at: minutes(3).toISOString() });
  });

  it('params_sha256 is the SHA-256 of params as canonical JSON: keys sorted, no whitespace, whatever order they were sent in', async () => {
    const a = await make({ acts: [act({ params: { b: 1, a: [true, null, 'é', { y: 2, x: 1 }], c: 1.5 } })] });
    const b = await make({ acts: [act({ params: { c: 1.5, a: [true, null, 'é', { x: 1, y: 2 }], b: 1 } })] });
    const hashOf = async (id: string) => ((await (await call('GET', `/${id}`, await asAgent())).json()) as { acts: Array<{ params_sha256: string }> }).acts[0].params_sha256;
    const literal = '{"a":[true,null,"é",{"x":1,"y":2}],"b":1,"c":1.5}';
    expect(await hashOf(a)).toBe(createHash('sha256').update(literal, 'utf8').digest('hex'));
    expect(await hashOf(b)).toBe(await hashOf(a));
    expect(paramsSha256({ b: 1, a: [true, null, 'é', { y: 2, x: 1 }], c: 1.5 })).toBe(await hashOf(a));
    // The empty object and a scalar are parameters too.
    expect(paramsSha256({})).toBe(createHash('sha256').update('{}').digest('hex'));
  });

  // ---------------------------------------------------------------------------------------------
  it('AC-4: a person lists the pending requests that name them, newest first, and no one else\'s', async () => {
    const first = await make();
    clock = minutes(1);
    const toBo = await make({ approver: bo });
    clock = minutes(2);
    const second = await make();
    clock = minutes(3);
    const third = await make();
    expect((await call('POST', `/${first}/refuse`, await asPerson('user-ada'))).status).toBe(200);

    const listed = async (sub: string) => {
      const res = await call('GET', '/?state=pending', await asPerson(sub));
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      return ((await res.json()) as { approvals: Array<{ id: string; acts: unknown[] }> }).approvals;
    };
    const adas = await listed('user-ada');
    expect(adas.map((r) => r.id)).toEqual([third, second]);        // newest first; the refused one is not pending
    expect(adas[0].acts).toHaveLength(1);                          // whole requests, sentences included
    expect((await listed('user-bo')).map((r) => r.id)).toEqual([toBo]);
    expect(await listed('user-owner')).toEqual([]);
    // No state means pending; another state is not asked for here.
    expect(((await (await call('GET', '/', await asPerson('user-ada'))).json()) as { approvals: unknown[] }).approvals).toHaveLength(2);
    expect((await call('GET', '/?state=approved', await asPerson('user-ada'))).status).toBe(400);
    // A machine token has no list; no token is 401.
    expect((await call('GET', '/?state=pending', await asAgent())).status).toBe(403);
    expect((await call('GET', '/?state=pending')).status).toBe(401);
  });

  // ---------------------------------------------------------------------------------------------
  it('AC-5: the approver approves or refuses with their own token, with who and when, exactly once', async () => {
    const yes = await make();
    clock = minutes(2);
    const approved = await call('POST', `/${yes}/approve`, await asPerson('user-ada'));
    expect(approved.status).toBe(200);
    expect(approved.headers.get('cache-control')).toBe('no-store');
    const body = (await approved.json()) as { id: string; state: string; answered: unknown; acts: unknown[] };
    expect(body).toMatchObject({ id: yes, state: 'approved', answered: { by: ada, at: minutes(2).toISOString() } });
    expect(body.acts).toHaveLength(1);

    const no = await make();
    clock = minutes(3);
    const refused = await call('POST', `/${no}/refuse`, await asPerson('user-ada'));
    expect(refused.status).toBe(200);
    expect(await refused.json()).toMatchObject({ id: no, state: 'refused', answered: { by: ada, at: minutes(3).toISOString() } });
  });

  it('AC-5: a second answer, of either kind, is 409 and nothing changes', async () => {
    const id = await make();
    expect((await call('POST', `/${id}/approve`, await asPerson('user-ada'))).status).toBe(200);
    const eventsBefore = (await events()).length;
    const auditsBefore = (await audits()).length;
    for (const verb of ['approve', 'refuse']) {
      const res = await call('POST', `/${id}/${verb}`, await asPerson('user-ada'));
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe('conflict');
    }
    expect(await stateOf(id)).toBe('approved');
    expect((await events()).length).toBe(eventsBefore);
    expect((await audits()).length).toBe(auditsBefore);

    const no = await make();
    expect((await call('POST', `/${no}/refuse`, await asPerson('user-ada'))).status).toBe(200);
    expect((await call('POST', `/${no}/approve`, await asPerson('user-ada'))).status).toBe(409);
    expect(await stateOf(no)).toBe('refused');
  });

  it('AC-5: an answer after expiry is 409, and the request is expired', async () => {
    const id = await make({ expires_in: 60 });
    clock = new Date(T0.getTime() + 60_000);               // the instant of expiry is already too late
    const res = await call('POST', `/${id}/approve`, await asPerson('user-ada'));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error_description: string }).error_description).toContain('expired');
    expect(await stateOf(id)).toBe('expired');
    expect((await call('POST', `/${id}/refuse`, await asPerson('user-ada'))).status).toBe(409);
    // One second before, it still answers.
    const live = await make({ expires_in: 60 });
    clock = new Date(clock.getTime() + 59_000);
    expect((await call('POST', `/${live}/approve`, await asPerson('user-ada'))).status).toBe(200);
  });

  it('AC-5: an answer from anyone but the approver is 403 — another person, the requester, any machine — and nothing changes', async () => {
    const id = await make();
    for (const verb of ['approve', 'refuse']) {
      for (const token of [await asPerson('user-bo'), await asPerson('user-owner'), await asAgent(), await asAgent('agent-2'), await asAgent('worker-1')]) {
        expect((await call('POST', `/${id}/${verb}`, token)).status, verb).toBe(403);
      }
    }
    expect((await call('POST', `/${id}/approve`)).status).toBe(401);
    expect((await call('POST', `/${id}/approve`, await asPerson('user-off'))).status).toBe(403);
    expect((await call('POST', '/apr-doesnotexist/approve', await asPerson('user-ada'))).status).toBe(404);
    expect(await stateOf(id)).toBe('pending');
    expect(await events()).toHaveLength(1);          // the request's, and nothing else
    expect(await audits()).toHaveLength(1);
    // And the approver still can.
    expect((await call('POST', `/${id}/approve`, await asPerson('user-ada'))).status).toBe(200);
  });

  it('AC-5: two answers at the same moment commit one; the other is 409', async () => {
    for (const verbs of [['approve', 'approve'], ['approve', 'refuse'], ['refuse', 'approve']]) {
      const id = await make();
      const token = await asPerson('user-ada');
      const results = await Promise.all(verbs.map((verb) => call('POST', `/${id}/${verb}`, token)));
      const statuses = results.map((r) => r.status).sort();
      expect(statuses, verbs.join('+')).toEqual([200, 409]);
      const won = verbs[results.findIndex((r) => r.status === 200)];
      expect(await stateOf(id)).toBe(won === 'approve' ? 'approved' : 'refused');
      const answered = (await events()).filter((e) => e.type === 'ApprovalAnswered' && e.subject_id === id);
      expect(answered, verbs.join('+')).toHaveLength(1);
      expect((await audits()).filter((a) => a.targetId === id && /^approval\.(approve|refuse)$/.test(a.action))).toHaveLength(1);
    }
  });

  it('AC-5, AC-6: an answer racing the expiry commits one of them — answered before the expiry, or expired — never both', async () => {
    // Two clocks, as two instances of the service would have: one still before the expiry, one past it.
    const early = createApprovalService({ store: db.store, record, answerClients: [CONSOLE], now: () => minutes(14) });
    const late = createApprovalService({ store: db.store, record, answerClients: [CONSOLE], now: () => minutes(16) });
    const person = await early.resolveCaller({ sub: 'user-ada', azp: CONSOLE });
    const requester = await early.resolveCaller({ cid: 'agent-1', sub: 'agent-1' });
    for (let i = 0; i < 4; i += 1) {
      const id = await make();
      const [answer, expiry] = await Promise.allSettled([early.approve(person, id), late.get(requester, id)]);
      const final = await stateOf(id);
      expect(['approved', 'expired']).toContain(final);
      const terminal = (await events()).filter((e) => e.subject_id === id && e.type !== 'ApprovalRequested');
      expect(terminal.map((e) => e.type), `round ${i}`).toEqual([final === 'approved' ? 'ApprovalAnswered' : 'ApprovalExpired']);
      expect(answer.status === 'fulfilled', `round ${i}`).toBe(final === 'approved');
      expect(expiry.status).toBe('fulfilled');
      expect(((expiry as PromiseFulfilledResult<{ state: string }>).value).state).toBe(final);
    }
  });

  // ---------------------------------------------------------------------------------------------
  it('AC-6: a pending request past its expiry is expired when it is next read, listed or answered, and that is recorded once', async () => {
    const readId = await make({ expires_in: 60 });
    const listId = await make({ expires_in: 60 });
    const answerId = await make({ expires_in: 60 });
    const keptId = await make({ expires_in: 3600 });
    expect(await stateOf(readId)).toBe('pending');           // nothing sweeps: it is still pending in the table

    clock = minutes(5);
    // Read, by the requester or the approver.
    expect(((await (await call('GET', `/${readId}`, await asAgent())).json()) as { state: string }).state).toBe('expired');
    // Listed: it is left out, and expired from then on.
    const listed = ((await (await call('GET', '/?state=pending', await asPerson('user-ada'))).json()) as { approvals: Array<{ id: string }> }).approvals;
    expect(listed.map((r) => r.id)).toEqual([keptId]);
    expect(await stateOf(listId)).toBe('expired');
    expect(await stateOf(answerId)).toBe('expired');         // the list settled every lapsed one it saw
    expect(await stateOf(keptId)).toBe('pending');

    // Answered, on a fresh one that nothing has looked at.
    clock = minutes(10);
    const lateId = await make({ expires_in: 60 });
    clock = minutes(12);
    expect((await call('POST', `/${lateId}/approve`, await asPerson('user-ada'))).status).toBe(409);
    expect(await stateOf(lateId)).toBe('expired');

    // Expired from then on, and read again, listed again or answered again records nothing more.
    for (const id of [readId, listId, answerId, lateId]) {
      for (let i = 0; i < 2; i += 1) {
        expect(((await (await call('GET', `/${id}`, await asPerson('user-ada'))).json()) as { state: string }).state).toBe('expired');
      }
      await call('GET', '/?state=pending', await asPerson('user-ada'));
      expect((await call('POST', `/${id}/approve`, await asPerson('user-ada'))).status).toBe(409);
      expect((await events()).filter((e) => e.type === 'ApprovalExpired' && e.subject_id === id), id).toHaveLength(1);
      expect((await audits()).filter((a) => a.action === 'approval.expire' && a.targetId === id), id).toHaveLength(1);
    }
    expect((await events()).filter((e) => e.type === 'ApprovalExpired')).toHaveLength(4);
  });

  it('AC-6: readers who meet the same lapsed request at the same moment record its expiry once', async () => {
    const id = await make({ expires_in: 60 });
    clock = minutes(5);
    const results = await Promise.all([
      call('GET', `/${id}`, await asAgent()),
      call('GET', `/${id}`, await asPerson('user-ada')),
      call('GET', '/?state=pending', await asPerson('user-ada'))
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await stateOf(id)).toBe('expired');
    expect((await events()).filter((e) => e.type === 'ApprovalExpired')).toHaveLength(1);
    expect((await audits()).filter((a) => a.action === 'approval.expire')).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------------------------
  it('AC-7: a request, an approval, a refusal and an expiry each have an audit entry naming the principal, the request and its acts', async () => {
    const approvedId = await make({ acts: [act(), act({ action: 'confirm_facets', subject: { artifact: 'art-demo2', ordinal: 1 }, params: {}, description: 'Confirm the facets of the demo story' })] });
    const refusedId = await make();
    const expiredId = await make({ expires_in: 60 });
    clock = minutes(2);
    expect((await call('POST', `/${approvedId}/approve`, await asPerson('user-ada'))).status).toBe(200);
    expect((await call('POST', `/${refusedId}/refuse`, await asPerson('user-ada'))).status).toBe(200);
    clock = minutes(5);
    expect((await call('GET', `/${expiredId}`, await asAgent())).status).toBe(200);

    const entries = await audits();
    const of = (action: string, id: string) => entries.filter((e) => e.action === action && e.targetId === id);
    expect(entries.map((e) => e.action).sort()).toEqual([
      'approval.approve', 'approval.expire', 'approval.refuse', 'approval.request', 'approval.request', 'approval.request'
    ]);
    for (const entry of entries) expect(entry.targetType).toBe('approval');

    const [request] = of('approval.request', approvedId);
    expect(request).toMatchObject({ principalClientId: 'agent-1', method: 'POST', path: '/v1/approvals', status: 201 });
    expect(isoOf(request)).toBe(T0.toISOString());
    expect(request.meta).toEqual({
      principal: agent, approval: approvedId, requester: agent, approver: ada,
      acts: [
        { audience: 'demo-specs', action: 'decide', subject: { artifact: 'art-demo1', ordinal: 2, digest: 'sha256:abc123' }, params_sha256: paramsSha256({ outcome: 'accept', reason: 'meets the criteria' }) },
        { audience: 'demo-specs', action: 'confirm_facets', subject: { artifact: 'art-demo2', ordinal: 1 }, params_sha256: paramsSha256({}) }
      ]
    });

    const [approve] = of('approval.approve', approvedId);
    expect(approve).toMatchObject({ principalSubject: 'user-ada', method: 'POST', path: `/v1/approvals/${approvedId}/approve`, status: 200 });
    expect(isoOf(approve)).toBe(minutes(2).toISOString());
    expect(approve.meta).toMatchObject({ principal: ada, approval: approvedId, requester: agent, approver: ada, outcome: 'approved' });
    expect((approve.meta as { acts: unknown[] }).acts).toHaveLength(2);

    const [refuse] = of('approval.refuse', refusedId);
    expect(refuse).toMatchObject({ principalSubject: 'user-ada', path: `/v1/approvals/${refusedId}/refuse` });
    expect(refuse.meta).toMatchObject({ principal: ada, outcome: 'refused' });

    const [expire] = of('approval.expire', expiredId);
    expect(expire).toMatchObject({ principalClientId: 'agent-1', method: 'SYSTEM' });
    expect(isoOf(expire)).toBe(minutes(5).toISOString());
    expect(expire.meta).toMatchObject({ principal: agent, approval: expiredId, outcome: 'expired', trigger: 'read' });

    // The log is the admin plane's too, and append-only: nothing here ever updates or deletes an entry.
    expect(new Set(entries.map((e) => e._id)).size).toBe(entries.length);
  });

  it('AC-7: each move is an event through the outbox — ApprovalRequested, ApprovalAnswered, ApprovalExpired — with a token-only body', async () => {
    const approvedId = await make({ acts: [act(), act({ action: 'save_field', subject: { field: 'fld-demo', revision: 7 }, params: { body: 'a long secret sentence' }, description: 'Save the demo field' })] });
    const refusedId = await make();
    const expiredId = await make({ expires_in: 60 });
    clock = minutes(2);
    await call('POST', `/${approvedId}/approve`, await asPerson('user-ada'));
    await call('POST', `/${refusedId}/refuse`, await asPerson('user-ada'));
    clock = minutes(5);
    await call('GET', `/${expiredId}`, await asPerson('user-ada'));

    const all = await events();
    const byType = (type: string) => all.filter((e) => e.type === type);
    expect(byType('ApprovalRequested')).toHaveLength(3);
    expect(byType('ApprovalAnswered')).toHaveLength(2);
    expect(byType('ApprovalExpired')).toHaveLength(1);

    const requested = byType('ApprovalRequested').find((e) => e.subject_id === approvedId)!;
    expect(requested.body).toEqual({ approval: approvedId, requester: agent, approver: ada, actions: ['decide', 'save_field'] });
    expect(requested).toMatchObject({
      subject_type: 'approval', type_version: 1, workspace_id: workspaceId,
      acting: agent, accountable: record.accountable, seat: 'self', oversight_level: 'O4'   // a machine answers to the configured human
    });
    const approved = byType('ApprovalAnswered').find((e) => e.subject_id === approvedId)!;
    expect(approved.body).toEqual({ approval: approvedId, requester: agent, approver: ada, actions: ['decide', 'save_field'], outcome: 'approved' });
    expect(approved).toMatchObject({ acting: ada, accountable: ada, seat: 'self', oversight_level: 'O0', occurred_at: minutes(2).toISOString() });
    const refused = byType('ApprovalAnswered').find((e) => e.subject_id === refusedId)!;
    expect(refused.body).toEqual({ approval: refusedId, requester: agent, approver: ada, actions: ['decide'], outcome: 'refused' });
    const expired = byType('ApprovalExpired')[0];
    expect(expired.body).toEqual({ approval: expiredId, requester: agent, approver: ada, actions: ['decide'], outcome: 'expired' });
    expect(expired).toMatchObject({ acting: agent, accountable: record.accountable, subject_id: expiredId });

    // One request's events chain on its own subject sequence; and nowhere in the outbox is a sentence or a parameter.
    expect(all.filter((e) => e.subject_id === approvedId).map((e) => e.subject_seq)).toEqual([1, 2]);
    const wire = JSON.stringify(all);
    for (const leaked of ['a long secret sentence', 'Accept version 2', 'meets the criteria', 'Save the demo field', 'sha256:abc123', 'art-demo1', 'fld-demo']) {
      expect(wire, leaked).not.toContain(leaked);
    }
    // And never in the audit log either: it names the acts by audience, action, subject and the parameters' hash.
    const auditWire = JSON.stringify(await audits());
    for (const leaked of ['a long secret sentence', 'Accept version 2', 'meets the criteria', 'Save the demo field']) {
      expect(auditWire, leaked).not.toContain(leaked);
    }
  });

  it('AC-7: the entry, the event and the move are one transaction — an act the record would refuse is not performed', async () => {
    // A consequence class the spine refuses makes every event unrecordable.
    const broken = { ...record, consequenceClass: 'bad' };
    const svc = createApprovalService({ store: db.store, record: broken, answerClients: [CONSOLE], now: () => clock });
    const requester = await svc.resolveCaller({ cid: 'agent-1', sub: 'agent-1' });
    await expect(svc.request(requester, ask())).rejects.toThrow();
    expect(await db.store.approvals.listByApprover(ada, 'pending', 10)).toEqual([]);
    expect(await audits()).toEqual([]);
    expect(await events()).toEqual([]);

    // The same on an answer: the request stays pending, with no entry and no event of the answer.
    const id = await make();
    const person = await svc.resolveCaller({ sub: 'user-ada', azp: CONSOLE });
    await expect(svc.approve(person, id)).rejects.toThrow();
    expect(await stateOf(id)).toBe('pending');
    expect(await audits()).toHaveLength(1);
    expect(await events()).toHaveLength(1);

    // And on an expiry.
    clock = minutes(30);
    await expect(svc.get(requester, id)).rejects.toThrow();
    expect(await stateOf(id)).toBe('pending');
    expect(await events()).toHaveLength(1);
  });

  it('AC-7: a machine with no human answerable for it cannot ask — refused with 403, nothing kept', async () => {
    const orphan = { workspaceId, consequenceClass: 'c1' };
    const app = express();
    app.use(express.json());
    app.use('/v1/approvals', createApprovalRouter({ store: db.store, verifyToken: verifyOwnToken, record: orphan, now: () => clock }));
    const orphanServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    try {
      const res = await fetch(`http://127.0.0.1:${(orphanServer.address() as AddressInfo).port}/v1/approvals`, {
        method: 'POST', headers: { authorization: `Bearer ${await asAgent()}`, 'content-type': 'application/json' }, body: JSON.stringify(ask())
      });
      expect(res.status).toBe(403);
      expect(await audits()).toEqual([]);
      expect(await events()).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => orphanServer.close(() => resolve()));
    }
  });
  // ---------------------------------------------------------------------------------------------
  // US-0294: a request is answered only from the console — a person's token issued to a configured client.
  describe('US-0294: answered only with a token issued to the console\'s client', () => {
    const notAnswered = 'A request is answered only from the console';
    const neverMachine = 'An agent or a service never answers a request, only the person it names';
    const verbs = ['approve', 'refuse'] as const;

    const refusedBody = async (res: Response) => ((await res.json()) as { error_description: string }).error_description;
    const untouched = async (id: string) => {
      expect(await stateOf(id)).toBe('pending');
      expect(await events()).toHaveLength(1);   // the request's own
      expect(await audits()).toHaveLength(1);
    };

    /** The router on its own, with the answering clients it is given. */
    async function routerWith(answerClients: readonly string[] | undefined, logger?: { warn: (...args: unknown[]) => void }) {
      const app = express();
      app.use(express.json());
      app.use('/v1/approvals', createApprovalRouter({
        store: db.store, verifyToken: verifyOwnToken, record, answerClients, now: () => clock,
        service: createApprovalService({ store: db.store, record, answerClients, now: () => clock, logger: logger as never })
      }));
      const s = await new Promise<Server>((resolve) => { const x = app.listen(0, () => resolve(x)); });
      return { s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1/approvals` };
    }
    const post = (url: string, path: string, token: string) => fetch(`${url}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });

    it('AC-1: the approver approves or refuses with their own token issued to the console\'s client — with who and when, an audit entry and an event, as before', async () => {
      for (const verb of verbs) {
        const id = await make();
        const res = await call('POST', `/${id}/${verb}`, await asPerson('user-ada', CONSOLE));
        expect(res.status, verb).toBe(200);
        const body = (await res.json()) as { state: string; answered: { by: string; at: string } };
        expect(body.state).toBe(verb === 'approve' ? 'approved' : 'refused');
        expect(body.answered).toEqual({ by: ada, at: T0.toISOString() });
        expect((await audits()).filter((a) => a.targetId === id).map((a) => a.action)).toEqual(['approval.request', `approval.${verb}`]);
        expect((await events()).filter((e) => e.subject_id === id).map((e) => e.type)).toEqual(['ApprovalRequested', 'ApprovalAnswered']);
      }
    });

    it('AC-1: more than one client may be configured, each answers; a client that is not one of them does not', async () => {
      const { s, url } = await routerWith(['console-a', 'console-b']);
      try {
        const id = await make();
        expect((await post(url, `/${id}/approve`, await asPerson('user-ada', 'console-c'))).status).toBe(403);
        expect((await post(url, `/${id}/refuse`, await asPerson('user-ada', 'console-b'))).status).toBe(200);
        const second = await make();
        expect((await post(url, `/${second}/approve`, await asPerson('user-ada', 'console-a'))).status).toBe(200);
      } finally {
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
    });

    it('AC-2: a person\'s token issued to any other client, or to none, is 403 saying a request is answered only from the console; the request stays pending and nothing is written', async () => {
      const id = await make();
      for (const verb of verbs) {
        for (const azp of ['mcp-bridge', 'cli', 'Console-Web', 'console-web ', 'console', undefined]) {
          const res = await call('POST', `/${id}/${verb}`, await asPerson('user-ada', azp ?? ''));
          expect(res.status, `${verb} ${String(azp)}`).toBe(403);
          expect(await refusedBody(res), `${verb} ${String(azp)}`).toContain(notAnswered);
        }
        // A claim that is not a string names no client either.
        for (const azp of [7, ['console-web'], null, { id: 'console-web' }, '']) {
          const res = await call('POST', `/${id}/${verb}`, await sign({ sub: 'user-ada', azp }));
          expect(res.status, `${verb} ${JSON.stringify(azp)}`).toBe(403);
          expect(await refusedBody(res)).toContain(notAnswered);
        }
      }
      await untouched(id);
      // A client that is not the approver's own cannot answer for them either way: the check is the same for everyone.
      expect((await call('POST', `/${id}/approve`, await asPerson('user-bo', 'mcp-bridge'))).status).toBe(403);
      // The console's token still answers, afterwards.
      expect((await call('POST', `/${id}/approve`, await asPerson('user-ada', CONSOLE))).status).toBe(200);
    });

    it('AC-2: the refusal comes before the request is read — the same 403 whether the request exists, names another person, or is already answered', async () => {
      const id = await make();
      expect((await call('POST', `/${id}/approve`, await asPerson('user-ada', CONSOLE))).status).toBe(200);
      for (const target of [id, 'apr-doesnotexist']) {
        const res = await call('POST', `/${target}/approve`, await asPerson('user-ada', 'mcp-bridge'));
        expect(res.status, target).toBe(403);
        expect(await refusedBody(res)).toContain(notAnswered);
      }
      // The console's own token meets the request's state as before.
      expect((await call('POST', `/${id}/approve`, await asPerson('user-ada', CONSOLE))).status).toBe(409);
      expect((await call('POST', '/apr-doesnotexist/approve', await asPerson('user-ada', CONSOLE))).status).toBe(404);
    });

    it('AC-3: an agent\'s or a workload\'s token — of any client, even one that also names the console\'s — is 403 saying an agent or a service never answers; nothing is written', async () => {
      const id = await make();
      const tokens = [
        await asAgent(), await asAgent('agent-2'), await asAgent('worker-1'),
        // A machine token that also carries `azp` naming the console's client is still a machine's.
        await sign({ cid: 'agent-1', sub: 'agent-1', azp: CONSOLE })
      ];
      for (const verb of verbs) {
        for (const token of tokens) {
          const res = await call('POST', `/${id}/${verb}`, token);
          expect(res.status, verb).toBe(403);
          expect(await refusedBody(res), verb).toContain(neverMachine);
        }
      }
      await untouched(id);
    });

    it('AC-4: with no console client configured, anyone is 403 naming the setting, and nothing changes', async () => {
      // `undefined` reads the deployment's own setting; pin it empty here so a local service/.env cannot decide the test.
      const deployment = CONFIG.approvals as { answerClients: readonly string[] };
      const configured = deployment.answerClients;
      deployment.answerClients = [];
      try {
        for (const answerClients of [[], undefined]) {
          const { s, url } = await routerWith(answerClients);
          try {
            const id = await make();
            for (const verb of verbs) {
              for (const token of [await asPerson('user-ada', CONSOLE), await asPerson('user-ada', 'mcp-bridge'), await asPerson('user-ada', ''), await asAgent()]) {
                const res = await post(url, `/${id}/${verb}`, token);
                expect(res.status, verb).toBe(403);
                expect(await refusedBody(res)).toContain('APPROVAL_ANSWER_CLIENTS');
              }
            }
            expect(await stateOf(id)).toBe('pending');
          } finally {
            await new Promise<void>((resolve) => s.close(() => resolve()));
          }
        }
      } finally {
        deployment.answerClients = configured;
      }
      // Of its own, nothing was written beyond the two requests.
      expect(await events()).toHaveLength(2);
      expect(await audits()).toHaveLength(2);
    });

    it('AC-4: the service logs one warning at start naming the setting when no console client is configured, and none when one is', () => {
      const warnings: string[] = [];
      const log = { warn: (message: string) => { warnings.push(message); } };
      expect(warnIfNoAnswerClients(log as never, [CONSOLE])).toBe(false);
      expect(warnings).toEqual([]);
      expect(warnIfNoAnswerClients(log as never, [])).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('APPROVAL_ANSWER_CLIENTS');
    });

    it('AC-4: the setting is a comma-separated list of client ids, spaces and empty items ignored, unset or blank for none', async () => {
      const parsed = async (value: string | undefined) => {
        const previous = process.env.APPROVAL_ANSWER_CLIENTS;
        if (value === undefined) delete process.env.APPROVAL_ANSWER_CLIENTS; else process.env.APPROVAL_ANSWER_CLIENTS = value;
        try {
          // config.ts loads service/.env on import (without overriding the environment): not here, so a
          // local .env that sets the variable cannot change what the test reads.
          vi.resetModules();
          vi.doMock('dotenv', () => ({ default: { config: () => ({}) } }));
          return (await import('../src/config.js')).CONFIG.approvals.answerClients;
        } finally {
          if (previous === undefined) delete process.env.APPROVAL_ANSWER_CLIENTS; else process.env.APPROVAL_ANSWER_CLIENTS = previous;
          vi.doUnmock('dotenv');
          vi.resetModules();
        }
      };
      expect(await parsed(undefined)).toEqual([]);
      expect(await parsed('')).toEqual([]);
      expect(await parsed(' , ,')).toEqual([]);
      expect(await parsed('web')).toEqual(['web']);
      expect(await parsed(' web , other,,third ')).toEqual(['web', 'other', 'third']);
    });

    it('AC-5: a refused answer under AC-2, AC-3 or AC-4 is no audit entry and no event, and one warning naming the principal, the request and the token\'s client — never the token', async () => {
      const warnings: Array<[Record<string, unknown>, string]> = [];
      const logger = { warn: (fields: Record<string, unknown>, message: string) => { warnings.push([fields, message]); } };
      const id = await make();
      const token = await asPerson('user-ada', 'mcp-bridge');
      const agentToken = await asAgent();

      const configured = await routerWith([CONSOLE], logger);
      const none = await routerWith([], logger);
      try {
        expect((await post(configured.url, `/${id}/approve`, token)).status).toBe(403);
        expect(warnings).toHaveLength(1);
        expect(warnings[0][0]).toEqual({ principal: ada, approval: id, client: 'mcp-bridge' });

        expect((await post(configured.url, `/${id}/refuse`, agentToken)).status).toBe(403);
        expect(warnings).toHaveLength(2);
        expect(warnings[1][0]).toEqual({ principal: agent, approval: id, client: 'agent-1' });

        expect((await post(none.url, `/${id}/approve`, await asPerson('user-ada', CONSOLE))).status).toBe(403);
        expect(warnings).toHaveLength(3);
        expect(warnings[2][0]).toEqual({ principal: ada, approval: id, client: CONSOLE });

        // A token with no client says so.
        expect((await post(configured.url, `/${id}/approve`, await asPerson('user-ada', ''))).status).toBe(403);
        expect(warnings[3][0]).toEqual({ principal: ada, approval: id, client: null });
      } finally {
        await new Promise<void>((resolve) => configured.s.close(() => resolve()));
        await new Promise<void>((resolve) => none.s.close(() => resolve()));
      }
      for (const [fields, message] of warnings) {
        expect(JSON.stringify([fields, message])).not.toContain(token);
        expect(JSON.stringify([fields, message])).not.toContain(agentToken);
      }
      await untouched(id);
    });

    it('AC-6: making, listing and reading a request are as they were whatever client a person\'s token was issued to — or none', async () => {
      const id = await make();
      for (const azp of [CONSOLE, 'mcp-bridge', 'cli', '']) {
        const person = await asPerson('user-ada', azp);
        const list = await call('GET', '/?state=pending', person);
        expect(list.status, azp).toBe(200);
        expect(((await list.json()) as { approvals: Array<{ id: string }> }).approvals.map((a) => a.id)).toEqual([id]);
        const read = await call('GET', `/${id}`, person);
        expect(read.status, azp).toBe(200);
        expect(((await read.json()) as { id: string }).id).toBe(id);
        // Another person still reads nothing of it, whatever the client.
        expect((await call('GET', `/${id}`, await asPerson('user-bo', azp))).status).toBe(404);
        // A person's token still makes no request, whatever the client.
        expect((await call('POST', '/', person, ask())).status, azp).toBe(403);
      }
      // A machine makes and reads its own, as it always did, with or without a configured client.
      const none = await routerWith([]);
      try {
        const made = await fetch(none.url, { method: 'POST', headers: { authorization: `Bearer ${await asAgent()}`, 'content-type': 'application/json' }, body: JSON.stringify(ask()) });
        expect(made.status).toBe(201);
        const mine = await fetch(`${none.url}/${((await made.json()) as { id: string }).id}`, { headers: { authorization: `Bearer ${await asAgent()}` } });
        expect(mine.status).toBe(200);
        const listed = await fetch(`${none.url}/?state=pending`, { headers: { authorization: `Bearer ${await asPerson('user-ada', 'mcp-bridge')}` } });
        expect(listed.status).toBe(200);
      } finally {
        await new Promise<void>((resolve) => none.s.close(() => resolve()));
      }
    });
  });
});
