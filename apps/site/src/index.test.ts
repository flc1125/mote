import { env } from 'cloudflare:workers';
import { beforeAll, expect, it } from 'vitest';
import { aliasPolicy, sha256Hex } from '@mote/core';
import {
  createSite,
  prepareAccess,
  shareEntry,
  unlock,
  manageShareLink,
  setSiteAlias,
  changeAccess,
  deleteHistoricalVersion,
  resumeSiteCleanup,
  siteUpdateTarget,
  updateSite,
  rollbackSite,
  deploymentRoot,
} from '@mote/storage';
import worker from './index.js';
const db = env.CATALOG;
const siteId = 'a'.repeat(20);
const deploymentId = 'b'.repeat(20);
const previewId = 'c'.repeat(20);
const host = siteId + '.mote.pub';
const preview = 'v-' + previewId + '.mote.pub';
const prefix = 'sites/' + siteId + '/deployments/' + deploymentId + '/';
const html = '<script type="module" src="/js/main.mjs"></script>';
const files = [
  ['index.html', html, 'text/html'],
  ['js/main.mjs', 'window.demo=true', 'text/javascript'],
  ['docs/index.html', 'page', 'text/html'],
  ['docs/你好 1.json', '{}', 'application/json'],
] as const;
const read = (path: string, hostname = host, init?: RequestInit) =>
  worker.fetch(new Request('https://' + hostname + path, init), env);

beforeAll(async () => {
  const schema = (env as unknown as { TEST_SCHEMA: string }).TEST_SCHEMA;
  await db.batch(
    schema
      .split(';')
      .filter((s) => s.trim())
      .map((s) => db.prepare(s)),
  );
  await db.batch([
    db
      .prepare(
        "INSERT INTO publications(kind,public_id,space_id,layout,state) VALUES('site',?,'personal','managed','active')",
      )
      .bind(siteId),
    db.prepare('INSERT INTO sites(site_id,hostname) VALUES(?,?)').bind(siteId, host),
    db
      .prepare(
        "INSERT INTO deployments(site_id,deployment_id,actor_id,preview_id,version,state,manifest_key) VALUES(?,?,'actor',?,1,'committed',?)",
      )
      .bind(siteId, deploymentId, previewId, prefix + 'manifest.json'),
    db.prepare('UPDATE sites SET current_deployment=? WHERE site_id=?').bind(deploymentId, siteId),
  ]);
  const entries = [];
  for (const [path, body, contentType] of files) {
    const data = new TextEncoder().encode(body);
    entries.push({ path, contentType, size: data.length, sha256: await sha256Hex(data) });
    await env.DOCUMENTS.put(prefix + 'files/' + path, data, {
      httpMetadata: { contentType: 'text/plain' },
    });
  }
  await env.DOCUMENTS.put(prefix + 'files/private.js', 'not in manifest');
  await env.DOCUMENTS.put(
    prefix + 'manifest.json',
    JSON.stringify({ version: 1, entry: 'index.html', siteId, deploymentId, files: entries }),
  );
});

