/**
 * `revoke_sessions`: an administrator ends every sign-in of one person on one client, or on all of theirs
 * (maestro ADR-0086 §5.3 — US-0382).
 *
 * The scenario is a person who is signed in at two connector clients (each bound to one workspace's
 * connector address) and at a plain web client, with the sign-ins made through the real routes
 * (`/oauth2/*`, PKCE) over a real OAuth server on a table of this file's own. The act is then made through
 * the management plane's two doors, the MCP tool and the HTTP route, with real tokens, so what is refused
 * is refused where a caller meets it. The names are the repository's fictional ones.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'crypto';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import express from 'express';
import { SignJWT } from 'jose';

// The sign-in page's abuse guards count per process, and this file signs in dozens of times: raise the ceilings.
vi.hoisted(() => {
  process.env.AUTH_LOGIN_ATTEMPTS_PER_MINUTE = '100000';
  process.env.AUTH_LOGIN_ATTEMPTS_GLOBAL_PER_MINUTE = '100000';
  process.env.AUTH_AUTHORIZE_REQUESTS_PER_MINUTE = '100000';
  process.env.AUTH_AUTHORIZE_REQUESTS_GLOBAL_PER_MINUTE = '100000';
});

const { privateKey: signingPrivatePem, publicKey: signingPublicPem } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
const signingJwk = createPublicKey(signingPublicPem).export({ format: 'jwk' }) as Record<string, string>;

vi.mock('../src/utils/key-store.js', () => ({
  getActiveKeyPair: vi.fn(async () => ({ kid: 'test-kid', privateKeyPem: signingPrivatePem, publicKeyPem: signingPublicPem })),
  ensureActiveSigningKey: vi.fn(async () => ({ kid: 'test-kid', privateKeyPem: signingPrivatePem, publicKeyPem: signingPublicPem })),
  listPublicKeys: vi.fn(async () => [{ kid: 'test-kid', kty: 'RSA', alg: 'RS256', use: 'sig', n: signingJwk.n, e: signingJwk.e }]),
  rotateSigningKey: vi.fn()
}));

// The routes and the MCP core take the live services off the container; give them ones built on the test's table.
const holder = vi.hoisted(() => ({ oauthServer: undefined as any, adminService: undefined as any, store: undefined as any }));
vi.mock('../src/container.js', () => ({
  oauthServer: new Proxy({}, { get: (_t, name: string) => (...a: unknown[]) => holder.oauthServer[name](...a) }),
  adminService: new Proxy({}, { get: (_t, name: string) => (...a: unknown[]) => holder.adminService[name](...a) }),
  store: new Proxy({}, { get: (_t, name: string) => holder.store[name] }),
  metricsRecorder: {},
  passwordLinkService: {}
}));

import { createOAuthServer } from '../src/oauth/server.js';
import { createAdminService } from '../src/services/admin.js';
import { verifyOwnToken } from '../src/core/own-token.js';
import { handleRpc, TOOLS } from '../src/mcp/handler.js';
import type { AdminPrincipal } from '../src/core/admin-auth.js';
import { CONFIG } from '../src/config.js';
import { hashSecret } from '../src/utils/hash.js';
import { RECORD_TYPES, ensureUserPrincipal, type RecordConfig } from '../src/record/index.js';
import { typeKey } from '@fps4/maestro-spine';
import { fixtures } from './helpers/fixtures.js';
import { testStore, type TestStore } from './helpers/store.js';

const { default: oauthRoutes } = await import('../src/routes/oauth-routes.js');
const { default: adminRoutes } = await import('../src/routes/admin-routes.js');

// --- the scenario -----------------------------------------------------------------------------------

const REDIRECT = 'https://assistant.example.test/api/mcp/auth_callback';
const WEB_REDIRECT = 'https://app.example.test/callback';
const WORKSPACE_A = 'https://api.example.test/v1/workspaces/ws-a/mcp/connector';
const WORKSPACE_B = 'https://api.example.test/v1/workspaces/ws-b/mcp/connector';
const PASSWORD = 'correct-horse-battery-staple';
const VERIFIER = 'a-verifier-of-sufficient-length-for-pkce-0123456789';
const challenge = createHash('sha256').update(VERIFIER).digest('base64url');
const RECORD = { workspaceId: 'ws-identity-test', consequenceClass: 'c1' } as const;
/** The deployment's record: its answerable human is the operator, who is registered at seed. */
let record: RecordConfig;

