import { expect, it, vi } from 'vitest';
import { isSiteManifest, isSitePublishResult, type SitePublishResult } from '@mote/protocol';
import worker, { createApiWorker } from './index.js';
import { managedEnv } from './test-catalog.js';
import { TEST_PUBLISH_TOKEN } from './test-token.js';

const endpoint = 'https://mote.pub/api/v1/sites';
const token = 'Bearer ' + TEST_PUBLISH_TOKEN;
const config = async () => ({
  ...(await managedEnv()),
  MOTE_STORAGE_MODE: 'managed',
  MOTE_SITE_DOMAIN: 'mote.pub',
  VIEWER_BASE_URL: 'https://mote.pub',
});
type Upload = [string, string | Uint8Array, string];
const entry: Upload = ['index.html', '<script>window.demo=1</script>', 'text/html'];
function form(files: Upload[] = [entry]) {
  const data = new FormData();
  data.append(
    'manifest',
    JSON.stringify({
      version: 1,
      entry: 'index.html',
      files: files.map(([path], i) => ({ path, field: 'file_' + i })),
    }),
  );
  files.forEach(([, bytes, type], i) =>
    data.append(
      'file_' + i,
      new File([typeof bytes === 'string' ? bytes : new Uint8Array(bytes)], 'ignored', { type }),
    ),
  );
  return data;
}
function request(body: FormData, authorization = token) {
  return new Request(endpoint, { method: 'POST', headers: { Authorization: authorization }, body });
}
it('authenticates and checks managed mode, origin and actor before reading or touching storage', async () => {
  const env = await config();
  const prepare = vi.fn();
  for (const [auth, diff, status] of [
    ['', {}, 401],
    [token, { MOTE_STORAGE_MODE: 'r2' }, 403],
    [token, { MOTE_STORAGE_MODE: 'migrating' }, 403],
    [token, { MOTE_PUBLISHERS: '{}' }, 401],
    [token, { MOTE_SITE_DOMAIN: '' }, 403],
    [token, { MOTE_SITE_DOMAIN: 'other.invalid' }, 403],
  ] as const) {
    const req = request(form(), auth);
    const res = await worker.fetch(req, {
      ...env,
      ...diff,
      CATALOG: { prepare } as unknown as D1Database,
    });
    expect(res.status).toBe(status);
    expect(req.bodyUsed).toBe(false);
  }
  const cross = request(form());
  cross.headers.set('Origin', 'https://site.mote.pub');
  expect((await worker.fetch(cross, env)).status).toBe(403);
  expect(cross.bodyUsed).toBe(false);
  expect(prepare).not.toHaveBeenCalled();
});

it('rejects misplaced Site options in the query before reading the upload', async () => {
  const env = { ...(await config()), MOTE_SITE_ALIASES: 'write' };
  for (const path of ['/api/v1/sites', '/api/v1/publish', '/api/mcp']) {
    for (const query of ['subdomain=weekly', 'siteId=' + 'a'.repeat(20)]) {
      const req = new Request('https://mote.pub' + path + '?' + query, {
        method: 'POST',
        headers: { Authorization: token },
        body: form(),
      });
      expect((await worker.fetch(req, env)).status).toBe(400);
      expect(req.bodyUsed).toBe(false);
    }
  }
});

it('validates the manifest, actual parts, file type and exact byte counts before reservation', async () => {
  const env = await config();
  const total = async () =>
    env.CATALOG.prepare("SELECT count(*) n FROM publications WHERE kind='site'").first();
  const before = await total();
  const extra = form();
  extra.append('file_2', 'secret');
  const duplicate = form();
  duplicate.append('file_0', new File(['x'], 'other'));
  const different = form();
  different.set('file_0', new File(['x'], 'wrong', { type: 'text/javascript' }));
  const repeated = form();
  repeated.append('manifest', '{}');
  for (const [body, status] of [
    [extra, 400],
    [duplicate, 400],
    [repeated, 400],
    [different, 415],
    [form([entry, entry]), 422],
    [form([entry, ['../oops.js', 'x', 'text/javascript']]), 422],
    [form([entry, ['x.png', '<html>', 'image/png']]), 415],
    [form([entry, ['x.svg', '<svg/>', 'image/svg+xml']]), 415],
    [form([entry, ['a.json', 'not JSON', 'application/json']]), 415],
    [form([['index.html', new Uint8Array([255]), 'text/html']]), 415],
    [
      form([
        entry,
        ...Array.from({ length: 200 }, (_, i): Upload => [i + '.js', 'x', 'text/javascript']),
      ]),
      413,
    ],
  ] as const) {
    const res = await worker.fetch(request(body), env);
    expect(res.status).toBe(status);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  }
  expect(await total()).toEqual(before);
});

