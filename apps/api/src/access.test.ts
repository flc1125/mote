import { expect, it } from 'vitest';
import api from './index.js';
import { managedEnv } from './test-catalog.js';
import { TEST_PUBLISH_TOKEN } from './test-token.js';
import viewer from '../../viewer/src/index.js';
import site from '../../site/src/index.js';

const root = 'https://mote.pub';
const token = 'Bearer ' + TEST_PUBLISH_TOKEN;
const password = 'fixture only';
async function fixture() {
  return {
    ...(await managedEnv()),
    VIEWER_BASE_URL: root,
    MOTE_STORAGE_MODE: 'managed',
    MOTE_ACCESS_WRITES: 'enabled',
    MOTE_SITE_DOMAIN: 'mote.pub',
    MOTE_SITE_ALIASES: 'write',
  };
}
function publish(access: unknown, version = 2, secret?: string) {
  const form = new FormData();
  form.append(
    'manifest',
    JSON.stringify({
      version,
      entry: 'private.md',
      assets: [{ field: 'asset_0', references: ['a.png'] }],
      access,
    }),
  );
  form.append(
    'document',
    new File(['# Private\n![local](a.png)'], 'private.md', { type: 'text/markdown' }),
  );
  form.append(
    'asset_0',
    new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])], 'a.png', {
      type: 'image/png',
    }),
  );
  if (secret) form.append('password', secret);
  return new Request(root + '/api/v1/publish', {
    method: 'POST',
    headers: { Authorization: token },
    body: form,
  });
}
it('does not downgrade misplaced or unsupported protection requests', async () => {
  const env = await fixture();
  const access = { passwordMode: 'provided' };
  for (const change of [
    { MOTE_ACCESS_WRITES: undefined },
    { MOTE_STORAGE_MODE: 'migrating' },
    { MOTE_STORAGE_MODE: 'r2' },
  ]) {
    expect((await api.fetch(publish(access, 2, password), { ...env, ...change })).status).toBe(403);
  }
  for (const request of [
    publish(access, 1),
    publish(access),
    publish({ passwordMode: 'pending' }, 2, password),
    publish({ passwordMode: 'none' }),
    publish({ passwordMode: 'pending', expiresIn: '7d', expiresAt: '2099-01-01T00:00:00Z' }),
  ])
    expect((await api.fetch(request, env)).status).toBe(400);
});
it('publishes a protected document with an image, gates all reads, and keeps R2 free of secrets', async () => {
  const env = await fixture();
  const response = await api.fetch(
    publish({ passwordMode: 'provided', expiresIn: '7d' }, 2, password),
    env,
  );
  expect(response.status).toBe(201);
  const item = await response.json<{ url: string; id: string }>();
  expect(item).toMatchObject({ access: { mode: 'password', expiresAt: expect.any(String) } });
  expect(JSON.stringify(item)).not.toContain(password);
  const credential = await env.CATALOG.prepare(
    'SELECT password_hash FROM publication_passwords JOIN publications ON id=publication_id WHERE public_id=?',
  )
    .bind(item.id)
    .first<string>('password_hash');
  expect(credential).toMatch(/^scrypt:16384-8-5:/);
  const stored = await env.DOCUMENTS.get('managed/documents/' + item.id + '/manifest.json');
  const manifest = await stored!.text();
  expect(manifest).not.toMatch(/fixture only|password|expiresAt|access|scrypt/);
  const asset = item.url + '/a/' + JSON.parse(manifest).assets[0].id;
  const get = (url: string, init?: RequestInit) => viewer.fetch(new Request(url, init), env);
  for (const url of [item.url, item.url + '/', asset]) {
    for (const init of [
      { method: 'HEAD' },
      { headers: { Range: 'bytes=0-1' } },
      { headers: { 'If-None-Match': '*' } },
    ] as RequestInit[]) {
      const result = await get(url, init);
      expect(result.status).toBe(404);
      expect(result.headers.get('etag')).toBeNull();
      expect(result.headers.get('cache-control')).toBe('no-store');
    }
  }
  const nav = { headers: { Accept: 'text/html' } };
  expect((await get(asset, nav)).status).toBe(404);
  const start = await get(item.url, nav);
  expect(start.status).toBe(303);
  const cookie = start.headers.get('Set-Cookie')!.split(';')[0]!;
  const login = start.headers.get('location')!;
  const form = await (await get(login, { headers: { Cookie: cookie } })).text();
  expect(form).not.toContain('Private');
  const csrf = form.match(/name="csrf" value="([^"]+)"/)![1]!;
  const verified = await get(login, {
    method: 'POST',
    headers: { Origin: root, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf, password }).toString(),
  });
  expect(verified.status).toBe(303);
  for (const url of [item.url, asset])
    expect((await get(url, { headers: { Cookie: cookie } })).status).toBe(200);
  await env.CATALOG.prepare('UPDATE publications SET expires_at=? WHERE public_id=?')
    .bind(Date.now(), item.id)
    .run();
  for (const url of [item.url, asset])
    expect((await get(url, { headers: { Cookie: cookie } })).status).toBe(404);
});
it('advertises protected MCP tools only when enabled and enforces them on every Site hostname', async () => {
  const env = await fixture();
  const rpc = (name?: string, args?: unknown, enabled = true) =>
    api.fetch(
      new Request(root + '/api/mcp', {
        method: 'POST',
        headers: { Authorization: token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 1,
          jsonrpc: '2.0',
          method: name ? 'tools/call' : 'tools/list',
          params: name ? { name, arguments: args } : {},
        }),
      }),
      { ...env, MOTE_ACCESS_WRITES: enabled ? 'enabled' : undefined },
    );
  expect(await (await rpc()).text()).toContain('publish_html_with_access');
  expect(await (await rpc(undefined, undefined, false)).text()).not.toContain('_with_access');
  expect(
    await (
      await rpc('publish_markdown_with_access', {
        markdown: 'text',
        access: { passwordMode: 'pending' },
      })
    ).json(),
  ).toMatchObject({ result: { structuredContent: { access: { mode: 'pending' } } } });
  const args = {
    html: '<p>locked</p>',
    subdomain: 'reports',
    access: { passwordMode: 'generate' },
  };
  expect(await (await rpc('publish_html', args)).json()).toHaveProperty('error');
  const result = await (
    await rpc('publish_html_with_access', args)
  ).json<{ result: { structuredContent: { siteId: string; customUrl: string; url: string } } }>();
  const item = result.result.structuredContent;
  expect(item).toMatchObject({
    access: { mode: 'password' },
    generatedPassword: expect.any(String),
  });
  const preview = await env.CATALOG.prepare('SELECT preview_id FROM deployments WHERE site_id=?')
    .bind(item.siteId)
    .first<{ preview_id: string }>();
  for (const url of [item.url, item.customUrl, 'https://v-' + preview!.preview_id + '.mote.pub']) {
    for (const path of ['/', '/index.html', '/child/']) {
      const res = await site.fetch(
        new Request(url + path, { headers: { Accept: 'text/html' } }),
        env,
      );
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toMatch(/^https:\/\/mote\.pub\/unlock\?r=/);
      expect(res.headers.get('Set-Cookie')).not.toContain('Domain=');
    }
    const resource = await site.fetch(
      new Request(url + '/a.js', { headers: { Accept: 'text/html' } }),
      env,
    );
    expect(resource.status).toBe(404);
  }
});