it.each([host, preview])('serves only committed manifest paths on %s', async (hostname) => {
  for (const [path, body, contentType] of files) {
    const url = '/' + encodeURI(path) + '?version=1';
    const res = await read(url, hostname);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')?.split(';')[0]).toBe(contentType);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('X-Robots-Tag')).toContain('noindex');
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(await res.text()).toBe(body);
    const head = await read(url, hostname, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  }
  expect(await (await read('/', hostname)).text()).toBe(html);
  expect(await (await read('/docs/', hostname)).text()).toBe('page');
  for (const path of [
    '/docs',
    '/missing',
    '/private.js',
    '/js%2Fmain.mjs',
    '/manifest.json',
    '//index.html',
    '/api/v1/sites',
  ]) {
    expect((await read(path, hostname)).status).toBe(404);
  }
  const script = await read('/js/main.mjs', hostname, { headers: { 'Sec-Fetch-Dest': 'worker' } });
  expect(script.status).toBe(200);
  expect((await read('/', hostname)).headers.get('Content-Security-Policy') ?? '').not.toContain(
    "worker-src 'none'",
  );
  for (const headers of [
    { 'Service-Worker': 'script' },
    { 'Sec-Fetch-Dest': 'serviceworker' },
  ] as HeadersInit[]) {
    expect((await read('/js/main.mjs', hostname, { headers })).status).toBe(404);
  }
  expect((await read('/', hostname, { method: 'POST' })).status).toBe(404);
});

it('rejects unregistered, reserved, nested, cross-environment and alternate hosts', async () => {
  for (const name of [
    'mote.pub',
    'www.mote.pub',
    'api.mote.pub',
    'admin.mote.pub',
    'auth.mote.pub',
    'assets.mote.pub',
    'x.' + host,
    'd'.repeat(20) + '.mote.pub',
    host + ':8000',
    siteId + '.workers.dev',
    'v-' + siteId + '.mote.pub',
    previewId + '.mote.pub',
    host + '.other.test',
  ]) {
    const res = await read('/', name, { headers: { 'X-Forwarded-Host': host } });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('404 Not Found');
  }
  expect((await worker.fetch(new Request('http://' + host), env)).status).toBe(404);
});

it('requires current visibility on both hosts and fails closed when D1 or R2 is missing', async () => {
  for (const state of ['pending', 'disabled', 'deleting', 'deleted']) {
    await db.prepare('UPDATE publications SET state=?').bind(state).run();
    for (const name of [host, preview])
      expect((await read('/js/main.mjs', name, { headers: { Range: 'bytes=0-3' } })).status).toBe(
        404,
      );
  }
  await db.prepare("UPDATE publications SET state='active'").run();
  for (const name of [host, preview]) {
    const res = await worker.fetch(new Request('https://' + name), { ...env, CATALOG: undefined });
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  }
  await env.DOCUMENTS.delete(prefix + 'files/index.html');
  expect((await read('/')).status).toBe(404);
  expect((await read('/', preview, { method: 'HEAD' })).status).toBe(404);
  await env.DOCUMENTS.put(prefix + 'manifest.json', '{}');
  expect((await read('/docs/')).status).toBe(404);
});

it('pins each preview to its own site and snapshot across switches and never falls back to another version', async () => {
  const actor = { spaceId: 'personal', actorId: 'tool', actorKind: 'service' } as const;
  const domain = 'mote.pub';
  const bucket = env.DOCUMENTS;
  async function file(text: string, path = 'index.html') {
    const bytes = new TextEncoder().encode(text);
    return {
      path,
      bytes,
      sha256: await sha256Hex(bytes),
      size: bytes.length,
      contentType: 'text/html' as const,
    };
  }
  const first = await createSite(db, bucket, actor, domain, crypto.randomUUID(), [
    await file('first'),
    await file('orphan', 'old.html'),
  ]);
  const other = await createSite(db, bucket, actor, domain, crypto.randomUUID(), [
    await file('other'),
  ]);
  const live = new URL(first.url).hostname;
  const target = await siteUpdateTarget(db, actor, domain, first.siteId);
  const latest = await updateSite(db, bucket, target!, crypto.randomUUID(), [await file('new')]);
  const previewHost = async (id: string) => {
    const item = await db
      .prepare('SELECT preview_id id FROM deployments WHERE deployment_id=?')
      .bind(id)
      .first<{ id: string }>();
    return 'v-' + item!.id + '.' + domain;
  };
  const oldHost = await previewHost(first.deploymentId);
  const newHost = await previewHost(latest!.deploymentId);
  const otherHost = await previewHost(other.deploymentId);
  expect(new Set([oldHost, newHost, otherHost, live]).size).toBe(4);
  expect(await (await read('/', live)).text()).toBe('new');
  expect((await read('/old.html', live)).status).toBe(404);
  expect(await (await read('/old.html', oldHost)).text()).toBe('orphan');
  expect(
    await rollbackSite(db, bucket, {
      domain,
      spaceId: 'personal',
      actorId: 'owner',
      siteId: first.siteId,
      deploymentId: first.deploymentId,
      revision: target!.revision + 1,
    }),
  ).toMatchObject({ version: 1 });
  expect(await (await read('/', live)).text()).toBe('first');
  expect(await (await read('/', oldHost)).text()).toBe('first');
  expect(await (await read('/', newHost)).text()).toBe('new');
  expect((await read('/old.html', newHost)).status).toBe(404);
  expect(await (await read('/', otherHost)).text()).toBe('other');
  const foreign = deploymentRoot(other.siteId, other.deploymentId) + 'manifest.json';
  await db
    .prepare('UPDATE deployments SET manifest_key=? WHERE site_id=? AND deployment_id=?')
    .bind(foreign, first.siteId, latest!.deploymentId)
    .run();
  expect((await read('/', newHost)).status).toBe(404);
  expect(await (await read('/', otherHost)).text()).toBe('other');
});

it('revokes all warmed hosts and resources before whole-site cleanup, without reviving retired previews', async () => {
  const actor = { spaceId: 'personal', actorKind: 'service', actorId: 'tool' } as const;
  const bucket = env.DOCUMENTS;
  const body = new TextEncoder().encode('test');
  const shared = { bytes: body, size: body.length, sha256: await sha256Hex(body) };
  const content = [
    { ...shared, path: 'index.html', contentType: 'text/html' as const },
    { ...shared, path: 'data.json', contentType: 'application/json' as const },
  ];
  const domain = 'mote.pub';
  const first = await createSite(
    db,
    bucket,
    actor,
    domain,
    crypto.randomUUID(),
    content,
    'rest',
    'resources',
  );
  const { siteId: id } = first;
  for (let i = 0; i < 2; i++)
    await updateSite(
      db,
      bucket,
      (await siteUpdateTarget(db, actor, domain, id))!,
      crypto.randomUUID(),
      content,
    );
  const versions = (
    await db
      .prepare('SELECT preview_id preview FROM deployments WHERE site_id=? ORDER BY version')
      .bind(id)
      .all<{ preview: string }>()
  ).results;
  const hosts = [
    new URL(first.url).hostname,
    ...versions.map((v) => 'v-' + v.preview + '.' + domain),
    new URL(first.customUrl!).hostname,
  ];
  const verify = async (status: number, retired = false) => {
    for (const [index, name] of hosts.entries()) {
      for (const path of ['/', '/data.json?q=1']) {
        for (const init of [
          {},
          { method: 'HEAD' },
          { headers: { Range: 'bytes=0-2' } },
          { headers: { 'If-None-Match': '*', 'If-Modified-Since': new Date().toUTCString() } },
        ] as RequestInit[]) {
          const response = await worker.fetch(new Request('https://' + name + path, init), {
            ...env,
            MOTE_SITE_ALIASES: 'read',
          });
          expect(response.status).toBe(index === 1 && retired ? 404 : status);
          expect(response.headers.get('Cache-Control')).toBe('no-store');
        }
      }
    }
  };
  await verify(200);
  const target = { siteId: id, domain, spaceId: actor.spaceId, actorId: 'owner' };
  const version = { ...target, deploymentId: first.deploymentId };
  const job = await deleteHistoricalVersion(db, { ...version, revision: 4 });
  expect(await resumeSiteCleanup(db, bucket, job!.jobId, { ...version, revision: 5 })).toEqual({
    pending: false,
  });
  const site = { ...target, kind: 'site' as const, id };
  expect(await changeAccess(db, { ...site, revision: 5 }, 'disable')).toMatchObject({
    revision: 6,
  });
  await verify(404);
  expect(await changeAccess(db, { ...site, revision: 6 }, 'restore')).toMatchObject({
    revision: 7,
  });
  await verify(200, true);
  const deletion = await changeAccess(db, { ...site, revision: 7 }, 'delete');
  await verify(404);
  expect(await resumeSiteCleanup(db, bucket, deletion!.jobId!, { ...target, revision: 8 })).toEqual(
    { pending: false },
  );
  await verify(404);
  expect((await bucket.list({ prefix: 'sites/' + id + '/' })).objects).toHaveLength(0);
});

it('serves aliases directly and follows deployments, rollback and withdrawal without redirecting previews', async () => {
  const domain = 'mote.pub';
  const actor = { spaceId: 'personal', actorId: 'owner', actorKind: 'user' } as const;
  const file = async (body: string, path = 'index.html') => {
    const bytes = new TextEncoder().encode(body);
    return {
      path,
      bytes,
      contentType: 'text/html' as const,
      size: bytes.length,
      sha256: await sha256Hex(bytes),
    };
  };
  const first = await createSite(
    db,
    env.DOCUMENTS,
    actor,
    domain,
    crypto.randomUUID(),
    [await file('first'), await file('docs', 'guide/index.html')],
    'rest',
    'weekly',
  );
  const alias = (path = '/', init?: RequestInit, mode = 'read', reserved = '') =>
    worker.fetch(new Request('https://weekly.mote.pub' + path, init), {
      ...env,
      MOTE_SITE_ALIASES: mode,
      MOTE_RESERVED_SUBDOMAINS: reserved,
    });
  expect(await (await alias('/guide/')).text()).toBe('docs');
  expect((await alias('/', undefined, 'off')).status).toBe(404);
  expect((await alias('/', undefined, 'read', 'weekly')).status).toBe(404);
  const target = await siteUpdateTarget(db, actor, domain, first.siteId);
  const next = await updateSite(db, env.DOCUMENTS, target!, crypto.randomUUID(), [
    await file('second'),
  ]);
  expect(await (await alias()).text()).toBe('second');
  expect((await alias('/guide/')).status).toBe(404);
  const prev = await db
    .prepare('SELECT preview_id id FROM deployments WHERE deployment_id=?')
    .bind(next!.deploymentId)
    .first<{ id: string }>();
  const previewHost = 'v-' + prev!.id + '.' + domain;
  const owner = { ...actor, domain, siteId: first.siteId };
  const scoped = { ...owner, id: first.siteId, kind: 'site' as const };
  const renamed = await setSiteAlias(db, { ...scoped, revision: 3 }, 'report');
  expect(renamed?.revision).toBe(4);
  const report = (path = '/', init?: RequestInit) =>
    worker.fetch(new Request('https://report.mote.pub' + path, init), {
      ...env,
      MOTE_SITE_ALIASES: 'read',
    });
  expect(await (await report()).text()).toBe('second');
  expect((await alias()).status).toBe(404);
  expect(
    await rollbackSite(db, env.DOCUMENTS, {
      ...owner,
      revision: 4,
      deploymentId: first.deploymentId,
    }),
  ).toBeTruthy();
  expect(await (await report()).text()).toBe('first');
  expect(await (await read('/', new URL(first.url).hostname)).text()).toBe('first');
  expect(await (await read('/', previewHost)).text()).toBe('second');
  expect((await alias('/guide/')).status).toBe(404);
  await changeAccess(db, { ...scoped, revision: 5 }, 'disable');
  for (const init of [{ method: 'HEAD' }, { headers: { Range: 'bytes=0-2' } }, {}])
    expect((await report('/guide/', init)).status).toBe(404);
  expect((await read('/', previewHost)).status).toBe(404);
  await changeAccess(db, { ...scoped, revision: 6 }, 'restore');
  expect((await report('/', { method: 'HEAD' })).status).toBe(200);
  expect((await alias()).status).toBe(404);
});

it('serves only live files with a one-click session and invalidates the cookie on rotation', async () => {
  const domain = 'mote.pub';
  const origin = 'https://' + domain;
  const actor = { actorId: 'actor', spaceId: 'personal', actorKind: 'user' as const };
  const bytes = new TextEncoder().encode('Private');
  const cfg = {
    ...env,
    MOTE_STORAGE_MODE: 'managed',
    MOTE_SITE_DOMAIN: domain,
    MOTE_SHARE_LINKS: 'read',
    MOTE_SITE_ALIASES: 'read',
  };
  const aliases = aliasPolicy(cfg);
  const site = await createSite(
    db,
    env.DOCUMENTS,
    actor,
    domain,
    crypto.randomUUID(),
    await Promise.all(
      ['index.html', 'docs/index.html', 'info.css'].map(async (path) => ({
        path,
        size: bytes.length,
        contentType: path.endsWith('css') ? 'text/css' : 'text/html',
        bytes,
        sha256: await sha256Hex(bytes),
      })),
    ),
    'rest',
    'team-weekly',
    await prepareAccess({ passwordMode: 'generate', shareLink: true }, undefined, domain),
  );
  const host = site.customUrl!;
  const get = (url: string, cookie = '') =>
    new Request(url, { headers: { Cookie: cookie, 'Sec-Fetch-Dest': 'document' } });
  const post = (url: string, cookie: string, data: Record<string, string>) =>
    new Request(url, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: origin,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(data).toString(),
    });
  const cookie = (r: Response) => r.headers.get('Set-Cookie')!.split(';')[0]!;
  const entry = await shareEntry(db, get(origin + '/s'), domain, aliases);
  const root = cookie(entry);
  const csrf = (await entry.text()).match(/name="csrf" value="([^"]+)"/)![1]!;
  const redirect = await shareEntry(
    db,
    post(origin + '/s', root, { csrf, secret: site.shareUrl!.split('#')[1]! }),
    domain,
    aliases,
  );
  expect(redirect.headers.get('Location')).toBe(host + '/');
  const start = await worker.fetch(get(host + '/'), cfg);
  const reader = cookie(start);
  expect(reader).not.toBe(root);
  const form = await unlock(db, get(start.headers.get('Location')!, root), true);
  const ticket = (await form.text()).match(/name="ticket" value="([^"]+)"/)![1]!;
  const redeem = () => post(host + '/_mote/reader', reader, { ticket });
  expect((await worker.fetch(redeem(), { ...cfg, MOTE_SHARE_LINKS: 'off' })).status).toBe(404);
  expect((await worker.fetch(redeem(), cfg)).status).toBe(303);
  expect((await worker.fetch(redeem(), cfg)).status).toBe(404);
  for (const path of ['/', '/docs/', '/info.css']) {
    const res = await worker.fetch(get(host + path, reader), cfg);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.text()).toBe('Private');
  }
  const target = await siteUpdateTarget(db, actor, domain, site.siteId);
  const changed = new TextEncoder().encode('Updated');
  await updateSite(db, env.DOCUMENTS, target!, crypto.randomUUID(), [
    {
      path: 'index.html',
      contentType: 'text/html',
      size: changed.length,
      sha256: await sha256Hex(changed),
      bytes: changed,
    },
  ]);
  const current = async () => (await worker.fetch(get(host + '/', reader), cfg)).text();
  expect(await current()).toBe('Updated');
  expect((await worker.fetch(get(host + '/info.css', reader), cfg)).status).toBe(404);
  expect(
    await rollbackSite(db, env.DOCUMENTS, {
      ...actor,
      domain,
      siteId: site.siteId,
      revision: 3,
      deploymentId: site.deploymentId,
    }),
  ).toBeTruthy();
  expect(await current()).toBe('Private');
  expect((await worker.fetch(get(host + '/info.css', reader), cfg)).status).toBe(200);
  const scope = {
    db,
    ...actor,
    domain,
    sites: true,
    aliases,
    canEditAliases: true,
    canEditAccess: true,
    shareLinks: 'write' as const,
  };
  await manageShareLink(scope, {
    action: 'rotate-share-link',
    kind: 'site',
    id: site.siteId,
    revision: 4,
  });
  expect((await worker.fetch(get(host + '/info.css', reader), cfg)).status).toBe(404);
});
