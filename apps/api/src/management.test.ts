import { expect, it } from 'vitest';
import { MANAGEMENT_PATH, managementTools, type PublicationSettings } from '@mote/protocol';
import { createApiWorker, type Env } from './index.js';
import { managedEnv } from './test-catalog.js';

const root = 'https://mote.pub';
const owner = createApiWorker(async () => ({ kind: 'user', subject: 'fixture-owner' }));
const fixture = async () => ({
  ...(await managedEnv()),
  VIEWER_BASE_URL: root,
  MOTE_SITE_DOMAIN: 'mote.pub',
  MOTE_AUTH_MODE: 'cloudflare-access',
  MOTE_STORAGE_MODE: 'managed',
  MOTE_ACCESS_WRITES: 'enabled',
  MOTE_SITE_ALIASES: 'write',
  MOTE_MANAGEMENT_SUBJECT: 'fixture-owner',
  MOTE_MANAGEMENT_MODE: 'write',
  MOTE_PUBLISHERS: JSON.stringify({
    spaceId: 'personal',
    actors: {
      'user:fixture-owner': 'alice',
      'service:fixture-owner': 'machine',
      token: 'static',
      'user:other': 'bob',
    },
  }),
});
function post(body: unknown, path = MANAGEMENT_PATH) {
  return new Request(root + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
const target = { kind: 'document', id: '2'.repeat(16) };
async function document(env: Env, id: string) {
  await env
    .CATALOG!.prepare(
      "INSERT INTO publications(kind,public_id,space_id,layout,state,archived) VALUES ('document',?,'personal','legacy','active',1)",
    )
    .bind(id)
    .run();
}
async function rest(env: Env, request: unknown, status = 200) {
  const response = await owner.fetch(post(request), env);
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return response.json<PublicationSettings>();
}
function rpc(env: Env, name?: string, args?: unknown) {
  const params = name ? { name, arguments: args } : {};
  return owner
    .fetch(
      post(
        { id: 1, jsonrpc: '2.0', method: name ? 'tools/call' : 'tools/list', params },
        '/api/mcp',
      ),
      env,
    )
    .then((r) =>
      r.json<{
        result: {
          tools: { name: string }[];
          structuredContent: PublicationSettings;
          isError?: boolean;
          content: { text: string }[];
        };
        error?: { code: number };
      }>(),
    );
}
it('denies management before reading the body for untrusted origins, users, services, tokens and configurations', async () => {
  const env = await fixture();
  for (const worker of [
    createApiWorker(async () => null),
    createApiWorker(async () => ({ kind: 'service', subject: 'fixture-owner' })),
    createApiWorker(async () => ({ kind: 'user', subject: 'other' })),
    createApiWorker(async () => ({ kind: 'token' })),
  ]) {
    const req = post({ action: 'settings', ...target });
    expect([401, 403]).toContain((await worker.fetch(req, env)).status);
    expect(req.bodyUsed).toBe(false);
  }
  for (const diff of [
    { MOTE_MANAGEMENT_MODE: 'off' },
    { MOTE_MANAGEMENT_MODE: 'invalid' },
    { MOTE_MANAGEMENT_SUBJECT: undefined },
    { MOTE_MANAGEMENT_SUBJECT: 'other' },
    { VIEWER_BASE_URL: 'https://test.mote.pub' },
    { MOTE_STORAGE_MODE: 'migrating' },
    { MOTE_STORAGE_MODE: 'r2' },
    { MOTE_AUTH_MODE: 'token' },
  ]) {
    const req = post({ action: 'settings', ...target });
    expect((await owner.fetch(req, { ...env, ...diff })).status).toBe(403);
    expect(req.bodyUsed).toBe(false);
  }
  const cross = post({});
  cross.headers.set('Origin', 'https://weekly.mote.pub');
  expect((await owner.fetch(cross, env)).status).toBe(403);
  expect(cross.bodyUsed).toBe(false);
  expect((await owner.fetch(post({}, MANAGEMENT_PATH + '?action=lock'), env)).status).toBe(400);
  await rest(env, { ...target, action: 'password', revision: 1, password: 'x'.repeat(9000) }, 400);
  await rest(env, { ...target, action: 'settings', actorId: 'alice' }, 400);
  const wrongType = post({ action: 'settings', ...target });
  wrongType.headers.set('content-type', 'text/plain');
  expect((await owner.fetch(wrongType, env)).status).toBe(400);
  expect(wrongType.bodyUsed).toBe(false);
});
it('only advertises enabled owner tools and checks each call independently', async () => {
  const env = await fixture();
  const tools = async (e: Env) => (await rpc(e)).result.tools.map((t) => t.name);
  expect(await tools(env)).toHaveLength(13);
  const read = { ...env, MOTE_MANAGEMENT_MODE: 'read' };
  expect(await tools(read)).toHaveLength(5);
  expect(await tools({ ...env, MOTE_MANAGEMENT_MODE: undefined })).toHaveLength(4);
  expect(await tools({ ...env, MOTE_SITE_ALIASES: 'read' })).not.toContain('check_site_subdomain');
  expect(await tools({ ...env, MOTE_ACCESS_WRITES: undefined })).not.toContain(
    'set_publication_password',
  );
  for (const tool of managementTools.slice(1))
    expect((await rpc(read, tool.name, {})).result.isError).toBe(true);
  await rest(read, { ...target, action: 'lock', revision: 1 }, 403);
  await rest(
    { ...env, MOTE_ACCESS_WRITES: undefined },
    { ...target, action: 'lock', revision: 1 },
    403,
  );
  await rest(
    { ...env, MOTE_SITE_ALIASES: 'read' },
    { kind: 'site', id: 'a'.repeat(20), action: 'check-subdomain', subdomain: 'weekly' },
    403,
  );
  await document(env, target.id);
  expect((await rest(read, { ...target, action: 'settings' })).actions).toEqual([]);
  await rest(
    {
      ...env,
      MOTE_PUBLISHERS: JSON.stringify({
        spaceId: 'other',
        actors: { 'user:fixture-owner': 'alice' },
      }),
    },
    { ...target, action: 'settings' },
    404,
  );
});
it('manages a legacy document across REST and remote MCP without disclosing credentials', async () => {
  const env = await fixture();
  const target = { kind: 'document', id: '3'.repeat(16) };
  await document(env, target.id);
  const locked = await rpc(env, 'set_publication_password', {
    ...target,
    revision: 1,
    passwordMode: 'pending',
  });
  expect(locked.result.structuredContent).toMatchObject({
    revision: 2,
    access: { mode: 'pending' },
    changed: true,
  });
  expect((await rest(env, { ...target, action: 'lock', revision: 2 })).changed).toBe(false);
  const secret = 'private test only';
  const manual = { ...target, action: 'password', revision: 2, password: secret };
  for (const args of [manual, { ...target, revision: 2, passwordMode: 'generate' }])
    expect((await rpc(env, 'set_publication_password', args)).error?.code).toBe(-32602);
  const changed = await rest(env, manual);
  expect(changed.access.mode).toBe('password');
  expect(JSON.stringify(changed)).not.toContain(secret);
  await rest(env, { ...target, action: 'lock', revision: 3 }, 409);
  const reset = await rpc(env, 'set_publication_password', {
    ...target,
    revision: 3,
    passwordMode: 'generate',
    allowPasswordInChat: true,
  });
  const generated = reset.result.structuredContent.generatedPassword!;
  expect(generated).toHaveLength(32);
  expect(JSON.stringify(reset.result.content)).not.toContain(generated);
  const check = await rpc(env, 'get_publication_settings', target);
  expect(JSON.stringify(check)).not.toContain(generated);
  expect(check.result.structuredContent.actions).not.toContain('password');
  expect((await rest(env, { ...target, revision: 4, action: 'revoke' })).access.mode).toBe(
    'password',
  );
  const expiresAt = '2099-03-01T09:00:00+08:00';
  const expiry = await rpc(env, 'set_publication_expiry', { ...target, revision: 5, expiresAt });
  expect(expiry.result.structuredContent.access).toEqual({
    mode: 'password',
    expiresAt: '2099-03-01T01:00:00.000Z',
  });
  expect((await rest(env, { ...target, action: 'expiry', revision: 6, expiresAt })).changed).toBe(
    false,
  );
  expect((await rest(env, { ...target, action: 'remove-password', revision: 6 })).access).toEqual({
    mode: 'link',
    expiresAt: '2099-03-01T01:00:00.000Z',
  });
  await rest(env, { ...target, action: 'clear-expiry', revision: 7 });
  expect((await rest(env, { ...target, action: 'clear-expiry', revision: 8 })).changed).toBe(false);
  await rest(env, { ...target, action: 'revoke', revision: 8 }, 409);
  const rows = await env.CATALOG.prepare(
    'SELECT * FROM operations WHERE publication_id=(SELECT id FROM publications WHERE public_id=?)',
  )
    .bind(target.id)
    .all();
  expect(rows.results).toHaveLength(7);
  expect(rows.results.every((r) => r.actor_id === 'alice' && r.actor_kind === 'user')).toBe(true);
  expect(JSON.stringify(rows)).not.toContain(secret);
  expect(JSON.stringify(rows)).not.toContain(generated);
});
it('retains site content, old name reservations and optimistic concurrency', async () => {
  const env = await fixture();
  const create = async () =>
    (await rpc(env, 'publish_html', { html: '<p>Fixture</p>' })).result
      .structuredContent as unknown as { siteId: string };
  const { siteId } = await create();
  const site = { kind: 'site', id: siteId };
  expect(
    (await rpc(env, 'check_site_subdomain', { siteId, subdomain: 'Weekly' })).result
      .structuredContent,
  ).toMatchObject({ available: true, current: false, subdomain: 'weekly' });
  const alias = { ...site, revision: 2, action: 'set-subdomain', subdomain: 'Weekly' };
  const named = await rest(env, alias);
  expect(named).toMatchObject({
    subdomain: 'weekly',
    customUrl: 'https://weekly.mote.pub',
    version: 1,
    revision: 3,
  });
  expect(await rest(env, alias, 409)).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
  expect((await rest(env, { ...alias, revision: 3 })).changed).toBe(false);
  const moved = await rpc(env, 'set_site_subdomain', {
    siteId,
    subdomain: 'new-week',
    revision: 3,
  });
  expect(moved.result.structuredContent.version).toBe(1);
  const other = await create();
  expect(await rest(env, { ...alias, id: other.siteId }, 409)).toMatchObject({
    error: { code: 'SUBDOMAIN_UNAVAILABLE' },
  });
  await rest(env, { ...alias, id: other.siteId, subdomain: 'taken-name' });
  expect(await rest(env, { ...alias, subdomain: 'taken-name', revision: 4 }, 409)).toMatchObject({
    error: { code: 'SUBDOMAIN_UNAVAILABLE' },
  });
  expect(await rest(env, { ...site, action: 'settings' })).toMatchObject({
    revision: 4,
    subdomain: 'new-week',
  });
  const results = await Promise.all(
    ['lock', 'remove-subdomain'].map((action) =>
      owner.fetch(post({ ...site, action, revision: 4 }), env),
    ),
  );
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const current = await rest(env, { ...site, action: 'settings' });
  expect(current).toMatchObject({ revision: 5, version: 1 });
  const detached = await rpc(env, 'remove_site_subdomain', { siteId, revision: 5 });
  expect(detached.result.structuredContent.subdomain).toBeNull();
  expect(detached.result.structuredContent.customUrl).toBeUndefined();
  expect(
    (
      await env.CATALOG.prepare('SELECT COUNT(*) AS n FROM deployments WHERE site_id=?')
        .bind(siteId)
        .first()
    )?.n,
  ).toBe(1);
});
it('renewal never restores a disabled site or resurrects expired sessions', async () => {
  const env = await fixture();
  const { siteId: id } = (await rpc(env, 'publish_html', { html: 'test' })).result
    .structuredContent as unknown as { siteId: string };
  const site = { kind: 'site', id };
  await env.CATALOG.prepare(
    "UPDATE publications SET state='disabled',expires_at=1,access_mode='pending' WHERE public_id=?",
  )
    .bind(id)
    .run();
  expect(await rest(env, { ...site, action: 'settings' })).toMatchObject({
    expired: true,
    state: 'disabled',
  });
  await rest(env, { ...site, action: 'remove-subdomain', revision: 2 }, 409);
  const renewed = await rest(env, { ...site, action: 'expiry', revision: 2, expiresIn: '1h' });
  expect(renewed).toMatchObject({ expired: false, state: 'disabled', access: { mode: 'pending' } });
  expect(
    (
      await env.CATALOG.prepare('SELECT access_revision FROM publications WHERE public_id=?')
        .bind(id)
        .first()
    )?.access_revision,
  ).toBe(2);
});