it('enforces transport, per-file and total limits without Content-Length', async () => {
  const env = await config();
  const before = await env.CATALOG.prepare('SELECT count(*) n FROM deployments').first();
  const max = 10485760;
  async function rejected(files: Upload[]) {
    const req = request(form(files));
    req.headers.delete('Content-Length');
    const stream = new Request(endpoint, { method: 'POST', headers: req.headers, body: req.body });
    expect(stream.headers.has('Content-Length')).toBe(false);
    const res = await worker.fetch(stream, env);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: { code: 'BUNDLE_TOO_LARGE' } });
  }
  await rejected([['index.html', new Uint8Array(max + 1), 'text/html']]);
  await rejected([
    entry,
    ['a.js', new Uint8Array(max), 'text/javascript'],
    ['b.js', new Uint8Array(max), 'text/javascript'],
  ]);
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (sent++ < 30) controller.enqueue(chunk);
      else controller.close();
    },
  });
  const over = new Request(endpoint, {
    method: 'POST',
    headers: { Authorization: token, 'Content-Type': 'multipart/form-data; boundary=fixture' },
    body,
  });
  expect((await worker.fetch(over, env)).status).toBe(413);
  expect(sent).toBeLessThan(30);
  expect(await env.CATALOG.prepare('SELECT count(*) n FROM deployments').first()).toEqual(before);
});

it('stores a complete deployment, manifest last, and commits one audited version', async () => {
  const env = await config();
  const keys: string[] = [];
  const bucket = {
    put: async (key: string, data: Uint8Array | string, options: R2PutOptions) => {
      keys.push(key);
      return env.DOCUMENTS.put(key, data, options);
    },
  } as unknown as R2Bucket;
  const res = await worker.fetch(
    request(form([entry, ['js/a.mjs', 'export default 42', 'text/javascript']])),
    { ...env, DOCUMENTS: bucket },
  );
  expect(res.status).toBe(201);
  const result = await res.json<SitePublishResult>();
  expect(isSitePublishResult(result)).toBe(true);
  const { siteId, deploymentId } = result;
  expect(result).toEqual({
    siteId,
    deploymentId,
    version: 1,
    url: 'https://' + siteId + '.mote.pub',
  });
  const prefix = 'sites/' + siteId + '/deployments/' + deploymentId + '/';
  expect(keys.at(-1)).toBe(prefix + 'manifest.json');
  expect(keys.slice(0, -1).sort()).toEqual([
    prefix + 'files/index.html',
    prefix + 'files/js/a.mjs',
  ]);
  expect(isSiteManifest(await (await env.DOCUMENTS.get(keys.at(-1)!))!.json())).toBe(true);
  const row = await env.CATALOG.prepare(
    `SELECT p.state,p.space_id,p.actor_id,d.preview_id,d.version,d.file_count,d.state deployment,o.result,s.current_deployment
 FROM publications p JOIN sites s ON p.public_id=s.site_id JOIN deployments d ON d.site_id=s.site_id JOIN operations o ON o.publication_id=p.id WHERE p.public_id=?`,
  )
    .bind(siteId)
    .first<{ preview_id: string }>();
  expect(row).toMatchObject({
    state: 'active',
    space_id: 'personal',
    actor_id: 'automation',
    deployment: 'committed',
    version: 1,
    file_count: 2,
    current_deployment: deploymentId,
    result: 'committed',
  });
  expect(row!.preview_id).toMatch(/^[a-z2-7]{20}$/);
  expect([siteId, deploymentId]).not.toContain(row!.preview_id);
});

