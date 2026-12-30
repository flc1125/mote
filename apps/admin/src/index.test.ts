import { env } from 'cloudflare:workers';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createSite, prepareDraft, saveDraft, siteUpdateTarget, updateSite } from '@mote/storage';
import { aliasPolicy, generateSiteId, sha256Hex } from '@mote/core';
import api, { createApiWorker } from '../../api/src/index.js';
import siteWorker from '../../site/src/index.js';
import viewer from '../../viewer/src/index.js';
import { createAdminWorker } from './index.js';

const origin = 'https://admin.mote.pub';
const issuer = 'https://fixture.cloudflareaccess.com';
const id = '7Vk3mQ9x2NFaP4Ls';
const db = env.CATALOG;
const bindings = {
  DOCUMENTS: env.DOCUMENTS,
  CATALOG: db,
  MOTE_ACCESS_HOSTNAME: 'admin.mote.pub',
  MOTE_SITE_DOMAIN: 'mote.pub',
  MOTE_ACCESS_ISSUER: issuer,
  MOTE_ACCESS_AUD: 'admin-aud',
  MOTE_ADMIN_SUBJECT: 'owner-1',
  MOTE_SPACE_ID: 'personal',
  MOTE_CSRF_SECRET: 'test-only-key-for-admin-csrf-session-12345',
  MOTE_STORAGE_MODE: 'managed',
};
let keys: ReturnType<typeof createLocalJWKSet>;
let pair: Awaited<ReturnType<typeof generateKeyPair>>;
let jwt: string;
let csrf: string;
const worker = createAdminWorker(() => keys);
async function sign(overrides: JWTPayload = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer,
    sub: 'owner-1',
    type: 'app',
    aud: ['admin-aud'],
    iat: now,
    exp: now + 600,
    ...overrides,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'fake' })
    .sign(pair.privateKey);
}
function req(path: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Request(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'Cf-Access-Jwt-Assertion': jwt,
      Origin: origin,
      'Content-Type': 'application/json',
      'X-Mote-CSRF': csrf,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const send = (body: unknown, path = '/api/documents/update') =>
  worker.fetch(req(path, body), bindings);
const search = async (body: unknown = {}) => {
  const res = await send(body, '/api/documents/search');
  expect(res.status).toBe(200);
  return res.json<{
    items: {
      id: string;
      title: string;
      url: string;
      displayName: string;
      revision: number;
      jobId: number | null;
    }[];
    next: string | null;
  }>();
};
async function seed(docId: string, space = 'personal', state = 'active', layout = 'legacy') {
  await db
    .prepare(
      `INSERT INTO publications(kind,public_id,space_id,layout,state,title,filename,bytes,updated_at)
    VALUES ('document',?,?,?,?,'中文 Quarterly','weekly.md',1024,'2026-01-01T00:00:00.000Z')`,
    )
    .bind(docId, space, layout, state)
    .run();
}
beforeAll(async () => {
  pair = await generateKeyPair('RS256', { extractable: true });
  keys = createLocalJWKSet({
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'fake', alg: 'RS256' }],
  });
  jwt = await sign();
  const { TEST_SCHEMA } = env as unknown as { TEST_SCHEMA: string };
  await db.batch(
    TEST_SCHEMA.split(';')
      .filter((s) => s.trim())
      .map((s) => db.prepare(s)),
  );
});
beforeEach(async () => {
  await db.batch([
    db.prepare('UPDATE sites SET current_deployment=NULL'),
    ...[
      'reader_sessions',
      'reader_challenges',
      'publication_share_links',
      'publication_passwords',
      'site_aliases',
      'retired_previews',
      'cleanup_jobs',
      'document_versions',
      'document_asset_ids',
      'operations',
      'deployments',
      'sites',
      'publications',
    ].map((name) => db.prepare('DELETE FROM ' + name)),
  ]);
  await seed(id);
  const html = await (await worker.fetch(req('/'), bindings)).text();
  csrf = html.match(/name="csrf" content="([^"]+)"/)?.[1] ?? '';
});

it('only serves a private, non-embeddable shell to the verified owner', async () => {
  const res = await worker.fetch(req('/'), bindings);
  expect(res.status).toBe(200);
  expect(csrf).toBeTruthy();
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
  expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
  const html = await res.text();
  for (const secret of [jwt, id, bindings.MOTE_CSRF_SECRET, 'owner-1'])
    expect(html).not.toContain(secret);
  expect(html).toContain('发布库');
  expect(html).toContain('全部类型');
  expect(html).toContain('历史版本');
  expect(html).not.toMatch(/type="file"|<iframe|innerHTML/);
});

it('denies anonymous, invalid, expired, non-owner, service and publishing credentials before body or D1', async () => {
  const prepare = vi.fn();
  const denied = { ...bindings, CATALOG: { prepare } as unknown as D1Database };
  for (const token of [
    '',
    jwt + 'x',
    await sign({ iss: 'https://other.cloudflareaccess.com' }),
    await sign({ aud: 'api-aud' }),
    await sign({ aud: ['admin-aud', 'api-aud'] }),
    await sign({ exp: 1 }),
    await sign({ sub: 'someone-else' }),
    await sign({ sub: '', common_name: 'abc.access' }),
    await sign({ common_name: 'abc.access' }),
  ]) {
    const request = req(
      '/api/documents/search',
      {},
      {
        'Cf-Access-Jwt-Assertion': token,
        Authorization: 'Bearer example',
        'Cf-Access-Authenticated-User-Email': 'owner@example.invalid',
      },
    );
    const res = await worker.fetch(request, denied);
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(request.bodyUsed).toBe(false);
  }
  expect(prepare).not.toHaveBeenCalled();
  for (const url of [
    'https://mote.pub',
    'https://admin.mote.pub:8000',
    'http://admin.mote.pub',
    'https://evil.mote.pub',
  ]) {
    expect(
      (
        await worker.fetch(
          new Request(url, { headers: { 'Cf-Access-Jwt-Assertion': jwt } }),
          bindings,
        )
      ).status,
    ).toBe(403);
  }
  for (const field of [
    'MOTE_SPACE_ID',
    'MOTE_ADMIN_SUBJECT',
    'MOTE_ACCESS_AUD',
    'MOTE_CSRF_SECRET',
  ]) {
    expect((await worker.fetch(req('/'), { ...bindings, [field]: '' })).status).toBe(403);
  }
});