let db: TestStore;
let httpServer: Server;
let base: string;

async function seed() {
  const store = db.store;
  await fixtures.application(store, { _id: 'app-ops', name: 'Ops', audience: 'ops-default', roles: ['operator'].map((key) => ({ key })), resources: [WORKSPACE_A, WORKSPACE_B] });
  const client = (id: string, extra: Record<string, unknown> = {}) => fixtures.client(store, {
    _id: id, name: id, applicationId: 'app-ops', grantTypes: ['authorization_code'], redirectUris: [REDIRECT, WEB_REDIRECT], isConfidential: false, ...extra
  });
  await client('connector-a', { resources: [WORKSPACE_A] });
  await client('connector-b', { resources: [WORKSPACE_B] });
  await client('web');
  for (const [id, email] of [['user-1', 'person@example.test'], ['user-2', 'other@example.test'], ['user-op', 'operator@example.test']]) {
    await fixtures.user(store, { _id: id, email, emailVerified: true, status: 'active', passwordHash: hashSecret(PASSWORD), failedAttempts: 0, lockedUntil: null });
    await fixtures.assignment(store, { applicationId: 'app-ops', userId: id, roles: ['operator'], status: 'active' });
  }
}

beforeEach(async () => {
  db = await testStore(RECORD.workspaceId);
  holder.store = db.store;
  holder.oauthServer = createOAuthServer({ store: db.store, logger: { info: () => {}, error: () => {} } as never });
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  app.use('/oauth2', oauthRoutes);
  app.use('/admin/v1', adminRoutes);
  await new Promise<void>((resolve) => { httpServer = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  await seed();
  const owner = await ensureUserPrincipal(db.store, (await db.store.users.get('user-op'))!);
  record = { ...RECORD, accountable: owner.id };
  holder.adminService = createAdminService({ store: db.store, record });
});

afterEach(async () => {
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  await db.drop();
});

const form = (body: Record<string, string | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(body)) if (v !== undefined) q.set(k, v);
  return { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: q.toString(), redirect: 'manual' as const };
};

interface SignIn { clientId: string; accessToken: string; refreshToken: string; resource?: string }

/** Sign a person in at a client, through the sign-in page and the code exchange. */
async function signIn(clientId: string, email = 'person@example.test'): Promise<SignIn> {
  const resource = { 'connector-a': WORKSPACE_A, 'connector-b': WORKSPACE_B }[clientId];
  const redirect = clientId === 'web' ? WEB_REDIRECT : REDIRECT;
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 's', ...(resource ? { resource } : {}) });
  const page = await fetch(`${base}/oauth2/authorize?${q}`, { redirect: 'manual' });
  expect(page.status).toBe(200);
  const loginToken = /name="login_token" value="([^"]+)"/.exec(await page.text())![1];
  const login = await fetch(`${base}/oauth2/authorize/login`, form({ login_token: loginToken, email, password: PASSWORD }));
  expect(login.status).toBe(302);
  const code = new URL(login.headers.get('location')!).searchParams.get('code')!;
  const res = await fetch(`${base}/oauth2/token`, form({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: clientId, redirect_uri: redirect }));
  expect(res.status).toBe(200);
  const body = await res.json();
  return { clientId, accessToken: body.access_token, refreshToken: body.refresh_token, resource };
}

const refresh = (s: SignIn) =>
  fetch(`${base}/oauth2/token`, form({ grant_type: 'refresh_token', refresh_token: s.refreshToken, client_id: s.clientId }));

/** What the refresh of a sign-in answers: its status and, on a refusal, its error. */
async function refreshOutcome(s: SignIn): Promise<{ status: number; error?: string }> {
  const res = await refresh(s);
  return { status: res.status, ...(res.status === 200 ? {} : { error: (await res.json()).error }) };
}