it.each(['file', 'manifest', 'commit', 'zero-row'])(
  'keeps the site and preview private on a %s failure',
  async (kind) => {
    const env = await config();
    const bucket = {
      put: async (key: string, data: Uint8Array | string, options: R2PutOptions) => {
        if (kind === 'file' || (kind === 'manifest' && key.endsWith('/manifest.json')))
          throw new Error('private failure');
        return env.DOCUMENTS.put(key, data, options);
      },
    } as unknown as R2Bucket;
    if (kind === 'commit' || kind === 'zero-row')
      await env.CATALOG.prepare(
        'CREATE TRIGGER fail_site BEFORE UPDATE ON deployments BEGIN SELECT RAISE(' +
          (kind === 'commit' ? "ABORT,'failed'" : 'IGNORE') +
          '); END',
      ).run();
    try {
      const res = await worker.fetch(request(form()), { ...env, DOCUMENTS: bucket });
      expect(res.status).toBe(500);
      const msg = await res.text();
      const op = msg.match(/operation ([0-9a-f-]+)/)?.[1];
      expect(op).toBeTruthy();
      expect(msg).not.toContain('private failure');
      expect(
        await env.CATALOG.prepare(
          `SELECT p.state,s.current_deployment,d.state deployment FROM operations o JOIN publications p ON p.id=o.publication_id
    JOIN sites s ON p.public_id=s.site_id JOIN deployments d ON d.site_id=s.site_id WHERE o.operation_id=?`,
        )
          .bind(op)
          .first(),
      ).toMatchObject({ state: 'pending', current_deployment: null, deployment: 'pending' });
    } finally {
      await env.CATALOG.prepare('DROP TRIGGER IF EXISTS fail_site').run();
    }
  },
);
it('reconciles a lost commit response without repeating writes', async () => {
  const env = await config();
  let batches = 0;
  const db = {
    prepare: env.CATALOG.prepare.bind(env.CATALOG),
    batch: async (stmts: D1PreparedStatement[]) => {
      const result = await env.CATALOG.batch(stmts);
      if (++batches === 2) throw new Error('lost reply');
      return result;
    },
  };
  const res = await worker.fetch(request(form()), { ...env, CATALOG: db as unknown as D1Database });
  expect(res.status).toBe(201);
  expect(batches).toBe(2);
});

it('accepts two 10 MiB files and 200 separate paths with identical content at the limits', async () => {
  const env = await config();
  const html = new Uint8Array(10485760).fill(65);
  const response = await worker.fetch(
    request(
      form([
        ['index.html', html, 'text/html'],
        ['copy.html', html, 'text/html'],
      ]),
    ),
    env,
  );
  expect(response.status).toBe(201);
  const large = await response.json<SitePublishResult>();
  expect(
    await env.CATALOG.prepare('SELECT bytes,file_count FROM deployments WHERE site_id=?')
      .bind(large.siteId)
      .first(),
  ).toEqual({ bytes: 20971520, file_count: 2 });
  const repeated = Array.from({ length: 199 }, (_, i): Upload => [
    i + '.js',
    'x',
    'text/javascript',
  ]);
  const many = await worker.fetch(request(form([entry, ...repeated])), env);
  expect(many.status).toBe(201);
  const { siteId } = await many.json<SitePublishResult>();
  expect(
    await env.CATALOG.prepare('SELECT file_count FROM deployments WHERE site_id=?')
      .bind(siteId)
      .first(),
  ).toEqual({ file_count: 200 });
}, 30000);

it('allows Unicode escapes across a full manifest of long paths', async () => {
  const directory = ('a'.repeat(222) + '/').repeat(4);
  const files = Array.from({ length: 199 }, (_, i): Upload => [
    directory + String(i).padStart(5, '0') + '.js',
    'x',
    'text/javascript',
  ]);
  const body = form([entry, ...files]);
  const json = String(body.get('manifest'));
  const escaped = json.replaceAll('a', '\\u0061');
  expect(escaped.length).toBeGreaterThan(1024 * 1024);
  expect(JSON.parse(escaped)).toEqual(JSON.parse(json));
  const env = await config();
  body.set('manifest', escaped.padEnd(2 * 1024 * 1024 + 1, ' '));
  expect((await worker.fetch(request(body), env)).status).toBe(413);
  body.set('manifest', escaped);
  const response = await worker.fetch(request(body), env);
  expect(response.status).toBe(201);
}, 30000);