it('scopes all searches and resolves full links locally without fetching', async () => {
  await seed('2'.repeat(16), 'other');
  await seed('3'.repeat(16), 'personal', 'pending');
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  try {
    for (const q of [
      '',
      id,
      '中文',
      'quarterly',
      'WEEKLY.md',
      'https://mote.pub/' + id + '?source=link#heading',
    ]) {
      expect((await search({ q })).items).toMatchObject([{ id, url: 'https://mote.pub/' + id }]);
    }
    for (const q of [
      'https://wrong.invalid/' + id,
      'https://mote.pub/' + id.toLowerCase(),
      '%',
      '_',
      "' OR 1=1 --",
    ])
      expect((await search({ q })).items).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});
it('uses a stable tie breaker and rejects invalid cursors', async () => {
  for (const char of '23456789ABCDEFGHJKLMNPQRST') await seed(char.repeat(16));
  const first = await search();
  expect(first.items).toHaveLength(20);
  const next = await search({ cursor: first.next });
  expect(next.next).toBeNull();
  expect(new Set([...first.items, ...next.items].map((row) => row.id)).size).toBe(27);
  expect((await send({ cursor: 'invalid' }, '/api/documents/search')).status).toBe(400);
});
it('checks exact origin and session CSRF before reading input and locks writes during migration', async () => {
  const invalidHeaders: Record<string, string>[] = [
    { Origin: 'https://site.mote.pub' },
    { Origin: 'null' },
    { Origin: '' },
    { 'X-Mote-CSRF': '' },
    { 'Cf-Access-Jwt-Assertion': await sign({ jti: 'different-session' }) },
  ];
  for (const headers of invalidHeaders) {
    const request = req('/api/documents/update', { action: 'archive', id, revision: 1 }, headers);
    expect((await worker.fetch(request, bindings)).status).toBe(403);
    expect(request.bodyUsed).toBe(false);
  }
  const request = req('/api/documents/update', { action: 'archive', id, revision: 1 });
  expect(
    (await worker.fetch(request, { ...bindings, MOTE_STORAGE_MODE: 'migrating' })).status,
  ).toBe(403);
  expect(request.bodyUsed).toBe(false);
});

it('keeps edits private, preserves public content and detects stale revisions', async () => {
  const key = 'documents/' + id + '/document.md';
  await env.DOCUMENTS.put(key, '# Original');
  const edit = {
    action: 'edit',
    id,
    revision: 1,
    displayName: '团队周报',
    note: '<script>fake</script>',
  };
  expect((await send(edit)).status).toBe(200);
  expect((await send(edit)).status).toBe(409);
  expect((await search({ q: '周报' })).items).toMatchObject([
    {
      id,
      displayName: edit.displayName,
      title: '中文 Quarterly',
      note: edit.note,
      url: 'https://mote.pub/' + id,
      revision: 2,
    },
  ]);
  expect((await send({ id, revision: 2, action: 'favorite', value: true })).status).toBe(200);
  expect((await search({ favorite: true })).items).toHaveLength(1);
  expect((await send({ id, revision: 3, action: 'archive', value: true })).status).toBe(200);
  expect((await search()).items).toEqual([]);
  expect((await search({ archived: true })).items).toMatchObject([
    { id, state: 'active', archived: true },
  ]);
  expect((await send({ id, revision: 4, action: 'archive', value: false })).status).toBe(200);
  expect(await (await env.DOCUMENTS.get(key))!.text()).toBe('# Original');
  expect(await db.prepare('SELECT COUNT(*) AS n FROM operations').first()).toEqual({ n: 4 });
});

it('requires confirmation, protects other spaces and retries only the authorized cleanup', async () => {
  const other = '9'.repeat(16);
  await seed(other, 'other');
  for (const confirmId of [undefined, '', other]) {
    expect((await send({ action: 'delete', id, revision: 1, confirmId })).status).toBe(400);
  }
  expect((await send({ action: 'delete', id: other, revision: 1, confirmId: other })).status).toBe(
    409,
  );
  expect((await send({ action: 'disable', id, revision: 1 })).status).toBe(200);
  expect((await search({ state: 'disabled' })).items).toHaveLength(1);
  expect((await send({ action: 'restore', id, revision: 2 })).status).toBe(200);
  const key = 'documents/' + id + '/document.md';
  await env.DOCUMENTS.put(key, '# original');
  const losing = {
    ...bindings,
    DOCUMENTS: {
      list: async () => {
        throw new Error('R2 unavailable');
      },
    } as unknown as R2Bucket,
  };
  const deletion = { action: 'delete', id, revision: 3, confirmId: id };
  const res = await worker.fetch(req('/api/documents/update', deletion), losing);
  expect(res.status).toBe(202);
  expect(await res.json()).toMatchObject({ pending: true });
  expect((await send(deletion)).status).toBe(409);
  const { items } = await search({ state: 'deleting' });
  expect(items).toMatchObject([
    {
      id,
      state: 'deleting',
      jobState: 'failed',
      attempts: 1,
      revision: 4,
      jobId: expect.any(Number),
    },
  ]);
  const jobId = items[0]!.jobId;
  expect((await send({ action: 'retry', id: other, revision: 4, jobId })).status).toBe(409);
  expect(await env.DOCUMENTS.head(key)).not.toBeNull();
  expect((await send({ action: 'retry', id, revision: 4, jobId })).status).toBe(200);
  expect(await env.DOCUMENTS.head(key)).toBeNull();
  expect((await search()).items).toHaveLength(0);
  expect((await send({ action: 'restore', id, revision: 5 })).status).toBe(409);
});

it('reads sizes from the scoped manifest without exposing references or trusting client keys', async () => {
  const other = '9'.repeat(16);
  await seed(other, 'other');
  const details = (id: string) =>
    send({ id, revision: 1, layout: 'managed' }, '/api/documents/details');
  const manifest = {
    version: 1,
    id,
    createdAt: '2026-10-01T00:00:00.000Z',
    source: { name: 'weekly.md', size: 1000, sha256: 'a'.repeat(64) },
    assets: [
      {
        id: 'Aq8K3pLm92Xq',
        size: 24,
        contentType: 'image/png',
        references: ['./hidden.png'],
        sha256: 'b'.repeat(64),
      },
    ],
  };
  const key = 'documents/' + id + '/manifest.json';
  await env.DOCUMENTS.put(key, JSON.stringify(manifest));
  expect(await (await details(id)).json()).toEqual({
    markdownBytes: 1000,
    assetBytes: 24,
    assetCount: 1,
  });
  expect((await details(other)).status).toBe(409);
  await env.DOCUMENTS.put(key, JSON.stringify({ ...manifest, id: other }));
  expect((await details(id)).status).toBe(503);
});

it('permits read-only migration, rejects invalid configurations and never uploads', async () => {
  const readOnly = { ...bindings, MOTE_STORAGE_MODE: 'migrating' };
  const shell = await worker.fetch(req('/'), readOnly);
  expect(await shell.text()).toContain('data-writable="false"');
  const list = await worker.fetch(req('/api/documents/search', {}), readOnly);
  expect(list.status).toBe(200);
  expect(list.headers.get('Access-Control-Allow-Origin')).toBeNull();
  expect(list.headers.get('Cache-Control')).toBe('no-store');
  expect((await worker.fetch(req('/'), { ...bindings, MOTE_STORAGE_MODE: 'r2' })).status).toBe(403);
  for (const field of ['CATALOG', 'DOCUMENTS']) {
    expect((await worker.fetch(req('/'), { ...bindings, [field]: undefined })).status).toBe(503);
  }
  expect((await send({}, '/api/v1/publish')).status).toBe(404);
  expect((await worker.fetch(req('/api/documents/update'), bindings)).status).toBe(404);
  const request = req('/api/documents/search', {}, { Origin: 'https://site.mote.pub' });
  expect((await worker.fetch(request, bindings)).status).toBe(403);
  expect(request.bodyUsed).toBe(false);
});
it('rejects malformed writes without touching the catalog', async () => {
  for (const value of [
    [],
    null,
    'text',
    { action: 'archive', id, revision: 1, value: 1 },
    { action: 'edit', id, revision: 1, displayName: 'x', note: 'x'.repeat(4001) },
    { action: 'edit', id, revision: 1, displayName: 'x', note: 'x'.repeat(32768) },
    { action: 'retry', id, revision: 1, jobId: -1 },
    { action: 'delete', id: '../documents', revision: 1, confirmId: '../documents' },
    { action: 'disable', id, revision: 1.5 },
  ]) {
    const response = await send(value);
    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  }
  expect((await search()).items).toMatchObject([{ id, revision: 1 }]);
});

it('manages an automation publication through the public viewer without changing its contents', async () => {
  const form = new FormData();
  form.append(
    'document',
    new File(['# Automation report'], 'report.md', { type: 'text/markdown' }),
  );
  form.append('manifest', JSON.stringify({ version: 1, entry: 'report.md', assets: [] }));
  const response = await api.fetch(
    new Request('https://mote.pub/api/v1/publish', {
      method: 'POST',
      headers: { Authorization: 'Bearer fixture-only' },
      body: form,
    }),
    {
      CATALOG: db,
      DOCUMENTS: env.DOCUMENTS,
      MOTE_STORAGE_MODE: 'managed',
      VIEWER_BASE_URL: 'https://mote.pub',
      MOTE_TOKEN: 'fixture-only',
      MOTE_PUBLISHERS: JSON.stringify({ spaceId: 'personal', actors: { token: 'automation' } }),
    },
  );
  expect(response.status).toBe(201);
  const { id: published, url } = await response.json<{ id: string; url: string }>();
  const read = () => viewer.fetch(new Request(url), bindings);
  const original = await (await read()).text();
  expect(original).toContain('Automation report');
  const { items } = await search({ q: url });
  expect(items).toMatchObject([{ id: published, title: 'Automation report', revision: 2 }]);
  const update = (revision: number, action: string, fields: Record<string, unknown> = {}) =>
    send({ id: published, revision, action, ...fields });
  expect((await update(2, 'edit', { displayName: 'internal', note: 'private' })).status).toBe(200);
  expect(await (await read()).text()).toBe(original);
  expect((await update(3, 'disable')).status).toBe(200);
  expect((await read()).status).toBe(404);
  expect((await update(4, 'restore')).status).toBe(200);
  expect(await (await read()).text()).toBe(original);
  expect((await update(5, 'delete', { confirmId: published })).status).toBe(200);
  expect((await read()).status).toBe(404);
  expect(
    (await env.DOCUMENTS.list({ prefix: 'managed/documents/' + published + '/' })).objects,
  ).toHaveLength(0);
});

it('allows only the authenticated owner with a session-bound same-origin request to roll back a site', async () => {
  const actor = { spaceId: 'personal', actorId: 'builder', actorKind: 'service' } as const;
  const path = '/api/sites/rollback';
  const bucket = bindings.DOCUMENTS;
  async function files(text: string) {
    const bytes = new TextEncoder().encode(text);
    return [
      {
        path: 'index.html',
        bytes,
        contentType: 'text/html' as const,
        size: bytes.length,
        sha256: await sha256Hex(bytes),
      },
    ];
  }
  const { siteId, deploymentId } = await createSite(
    db,
    bucket,
    actor,
    'mote.pub',
    crypto.randomUUID(),
    await files('old'),
  );
  const target = await siteUpdateTarget(db, actor, 'mote.pub', siteId);
  await updateSite(db, bucket, target!, crypto.randomUUID(), await files('new'));
  const input = { siteId, deploymentId, revision: target!.revision + 1 };
  const restricted: Record<string, string>[] = [
    { 'Cf-Access-Jwt-Assertion': '', Authorization: 'Bearer token' },
    { 'Cf-Access-Jwt-Assertion': await sign({ sub: 'user-2' }) },
    { 'Cf-Access-Jwt-Assertion': await sign({ sub: '', common_name: 'service.access' }) },
    { 'Cf-Access-Jwt-Assertion': await sign({ aud: 'api-aud' }) },
    { Origin: 'https://' + siteId + '.mote.pub' },
    { 'X-Mote-CSRF': '' },
  ];
  for (const headers of restricted) {
    const request = req(path, input, headers);
    expect((await worker.fetch(request, bindings)).status).toBe(403);
    expect(request.bodyUsed).toBe(false);
  }
  expect(
    (await worker.fetch(req(path, input), { ...bindings, MOTE_STORAGE_MODE: 'migrating' })).status,
  ).toBe(403);
  expect((await worker.fetch(req(path), bindings)).status).toBe(404);
  for (const diff of [
    { siteId: 'bad' },
    { deploymentId: 'bad' },
    { revision: '1' },
    { revision: 0 },
  ]) {
    expect((await send({ ...input, ...diff }, path)).status).toBe(400);
  }
  expect((await send({ ...input, revision: input.revision - 1 }, path)).status).toBe(409);
  const res = await send(input, path);
  expect(res.status).toBe(200);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  expect(await res.json()).toMatchObject({
    siteId,
    deploymentId,
    version: 1,
    revision: input.revision + 1,
  });
  expect((await send(input, path)).status).toBe(409);
});

async function versionedSite(spaceId = 'personal', domain = 'mote.pub') {
  const actor = { spaceId, actorKind: 'service', actorId: 'bot' } as const;
  const bytes = new TextEncoder().encode('<h1>Demo</h1>');
  const files = [
    {
      bytes,
      path: 'index.html',
      contentType: 'text/html' as const,
      size: bytes.length,
      sha256: await sha256Hex(bytes),
    },
  ];
  const site = await createSite(db, bindings.DOCUMENTS, actor, domain, crypto.randomUUID(), files);
  async function publishNext() {
    const target = await siteUpdateTarget(db, actor, domain, site.siteId);
    return updateSite(db, bindings.DOCUMENTS, target!, crypto.randomUUID(), files);
  }
  const current = await publishNext();
  return { ...site, current: current!.deploymentId, publishNext };
}
const list = async (input: unknown = {}) => {
  const response = await send(input, '/api/publications/search');
  expect(response.status).toBe(200);
  return (await response.json<{ items: { id: string; jobId: number; revision: number }[] }>())
    .items;
};
it('searches both kinds in this space, filters, archives and restores without altering snapshots', async () => {
  const { siteId, url } = await versionedSite();
  const foreign = await versionedSite('other');
  await versionedSite('personal', 'elsewhere.test');
  const update = (revision: number, action: string, data = {}) =>
    send({ id: siteId, revision, action, ...data }, '/api/sites/update');
  expect((await list()).map((x) => x.id)).toEqual([siteId, id]);
  expect(await list({ kind: 'document' })).toMatchObject([{ id }]);
  expect(await list({ q: 'Quarterly' })).toMatchObject([{ id }]);
  expect((await search()).items).toHaveLength(1);
  expect(await list({ kind: 'site' })).toMatchObject([
    { id: siteId, kind: 'site', url, version: 2, fileCount: 1 },
  ]);
  expect((await send({ kind: 'unknown' }, '/api/publications/search')).status).toBe(400);
  expect((await update(3, 'edit', { displayName: '中文 Demo', note: 'private' })).status).toBe(200);
  for (const q of ['demo', siteId, url, url + '/docs/?v=2', new URL(url).hostname])
    expect(await list({ q })).toMatchObject([{ id: siteId, displayName: '中文 Demo' }]);
  for (const q of [
    foreign.url,
    url + '.example',
    'https://evil@' + siteId + '.mote.pub',
    'http://' + siteId + '.mote.pub',
  ])
    expect(await list({ q })).toEqual([]);
  expect((await update(4, 'favorite', { value: true })).status).toBe(200);
  expect(await list({ favorite: true })).toMatchObject([{ id: siteId }]);
  expect((await update(5, 'archive', { value: true })).status).toBe(200);
  expect(await list({ kind: 'site' })).toEqual([]);
  expect((await update(6, 'disable')).status).toBe(200);
  expect(await list({ archived: true, state: 'disabled' })).toMatchObject([
    { id: siteId, archived: true },
  ]);
  expect((await update(7, 'restore')).status).toBe(200);
  expect(await list({ archived: true })).toMatchObject([
    { id: siteId, state: 'active', url, version: 2 },
  ]);
  expect((await update(8, 'delete', { confirmId: siteId })).status).toBe(400);
  expect((await update(8, 'delete', { confirmId: siteId, scope: 'site' })).status).toBe(200);
  expect(await list({ archived: true })).toEqual([]);
  expect(await list()).toMatchObject([{ id }]);
});

it('requires owner, session, origin and revision for scoped version removal and retries', async () => {
  const { siteId, deploymentId, current } = await versionedSite();
  const path = '/api/sites/delete-version';
  const input = {
    siteId,
    deploymentId,
    revision: 3,
    confirmId: deploymentId,
    confirmSiteId: siteId,
  };
  for (const route of [
    path,
    '/api/sites/retry-version',
    '/api/sites/update',
    '/api/sites/details',
    '/api/publications/search',
  ]) {
    for (const headers of [
      { 'Cf-Access-Jwt-Assertion': await sign({ sub: 'other' }) },
      { Origin: 'https://' + siteId + '.mote.pub' },
      { 'X-Mote-CSRF': '' },
    ] as Record<string, string>[]) {
      const request = req(route, input, headers);
      expect((await worker.fetch(request, bindings)).status).toBe(403);
      expect(request.bodyUsed).toBe(false);
    }
    if (route.endsWith('search') || route.endsWith('details')) continue;
    expect(
      (await worker.fetch(req(route, input), { ...bindings, MOTE_STORAGE_MODE: 'migrating' }))
        .status,
    ).toBe(403);
  }
  const versions = async (revision: number) => {
    const res = await send({ id: siteId, revision }, '/api/sites/details');
    expect(res.status).toBe(200);
    return (await res.json<{ versions: { previewUrl: string | null; jobId: number }[] }>())
      .versions;
  };
  const initial = await versions(3);
  expect(initial).toMatchObject([
    { version: 2, current: true },
    { version: 1, current: false },
  ]);
  expect(await list({ q: initial[1]!.previewUrl })).toMatchObject([{ id: siteId }]);
  expect((await send({ ...input, confirmId: current }, path)).status).toBe(400);
  expect((await send({ ...input, deploymentId: current, confirmId: current }, path)).status).toBe(
    409,
  );
  const broken = {
    list: async () => {
      throw new Error('R2 offline');
    },
  } as unknown as R2Bucket;
  expect((await worker.fetch(req(path, input), { ...bindings, DOCUMENTS: broken })).status).toBe(
    202,
  );
  expect((await send(input, path)).status).toBe(409);
  expect((await send({ ...input, revision: 4 }, '/api/sites/rollback')).status).toBe(409);
  const deleting = await versions(4);
  expect(deleting[1]).toMatchObject({ state: 'deleting', previewUrl: null, jobState: 'failed' });
  const retry = { ...input, revision: 4, jobId: deleting[1]!.jobId };
  expect((await send({ ...retry, id: siteId, action: 'retry' }, '/api/sites/update')).status).toBe(
    409,
  );
  expect((await send(retry, '/api/sites/retry-version')).status).toBe(200);
  expect(await versions(4)).toMatchObject([{ version: 2, current: true }]);
  expect(await list({ q: initial[1]!.previewUrl })).toEqual([]);
});

it('paginates a large history and finishes an archived site cleanup across requests', async () => {
  const { siteId } = await versionedSite();
  await db.batch(
    Array.from({ length: 100 }, (_, i) =>
      db
        .prepare(
          `INSERT INTO deployments
    (site_id,deployment_id,actor_id,preview_id,version,state,manifest_key)
    VALUES(?,?,'builder',?,?,'committed','fixture')`,
        )
        .bind(siteId, generateSiteId(), generateSiteId(), 3 + i),
    ),
  );
  const readPage = async (before?: number) => {
    const res = await send({ id: siteId, revision: 3, before }, '/api/sites/details');
    expect(res.status).toBe(200);
    return res.json<{ versions: { version: number }[]; next: number }>();
  };
  const first = await readPage();
  expect(first.versions).toHaveLength(20);
  expect(first.next).toBe(83);
  expect((await readPage(first.next)).versions[0]?.version).toBe(82);
  const path = '/api/sites/update';
  await send({ id: siteId, revision: 3, action: 'archive', value: true }, path);
  expect((await send({ id: siteId, revision: 3 }, '/api/sites/details')).status).toBe(409);
  expect(
    (
      await send(
        { id: siteId, revision: 4, action: 'delete', scope: 'site', confirmId: siteId },
        path,
      )
    ).status,
  ).toBe(202);
  const jobs = await list({ state: 'deleting' });
  expect(jobs).toMatchObject([{ id: siteId, revision: 5, state: 'deleting', archived: true }]);
  const retry = { id: siteId, revision: 5, jobId: jobs[0]!.jobId, action: 'retry' };
  expect((await send({ ...retry, action: 'restore' }, path)).status).toBe(409);
  expect((await send(retry, path)).status).toBe(200);
  expect(await list({ state: 'deleting' })).toHaveLength(0);
  expect(await db.prepare('SELECT count(*) n FROM retired_previews').first()).toEqual({ n: 102 });
});

const removeVersion = (siteId: string, deploymentId: string, revision: number) =>
  req('/api/sites/delete-version', {
    siteId,
    deploymentId,
    revision,
    confirmId: deploymentId,
    confirmSiteId: siteId,
  });

it('protects v1 after owner rollback from v3, removes v3 and publishes v4 at the same URL', async () => {
  const { siteId, deploymentId, publishNext, url } = await versionedSite();
  const third = await publishNext();
  expect(third?.version).toBe(3);
  expect((await send({ siteId, deploymentId, revision: 4 }, '/api/sites/rollback')).status).toBe(
    200,
  );
  expect((await worker.fetch(removeVersion(siteId, deploymentId, 5), bindings)).status).toBe(409);
  expect((await worker.fetch(removeVersion(siteId, third!.deploymentId, 5), bindings)).status).toBe(
    200,
  );
  const details = await send({ id: siteId, revision: 6 }, '/api/sites/details');
  expect(await details.json()).toMatchObject({
    versions: [
      { version: 2, current: false },
      { version: 1, current: true },
    ],
  });
  expect(await publishNext()).toMatchObject({ version: 4, url });
});

it('acknowledges an accepted deletion when another edit precedes the first cleanup attempt', async () => {
  const { siteId, deploymentId } = await versionedSite();
  const catalog = {
    prepare: db.prepare.bind(db),
    async batch(statements: D1PreparedStatement[]) {
      const result = await db.batch(statements);
      const edited = await send(
        { id: siteId, revision: 4, action: 'favorite', value: true },
        '/api/sites/update',
      );
      expect(edited.status).toBe(200);
      return result;
    },
  } as D1Database;
  const response = await worker.fetch(removeVersion(siteId, deploymentId, 3), {
    ...bindings,
    CATALOG: catalog,
  });
  expect(response.status).toBe(202);
  const details = await send({ id: siteId, revision: 5 }, '/api/sites/details');
  const { versions } = await details.json<{ versions: { jobId: number }[] }>();
  expect(versions[1]).toMatchObject({ state: 'deleting', previewUrl: null, jobState: 'pending' });
  const retry = { siteId, deploymentId, jobId: versions[1]!.jobId };
  expect((await send({ ...retry, revision: 4 }, '/api/sites/retry-version')).status).toBe(409);
  expect((await send({ ...retry, revision: 5 }, '/api/sites/retry-version')).status).toBe(200);
});

it('reconciles a late version cleanup after a whole-site deletion completes first', async () => {
  const { siteId, deploymentId } = await versionedSite();
  let siteStatus;
  const bucket = {
    list: env.DOCUMENTS.list.bind(env.DOCUMENTS),
    async delete(keys: string[]) {
      siteStatus = (
        await send(
          { id: siteId, revision: 4, action: 'delete', scope: 'site', confirmId: siteId },
          '/api/sites/update',
        )
      ).status;
      await env.DOCUMENTS.delete(keys);
    },
  } as R2Bucket;
  const response = await worker.fetch(removeVersion(siteId, deploymentId, 3), {
    ...bindings,
    DOCUMENTS: bucket,
  });
  expect(siteStatus).toBe(200);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ pending: false });
  expect((await db.prepare('SELECT state FROM cleanup_jobs').all()).results).toEqual([
    { state: 'done' },
    { state: 'done' },
  ]);
  expect(await db.prepare('SELECT count(*) n FROM retired_previews').first()).toEqual({ n: 2 });
  expect(await list({ kind: 'site' })).toEqual([]);
});