const operator: AdminPrincipal = { kind: 'operator', subject: 'user-op', scopes: ['admin'] };
const call = async (args: Record<string, unknown>, principal: AdminPrincipal = operator) => {
  const res = await handleRpc({ id: 1, method: 'tools/call', params: { name: 'revoke_sessions', arguments: args } }, principal);
  const result = (res as any).result;
  return { isError: result.isError === true, text: result.content[0].text as string, body: result.isError ? undefined : JSON.parse(result.content[0].text) };
};

const sessionsOf = async (subject: string) => (await db.store.sessions.listByPerson(subject));

// --- AC-1 / AC-2 / AC-6 ------------------------------------------------------------------------------

describe('AC-1 · one person, one client', () => {
  it('ends every session of the person on the client and no other', async () => {
    const aPhone = await signIn('connector-a');
    const aWeb = await signIn('connector-a');
    const b = await signIn('connector-b');
    const web = await signIn('web');
    const otherPerson = await signIn('connector-a', 'other@example.test');

    const { body } = await call({ email: 'person@example.test', clientId: 'connector-a' });
    expect(body).toMatchObject({ email: 'person@example.test', clientId: 'connector-a', ended: 2 });

    for (const s of [aPhone, aWeb]) expect(await refreshOutcome(s)).toMatchObject({ status: 400, error: 'invalid_grant' });
    // the person's sign-ins on the other clients and another person's on this one still refresh
    for (const s of [b, web, otherPerson]) expect((await refreshOutcome(s)).status).toBe(200);
  });

  it('finds the sessions by the person and the client: by an index, not by a scan of the table', async () => {
    await signIn('connector-a');
    await signIn('web');
    const sessions = await sessionsOf('user-1');
    expect(sessions.map((s) => s.clientId).sort()).toEqual(['connector-a', 'web']);
    expect((await db.store.sessions.listByPerson('user-1', 'web')).map((s) => s.clientId)).toEqual(['web']);
    expect(await db.store.sessions.listByPerson('user-2')).toEqual([]);
    // A client whose id merely starts with another's is not that client's.
    await fixtures.session(db.store, { _id: 'sess-prefix', contactId: 'user-1', clientId: 'web#2', context: {} });
    expect((await db.store.sessions.listByPerson('user-1', 'web')).map((s) => s._id)).not.toContain('sess-prefix');
  });

  it('ends the sessions of a federated sign-in, whose sub is the provider\'s subject', async () => {
    await fixtures.user(db.store, { _id: 'user-fed', email: 'federated@example.test', emailVerified: true, identities: [{ provider: 'google', subject: 'google-sub-1', emailVerified: true, linkedAt: new Date() }] });
    await fixtures.session(db.store, { _id: 'sess-google', contactId: 'google-sub-1', clientId: 'connector-a', context: { email: 'federated@example.test' } });
    const { body } = await call({ email: 'federated@example.test', clientId: 'connector-a' });
    expect(body.ended).toBe(1);
    expect((await db.store.sessions.get('sess-google'))!.status).toBe('revoked');
  });

  it('finds a session made before sessions carried their client, through its refresh tokens', async () => {
    await fixtures.session(db.store, { _id: 'sess-old', contactId: 'user-1', context: { email: 'person@example.test' } });
    await fixtures.token(db.store, { _id: 'rt-old', clientId: 'connector-a', type: 'refresh', subject: 'user-1', sessionId: 'sess-old', hashedToken: 'h-old' });
    await fixtures.session(db.store, { _id: 'sess-old-web', contactId: 'user-1', context: {} });
    await fixtures.token(db.store, { _id: 'rt-old-web', clientId: 'web', type: 'refresh', subject: 'user-1', sessionId: 'sess-old-web', hashedToken: 'h-old-web' });
    expect(await sessionsOf('user-1')).toEqual([]); // not on the index
    expect((await call({ email: 'person@example.test', clientId: 'connector-a' })).body.ended).toBe(1);
    expect((await db.store.sessions.get('sess-old'))!.status).toBe('revoked');
    expect((await db.store.sessions.get('sess-old-web'))!.status).toBe('active');
  });

  it('ends a person\'s sessions in batches under the transaction ceiling, with one audit entry and one event', async () => {
    for (let i = 0; i < 120; i++) await fixtures.session(db.store, { _id: `sess-${i}`, contactId: 'user-1', clientId: 'connector-a', context: {} });
    const { body } = await call({ email: 'person@example.test', clientId: 'connector-a' });
    expect(body.ended).toBe(120);
    expect((await sessionsOf('user-1')).every((s) => s.status === 'revoked')).toBe(true);
    expect((await db.store.audit.latest(20)).filter((e) => e.action === 'session.revoke')).toHaveLength(1);
    expect((await db.store.outbox.list()).filter((e) => e.type === 'SessionsRevoked')).toHaveLength(1);
  });

  it('counts only active sessions: one already ended or expired is not ended again', async () => {
    await fixtures.session(db.store, { _id: 'sess-done', contactId: 'user-1', clientId: 'web', status: 'revoked', context: {} });
    await fixtures.session(db.store, { _id: 'sess-expired', contactId: 'user-1', clientId: 'web', expiresAt: new Date(Date.now() - 1000), context: {} });
    await fixtures.session(db.store, { _id: 'sess-live', contactId: 'user-1', clientId: 'web', context: {} });
    expect((await call({ email: 'person@example.test', clientId: 'web' })).body.ended).toBe(1);
  });
});

