import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { generateKeyPairSync, createPublicKey, createPrivateKey } from 'crypto';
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
  listPublicKeys: vi.fn(async () => [{ kid: 'test-kid', kty: 'RSA', alg: 'RS256', use: 'sig', n: testJwk.n, e: testJwk.e }]),
  getActiveKeyPair: vi.fn(async () => ({ kid: 'test-kid', privateKeyPem: testPrivateKeyPem, publicKeyPem: testPublicKeyPem }))
}));

import { CONFIG } from '../src/config.js';
import { verifyOwnToken } from '../src/core/own-token.js';
import { createPrincipalRouter } from '../src/routes/principal-routes.js';
import { PRINCIPAL_EMAIL_SCOPE } from '../src/services/principal-email.js';
import { Transaction } from '../src/db/index.js';
import { ensureClientPrincipal, ensureUserPrincipal } from '../src/record/index.js';
import { createOAuthServer } from '../src/oauth/server.js';
import { hashSecret } from '../src/utils/hash.js';
import { fixtures } from './helpers/fixtures.js';
import { testStore, type TestStore } from './helpers/store.js';

/**
 * `GET /principals/{prn}/email` (maestro US-0283, ADR-0073 §1): a client holding `principals:read_email`
 * reads one human principal's email and nothing else; every other caller is refused; an answered read is
 * one audit entry that never holds the email; the route is rate limited per client.
 */