it.each(['', 'workers.dev', 'https://mote.pub', 'MOTE.pub', 'mote-test.flc.io'])(
  'denies an invalid or mismatched site domain %s before reading a body',
  async (domain) => {
    const request = req('/api/publications/search', {});
    const response = await worker.fetch(request, { ...bindings, MOTE_SITE_DOMAIN: domain });
    expect(response.status).toBe(403);
    expect(request.bodyUsed).toBe(false);
  },
);

it('scopes links, previews, CSRF and version changes to the configured Admin environment', async () => {
  const domain = 'test.mote.pub';
  const host = 'admin.' + domain;
  const testOrigin = 'https://' + host;
  const config = {
    ...bindings,
    MOTE_SITE_DOMAIN: domain,
    MOTE_ACCESS_HOSTNAME: host,
    MOTE_ACCESS_AUD: 'test-admin-aud',
    // Stale bindings must never re-enable a retired host.
    MOTE_ACCESS_PREVIOUS_HOSTNAME: 'admin.mote-test.flc.io',
  };
  const token = await sign({ aud: config.MOTE_ACCESS_AUD });
  const site = await versionedSite('personal', domain);
  expect(await list({ kind: 'site' })).toEqual([]);
  expect(
    (await worker.fetch(req('/', undefined, { 'Cf-Access-Jwt-Assertion': token }), config)).status,
  ).toBe(403);
  const home = async (assertion: string) =>
    worker.fetch(
      new Request(testOrigin, {
        headers: { 'Cf-Access-Jwt-Assertion': assertion },
      }),
      config,
    );
  expect((await home(jwt)).status).toBe(403);
  const html = await (await home(token)).text();
  const testCsrf = html.match(/name="csrf" content="([^"]+)"/)?.[1];
  expect(testCsrf).toBeTruthy();
  const post = (path: string, body: unknown, from = testOrigin) =>
    worker.fetch(
      new Request(testOrigin + path, {
        method: 'POST',
        headers: {
          Origin: from,
          'Content-Type': 'application/json',
          'Cf-Access-Jwt-Assertion': token,
          'X-Mote-CSRF': testCsrf!,
        },
        body: JSON.stringify(body),
      }),
      config,
    );
  const find = async (q: string) => (await post('/api/publications/search', { q })).json();
  const documentUrl = 'https://' + domain + '/' + id;
  expect(await find(documentUrl)).toMatchObject({ items: [{ id, url: documentUrl }] });
  expect(await find('https://mote.pub/' + id)).toMatchObject({ items: [] });
  expect(await find('https://mote-test.flc.io/' + id)).toMatchObject({ items: [] });
  const retired = 'https://admin.mote-test.flc.io';
  const oldHome = await worker.fetch(
    new Request(retired, { headers: { 'Cf-Access-Jwt-Assertion': token } }),
    config,
  );
  expect(oldHome.status).toBe(403);
  expect((await post('/api/documents/search', {}, retired)).status).toBe(403);
  expect(await find(site.url)).toMatchObject({ items: [{ id: site.siteId, url: site.url }] });
  const details = await post('/api/sites/details', { id: site.siteId, revision: 3 });
  const { versions } = await details.json<{ versions: { previewUrl: string }[] }>();
  expect(new URL(versions[1]!.previewUrl).hostname.endsWith('.' + domain)).toBe(true);
  expect(await find(versions[1]!.previewUrl)).toMatchObject({ items: [{ id: site.siteId }] });
  const change = { siteId: site.siteId, revision: 3, deploymentId: site.deploymentId };
  expect((await post('/api/sites/rollback', change, origin)).status).toBe(403);
  expect((await post('/api/sites/rollback', change)).status).toBe(200);
});