describe('AC-2 · no client id: every client of the person', () => {
  it('ends the sessions on every client, and no other person\'s', async () => {
    const all = [await signIn('connector-a'), await signIn('connector-b'), await signIn('web')];
    const other = await signIn('connector-a', 'other@example.test');
    const { body } = await call({ email: 'person@example.test' });
    expect(body).toMatchObject({ clientId: null, ended: 3 });
    for (const s of all) expect(await refreshOutcome(s)).toMatchObject({ status: 400, error: 'invalid_grant' });
    expect((await refreshOutcome(other)).status).toBe(200);
  });
});

describe('only an absent client means every client: a blank one is refused', () => {
  const http = async (body: Record<string, unknown>) => {
    const token = await new SignJWT({ sub: 'user-op', email: 'operator@example.test', roles: [CONFIG.admin.operatorRoles[0]] })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-kid' }).setIssuer(CONFIG.auth.jwtIssuer).setAudience('maestro').setIssuedAt().setExpirationTime('5m')
      .sign(createPrivateKey(signingPrivatePem));
    return fetch(`${base}/admin/v1/users/sessions/revoke`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body)
    });
  };

  it('refuses an empty or blank clientId through the MCP tool, the service and the HTTP route, ending nothing', async () => {
    const sessions = [await signIn('connector-a'), await signIn('web')];
    for (const clientId of ['', '   ', '\t']) {
      const viaTool = await call({ email: 'person@example.test', clientId });
      expect(viaTool.isError).toBe(true);
      expect(viaTool.text).toMatch(/clientId must not be blank/);

      await expect(holder.adminService.revokeSessions({ email: 'person@example.test', clientId }, { actor: { principal: record.accountable!, kind: 'human', seat: 'operator' }, correlation_id: 'c-blank' })).rejects.toMatchObject({ status: 400, code: 'invalid_input' });

      const viaHttp = await http({ email: 'person@example.test', clientId });
      expect(viaHttp.status).toBe(400);
      expect((await viaHttp.json()).error).toBe('invalid_input');
    }
    for (const s of sessions) expect((await refreshOutcome(s)).status).toBe(200);
    expect((await db.store.audit.latest(20)).filter((e) => e.action === 'session.revoke')).toEqual([]);
    expect((await db.store.outbox.list()).filter((e) => e.type === 'SessionsRevoked')).toEqual([]);
  });

  it('refuses a clientId that is not a string', async () => {
    expect((await call({ email: 'person@example.test', clientId: 5 })).isError).toBe(true);
    expect((await http({ email: 'person@example.test', clientId: 5 })).status).toBe(400);
  });

  it('reads an absent clientId and a null one as every client', async () => {
    await signIn('connector-a');
    await signIn('web');
    expect((await call({ email: 'person@example.test', clientId: null })).body).toMatchObject({ clientId: null, ended: 2 });
    await signIn('web');
    expect(await (await http({ email: 'person@example.test' })).json()).toMatchObject({ clientId: null, ended: 1 });
  });
});

