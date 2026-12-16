/**
 * The served routes, not the functions behind them: the real server (`src/server.ts`) is started on a table
 * of the test's own, and asked over HTTP. `server.ts` boots and listens on import, so it runs as a child
 * process, as `npm run dev` does.
 *
 * What it holds (US-0381 AC-3): `/.well-known/oauth-authorization-server` answers on a deployment that does
 * not turn the service's own MCP transport on, and what stays off with it — the protected-resource document
 * and the transport — answers 404.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { createDynamoClient } from '../src/db/client.js';
import { deleteTable, ensureTable } from '../src/db/table.js';
import { LOCAL_ENDPOINT } from './helpers/store.js';

const ISSUER = 'https://id.example.test';

const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});

interface Running { base: string; stop(): Promise<void> }
const running: Running[] = [];

async function start(mcpEnabled: boolean): Promise<Running> {
  const tableName = `identity-test-${randomBytes(6).toString('hex')}`;
  const client = createDynamoClient({ endpoint: LOCAL_ENDPOINT, region: 'local' });
  await ensureTable(client, tableName);
  const port = await freePort();
  let output = '';
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: {
      ...process.env,
      PORT: String(port),
      TABLE_NAME: tableName,
      DYNAMODB_ENDPOINT: LOCAL_ENDPOINT,
      AWS_REGION: 'local',
      AWS_ACCESS_KEY_ID: 'local',
      AWS_SECRET_ACCESS_KEY: 'local',
      AUTH_JWT_ISSUER: ISSUER,
      OAUTH_KEY_PASSPHRASE: 'test-passphrase',
      MCP_HTTP_ENABLED: String(mcpEnabled),
      RECORD_SINK: 'off'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout?.on('data', (d) => (output += d));
  child.stderr?.on('data', (d) => (output += d));
  const base = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (child.exitCode === null) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill('SIGTERM');
      await exited;
    }
    await deleteTable(client, tableName);
  };

  const deadline = Date.now() + 45_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`the server exited (${child.exitCode}) before it answered:\n${output}`);
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) { await stop(); throw new Error(`the server did not answer in 45s:\n${output}`); }
    await new Promise((r) => setTimeout(r, 250));
  }
  const handle = { base, stop };
  running.push(handle);
  return handle;
}

afterAll(async () => { await Promise.all(running.map((r) => r.stop())); });

describe('the served RFC 8414 document (US-0381 AC-3)', () => {
  it('is answered where the MCP transport is off, and what stays off answers 404', async () => {
    const { base } = await start(false);

    const res = await fetch(`${base}/.well-known/oauth-authorization-server`);
    expect(res.status).toBe(200);
    const doc = await res.json();
    expect(doc).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth2/authorize`,
      token_endpoint: `${ISSUER}/oauth2/token`,
      revocation_endpoint: `${ISSUER}/oauth2/revoke`,
      code_challenge_methods_supported: ['S256'],
      resource_indicators_supported: true
    });
    expect(doc.token_endpoint_auth_methods_supported).toContain('none');
    expect(doc).not.toHaveProperty('registration_endpoint');
    expect(doc).not.toHaveProperty('client_id_metadata_document_supported');
    expect(doc).not.toHaveProperty('scopes_supported');

    // The transport's own documents and endpoint are not served.
    expect((await fetch(`${base}/.well-known/oauth-protected-resource`)).status).toBe(404);
    expect((await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(404);
    // The OpenID document is served, as before.
    expect((await fetch(`${base}/.well-known/openid-configuration`)).status).toBe(200);
  }, 60_000);

  it('is the same document, with the admin scopes, where the transport is on', async () => {
    const { base } = await start(true);
    const doc = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(doc.token_endpoint_auth_methods_supported).toContain('none');
    expect(doc.scopes_supported).toContain('admin');
    expect((await fetch(`${base}/.well-known/oauth-protected-resource`)).status).toBe(200);
  }, 60_000);
});