it('binds CSRF to the exact Admin hostname even with the same session, space and key', async () => {
  const host = 'admin.test.mote.pub';
  const request = new Request(
    'https://' + host + '/api/publications/search',
    req('/api/publications/search', {}, { Origin: 'https://' + host }),
  );
  const response = await worker.fetch(request, {
    ...bindings,
    MOTE_ACCESS_HOSTNAME: host,
    MOTE_SITE_DOMAIN: 'test.mote.pub',
  });
  expect(response.status).toBe(403);
  expect(request.bodyUsed).toBe(false);
});

it('allows only the owner to check, bind, find, rename and remove an alias', async () => {
  const { siteId: id, url } = await versionedSite();
  const config = { ...bindings, MOTE_SITE_ALIASES: 'write', MOTE_RESERVED_SUBDOMAINS: 'mail' };
  const path = '/api/sites/subdomain';
  const input = { id, revision: 3, subdomain: 'Weekly' };
  const write = (data: unknown) => worker.fetch(req(path, data), config);
  const check = (subdomain: string) =>
    worker.fetch(req(path + '/check', { id, subdomain }), config);
  expect((await worker.fetch(req(path, input, { 'X-Mote-CSRF': 'invalid' }), config)).status).toBe(
    403,
  );
  expect(
    (await worker.fetch(req(path, input, { Origin: 'https://weekly.mote.pub' }), config)).status,
  ).toBe(403);
  expect(
    (await worker.fetch(req(path, input), { ...config, MOTE_SITE_ALIASES: 'read' })).status,
  ).toBe(403);
  expect((await check('mail')).status).toBe(400);
  expect((await check('weekly.mote.pub')).status).toBe(400);
  expect(await (await check('Weekly')).json()).toMatchObject({
    available: true,
    subdomain: 'weekly',
  });
  const customUrl = 'https://weekly.mote.pub';
  expect(await (await write(input)).json()).toMatchObject({ revision: 4, customUrl, url });
  expect((await write(input)).status).toBe(409);
  const second = await versionedSite();
  const conflict = await write({ ...input, id: second.siteId });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ error: 'SUBDOMAIN_UNAVAILABLE' });
  const find = async (q: string) =>
    (await worker.fetch(req('/api/publications/search', { kind: 'site', q }), config)).json<{
      items: unknown[];
    }>();
  for (const q of ['weekly', 'WEEKLY.MOTE.PUB', customUrl + '/guide/', id, url]) {
    expect((await find(q)).items).toMatchObject([{ id, url, customUrl, version: 2 }]);
  }
  expect(
    await (await worker.fetch(req('/api/sites/details', { id, revision: 4 }), config)).json(),
  ).toMatchObject({ customUrl });
  expect((await write({ id, revision: 4, subdomain: 'report' })).status).toBe(200);
  expect((await find(customUrl)).items).toEqual([]);
  expect((await write({ id, revision: 5, subdomain: null })).status).toBe(200);
  expect((await find('report.mote.pub')).items).toEqual([]);
  expect((await write({ id, revision: 6, subdomain: 'weekly' })).status).toBe(200);
  expect(
    (
      await worker.fetch(req(path, { id, revision: 7, subdomain: null }), {
        ...config,
        MOTE_SPACE_ID: 'other',
      })
    ).status,
  ).toBe(403);
  const other = await versionedSite('other');
  expect((await write({ ...input, id: other.siteId })).status).toBe(409);
});