describe('AC-6 · a client bound to a workspace\'s connector address is left with nothing to refresh', () => {
  const refreshWith = (s: SignIn, resource?: string) =>
    fetch(`${base}/oauth2/token`, form({ grant_type: 'refresh_token', refresh_token: s.refreshToken, client_id: s.clientId, resource }));

  it('leaves no refresh of the client\'s that reaches the session check and passes it', async () => {
    const a = await signIn('connector-a');
    const control = await signIn('connector-a'); // a chain of the same client on another person, to show what a live one answers
    await signIn('connector-a', 'other@example.test');
    // Before: the same refresh, naming the client's own resource or none, is answered with a token.
    expect((await refreshWith(control, WORKSPACE_A)).status).toBe(200);

    expect((await call({ email: 'person@example.test', clientId: 'connector-a' })).body.ended).toBe(2);

    // After: a refresh that names no resource, or the client's own, passes every check up to the session's and is refused there.
    const plain = await refreshWith(a);
    expect(plain.status).toBe(400);
    expect(await plain.json()).toMatchObject({ error: 'invalid_grant', error_description: expect.stringMatching(/Session is revoked or expired/) });
    const own = await refreshWith(a, WORKSPACE_A);
    expect(own.status).toBe(400);
    expect(await own.json()).toMatchObject({ error: 'invalid_grant', error_description: expect.stringMatching(/Session is revoked or expired/) });
    // The newest refresh token of the other chain, spent a moment ago, fares no better.
    expect((await refreshOutcome(control)).error).toBe('invalid_grant');
    // Nothing of the client's is left active for the person.
    const left = await db.store.sessions.listByPerson('user-1', 'connector-a');
    expect(left).toHaveLength(2);
    for (const session of left) expect(session.status).toBe('revoked');
  });

  it('refuses a refresh naming another workspace\'s resource too (this one is refused before the session is read, so it proves nothing of the revoke; it shows the other workspace is no way round)', async () => {
    const a = await signIn('connector-a');
    await call({ email: 'person@example.test', clientId: 'connector-a' });
    expect((await refreshWith(a, WORKSPACE_B)).status).toBe(400);
  });

  it('does not end the person\'s sign-in on the connector of another workspace', async () => {
    const b = await signIn('connector-b');
    await signIn('connector-a');
    await call({ email: 'person@example.test', clientId: 'connector-a' });
    expect((await refreshOutcome(b)).status).toBe(200);
  });
});

// --- AC-3 -------------------------------------------------------------------------------------------