it('never overwrites a snapshot key, even when an object already exists before a put', async () => {
  const env = await config();
  let key = '';
  const bucket = {
    put: async (path: string, data: Uint8Array | string, options: R2PutOptions) => {
      if (!key) {
        key = path;
        await env.DOCUMENTS.put(key, 'original');
      }
      return env.DOCUMENTS.put(path, data, options);
    },
  } as unknown as R2Bucket;
  const res = await worker.fetch(request(form()), { ...env, DOCUMENTS: bucket });
  expect(res.status).toBe(500);
  expect(await (await env.DOCUMENTS.get(key))!.text()).toBe('original');
});

function update(siteId: string, body = form(), authorization = token) {
  return new Request(endpoint + '/' + siteId + '/deployments', {
    method: 'POST',
    headers: { Authorization: authorization },
    body,
  });
}

async function seedSite(env: Awaited<ReturnType<typeof config>>) {
  const result = await worker.fetch(request(form()), env);
  expect(result.status).toBe(201);
  return result.json<SitePublishResult>();
}

it('lets a different authorized service update an existing site in the same space and audits both actors', async () => {
  const env = await config();
  const first = await seedSite(env);
  const other = createApiWorker(async () => ({ kind: 'service', subject: 'pipeline' }));
  const bindings = {
    ...env,
    MOTE_PUBLISHERS: JSON.stringify({
      spaceId: 'personal',
      actors: { 'service:pipeline': 'builder' },
    }),
  };
  const second = await other.fetch(
    update(first.siteId, form([['index.html', 'new', 'text/html']]), ''),
    bindings,
  );
  expect(second.status).toBe(201);
  const result = await second.json<SitePublishResult>();
  expect(result).toEqual({ ...first, deploymentId: expect.any(String), version: 2 });
  expect(result.deploymentId).not.toBe(first.deploymentId);
  const record = await env.CATALOG.prepare(
    `SELECT p.actor_id creator,p.revision,p.bytes,d.actor_id publisher,o.actor_kind,o.actor_id,o.previous_version,o.next_version,o.result,o.expected_revision
    FROM publications p JOIN sites s ON s.site_id=p.public_id JOIN deployments d ON d.site_id=s.site_id AND d.deployment_id=s.current_deployment
    JOIN operations o ON o.publication_id=p.id AND o.next_version=d.deployment_id WHERE p.public_id=?`,
  )
    .bind(first.siteId)
    .first();
  expect(record).toMatchObject({
    creator: 'automation',
    publisher: 'builder',
    actor_kind: 'service',
    actor_id: 'builder',
    revision: 3,
    expected_revision: 2,
    bytes: 3,
    previous_version: first.deploymentId,
    next_version: result.deploymentId,
    result: 'committed',
  });
  const revoked = update(first.siteId);
  expect((await other.fetch(revoked, env)).status).toBe(401);
  expect(revoked.bodyUsed).toBe(false);
});

it('rejects unavailable, unauthorized or foreign sites before reading the body without creating another site', async () => {
  const env = await config();
  const site = await seedSite(env);
  const count = () => env.CATALOG.prepare('SELECT count(*) n FROM operations').first();
  const start = await count();
  const otherSpace = JSON.stringify({ spaceId: 'other', actors: { token: 'automation' } });
  for (const [target, diff, credential, status] of [
    [site.siteId, {}, '', 401],
    [site.siteId, {}, 'Bearer revoked', 401],
    [site.siteId, { MOTE_PUBLISHERS: '{}' }, token, 401],
    [site.siteId, { MOTE_PUBLISHERS: otherSpace }, token, 404],
    [
      site.siteId,
      { MOTE_SITE_DOMAIN: 'test.invalid', VIEWER_BASE_URL: 'https://test.invalid' },
      token,
      404,
    ],
    [site.siteId, { MOTE_STORAGE_MODE: 'migrating' }, token, 403],
    ['x'.repeat(20), {}, token, 404],
    ['invalid', {}, token, 400],
  ] as const) {
    const req = update(target, form(), credential);
    expect((await worker.fetch(req, { ...env, ...diff })).status).toBe(status);
    expect(req.bodyUsed).toBe(false);
  }
  const cross = update(site.siteId);
  cross.headers.set('Origin', site.url);
  expect((await worker.fetch(cross, env)).status).toBe(403);
  expect(cross.bodyUsed).toBe(false);
  for (const state of ['disabled', 'deleting', 'deleted', 'pending']) {
    await env.CATALOG.prepare('UPDATE publications SET state=? WHERE public_id=?')
      .bind(state, site.siteId)
      .run();
    const req = update(site.siteId);
    expect((await worker.fetch(req, env)).status).toBe(404);
    expect(req.bodyUsed).toBe(false);
  }
  expect(await count()).toEqual(start);
});