it('uses owner checks, exact revisions and explicit writes for password rotation, expiry and renewal', async () => {
  const env = { ...bindings, MOTE_ACCESS_WRITES: 'enabled' };
  const path = '/api/publications/access';
  const body = {
    kind: 'document',
    id,
    revision: 1,
    action: 'password',
    password: 'only fake data',
  };
  const apply = (input: unknown) => worker.fetch(req(path, input), env);
  expect((await send(body, path)).status).toBe(403);
  const denied = req(path, body, { Origin: 'https://weekly.mote.pub' });
  expect((await worker.fetch(denied, env)).status).toBe(403);
  expect(denied.bodyUsed).toBe(false);
  expect((await apply({ ...body, expiresAt: '2020' })).status).toBe(400);
  const result = await apply(body);
  expect(result.status).toBe(200);
  expect(await result.text()).not.toContain(body.password);
  expect((await apply(body)).status).toBe(409);
  const protectedRows = await search({ state: 'password' });
  expect(protectedRows.items).toMatchObject([
    { id, accessMode: 'password', expiresAt: null, revision: 2 },
  ]);
  expect(JSON.stringify(protectedRows)).not.toMatch(/only fake data|pbkdf2|password_hash/);
  const target = { id, kind: 'document' };
  expect((await apply({ ...target, revision: 2, action: 'expiry', expiresIn: '1d' })).status).toBe(
    200,
  );
  await db.prepare('UPDATE publications SET expires_at=0 WHERE public_id=?').bind(id).run();
  expect((await search({ state: 'expired' })).items).toHaveLength(1);
  expect((await search({ state: 'active' })).items).toHaveLength(0);
  expect((await apply({ ...target, revision: 3, action: 'clear-expiry' })).status).toBe(200);
  expect((await search({ state: 'password' })).items).toMatchObject([
    { expired: false, revision: 4 },
  ]);
  expect((await apply({ ...target, revision: 4, action: 'remove-password' })).status).toBe(200);
  expect((await search({ state: 'link' })).items).toHaveLength(1);
  expect(await db.prepare('SELECT 1 FROM publication_passwords').first()).toBeNull();
});