describe('GET /principals/{prn}/email', () => {
  const ADA_EMAIL = 'ada@example.com';

  let db: TestStore;
  let server: Server;
  let base: string;
  let ada: string;       // an active person's principal id
  let noEmail: string;   // a person whose user holds no email
  let gone: string;      // a retired principal
  let off: string;       // a suspended person
  let agent: string;     // an agent's principal id
  let worker: string;    // a workload's principal id
  let readerPrn: string; // the granted client's own principal id
  let limits = { perIpPerMinute: 1000, globalPerMinute: 1000, perClientPerMinute: 1000 };

  const sign = (claims: Record<string, unknown>, issuer = CONFIG.auth.jwtIssuer, audience: string | string[] = CONFIG.principals.audience) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'test-kid', typ: 'JWT' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(createPrivateKey(testPrivateKeyPem));

  const asReader = (over: Record<string, unknown> = {}) =>
    sign({ cid: 'reader', sub: 'reader', prn: readerPrn, scope: PRINCIPAL_EMAIL_SCOPE, ...over });

  const get = (prn: string, token?: string, ip = '203.0.113.1') =>
    fetch(`${base}/principals/${prn}/email`, {
      headers: { 'x-forwarded-for': ip, ...(token ? { authorization: `Bearer ${token}` } : {}) }
    });

  const audits = async () => (await db.store.audit.latest(100)).reverse();

  async function serve() {
    const app = express();
    app.use('/principals', createPrincipalRouter({ store: db.store, verifyToken: verifyOwnToken, rateLimit: limits }));
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  beforeEach(async () => {
    limits = { perIpPerMinute: 1000, globalPerMinute: 1000, perClientPerMinute: 1000 };
    db = await testStore();
    const { store } = db;
    await fixtures.application(store, { _id: 'ops', name: 'ops' });
    await fixtures.client(store, { _id: 'reader', applicationId: 'ops', name: 'Demo reader', isConfidential: true, grantTypes: ['client_credentials'], scopes: [PRINCIPAL_EMAIL_SCOPE] });
    await fixtures.client(store, { _id: 'admin-only', applicationId: 'ops', name: 'Demo admin', isConfidential: true, grantTypes: ['client_credentials'], scopes: ['admin', 'admin:users'] });
    await fixtures.client(store, { _id: 'agent-1', applicationId: 'ops', name: 'Demo agent', isConfidential: true, grantTypes: ['client_credentials'], claims: { principal_kind: 'agent' } });
    await fixtures.client(store, { _id: 'worker-1', applicationId: 'ops', name: 'Demo worker', isConfidential: true, grantTypes: ['client_credentials'] });
    await fixtures.user(store, { _id: 'user-ada', email: ADA_EMAIL, name: 'Ada Demo' });
    // Its email is gone from the row below: the user pool keys a user by email, so a fixture cannot start without one.
    await fixtures.user(store, { _id: 'user-bare', email: 'bare@example.com' });
    await fixtures.user(store, { _id: 'user-off', email: 'off@example.com', status: 'disabled' });
    await fixtures.user(store, { _id: 'user-gone', email: 'gone@example.com' });
    ada = (await ensureUserPrincipal(store, (await store.users.get('user-ada'))!)).id;
    noEmail = (await ensureUserPrincipal(store, (await store.users.get('user-bare'))!)).id;
    off = (await ensureUserPrincipal(store, (await store.users.get('user-off'))!)).id;
    gone = (await ensureUserPrincipal(store, (await store.users.get('user-gone'))!)).id;
    const tx = new Transaction();
    store.principals.setStatus(tx, gone, 'retired', new Date());
    await store.commit(tx);
    agent = (await ensureClientPrincipal(store, (await store.clients.get('agent-1'))!))!.id;
    worker = (await ensureClientPrincipal(store, (await store.clients.get('worker-1'))!))!.id;
    readerPrn = (await ensureClientPrincipal(store, (await store.clients.get('reader'))!))!.id;
    await serve();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.drop();
  });

  // ---------------------------------------------------------------------------------------------
  it('AC-1: a client-credentials token holding the scope reads a person\'s email, and nothing else about them', async () => {
    const res = await get(ada, await asReader());
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ email: ADA_EMAIL });
  });

  it('AC-1: the scope is checked against the client as it is now: a client that has lost it is refused with the token it was issued', async () => {
    const token = await asReader();
    await db.store.clients.update('reader', { scopes: [] });
    expect((await get(ada, token)).status).toBe(403);
  });

  it('AC-1: a caller gets a token this route reads by asking the token endpoint for the principals audience as the resource', async () => {
    await db.store.applications.update('ops', { resources: [CONFIG.principals.audience] });
    await fixtures.client(db.store, { _id: 'minted', applicationId: 'ops', name: 'Minted', isConfidential: true, secretHash: hashSecret('demo-secret'), grantTypes: ['client_credentials'], scopes: [PRINCIPAL_EMAIL_SCOPE, 'demo:other'] });
    const oauth = createOAuthServer({ store: db.store, logger: { info: () => {}, error: () => {} } as never });
    const ask = (extra: Record<string, unknown>) => oauth.issueClientCredentialsToken({ clientId: 'minted', clientSecret: 'demo-secret', scope: [PRINCIPAL_EMAIL_SCOPE], ...extra });

    expect((await get(ada, (await ask({ resource: CONFIG.principals.audience })).accessToken)).status).toBe(200);
    // Without the resource the token carries the application's own audience, and is refused here.
    expect((await get(ada, (await ask({})).accessToken)).status).toBe(403);
  });

  // ---------------------------------------------------------------------------------------------
  describe('AC-2: who is refused, and with what', () => {
    const naming = (body: unknown) => JSON.stringify(body);

    it('no token, a token that does not verify, and a token of another issuer are 401', async () => {
      for (const token of [undefined, 'not-a-token', await sign({ cid: 'reader', scope: PRINCIPAL_EMAIL_SCOPE }, 'https://other.example.com')]) {
        const res = await get(ada, token);
        expect(res.status).toBe(401);
        const body = await res.json();
        expect(body).toMatchObject({ error: 'unauthorized' });
        expect(naming(body)).not.toContain(ada);
      }
    });

    it('a machine token without the scope is 403, and the answer names no principal', async () => {
      const res = await get(ada, await asReader({ scope: 'telemetry:read' }));
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body).toMatchObject({ error: 'forbidden' });
      expect(naming(body)).not.toContain(ada);
      expect(naming(body)).not.toContain(ADA_EMAIL);
    });

    it('a machine token with no scope claim at all is 403', async () => {
      expect((await get(ada, await sign({ cid: 'reader', sub: 'reader' }))).status).toBe(403);
    });

    it('admin:users and the admin superscope do not stand in for the scope', async () => {
      expect((await get(ada, await sign({ cid: 'admin-only', sub: 'admin-only', scope: 'admin:users' }))).status).toBe(403);
      expect((await get(ada, await sign({ cid: 'admin-only', sub: 'admin-only', scope: 'admin' }))).status).toBe(403);
      expect((await get(ada, await sign({ cid: 'admin-only', sub: 'admin-only', scope: 'admin admin:users' }))).status).toBe(403);
    });

    it('a person\'s token is 403, even for their own principal, even if it carries the scope claim, even a platform admin\'s', async () => {
      expect((await get(ada, await sign({ sub: 'user-ada', prn: ada, email: ADA_EMAIL }))).status).toBe(403);
      expect((await get(ada, await sign({ sub: 'user-ada', prn: ada, scope: PRINCIPAL_EMAIL_SCOPE }))).status).toBe(403);
      expect((await get(ada, await sign({ sub: 'user-ada', prn: ada, roles: ['platform_admin'] }))).status).toBe(403);
    });

    it('a token of another audience is 403, though it holds the scope: a token minted for another service is not replayed here', async () => {
      for (const aud of ['demo-specs', 'identity-service-clients', CONFIG.mcp.resourceUrl, ['demo-specs', `${CONFIG.principals.audience}-x`]]) {
        const res = await get(ada, await sign({ cid: 'reader', sub: 'reader', prn: readerPrn, scope: PRINCIPAL_EMAIL_SCOPE }, CONFIG.auth.jwtIssuer, aud));
        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body).toMatchObject({ error: 'forbidden' });
        expect(JSON.stringify(body)).not.toContain(ada);
      }
    });

    it('a token whose audience list includes this service\'s principals audience is read', async () => {
      const res = await get(ada, await sign({ cid: 'reader', sub: 'reader', prn: readerPrn, scope: PRINCIPAL_EMAIL_SCOPE }, CONFIG.auth.jwtIssuer, ['demo-specs', CONFIG.principals.audience]));
      expect(res.status).toBe(200);
    });

    it('a token naming a client this service does not hold is 403', async () => {
      expect((await get(ada, await asReader({ cid: 'ghost' }))).status).toBe(403);
    });

    it('nothing refused is audited as a read, and none of it answered an email', async () => {
      await get(ada, undefined);
      await get(ada, await asReader({ scope: 'x' }));
      expect(await audits()).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('AC-3: what answers 404, with a reason code and no other data', () => {
    const expectRefusal = async (prn: string, code: string) => {
      const res = await get(prn, await asReader());
      expect(res.status).toBe(404);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.error).toBe(code);
      expect(Object.keys(body).sort()).toEqual(['error', 'error_description']);
      expect(JSON.stringify(body)).not.toMatch(/example\.com|@/);
    };

    it('an agent\'s principal is not_human', () => expectRefusal(agent, 'not_human'));
    it('a workload\'s principal is not_human', () => expectRefusal(worker, 'not_human'));
    it('a retired principal is retired', () => expectRefusal(gone, 'retired'));
    it('a person whose user has no email is no_email', async () => {
      const real = db.store.users.get;
      vi.spyOn(db.store.users, 'get').mockImplementation(async (id) => {
        const user = await real(id);
        return id === 'user-bare' && user ? { ...user, email: '' } : user;
      });
      await expectRefusal(noEmail, 'no_email');
      // Another person's is still read.
      expect((await get(ada, await asReader())).status).toBe(200);
    });
    it('a person whose user row is gone is no_email', async () => {
      vi.spyOn(db.store.users, 'get').mockResolvedValue(null);
      await expectRefusal(ada, 'no_email');
    });
    it('a suspended person answers no_email, as an unknown one does; the audit entry keeps the true reason', async () => {
      await expectRefusal(off, 'no_email');
      const [entry] = await audits();
      expect(entry).toMatchObject({ targetId: off, status: 404, meta: { reason: 'suspended' } });
    });
    it('an id this realm never minted is no_email: it is not told apart from a person with none', () => expectRefusal('prn-h-0000000000000000', 'no_email'));
    it('something that is no principal id is no_email too, and is not looked up', () => expectRefusal('wrk-12', 'no_email'));
  });

  // ---------------------------------------------------------------------------------------------
  describe('AC-4: an answered read is one audit entry, by principal ids', () => {
    it('records who asked for whose email, the status and when, and never the email', async () => {
      expect((await get(ada, await asReader())).status).toBe(200);
      const entries = await audits();
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'principal.readEmail',
        method: 'GET',
        principalClientId: 'reader',
        targetType: 'principal',
        targetId: ada,
        status: 200,
        meta: { askedBy: readerPrn }
      });
      expect(Number.isNaN(new Date(entries[0].at as unknown as string).getTime())).toBe(false);
      expect(JSON.stringify(entries)).not.toMatch(/example\.com|ada@|Ada Demo/);
    });

    it('records a 404 with its reason, still without the email', async () => {
      await get(gone, await asReader());
      await get(agent, await asReader());
      const entries = await audits();
      expect(entries.map((e) => [e.targetId, e.status, (e.meta as { reason?: string }).reason])).toEqual([
        [gone, 404, 'retired'],
        [agent, 404, 'not_human']
      ]);
      expect(JSON.stringify(entries)).not.toContain('example.com');
    });

    it('does not put what the caller typed into the entry when it is no principal id', async () => {
      await get('not-an-id-' + 'x'.repeat(50), await asReader());
      const [entry] = await audits();
      expect(entry.targetId).toBeUndefined();
      expect(entry.path).toBe('/principals/:prn/email');
    });

    it('answers no email when the entry cannot be written: recorded or not read', async () => {
      const spy = vi.spyOn(db.store.audit, 'create').mockRejectedValueOnce(new Error('table unavailable'));
      const res = await get(ada, await asReader());
      spy.mockRestore();
      expect(res.status).toBe(500);
      expect(JSON.stringify(await res.json())).not.toContain(ADA_EMAIL);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('AC-5: rate limited', () => {
    beforeEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('limits one client, after its token is checked, whatever address it comes from', async () => {
      limits = { perIpPerMinute: 1000, globalPerMinute: 1000, perClientPerMinute: 3 };
      await serve();
      const token = await asReader();
      for (let i = 0; i < 3; i++) expect((await get(ada, token, `203.0.113.${20 + i}`)).status).toBe(200);
      const blocked = await get(ada, token, '203.0.113.99');
      expect(blocked.status).toBe(429);
      expect(await blocked.json()).toMatchObject({ error: 'slow_down' });
      expect(blocked.headers.get('retry-after')).toBeTruthy();
    });

    it('does not spend another client\'s allowance', async () => {
      limits = { perIpPerMinute: 1000, globalPerMinute: 1000, perClientPerMinute: 1 };
      await serve();
      await db.store.clients.update('admin-only', { scopes: [PRINCIPAL_EMAIL_SCOPE] });
      expect((await get(ada, await asReader())).status).toBe(200);
      expect((await get(ada, await asReader())).status).toBe(429);
      expect((await get(ada, await sign({ cid: 'admin-only', scope: PRINCIPAL_EMAIL_SCOPE }))).status).toBe(200);
    });

    it('bounds an unauthenticated caller before the token check', async () => {
      limits = { perIpPerMinute: 2, globalPerMinute: 1000, perClientPerMinute: 1000 };
      await serve();
      expect((await get(ada, undefined, '203.0.113.50')).status).toBe(401);
      expect((await get(ada, undefined, '203.0.113.50')).status).toBe(401);
      expect((await get(ada, undefined, '203.0.113.50')).status).toBe(429);
    });

    it('holds a deployment-wide ceiling when the address is rotated', async () => {
      limits = { perIpPerMinute: 1000, globalPerMinute: 2, perClientPerMinute: 1000 };
      await serve();
      expect((await get(ada, undefined, '203.0.113.60')).status).toBe(401);
      expect((await get(ada, undefined, '203.0.113.61')).status).toBe(401);
      expect((await get(ada, undefined, '203.0.113.62')).status).toBe(429);
    });
  });
});
