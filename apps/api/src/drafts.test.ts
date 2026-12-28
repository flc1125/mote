import { expect, it } from 'vitest';
import {
  MANAGEMENT_PATH,
  draftSavedSchema,
  draftListSchema,
  draftLiveSchema,
  draftDiscardedSchema,
  type SitePublishResult,
} from '@mote/protocol';
import { createApiWorker, type Env } from './index.js';
import { ownerEnv } from './test-catalog.js';

const root = 'https://mote.pub';
const owner = createApiWorker(async () => ({ kind: 'user', subject: 'fixture-owner' }));
const publisher = createApiWorker(async () => ({ kind: 'user', subject: 'other' }));
const fixture = async () => ({ ...(await ownerEnv()), MOTE_SITE_DRAFTS: 'write' });

function snapshot(extra = {}) {
  const data = new FormData();
  data.append(
    'manifest',
    JSON.stringify({
      version: 1,
      entry: 'index.html',
      files: [
        { path: 'index.html', field: 'file_0' },
        { path: 'js/app.js', field: 'file_1' },
      ],
      ...extra,
    }),
  );
  data.append('file_0', new File(['<p>changed</p>'], 'index.html', { type: 'text/html' }));
  data.append('file_1', new File(['alert(42)'], 'app.js', { type: 'text/javascript' }));
  return data;
}
function upload(siteId: string, body = snapshot(), query = '') {
  return new Request(root + '/api/v1/sites/' + siteId + '/drafts' + query, {
    method: 'POST',
    body,
  });
}
function json(body: unknown, path = MANAGEMENT_PATH) {
  return new Request(root + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
function toolCall(name: string, args: unknown) {
  return { id: 7, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } };
}
async function manage(env: Env, request: unknown, status = 200) {
  const response = await owner.fetch(json(request), env);
  expect(response.status).toBe(status);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return response.json();
}
async function rpc(env: Env, message: unknown, worker = owner) {
  const response = await worker.fetch(json(message, '/api/mcp'), env);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return response.json<{
    result: {
      tools: { name: string }[];
      isError?: boolean;
      content: { text: string }[];
      structuredContent: Record<string, unknown>;
    };
    error?: { code: number };
  }>();
}
async function seed(env: Env) {
  const response = await owner.fetch(
    new Request(root + '/api/v1/sites', { method: 'POST', body: snapshot() }),
    env,
  );
  expect(response.status).toBe(201);
  return response.json<SitePublishResult>();
}

it('checks owner, site domain, mode, space and target before reading draft uploads', async () => {
  const env = await fixture();
  const { siteId } = await seed(env);
  const unread = async (request: Request, expected: number, diff = {}, worker = owner) => {
    const response = await worker.fetch(request, { ...env, ...diff });
    expect(response.status).toBe(expected);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(request.bodyUsed).toBe(false);
  };
  await unread(
    upload(siteId),
    401,
    {},
    createApiWorker(async () => null),
  );
  await unread(upload(siteId), 403, {}, publisher);
  await unread(
    upload(siteId),
    403,
    {},
    createApiWorker(async () => ({ kind: 'token' })),
  );
  await unread(
    upload(siteId),
    403,
    {},
    createApiWorker(async () => ({ kind: 'service', subject: 'fixture-owner' })),
  );
  for (const diff of [
    { MOTE_SITE_DRAFTS: undefined },
    { MOTE_SITE_DRAFTS: 'off' },
    { MOTE_SITE_DRAFTS: 'invalid' },
    { MOTE_SITE_DRAFTS: 'read' },
    { MOTE_MANAGEMENT_MODE: 'read' },
    { MOTE_MANAGEMENT_MODE: 'off' },
    { MOTE_STORAGE_MODE: 'migrating' },
    { MOTE_STORAGE_MODE: 'r2' },
    { MOTE_SITE_DOMAIN: 'test.mote.pub' },
    { VIEWER_BASE_URL: 'https://test.mote.pub' },
  ])
    await unread(upload(siteId), 403, diff);
  const untrusted = upload(siteId);
  untrusted.headers.set('Origin', 'https://weekly.mote.pub');
  await unread(untrusted, 403);
  await unread(upload(siteId), 404, {
    MOTE_PUBLISHERS: JSON.stringify({
      spaceId: 'other',
      actors: { 'user:fixture-owner': 'alice' },
    }),
  });
  await unread(upload('x'.repeat(20)), 404);
  await unread(upload('bad'), 400);
  await unread(upload(siteId, snapshot(), '?unrelated=1'), 400);
  await unread(new Request(upload(siteId).url, { method: 'PUT', body: snapshot() }), 405);
  for (const state of ['disabled', 'deleting']) {
    await env.CATALOG.prepare('UPDATE publications SET state=? WHERE public_id=?')
      .bind(state, siteId)
      .run();
    await unread(upload(siteId), 404);
  }
});

it('accepts only complete, bounded snapshots without creation or target overrides', async () => {
  const env = await fixture();
  const { siteId } = await seed(env);
  const extra = snapshot();
  extra.append('siteId', siteId);
  const unsupported = snapshot();
  unsupported.set('file_1', new File(['bad'], 'invalid', { type: 'image/png' }));
  const oversized = snapshot();
  oversized.set('file_1', new File([new Uint8Array(10485761)], 'big', { type: 'text/javascript' }));
  for (const [body, status] of [
    [extra, 400],
    [snapshot({ subdomain: 'new-name' }), 400],
    [snapshot({ siteId }), 400],
    [snapshot({ deploymentId: siteId }), 400],
    [snapshot({ version: 2, access: { passwordMode: 'pending' } }), 400],
    [snapshot({ entry: 'other.html' }), 422],
    [unsupported, 415],
    [oversized, 413],
  ] as const)
    expect((await owner.fetch(upload(siteId, body), env)).status).toBe(status);
  const update = root + '/api/v1/sites/' + siteId + '/deployments';
  const misplaced = new Request(update + '?draft=true', { method: 'POST', body: snapshot() });
  expect((await owner.fetch(misplaced, env)).status).toBe(400);
  expect(misplaced.bodyUsed).toBe(false);
  const marked = new Request(update, { method: 'POST', body: snapshot({ draft: true }) });
  expect((await owner.fetch(marked, env)).status).toBe(400);
  expect(
    await env.CATALOG.prepare('SELECT count(*) n FROM deployments WHERE site_id=?')
      .bind(siteId)
      .first(),
  ).toEqual({ n: 1 });
});

it('advertises and enforces owner draft capabilities independently from direct publishing', async () => {
  const env = await fixture();
  const { siteId, deploymentId } = await seed(env);
  const tools = async (config: Env, worker = owner) =>
    (await rpc(config, { id: 7, method: 'tools/list' }, worker)).result.tools
      .map((t) => t.name)
      .filter((name) => name.includes('draft'))
      .sort();
  const writes = ['discard_site_draft', 'promote_site_draft', 'save_html_draft'];
  expect(await tools(env)).toEqual([...writes, 'list_site_drafts'].sort());
  expect(await tools(env, publisher)).toEqual([]);
  expect((await rpc(env, toolCall('list_site_drafts', { siteId }), publisher)).result.isError).toBe(
    true,
  );
  const query = { kind: 'site', id: siteId, action: 'list-drafts' };
  for (const diff of [
    { MOTE_MANAGEMENT_MODE: 'off' },
    { MOTE_SITE_DRAFTS: 'garbage' },
    { MOTE_SITE_DRAFTS: 'off' },
    { MOTE_SITE_DOMAIN: 'test.mote.pub' },
  ]) {
    const config = { ...env, ...diff };
    expect(await tools(config)).toEqual([]);
    await manage(config, query, 403);
    expect((await rpc(config, toolCall('list_site_drafts', { siteId }))).result.isError).toBe(true);
  }
  for (const diff of [{ MOTE_MANAGEMENT_MODE: 'read' }, { MOTE_SITE_DRAFTS: 'read' }]) {
    const config = { ...env, ...diff };
    expect(await tools(config)).toEqual(['list_site_drafts']);
    await manage(config, query);
    for (const name of writes)
      expect((await rpc(config, toolCall(name, {}))).result.isError).toBe(true);
    await manage(
      config,
      { ...query, action: 'promote-draft', deploymentId, revision: 2, version: 1 },
      403,
    );
  }
  expect(
    (await rpc(env, toolCall('publish_html', { siteId, html: 'direct' }), publisher)).result
      .structuredContent,
  ).toMatchObject({ version: 2 });
});

it('rejects ambiguous or malformed management and MCP calls without changing the site', async () => {
  const env = await fixture();
  const { siteId, deploymentId } = await seed(env);
  const site = { kind: 'site', id: siteId };
  const selected = { deploymentId, revision: 2, version: 1 };
  for (const request of [
    { ...site, action: 'list-drafts', html: 'secret' },
    { ...site, action: 'list-drafts', before: 0 },
    { ...site, action: 'promote-draft', ...selected, revision: undefined },
    { ...site, action: 'promote-draft', ...selected, path: 'secret' },
    { ...site, action: 'discard-draft', ...selected, confirmDeploymentId: siteId },
    { ...site, action: 'discard-draft', ...selected },
  ])
    await manage(env, request, 400);
  for (const [name, args] of [
    ['save_html_draft', { html: 'secret' }],
    ['save_html_draft', { siteId, html: '' }],
    ['save_html_draft', { siteId, html: 'secret', path: '/file' }],
    ['save_html_draft', { siteId, html: 'secret', access: { passwordMode: 'pending' } }],
    ['save_site_draft', { siteId, path: '/file' }],
    ['list_site_drafts', { siteId, before: -1 }],
    ['promote_site_draft', { siteId, ...selected, html: 'secret' }],
    ['discard_site_draft', { siteId, ...selected, confirmDeploymentId: siteId }],
    ['publish_html', { siteId, html: 'secret', draft: true }],
  ] as const) {
    const result = await rpc(env, toolCall(name, args));
    expect(result.error?.code).toBe(-32602);
    expect(JSON.stringify(result)).not.toContain('secret');
  }
  const misplaced = toolCall('save_html_draft', { siteId, html: 'secret' });
  expect(
    (await rpc(env, { ...misplaced, params: { ...misplaced.params, path: 'x' } })).error?.code,
  ).toBe(-32602);
  expect(
    await (await owner.fetch(json(misplaced, '/api/mcp?ignored=1'), env)).json(),
  ).toMatchObject({ error: { code: -32602 } });
  expect(
    (await rpc(env, toolCall('get_publication_settings', site))).result.structuredContent,
  ).toMatchObject({ version: 1, revision: 2 });
});

it('keeps drafts manageable while alias reads are off and restores the binding on re-enable', async () => {
  const env = await fixture();
  const { siteId, url } = await seed(env);
  const site = { kind: 'site', id: siteId };
  const settings = { ...site, action: 'settings' };
  const subdomain = 'paused-alias';
  await manage(env, { ...site, action: 'set-subdomain', subdomain, revision: 2 });
  const off = { ...env, MOTE_SITE_ALIASES: 'off' };
  const hidden = await manage(off, settings);
  expect(hidden).toMatchObject({ url, subdomain: null, revision: 3 });
  expect(hidden).not.toHaveProperty('customUrl');
  await manage(off, { ...site, action: 'remove-subdomain', revision: 3 }, 403);
  const save = async () =>
    draftSavedSchema.parse(await (await owner.fetch(upload(siteId), off)).json());
  const first = await save();
  const list = (await rpc(off, toolCall('list_site_drafts', { siteId }))).result;
  expect(list.structuredContent).toMatchObject({ url, items: [{ version: first.version }] });
  expect(JSON.stringify(list)).not.toContain(subdomain);
  const select = ({ deploymentId, revision, version }: typeof first) => ({
    ...site,
    deploymentId,
    revision,
    version,
  });
  const live = await manage(off, { ...select(first), action: 'promote-draft' });
  expect(live).toMatchObject({ status: 'live', url });
  expect(live).not.toHaveProperty('customUrl');
  const second = await save();
  expect(
    await manage(off, {
      ...select(second),
      action: 'discard-draft',
      confirmDeploymentId: second.deploymentId,
    }),
  ).toMatchObject({ status: 'discarded' });
  expect(await manage(env, settings)).toMatchObject({
    url,
    subdomain,
    customUrl: 'https://paused-alias.mote.pub',
    version: first.version,
  });
});

it('saves complete snapshots and promotes the exact reviewed deployment without more writes', async () => {
  const env = await fixture();
  const { siteId } = await seed(env);
  const site = { kind: 'site', id: siteId };
  await manage(env, { ...site, action: 'lock', revision: 2 });
  const response = await owner.fetch(upload(siteId), env);
  expect(response.status).toBe(201);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const first = draftSavedSchema.parse(await response.json());
  expect(first).toMatchObject({
    siteId,
    version: 2,
    liveVersion: 1,
    baseVersion: 1,
    revision: 4,
    previewUrl: expect.stringMatching(/^https:\/\/admin\.mote\.pub\/#draft=[a-z2-7]{20}$/),
  });
  const saved = (await rpc(env, toolCall('save_html_draft', { siteId, html: '<h1>private</h1>' })))
    .result;
  const second = draftSavedSchema.parse(saved.structuredContent);
  expect(second).toMatchObject({ siteId, version: 3, liveVersion: 1, revision: 5 });
  expect(saved.content[0]?.text).toContain(second.previewUrl);
  expect(saved.content[0]?.text).not.toContain('private</h1>');
  const list = draftListSchema.parse(
    (await rpc(env, toolCall('list_site_drafts', { siteId }))).result.structuredContent,
  );
  expect(list).toMatchObject({
    siteId,
    revision: 5,
    liveVersion: 1,
    access: { mode: 'pending' },
    items: [
      { version: 3, deploymentId: second.deploymentId, fileCount: 1 },
      { version: 2, deploymentId: first.deploymentId, fileCount: 2 },
    ],
  });
  const readOnlyPage = await manage(
    { ...env, MOTE_SITE_DRAFTS: 'read' },
    { ...site, action: 'list-drafts', before: second.version },
  );
  expect(readOnlyPage).toMatchObject({
    revision: list.revision,
    items: [{ version: first.version, actions: [], previewUrl: first.previewUrl }],
    nextBefore: null,
  });
  const chosen = { deploymentId: first.deploymentId, version: first.version };
  const stale = await manage(
    env,
    { ...site, action: 'promote-draft', ...chosen, revision: first.revision },
    409,
  );
  expect(stale).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
  const readOnlyBucket = { get: env.DOCUMENTS.get.bind(env.DOCUMENTS) } as unknown as R2Bucket;
  const promoted = (
    await rpc(
      { ...env, DOCUMENTS: readOnlyBucket },
      toolCall('promote_site_draft', { siteId, ...chosen, revision: list.revision }),
    )
  ).result;
  const live = draftLiveSchema.parse(promoted.structuredContent);
  expect(live).toMatchObject({ ...chosen, siteId, revision: 6, access: { mode: 'pending' } });
  expect(promoted.content[0]?.text).toContain(live.url);
  expect(promoted.content[0]?.text).toContain('pending');
  expect(promoted.content[0]?.text).not.toContain(first.previewUrl);
  const remaining = draftListSchema.parse(await manage(env, { ...site, action: 'list-drafts' }));
  expect(remaining).toMatchObject({
    liveVersion: 2,
    items: [{ version: 3, stale: true, actions: ['discard'] }],
  });
  const old = { deploymentId: second.deploymentId, version: 3, revision: 6 };
  const blocked = await manage(env, { ...site, action: 'promote-draft', ...old }, 409);
  expect(blocked).toMatchObject({ error: { code: 'DRAFT_STALE' } });
  const discarded = await rpc(
    env,
    toolCall('discard_site_draft', { siteId, ...old, confirmDeploymentId: old.deploymentId }),
  );
  expect(draftDiscardedSchema.parse(discarded.result.structuredContent)).toMatchObject({
    ...old,
    siteId,
    revision: 7,
    cleanupPending: false,
  });
});

it.each(['REST', 'MCP'])(
  'pins the target before reading %s and rejects a concurrent live update',
  async (transport) => {
    const env = await fixture();
    const { siteId } = await seed(env);
    const request =
      transport === 'REST'
        ? upload(siteId)
        : json(toolCall('save_html_draft', { siteId, html: 'candidate' }), '/api/mcp');
    const bytes = new Uint8Array(await request.arrayBuffer());
    const body = new ReadableStream(
      {
        async pull(controller) {
          const direct = await rpc(env, toolCall('publish_html', { siteId, html: 'new live' }));
          expect(direct.result.structuredContent.version).toBe(2);
          controller.enqueue(bytes);
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const response = await owner.fetch(
      new Request(request.url, { method: 'POST', headers: request.headers, body }),
      env,
    );
    if (transport === 'REST') {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
    } else {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        id: 7,
        result: {
          isError: true,
          content: [{ text: expect.stringContaining('REVISION_CONFLICT') }],
        },
      });
    }
    expect(
      (await rpc(env, toolCall('list_site_drafts', { siteId }))).result.structuredContent,
    ).toMatchObject({ liveVersion: 2, items: [] });
  },
);

it('lists disabled sites without previews and reports accepted discard while cleanup is pending', async () => {
  const env = await fixture();
  const { siteId } = await seed(env);
  const { deploymentId, version } = draftSavedSchema.parse(
    await (await owner.fetch(upload(siteId), env)).json(),
  );
  await env.CATALOG.prepare(
    "UPDATE publications SET state='disabled', revision=revision+1 WHERE public_id=?",
  )
    .bind(siteId)
    .run();
  const site = { kind: 'site', id: siteId };
  const list = draftListSchema.parse(await manage(env, { ...site, action: 'list-drafts' }));
  expect(list.items[0]?.actions).toEqual(['discard']);
  expect(list.items[0]?.previewUrl).toBeUndefined();
  const bucket = {
    list: env.DOCUMENTS.list.bind(env.DOCUMENTS),
    async delete() {
      throw new Error('unavailable');
    },
  } as unknown as R2Bucket;
  const discard = {
    ...site,
    action: 'discard-draft',
    deploymentId,
    confirmDeploymentId: deploymentId,
    version,
    revision: list.revision,
  };
  const response = await manage({ ...env, DOCUMENTS: bucket }, discard);
  expect(draftDiscardedSchema.parse(response)).toMatchObject({
    siteId,
    deploymentId,
    version,
    cleanupPending: true,
  });
});

it('sanitizes lookup and upload failures without replaying writes', async () => {
  const env = await fixture();
  const { siteId } = await seed(env);
  const message = toolCall('save_html_draft', { siteId, html: '<h1>candidate</h1>' });
  const unavailable = {
    ...env,
    CATALOG: {
      prepare() {
        throw new Error('private database error');
      },
    } as unknown as D1Database,
  };
  const failed = await rpc(unavailable, message);
  expect(failed).toMatchObject({
    id: 7,
    result: { isError: true, content: [{ text: expect.stringContaining('RESULT_UNKNOWN') }] },
  });
  expect(JSON.stringify(failed)).not.toContain('private database error');
  const response = await owner.fetch(upload(siteId), unavailable);
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ error: { code: 'RESULT_UNKNOWN' } });
  let writes = 0;
  const bucket = {
    async put() {
      writes++;
      throw new Error('private storage failure');
    },
  } as unknown as R2Bucket;
  const rejected = await rpc({ ...env, DOCUMENTS: bucket }, message);
  expect(writes).toBe(1);
  expect(rejected.result.isError).toBe(true);
  expect(rejected.result.content[0]?.text).toContain('RESULT_UNKNOWN');
  expect(JSON.stringify(rejected)).not.toContain('private storage failure');
  expect(
    (await rpc(env, toolCall('list_site_drafts', { siteId }))).result.structuredContent.items,
  ).toEqual([]);
});