const sharePath = '/api/publications/share-link';
const shareEnv = { ...bindings, MOTE_SHARE_LINKS: 'write', MOTE_ACCESS_WRITES: 'enabled' };
const shareRead = { ...shareEnv, MOTE_SHARE_LINKS: 'read' };
const share = (input: unknown, config = shareEnv) => worker.fetch(req(sharePath, input), config);

it('requires explicit share-link support, a verified owner and exact session CSRF before reading input', async () => {
  const input = { action: 'share-link-status', id, kind: 'document' };
  for (const config of [
    bindings,
    { ...shareEnv, MOTE_SHARE_LINKS: 'unknown' },
    { ...shareEnv, MOTE_STORAGE_MODE: 'migrating' },
  ]) {
    const request = req(sharePath, input);
    expect((await worker.fetch(request, config)).status).toBe(404);
    expect(request.bodyUsed).toBe(false);
    expect(await (await worker.fetch(req('/'), config)).text()).not.toContain('id="shareLinks"');
  }
  const denied: Record<string, string>[] = [
    { Origin: 'https://weekly.mote.pub' },
    { 'X-Mote-CSRF': '' },
    { 'Cf-Access-Jwt-Assertion': await sign({ sub: 'someone-else' }) },
    { 'Cf-Access-Jwt-Assertion': await sign({ jti: 'another-session' }) },
  ];
  for (const headers of denied) {
    const request = req(sharePath, input, headers);
    expect((await worker.fetch(request, shareEnv)).status).toBe(403);
    expect(request.bodyUsed).toBe(false);
  }
  expect((await worker.fetch(req(sharePath + '?q=bad', input), shareEnv)).status).toBe(404);
  expect((await share({ ...input, password: 'fake' })).status).toBe(400);
  expect((await share({ ...input, action: 'create-share-link' })).status).toBe(400);
  expect((await share({ ...input, padding: 'x'.repeat(8192) })).status).toBe(400);
  const other = '9'.repeat(16);
  await seed(other, 'other');
  expect((await share({ ...input, id: other })).status).toBe(404);
  expect((await share({ ...input, action: 'create-share-link', revision: 1 })).status).toBe(409);
  const page = await (await worker.fetch(req('/'), shareEnv)).text();
  expect(page).toContain('id="shareLinks"');
  expect(page).toContain('复制一键链接');
  expect(page).not.toContain('innerHTML');
});

it.each(['document', 'site'])(
  'manages %s links without exposing old credentials or changing normal URLs',
  async (kind) => {
    const target = { kind, id: kind === 'document' ? id : (await versionedSite()).siteId };
    const status = { ...target, action: 'share-link-status' };
    const before = await (await share(status)).json<{ revision: number }>();
    expect(before).toMatchObject({ ...target, status: 'none', actions: [] });
    const protect = req('/api/publications/access', {
      ...target,
      action: 'password',
      revision: before.revision,
      password: 'test-only password',
    });
    expect((await worker.fetch(protect, shareEnv)).status).toBe(200);
    const revision = before.revision + 1;
    const create = { ...target, action: 'create-share-link', revision, expiresIn: '1h' };
    expect((await share(create, shareRead)).status).toBe(403);
    expect((await share(create, { ...shareEnv, MOTE_ACCESS_WRITES: '' })).status).toBe(403);
    expect((await share({ ...create, expiresAt: '2099-01-01T00:00:00Z' })).status).toBe(400);
    expect((await share({ ...create, revision: revision - 1 })).status).toBe(409);
    const response = await share(create);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    const created = await response.json<{ shareUrl: string; expiresAt: string }>();
    expect(created).toMatchObject({
      ...target,
      status: 'active',
      revision: revision + 1,
      followsPublication: false,
      expiresAt: expect.any(String),
      issuedAt: expect.any(String),
    });
    expect(created.shareUrl).toMatch(/^https:\/\/mote\.pub\/s#[a-f0-9]{64}$/);
    const rotate = { ...target, action: 'rotate-share-link', revision: revision + 1 };
    expect((await share(rotate, shareRead)).status).toBe(403);
    const rotated = await (await share(rotate)).json<{ shareUrl: string }>();
    expect(rotated).toMatchObject({
      ...target,
      status: 'active',
      revision: revision + 2,
      expiresAt: created.expiresAt,
    });
    expect(rotated.shareUrl).toMatch(/^https:\/\/mote\.pub\/s#[a-f0-9]{64}$/);
    expect(rotated.shareUrl).not.toBe(created.shareUrl);
    const stale = await share(rotate);
    expect(stale.status).toBe(409);
    const current = await (await share(status, shareRead)).json();
    expect(current).toMatchObject({
      ...target,
      revision: revision + 2,
      status: 'active',
      actions: ['revoke-share-link'],
    });
    const rows = await (await send({ kind }, '/api/publications/search')).json();
    const url =
      kind === 'document' ? 'https://mote.pub/' + id : 'https://' + target.id + '.mote.pub';
    expect(rows).toMatchObject({ items: [{ ...target, url, accessMode: 'password' }] });
    const revoke = { ...target, action: 'revoke-share-link', revision: revision + 2 };
    expect((await share(revoke, { ...shareRead, MOTE_ACCESS_WRITES: '' })).status).toBe(403);
    const revoked = await (await share(revoke, shareRead)).json();
    expect(revoked).toMatchObject({ ...target, status: 'revoked', revision: revision + 3 });
    const publicData = JSON.stringify([
      await stale.json(),
      rows,
      current,
      revoked,
      await (await share(status)).json(),
    ]);
    expect(publicData).not.toMatch(/shareUrl|[a-f0-9]{64}|test-only password|digest|hash/i);
  },
);

async function siteDraft() {
  const { siteId } = await versionedSite();
  const scope = {
    db,
    bucket: bindings.DOCUMENTS,
    domain: bindings.MOTE_SITE_DOMAIN,
    aliases: aliasPolicy({}),
    spaceId: bindings.MOTE_SPACE_ID,
    actorId: 'owner',
    writable: true,
  };
  const bytes = new TextEncoder().encode('<h1>never render this on admin</h1>');
  return saveDraft(scope, await prepareDraft(scope, siteId), [
    {
      bytes,
      path: 'index.html',
      contentType: 'text/html',
      size: bytes.length,
      sha256: await sha256Hex(bytes),
    },
  ]);
}

const draftsEnv = { ...bindings, MOTE_SITE_DRAFTS: 'write', MOTE_SITE_DRAFTS_EPOCH: '1' };
const readDrafts = { ...draftsEnv, MOTE_SITE_DRAFTS: 'read' };
const draftsPath = '/api/sites/drafts';
it('keeps Admin CSP locked and grants preview only on explicit owner approval, scoped to this session and space', async () => {
  const draft = await siteDraft();
  const ref = new URL(draft.previewUrl).hash.slice('#draft='.length);
  const path = '/draft-preview';
  const lookup = '/api/sites/preview-lookup';
  const root = await worker.fetch(req('/'), readDrafts);
  expect(root.headers.get('Content-Security-Policy')).toContain("form-action 'none'");
  const html = await root.text();
  expect(html).toContain('data-drafts="read"');
  for (const label of ['未上线草稿', '确认上线', '本人预览', '丢弃草稿', '读者仍无法访问'])
    expect(html).toContain(label);
  expect(html).not.toContain('never render this');
  expect((await worker.fetch(req(path), bindings)).status).toBe(404);
  const page = await worker.fetch(req(path), readDrafts);
  expect(page.headers.get('Content-Security-Policy')).toContain("form-action 'self'");
  const preview = await page.text();
  expect(preview).toContain('打开本人预览');
  expect(preview).toContain('name="csrf" value="' + csrf + '"');
  expect(preview).not.toMatch(/name="ticket"|never render this/);
  expect(await (await worker.fetch(req(lookup, { ref }), readDrafts)).json()).toEqual({
    siteId: draft.siteId,
    version: draft.version,
  });
  const post = (input: Record<string, string>, headers = {}) =>
    new Request(origin + path, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Cf-Access-Jwt-Assertion': jwt,
        'Content-Type': 'application/x-www-form-urlencoded',
        ...headers,
      },
      body: new URLSearchParams(input),
    });
  for (const headers of [
    { Origin: 'null' },
    { Origin: 'https://sibling.mote.pub' },
    { 'Cf-Access-Jwt-Assertion': await sign({ sub: 'other' }) },
    { 'Cf-Access-Jwt-Assertion': await sign({ jti: 'different-session' }) },
  ])
    expect((await worker.fetch(post({ ref, csrf }, headers), readDrafts)).status).toBe(403);
  expect((await worker.fetch(post({ ref, csrf: 'invalid' }), readDrafts)).status).toBe(403);
  expect(
    (await worker.fetch(post({ ref, csrf, redirect: 'https://elsewhere.test' }), readDrafts))
      .status,
  ).toBe(400);
  const foreign = { ...readDrafts, MOTE_SPACE_ID: 'other' };
  const otherCsrf = (await (await worker.fetch(req('/'), foreign)).text()).match(
    /name="csrf" content="([^"]+)"/,
  )![1]!;
  expect((await worker.fetch(post({ ref, csrf: otherCsrf }), foreign)).status).toBe(404);
  expect(await db.prepare('SELECT 1 FROM draft_grants WHERE ref=?').bind(ref).first()).toBeNull();
  const response = await worker.fetch(post({ ref, csrf }), readDrafts);
  const host = 'https://v-d-' + ref + '.mote.pub';
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Security-Policy')).toContain('form-action ' + host + ';');
  expect(response.headers.get('Referrer-Policy')).toBe('strict-origin');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const handoff = await response.text();
  expect(handoff).toContain('method="post" action="' + host + '/_mote/draft"');
  for (const secret of [csrf, jwt, draft.siteId, 'never render this'])
    expect(handoff).not.toContain(secret);
  const ticket = handoff.match(/name="ticket" value="([a-f0-9]{64})"/)![1]!;
  const exchange = () =>
    siteWorker.fetch(
      new Request(host + '/_mote/draft', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ticket }),
      }),
      readDrafts,
    );
  const redirect = await exchange();
  expect(redirect.status).toBe(303);
  expect((await exchange()).status).toBe(404);
  const headers = {
    Cookie: redirect.headers.get('Set-Cookie')!.split(';')[0]!,
    'Sec-Fetch-Site': 'same-site',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
  };
  const result = await siteWorker.fetch(new Request(host + '/', { headers }), readDrafts);
  expect(await result.text()).toBe('<h1>never render this on admin</h1>');
});