describe('AC-3 · only the management plane\'s admin authority may call it', () => {
  const sign = (claims: Record<string, unknown>) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'test-kid', typ: 'JWT' })
      .setIssuer(CONFIG.auth.jwtIssuer).setAudience('maestro').setIssuedAt().setExpirationTime('5m')
      .sign(createPrivateKey(signingPrivatePem));

  const http = async (token: string | null, body: Record<string, unknown> = { email: 'person@example.test', clientId: 'connector-a' }) =>
    fetch(`${base}/admin/v1/users/sessions/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body)
    });

  it('answers an operator and an admin credential, and ends the sessions', async () => {
    await signIn('connector-a');
    const res = await http(await sign({ sub: 'user-op', email: 'operator@example.test', roles: [CONFIG.admin.operatorRoles[0]] }));
    expect(res.status).toBe(200);
    expect((await res.json()).ended).toBe(1);

    await fixtures.client(db.store, { _id: 'admin-svc', name: 'admin', applicationId: 'app-ops', grantTypes: ['client_credentials'], scopes: ['admin'] });
    await signIn('connector-a');
    const machine = await http(await sign({ cid: 'admin-svc', sub: 'admin-svc', scope: 'admin' }));
    expect(await machine.text()).toContain('ended');
    expect(machine.status).toBe(200);
  });

  it('refuses a person\'s own token, an agent\'s, a connector\'s and no token, and ends nothing', async () => {
    const sessions = [await signIn('connector-a'), await signIn('connector-a')];
    const refused = [
      await http(await sign({ sub: 'user-1', email: 'person@example.test', roles: ['operator'], azp: 'web' })),                       // the person's own
      await http(await sign({ cid: 'agent-1', sub: 'agent-1', scope: 'read' })),                                                      // an agent's, without the authority
      await http(await sign({ cid: 'agent-2', sub: 'agent-2', scope: 'admin:clients' })),                                             // an agent's, with another area's
      await http(await sign({ sub: 'user-op', roles: [CONFIG.admin.operatorRoles[0]], resource_bound: true, azp: 'connector-a' })),   // a connector's, even of an operator
      await http(null)
    ];
    expect(refused.map((r) => r.status)).toEqual([403, 403, 403, 401, 401]);
    expect((await db.store.audit.latest(20)).filter((e) => e.action === 'session.revoke')).toEqual([]);
    for (const s of sessions) expect((await refreshOutcome(s)).status).toBe(200);
  });

  it('refuses it on the MCP door to a caller without the authority, and ends nothing', async () => {
    const s = await signIn('connector-a');
    const agent: AdminPrincipal = { kind: 'machine', clientId: 'agent-1', scopes: ['admin:clients'] };
    const refused = await call({ email: 'person@example.test', clientId: 'connector-a' }, agent);
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/Forbidden/);
    expect(TOOLS.find((t) => t.name === 'revoke_sessions')!.areaScope).toBe(TOOLS.find((t) => t.name === 'set_user_status')!.areaScope);
    expect((await refreshOutcome(s)).status).toBe(200);
  });
});

// --- AC-4 -------------------------------------------------------------------------------------------

describe('AC-4 · the audit entry and the record', () => {
  it('leaves one audit entry naming the caller, the person, the client and the count, and one event, in the act\'s own transaction', async () => {
    await signIn('connector-a');
    await signIn('connector-a');
    const caller: AdminPrincipal = { kind: 'machine', clientId: 'admin-svc', subject: 'admin-svc', scopes: ['admin'] };
    await fixtures.client(db.store, { _id: 'admin-svc', name: 'admin', applicationId: 'app-ops', grantTypes: ['client_credentials'], scopes: ['admin'], claims: { principal_kind: 'agent' } });
    const res = await call({ email: 'person@example.test', clientId: 'connector-a' }, caller);
    expect(res.text).toContain('ended');
    const { body } = res;
    expect(body.ended).toBe(2);

    const entries = (await db.store.audit.latest(20)).filter((e) => e.action.includes('revoke'));
    expect(entries).toHaveLength(1); // the tool's own, not a second generic one
    const person = (await db.store.users.get('user-1'))!.principalId!;
    expect(entries[0]).toMatchObject({
      action: 'session.revoke', method: 'MCP', path: 'revoke_sessions', principalClientId: 'admin-svc', principalSubject: 'admin-svc',
      targetType: 'user', targetId: 'user-1', status: 200,
      meta: { person, client: 'connector-a', sessions: 2 }
    });
    expect((entries[0].meta as any).principal).toMatch(/^prn-a-/);

    // relayed as the other entries of the registry are: an event through the outbox, in the same transaction
    const events = (await db.store.outbox.list()).filter((e: any) => e.type === 'SessionsRevoked') as any[];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ subject_type: 'principal', subject_id: person, body: { scope: 'client', client: 'connector-a', sessions: 2 } });
    expect(events[0].acting).toBe((entries[0].meta as any).principal);
  });

  it('records a call on all clients as scope all, and the HTTP door leaves the same single entry', async () => {
    await signIn('connector-a');
    await signIn('web');
    const token = await new SignJWT({ sub: 'user-op', email: 'operator@example.test', roles: [CONFIG.admin.operatorRoles[0]] })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-kid' }).setIssuer(CONFIG.auth.jwtIssuer).setAudience('maestro').setIssuedAt().setExpirationTime('5m')
      .sign(createPrivateKey(signingPrivatePem));
    const res = await fetch(`${base}/admin/v1/users/sessions/revoke`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ email: 'person@example.test' })
    });
    expect((await res.json()).ended).toBe(2);
    const entries = (await db.store.audit.latest(20)).filter((e) => e.action === 'session.revoke');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ method: 'POST', path: '/admin/v1/users/sessions/revoke', principalSubject: 'user-op', meta: { client: 'all', sessions: 2 } });
    const [event] = (await db.store.outbox.list()).filter((e: any) => e.type === 'SessionsRevoked') as any[];
    expect(event.body).toEqual({ scope: 'all', sessions: 2 });
    expect(event.oversight_level).toBe('O0'); // a person's own act
  });

  it('records what a call ended when a later batch fails: an entry, an event and the count, and says it was cut short', async () => {
    for (let i = 0; i < 60; i++) await fixtures.session(db.store, { _id: `sess-${String(i).padStart(2, '0')}`, contactId: 'user-1', clientId: 'connector-a', context: {} });
    const real = db.store.sessions.endIn.bind(db.store.sessions);
    let calls = 0;
    const spy = vi.spyOn(db.store.sessions, 'endIn').mockImplementation((tx, id, at) => {
      // 50 sessions fill the first batch; the 51st is the second batch's first write, which fails.
      if (++calls === 51) throw new Error('the write failed');
      real(tx, id, at);
    });

    const failed = await call({ email: 'person@example.test', clientId: 'connector-a' });
    expect(failed.isError).toBe(true);
    expect(failed.text).toMatch(/Ended 50 of 60 sessions before a write failed: the act was cut short/);

    const ended = (await sessionsOf('user-1')).filter((s) => s.status === 'revoked');
    expect(ended).toHaveLength(50);
    const entries = (await db.store.audit.latest(20)).filter((e) => e.action === 'session.revoke');
    expect(entries).toHaveLength(1);
    expect(entries[0].meta).toMatchObject({ client: 'connector-a', sessions: 50, cutShort: true, of: 60 });
    const events = (await db.store.outbox.list()).filter((e: any) => e.type === 'SessionsRevoked') as any[];
    expect(events).toHaveLength(1);
    expect(events[0].body).toEqual({ scope: 'client', client: 'connector-a', sessions: 50 });

    // the next call ends the rest, with its own entry and event
    spy.mockRestore();
    expect((await call({ email: 'person@example.test', clientId: 'connector-a' })).body.ended).toBe(10);
    expect((await db.store.audit.latest(20)).filter((e) => e.action === 'session.revoke').map((e) => (e.meta as any).sessions).sort()).toEqual([10, 50]);
    expect((await db.store.outbox.list()).filter((e) => e.type === 'SessionsRevoked')).toHaveLength(2);
  });

  it('records nothing when the first batch fails, as nothing was ended', async () => {
    for (let i = 0; i < 3; i++) await fixtures.session(db.store, { _id: `sess-${i}`, contactId: 'user-1', clientId: 'connector-a', context: {} });
    const spy = vi.spyOn(db.store.sessions, 'endIn').mockImplementation(() => { throw new Error('the write failed'); });
    expect((await call({ email: 'person@example.test', clientId: 'connector-a' })).isError).toBe(true);
    spy.mockRestore();
    expect((await sessionsOf('user-1')).every((s) => s.status === 'active')).toBe(true);
    expect((await db.store.audit.latest(20)).filter((e) => e.action === 'session.revoke')).toEqual([]);
    expect((await db.store.outbox.list()).filter((e) => e.type === 'SessionsRevoked')).toEqual([]);
  });

  it('says so when it finds none, ends nothing and records no event, but leaves an entry with a count of 0', async () => {
    const web = await signIn('web');
    const { body } = await call({ email: 'person@example.test', clientId: 'connector-a' });
    expect(body.ended).toBe(0);
    expect(body.message).toMatch(/No active session found; nothing was ended/);
    expect((await refreshOutcome(web)).status).toBe(200);
    expect((await db.store.outbox.list()).filter((e) => e.type === 'SessionsRevoked')).toEqual([]);
    const entries = (await db.store.audit.latest(20)).filter((e) => e.action === 'session.revoke');
    expect(entries).toHaveLength(1);
    expect(entries[0].meta).toMatchObject({ client: 'connector-a', sessions: 0 });
  });

  it('a second call after the first finds none', async () => {
    await signIn('connector-a');
    expect((await call({ email: 'person@example.test', clientId: 'connector-a' })).body.ended).toBe(1);
    expect((await call({ email: 'person@example.test', clientId: 'connector-a' })).body.ended).toBe(0);
    expect((await db.store.outbox.list()).filter((e) => e.type === 'SessionsRevoked')).toHaveLength(1);
  });

  it('refuses an unknown person, an unknown client and an input that cannot be recorded, ending nothing', async () => {
    const s = await signIn('connector-a');
    expect(await call({ email: 'nobody@example.test' })).toMatchObject({ isError: true, text: expect.stringContaining('User not found') });
    expect(await call({ email: 'person@example.test', clientId: 'ghost' })).toMatchObject({ isError: true, text: expect.stringContaining('Client not found') });
    expect(await call({ email: 'person@example.test', clientId: 'a client with spaces' })).toMatchObject({ isError: true });
    expect(await call({})).toMatchObject({ isError: true, text: expect.stringContaining('email is required') });
    expect((await refreshOutcome(s)).status).toBe(200);
  });

  it('declares the event with tokens only: a client and a count, never a session id, an email or a sentence', () => {
    const schema = RECORD_TYPES.get(typeKey('SessionsRevoked', 1))!;
    expect(schema.safeParse({ scope: 'client', client: 'connector-a', sessions: 2 }).success).toBe(true);
    expect(schema.safeParse({ scope: 'all', sessions: 1 }).success).toBe(true);
    expect(schema.safeParse({ scope: 'client', sessions: 2 }).success).toBe(false);
    expect(schema.safeParse({ scope: 'all', client: 'web', sessions: 2 }).success).toBe(false);
    expect(schema.safeParse({ scope: 'all', sessions: 0 }).success).toBe(false);
    expect(schema.safeParse({ scope: 'client', client: 'a b', sessions: 1 }).success).toBe(false);
    expect(schema.safeParse({ scope: 'all', sessions: 1, email: 'person@example.test' }).success).toBe(false);
  });
});

// --- AC-5 -------------------------------------------------------------------------------------------

describe('AC-5 · the answer says an issued access token stays good, and for how long', () => {
  it('names the deployment\'s access token lifetime in minutes, and the token indeed still verifies', async () => {
    const s = await signIn('connector-a');
    const { body } = await call({ email: 'person@example.test', clientId: 'connector-a' });
    expect(body.accessTokenLifetimeMinutes).toBe(Math.ceil(CONFIG.oauth.accessTokenTtlSec / 60));
    expect(body.message).toContain(`${body.accessTokenLifetimeMinutes} minutes`);
    expect(body.message).toMatch(/Access tokens already issued are not recalled: each stays good until it expires/);
    expect((await refreshOutcome(s)).error).toBe('invalid_grant');
  });

  it('follows the lifetime the deployment has, and says it when it found none too', async () => {
    const admin = createAdminService({ store: db.store, record, lifetimes: { accessTokenTtlSec: 600, refreshTokenTtlSec: CONFIG.oauth.refreshTokenTtlSec } });
    const ctx = { actor: { principal: record.accountable!, kind: 'human' as const, seat: 'operator' as const }, correlation_id: 'c-1' };
    const none = await admin.revokeSessions({ email: 'person@example.test' }, ctx);
    expect(none).toMatchObject({ ended: 0, accessTokenLifetimeMinutes: 10 });
    expect(none.message).toContain('at most 10 minutes');
  });

  it('leaves a web client\'s own access token verifiable until it expires', async () => {
    const web = await signIn('web');
    await call({ email: 'person@example.test', clientId: 'web' });
    await expect(verifyOwnToken(web.accessToken)).resolves.toMatchObject({ azp: 'web' });
    expect((await refreshOutcome(web)).error).toBe('invalid_grant');
  });
});