it('rejects invalid and oversized updates and detects a revision change while uploading', async () => {
  const env = await config();
  const first = await seedSite(env);
  const read = () =>
    env.CATALOG.prepare('SELECT current_deployment FROM sites WHERE site_id=?')
      .bind(first.siteId)
      .first();
  for (const [body, status] of [
    [form([entry, ['bad.js', 'x', 'image/png']]), 415],
    [
      form([
        entry,
        ...Array.from({ length: 200 }, (_, i): Upload => [i + '.js', 'same', 'text/javascript']),
      ]),
      413,
    ],
    [form([['index.html', new Uint8Array(10485761), 'text/html']]), 413],
  ] as const) {
    expect((await worker.fetch(update(first.siteId, body), env)).status).toBe(status);
    expect(await read()).toEqual({ current_deployment: first.deploymentId });
  }
  const bucket = {
    put: async (key: string, data: Uint8Array | string, options: R2PutOptions) => {
      const result = await env.DOCUMENTS.put(key, data, options);
      if (key.endsWith('/manifest.json'))
        await env.CATALOG.prepare('UPDATE publications SET revision=revision+1 WHERE public_id=?')
          .bind(first.siteId)
          .run();
      return result;
    },
  } as unknown as R2Bucket;
  const conflict = await worker.fetch(update(first.siteId), { ...env, DOCUMENTS: bucket });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: { code: 'CONFLICT' } });
  expect(await read()).toEqual({ current_deployment: first.deploymentId });
  expect((await worker.fetch(update(first.siteId), env)).status).toBe(201);
});

it('applies the full 20 MiB allowance to each update and preserves the pointer on a one-byte overflow', async () => {
  const env = await config();
  const { siteId } = await seedSite(env);
  const max = new Uint8Array(10485760).fill(65);
  const snapshot: Upload[] = [
    ['index.html', max, 'text/html'],
    ['second.html', max, 'text/html'],
  ];
  const full = await worker.fetch(update(siteId, form(snapshot)), env);
  expect(full.status).toBe(201);
  const result = await full.json<SitePublishResult>();
  expect(result.version).toBe(2);
  const over = await worker.fetch(
    update(siteId, form([...snapshot, ['extra.js', 'x', 'text/javascript']])),
    env,
  );
  expect(over.status).toBe(413);
  expect(
    await env.CATALOG.prepare('SELECT current_deployment FROM sites WHERE site_id=?')
      .bind(siteId)
      .first(),
  ).toEqual({ current_deployment: result.deploymentId });
}, 30000);

it('accepts subdomain only on creation and preserves the original URL for older clients', async () => {
  const base = await config();
  const env = { ...base, MOTE_SITE_ALIASES: 'write', MOTE_RESERVED_SUBDOMAINS: 'billing' };
  function create(subdomain: unknown) {
    const body = form();
    body.set(
      'manifest',
      JSON.stringify({ ...JSON.parse(String(body.get('manifest'))), subdomain }),
    );
    return request(body);
  }
  expect((await worker.fetch(create('weekly'), base)).status).toBe(403);
  for (const s of ['admin', 'billing', 'bad.host', 'v-local', 'ab', 'a'.repeat(64), null, 123, ''])
    expect((await worker.fetch(create(s), env)).status).toBe(400);
  const response = await worker.fetch(create('WeeKly'), env);
  expect(response.status).toBe(201);
  const result = await response.json<SitePublishResult>();
  const customUrl = 'https://weekly.mote.pub';
  expect(result).toMatchObject({
    version: 1,
    customUrl,
    url: 'https://' + result.siteId + '.mote.pub',
  });
  expect((await worker.fetch(create('weekly'), env)).status).toBe(409);
  const deploy = endpoint + '/' + result.siteId + '/deployments';
  expect((await worker.fetch(new Request(deploy, create('rename')), env)).status).toBe(400);
  const second = await worker.fetch(new Request(deploy, request(form())), {
    ...env,
    MOTE_SITE_ALIASES: 'read',
  });
  expect(await second.json()).toMatchObject({ version: 2, customUrl, url: result.url });
});