it('separates draft management from history and enforces read mode, CSRF, explicit version and revision', async () => {
  const { siteId: id, version, deploymentId, revision } = await siteDraft();
  const list = { kind: 'site', action: 'list-drafts', id };
  const promote = { ...list, action: 'promote-draft', version, deploymentId, revision };
  const call = (body: unknown, config = draftsEnv) => worker.fetch(req(draftsPath, body), config);
  for (const config of [
    { ...draftsEnv, MOTE_SITE_DRAFTS: 'bad' },
    { ...draftsEnv, MOTE_STORAGE_MODE: 'migrating' },
  ])
    expect((await call(list, config)).status).toBe(404);
  expect(await (await call(list, readDrafts)).json()).toMatchObject({
    liveVersion: 2,
    revision,
    items: [{ version, deploymentId, actions: [] }],
  });
  expect((await call(promote, readDrafts)).status).toBe(403);
  const noCsrf = req(draftsPath, promote, { 'X-Mote-CSRF': '' });
  expect((await worker.fetch(noCsrf, draftsEnv)).status).toBe(403);
  expect(noCsrf.bodyUsed).toBe(false);
  expect((await call({ ...promote, extra: true })).status).toBe(400);
  expect((await call({ ...promote, revision: revision - 1 })).status).toBe(409);
  expect((await call({ ...promote, version: version + 1 })).status).toBe(409);
  expect(await (await send({ id, revision }, '/api/sites/details')).json()).toMatchObject({
    versions: [{ version: 2 }, { version: 1 }],
  });
  expect(await (await call(promote)).json()).toMatchObject({
    status: 'live',
    deploymentId,
    version,
  });
});

it('requires an exact discard confirmation and offers owner-only cleanup separate from historical versions', async () => {
  const { siteId: id, deploymentId, version, revision } = await siteDraft();
  const target = { id, deploymentId, revision };
  const list = { kind: 'site', action: 'list-drafts', id };
  const discard = {
    ...list,
    ...target,
    action: 'discard-draft',
    version,
    confirmDeploymentId: deploymentId,
  };
  const bad = req(draftsPath, { ...discard, confirmDeploymentId: id });
  expect((await worker.fetch(bad, draftsEnv)).status).toBe(400);
  expect((await worker.fetch(req(draftsPath, discard), readDrafts)).status).toBe(403);
  const blocked = {
    ...draftsEnv,
    DOCUMENTS: {
      list: bindings.DOCUMENTS.list.bind(bindings.DOCUMENTS),
      delete: async () => {
        throw new Error('unavailable');
      },
    } as unknown as R2Bucket,
  };
  expect(await (await worker.fetch(req(draftsPath, discard), blocked)).json()).toMatchObject({
    cleanupPending: true,
  });
  expect(await (await worker.fetch(req(draftsPath, list), draftsEnv)).json()).toMatchObject({
    items: [{ cleanupPending: true, deploymentId }],
  });
  expect(
    await (await send({ id, revision: revision + 1 }, '/api/sites/details')).json(),
  ).toMatchObject({
    versions: [{ version: 2 }, { version: 1 }],
  });
  const retry = () => req('/api/sites/retry-draft', { ...target, revision: revision + 1 });
  expect((await worker.fetch(req('/api/sites/retry-draft', target), readDrafts)).status).toBe(409);
  expect(await (await worker.fetch(retry(), readDrafts)).json()).toEqual({ pending: false });
  expect((await worker.fetch(retry(), readDrafts)).status).toBe(409);
});

it('recovers only the verified Admin owner’s exact promotion without repeating the switch', async () => {
  const { siteId, version, deploymentId, revision } = await siteDraft();
  const operationId = crypto.randomUUID();
  const body = {
    kind: 'site',
    action: 'promote-draft',
    id: siteId,
    version,
    deploymentId,
    revision,
    operationId,
  };
  const status = { action: 'status', operationId };
  const config = { ...draftsEnv, MOTE_PUBLICATION_RECOVERY: 'write' };
  const read = { ...readDrafts, MOTE_PUBLICATION_RECOVERY: 'read' };
  const check = (options: typeof config = config) =>
    worker.fetch(req('/api/operations', status), options);
  const promote = (input: unknown = body, options: typeof config = config) =>
    worker.fetch(req(draftsPath, input), options);
  expect((await check({ ...config, MOTE_PUBLICATION_RECOVERY: 'off' })).status).toBe(404);
  for (const path of [draftsPath, '/api/operations']) {
    const foreign = req(path, path === draftsPath ? body : status, {
      Origin: 'https://weekly.mote.pub',
    });
    expect((await worker.fetch(foreign, config)).status).toBe(403);
    expect(foreign.bodyUsed).toBe(false);
  }
  expect((await promote(body, read)).status).toBe(403);
  expect((await promote({ ...body, operationId: 'invalid' })).status).toBe(400);
  expect(
    (await promote({ ...body, action: 'discard-draft', confirmDeploymentId: deploymentId })).status,
  ).toBe(400);
  expect((await worker.fetch(req('/api/operations?bad=1', status), config)).status).toBe(404);
  expect((await worker.fetch(req('/api/operations', { ...status, extra: 1 }), config)).status).toBe(
    400,
  );
  expect(
    (await worker.fetch(req('/api/operations', { ...status, extra: ' '.repeat(9000) }), config))
      .status,
  ).toBe(400);
  expect(await (await check()).json()).toEqual({ operationId, status: 'unknown' });
  const first = await promote();
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({
    operationId,
    siteId,
    version,
    deploymentId,
    status: 'live',
  });
  expect((await promote()).status).toBe(409);
  const confirmation = await check(read);
  expect(confirmation.headers.get('cache-control')).toBe('no-store');
  expect(await confirmation.json()).toMatchObject({
    operationId,
    status: 'committed',
    action: 'promote-draft',
    receipt: { siteId, version, deploymentId, revision: revision + 1 },
  });
  // A token from a different space must be rejected before body parsing.
  expect((await check({ ...read, MOTE_SPACE_ID: 'other' })).status).toBe(403);
  expect(
    await db.prepare("SELECT count(*) n FROM operations WHERE action='promote-draft'").first('n'),
  ).toBe(1);
  for (const [config, identity] of [
    [{ ...read, MOTE_ADMIN_SUBJECT: 'new-owner' }, await sign({ sub: 'new-owner' })],
    [{ ...read, MOTE_SPACE_ID: 'other' }, jwt],
  ] as const) {
    const headers = { 'Cf-Access-Jwt-Assertion': identity };
    const page = await (await worker.fetch(req('/', undefined, headers), config)).text();
    expect(page).toContain('data-recovery="read"');
    const token = page.match(/name="csrf" content="([^"]+)"/)?.[1] ?? '';
    const other = req('/api/operations', status, { ...headers, 'X-Mote-CSRF': token });
    expect(await (await worker.fetch(other, config)).json()).toEqual({
      operationId,
      status: 'unknown',
    });
  }
});

it('does not upgrade a stale promotion into a success or a second operation', async () => {
  const { siteId, version, deploymentId, revision } = await siteDraft();
  const env = { ...draftsEnv, MOTE_PUBLICATION_RECOVERY: 'write' };
  const operationId = crypto.randomUUID();
  const body = {
    kind: 'site',
    action: 'promote-draft',
    id: siteId,
    version,
    deploymentId,
    revision: revision - 1,
    operationId,
  };
  expect((await worker.fetch(req(draftsPath, body), env)).status).toBe(409);
  const result = await worker.fetch(req('/api/operations', { action: 'status', operationId }), env);
  expect(await result.json()).toEqual({
    operationId,
    status: 'failed',
    action: 'promote-draft',
    error: { code: 'REVISION_CONFLICT' },
  });
  expect((await worker.fetch(req(draftsPath, { ...body, revision }), env)).status).toBe(409);
});

it('adopts legacy Markdown, previews only owner snapshots and rolls back without losing the high water mark', async () => {
  const config = {
    ...bindings,
    MOTE_DOCUMENT_VERSIONS: 'write',
    MOTE_PUBLICATION_RECOVERY: 'write',
  };
  const legacy = 'documents/' + id + '/';
  const image = 'Aq8K3pLm92Xq';
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 2]);
  const md = new TextEncoder().encode(
    '# Legacy\n\n![old](./a.png)\n\n![ext](https://example.org/x.png)\n\n<script>alert(1)</script>',
  );
  const marker = {
    version: 1,
    id,
    createdAt: '2026-09-03T06:00:00.000Z',
    source: { name: 'weekly.md', size: md.length, sha256: await sha256Hex(md) },
    assets: [
      {
        id: image,
        references: ['./a.png'],
        size: png.length,
        contentType: 'image/png',
        sha256: await sha256Hex(png),
      },
    ],
  };
  await env.DOCUMENTS.put(legacy + 'document.md', md);
  await env.DOCUMENTS.put(legacy + 'manifest.json', JSON.stringify(marker));
  const author = createApiWorker(async () => ({ kind: 'user', subject: 'fixture' }));
  const update = async (revision: number) => {
    const body = new FormData();
    body.set('manifest', JSON.stringify({ version: 1, entry: 'new.md', assets: [] }));
    body.set('document', new File(['# Next'], 'new.md'));
    return author.fetch(
      new Request('https://mote.pub/api/v1/document-versions/update', {
        method: 'POST',
        body,
        headers: {
          'Mote-Document-Id': id,
          'Mote-If-Revision': String(revision),
          'Mote-Operation-Id': crypto.randomUUID(),
        },
      }),
      {
        ...config,
        MOTE_AUTH_MODE: 'cloudflare-access',
        MOTE_MANAGEMENT_SUBJECT: 'fixture',
        MOTE_MANAGEMENT_MODE: 'write',
        MOTE_PUBLISHERS: JSON.stringify({
          spaceId: 'personal',
          actors: { 'user:fixture': 'alice' },
        }),
        VIEWER_BASE_URL: 'https://mote.pub',
      },
    );
  };
  const call = (route: string, fields: object, options = config) =>
    worker.fetch(req('/api/documents/' + route, fields), options);
  const read = async (path = '') =>
    viewer.fetch(new Request('https://mote.pub/' + id + path), config);
  expect((await update(1)).status).toBe(404);
  expect(await (await read()).text()).toContain('Legacy');
  await env.DOCUMENTS.put(legacy + 'assets/' + image, png);
  expect((await update(1)).status).toBe(200);
  expect(await (await read()).text()).toContain('Next');
  expect((await read('/a/' + image)).status).toBe(404);
  const first = { id, revision: 2, version: 1 };
  expect((await call('preview', first, { ...config, MOTE_DOCUMENT_VERSIONS: 'off' })).status).toBe(
    404,
  );
  expect(
    (await worker.fetch(req('/api/documents/preview', first, { 'X-Mote-CSRF': 'bad' }), config))
      .status,
  ).toBe(403);
  const preview = await call('preview', first);
  expect(preview.headers.get('Cache-Control')).toBe('no-store');
  const html = await preview.json<{ fragment: string }>();
  expect(html.fragment).toContain('Legacy');
  expect(html.fragment).toContain('data-mote-image');
  expect(html.fragment).not.toMatch(/<script|src=|example.org/);
  expect((await call('preview-image', { ...first, assetId: image })).status).toBe(200);
  expect((await call('preview-image', { ...first, version: 2, assetId: image })).status).toBe(404);
  expect((await call('delete-version', { ...first, version: 2, confirmVersion: 2 })).status).toBe(
    409,
  );
  const operationId = crypto.randomUUID();
  expect(
    (
      await call(
        'rollback',
        { ...first, operationId },
        { ...config, MOTE_DOCUMENT_VERSIONS: 'read' },
      )
    ).status,
  ).toBe(403);
  expect(await (await call('rollback', { ...first, operationId })).json()).toMatchObject({
    version: 1,
    revision: 3,
  });
  expect((await read('/a/' + image)).status).toBe(200);
  expect(await (await call('version-result', { operationId })).json()).toMatchObject({
    status: 'committed',
    current: { isCurrent: true },
  });
  expect(
    (await call('delete-version', { id, revision: 3, version: 2, confirmVersion: 2 })).status,
  ).toBe(200);
  expect(await (await update(4)).json()).toMatchObject({ version: 3 });
  expect((await call('delete-version', { ...first, revision: 5, confirmVersion: 1 })).status).toBe(
    200,
  );
  expect(await env.DOCUMENTS.head(legacy + 'document.md')).toBeNull();
  expect(await (await read()).text()).toContain('Next');
  expect(await (await call('version-result', { operationId })).json()).toMatchObject({
    status: 'committed',
    receiptAvailable: false,
  });
  expect(
    (await call('rollback', { ...first, revision: 6, operationId: crypto.randomUUID() })).status,
  ).toBe(404);
  expect((await call('update', { id, revision: 6, action: 'disable' })).status).toBe(200);
  expect((await call('preview', { id, revision: 7, version: 3 })).status).toBe(409);
  expect((await call('update', { id, revision: 7, action: 'delete', confirmId: id })).status).toBe(
    200,
  );
  expect(
    (await env.DOCUMENTS.list({ prefix: 'managed/document-versions/' + id + '/' })).objects,
  ).toHaveLength(0);
});
