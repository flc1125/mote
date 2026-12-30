import { expect, it } from 'vitest';
import {
  MANAGEMENT_PATH,
  OPERATIONS_PATH,
  OPERATION_HEADER,
  operationPath,
  PUBLISH_PATH,
  SITE_PUBLISH_PATH,
  settingsSchema,
  operationStatusSchema,
} from '@mote/protocol';
import { createApiWorker, type Env } from './index.js';
import { ownerEnv } from './test-catalog.js';

const owner = createApiWorker(async () => ({ kind: 'user', subject: 'fixture-owner' }));
const publisher = createApiWorker(async () => ({ kind: 'user', subject: 'other' }));
const fixture = async () => ({
  ...(await ownerEnv()),
  MOTE_SHARE_LINKS: 'write',
  MOTE_PUBLICATION_RECOVERY: 'write',
});

const protectedAccess = { passwordMode: 'generate', shareLink: true };
const shareUrl = /^https:\/\/mote\.pub\/s#[0-9a-f]{64}$/;
const capability = { action: 'share-link-capabilities' };

function post(path: string, body: unknown, operationId?: string) {
  const headers = new Headers();
  if (operationId) headers.set(OPERATION_HEADER, operationId);
  if (!(body instanceof FormData)) headers.set('Content-Type', 'application/json');
  return new Request('https://mote.pub' + path, {
    method: 'POST',
    headers,
    body: body instanceof FormData ? body : JSON.stringify(body),
  });
}

function upload(site: boolean, access: unknown = protectedAccess) {
  const body = new FormData();
  const entry = site ? 'index.html' : 'test.md';
  const part = site ? { files: [{ path: entry, field: 'file_0' }] } : { assets: [] };
  body.set('manifest', JSON.stringify({ version: 2, access, entry, ...part }));
  body.set(
    site ? 'file_0' : 'document',
    new File(['test'], entry, {
      type: site ? 'text/html' : 'text/markdown',
    }),
  );
  return body;
}

async function send(env: Env, request: Request, status = 200, worker = owner) {
  const response = await worker.fetch(request, env);
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return response;
}
async function management(env: Env, body: unknown, status = 200) {
  return (await send(env, post(MANAGEMENT_PATH, body), status)).json<Record<string, unknown>>();
}
async function rpc(env: Env, name?: string, args?: unknown, worker = owner) {
  const req = post('/api/mcp', {
    id: 1,
    jsonrpc: '2.0',
    method: name ? 'tools/call' : 'tools/list',
    params: name ? { name, arguments: args } : {},
  });
  return (await send(env, req, 200, worker)).json<{
    result: {
      tools: { name: string }[];
      structuredContent: Record<string, unknown>;
      content: { text: string }[];
      isError?: boolean;
    };
    error?: { code: number };
  }>();
}

it('negotiates share capabilities separately and lists only authorized remote tools', async () => {
  const env = await fixture();
  const actions = [
    'share-link-status',
    'create-share-link',
    'rotate-share-link',
    'revoke-share-link',
  ];
  const tools = async (config: Env, worker = owner) =>
    (await rpc(config, undefined, undefined, worker)).result.tools;
  expect(await management(env, capability)).toEqual({
    mode: 'write',
    actions: expect.arrayContaining(actions),
    create: ['document', 'site'],
  });
  expect(await management({ ...env, MOTE_SITE_DOMAIN: undefined }, capability)).toMatchObject({
    create: ['document'],
  });
  const listed = await tools(env);
  expect(listed.map((t) => t.name)).toEqual(
    expect.arrayContaining([
      'get_share_link_status',
      'create_share_link',
      'rotate_share_link',
      'revoke_share_link',
    ]),
  );
  for (const name of ['publish_html_with_access', 'publish_markdown_with_access']) {
    const descriptor = listed.find((t) => t.name === name);
    expect(descriptor).toHaveProperty('inputSchema.properties.access.properties.shareLink');
    expect(descriptor).toHaveProperty('outputSchema.properties.shareUrl');
  }
  for (const mode of ['off', 'invalid', undefined]) {
    const disabled = { ...env, MOTE_SHARE_LINKS: mode };
    expect(await management(disabled, capability)).toEqual({
      mode: 'off',
      actions: [],
      create: [],
    });
    expect(JSON.stringify(await tools(disabled))).not.toMatch(/share_link|shareLink|shareUrl/);
  }
  for (const config of [
    { ...env, MOTE_MANAGEMENT_MODE: 'read' },
    { ...env, MOTE_ACCESS_WRITES: undefined },
    { ...env, MOTE_PUBLICATION_RECOVERY: 'read' },
  ]) {
    expect(await management(config, capability)).toMatchObject({ create: [] });
    expect(
      JSON.stringify((await tools(config)).filter((t) => t.name.endsWith('_with_access'))),
    ).not.toMatch(/shareLink|shareUrl/);
  }
  expect(JSON.stringify(await tools(env, publisher))).not.toMatch(/share_link|shareLink|shareUrl/);
  const req = post(MANAGEMENT_PATH, capability);
  await send(env, req, 403, publisher);
  expect(req.bodyUsed).toBe(false);
});

it('rejects misplaced sharing options instead of publishing without protection', async () => {
  const env = await fixture();
  const form = upload(false);
  const manifest = { version: 1, entry: 'test.md', assets: [] };
  form.set('manifest', JSON.stringify(manifest));
  await send(env, post(PUBLISH_PATH + '?shareLink=true', form), 400);
  form.set('shareLink', 'true');
  await send(env, post(PUBLISH_PATH, form), 400);
  form.delete('shareLink');
  form.set('manifest', JSON.stringify({ ...manifest, shareLink: true }));
  await send(env, post(PUBLISH_PATH, form), 400);
  const params = { name: 'publish_markdown', arguments: { markdown: 'test' } };
  for (const fields of [
    { params, shareLink: true },
    { params: { ...params, _meta: { access: protectedAccess } } },
    { params: { ...params, shareLinkExpiresIn: '1h' } },
  ]) {
    const req = post('/api/mcp', { id: 1, jsonrpc: '2.0', method: 'tools/call', ...fields });
    expect(await (await send(env, req)).json()).toMatchObject({ error: { code: -32602 } });
  }
});

it.each([false, true])(
  'issues a tracked REST link once and keeps settings and recovery clean (site=%s)',
  async (site) => {
    const env = await fixture();
    const operationId = crypto.randomUUID();
    const path = operationPath(site ? 'create-site' : 'create-document');
    const access = { passwordMode: 'provided', shareLink: true, expiresIn: '1d' };
    const body = upload(site, access);
    body.set('password', 'fixture only');
    const created = await (
      await send(env, post(path, body, operationId), 201)
    ).json<{
      id: string;
      siteId: string;
      shareUrl: string;
      access: { expiresAt: string };
    }>();
    expect(created).toMatchObject({
      operationId,
      shareUrl: expect.stringMatching(shareUrl),
      access: { mode: 'password', expiresAt: expect.any(String) },
      shareLinkExpiresAt: created.access.expiresAt,
    });
    expect(created).not.toHaveProperty('generatedPassword');
    const target = site
      ? { kind: 'site', id: created.siteId }
      : { kind: 'document', id: created.id };
    const settings = await management(env, { ...target, action: 'settings' });
    const status = await management(env, { ...target, action: 'share-link-status' });
    expect(status).toMatchObject({ ...target, status: 'active', revision: settings.revision });
    const recovery = await (
      await send(env, post(OPERATIONS_PATH, { action: 'status', operationId }))
    ).json();
    expect(settingsSchema.safeParse(settings).success).toBe(true);
    expect(operationStatusSchema.parse(recovery)).toMatchObject({ status: 'committed' });
    const audits = await env.CATALOG.prepare('SELECT * FROM operations').all();
    const saved = JSON.stringify({ settings, status, recovery, audits });
    expect(saved).not.toContain(created.shareUrl.split('#')[1]);
    expect(saved).not.toMatch(/shareUrl|fixture only/);
    await send(env, post(path, body, operationId), 409);
  },
);

it.each([false, true])(
  'requires an authorized, tracked creation for REST shares (site=%s)',
  async (site) => {
    const env = await fixture();
    const path = operationPath(site ? 'create-site' : 'create-document');
    await send(env, post(site ? SITE_PUBLISH_PATH : PUBLISH_PATH, upload(site)), 403);
    await send(env, post(path, upload(site), crypto.randomUUID()), 403, publisher);
    for (const config of [
      { ...env, MOTE_SHARE_LINKS: undefined },
      { ...env, MOTE_SHARE_LINKS: 'read' },
      { ...env, MOTE_MANAGEMENT_MODE: 'read' },
      { ...env, MOTE_ACCESS_WRITES: undefined },
      { ...env, MOTE_PUBLICATION_RECOVERY: 'read' },
    ])
      await send(config, post(path, upload(site), crypto.randomUUID()), 403);
    for (const access of [
      { passwordMode: 'pending', shareLink: true },
      { passwordMode: 'generate', shareLinkExpiresIn: '1h' },
      { ...protectedAccess, expiresIn: '1h', shareLinkExpiresIn: '2h' },
    ])
      await send(env, post(path, upload(site, access), crypto.randomUUID()), 400);
    const legacy = await (
      await send(
        env,
        post(path, upload(site, { passwordMode: 'generate' }), crypto.randomUUID()),
        201,
      )
    ).json();
    expect(legacy).toHaveProperty('generatedPassword');
    expect(legacy).not.toHaveProperty('shareUrl');
    expect(legacy).not.toHaveProperty('shareLinkExpiresAt');
  },
);

it('keeps both kinds private when a link insert silently affects zero rows', async () => {
  const env = await fixture();
  const db = env.CATALOG;
  const active = () => db.prepare("SELECT COUNT(*) FROM publications WHERE state='active'").first();
  const before = await active();
  await db
    .prepare(
      'CREATE TRIGGER skip_link BEFORE INSERT ON publication_share_links BEGIN SELECT RAISE(IGNORE); END',
    )
    .run();
  try {
    for (const site of [false, true]) {
      const path = operationPath(site ? 'create-site' : 'create-document');
      const failed = await send(env, post(path, upload(site), crypto.randomUUID()), 500);
      expect(await failed.text()).not.toMatch(/shareUrl|generatedPassword|\/s#/);
    }
    expect(await active()).toEqual(before);
  } finally {
    await db.prepare('DROP TRIGGER skip_link').run();
  }
});

it('recovers only status after losing the activation acknowledgement', async () => {
  const env = await fixture();
  const db = env.CATALOG;
  let batches = 0;
  const interrupted = {
    ...env,
    CATALOG: {
      prepare: db.prepare.bind(db),
      async batch(statements: D1PreparedStatement[]) {
        const result = await db.batch(statements);
        if (++batches === 2) throw new Error('lost reply');
        return result;
      },
    },
  };
  const operationId = crypto.randomUUID();
  const request = () => post(operationPath('create-document'), upload(false), operationId);
  const failed = await send(interrupted, request(), 500);
  expect(await failed.text()).not.toMatch(/lost reply|shareUrl|generatedPassword|\/s#/);
  const recovered = (await rpc(env, 'get_publication_operation', { operationId })).result;
  expect(recovered.structuredContent).toMatchObject({
    status: 'committed',
    receipt: { generatedPasswordLost: true },
  });
  const { id } = recovered.structuredContent.receipt as { id: string };
  const lookup = await rpc(env, 'get_share_link_status', { kind: 'document', id });
  expect(lookup.result.structuredContent).toMatchObject({ id, status: 'active' });
  expect(JSON.stringify({ recovered, lookup })).not.toMatch(/shareUrl|"generatedPassword"|\/s#/);
  await send(interrupted, request(), 409);
  expect(batches).toBe(2);
});

it.each([false, true])(
  'delivers generated credentials only in structured remote MCP results (site=%s)',
  async (site) => {
    const env = { ...(await fixture()), MOTE_DOCUMENT_VERSIONS: 'write' };
    const name = site ? 'publish_html_with_access' : 'publish_markdown_with_access';
    const args = {
      ...(site ? { html: '<p>text</p>', subdomain: 'shared-page' } : { markdown: 'text' }),
      access: { ...protectedAccess, expiresIn: '7d', shareLinkExpiresIn: '1d' },
    };
    for (const result of [
      await rpc(env, name, args),
      await rpc(env, name, { ...args, operationId: crypto.randomUUID() }, publisher),
      await rpc(env, name, {
        ...args,
        operationId: crypto.randomUUID(),
        access: { ...args.access, passwordMode: 'provided' },
      }),
    ])
      expect(result.result?.isError || result.error?.code === -32602).toBe(true);
    const operationId = crypto.randomUUID();
    const { result } = await rpc(env, name, { ...args, operationId });
    const receipt = result.structuredContent;
    expect(receipt).toMatchObject({
      operationId,
      access: { mode: 'password' },
      generatedPassword: expect.any(String),
      shareUrl: expect.stringMatching(shareUrl),
      shareLinkExpiresAt: expect.any(String),
    });
    if (site) expect(receipt.customUrl).toBe('https://shared-page.mote.pub');
    expect(receipt.access).toMatchObject({
      expiresAt: new Date(
        Date.parse(String(receipt.shareLinkExpiresAt)) + 6 * 86400000,
      ).toISOString(),
    });
    expect(JSON.stringify(result.content)).not.toContain(String(receipt.shareUrl).split('#')[1]);
    expect(JSON.stringify(result.content)).not.toContain(receipt.generatedPassword);

    const target = site
      ? { kind: 'site', id: receipt.siteId }
      : { kind: 'document', id: receipt.id };
    const status = { ...target, action: 'share-link-status' };
    const { revision } = await management(env, status);
    const replace = site
      ? { html: 'new', siteId: target.id }
      : { markdown: 'new', documentId: target.id, revision };
    const update = await rpc(env, site ? 'publish_html' : 'publish_markdown', {
      ...replace,
      operationId: crypto.randomUUID(),
    });
    expect(update.result.structuredContent).toMatchObject({ version: 2 });
    expect(JSON.stringify(update)).not.toMatch(/shareUrl|generatedPassword|\/s#/);
    expect(await management(env, status)).toMatchObject({
      status: 'active',
      expiresAt: receipt.shareLinkExpiresAt,
    });
  },
);

it('requires explicit MCP consent, guards revisions and preserves revocation during rollback', async () => {
  const env = await fixture();
  const published = await rpc(env, 'publish_markdown_with_access', {
    markdown: 'text',
    access: { passwordMode: 'generate' },
  });
  const target = { kind: 'document', id: published.result.structuredContent.id };
  const { revision } = (await rpc(env, 'get_share_link_status', target)).result.structuredContent;
  const input = { ...target, revision };
  expect((await rpc(env, 'create_share_link', input)).error?.code).toBe(-32602);
  const { result } = await rpc(env, 'create_share_link', { ...input, allowShareLinkInChat: true });
  const created = result.structuredContent;
  expect(created).toMatchObject({
    ...target,
    shareUrl: expect.stringMatching(shareUrl),
    status: 'active',
  });
  expect(created).not.toHaveProperty('generatedPassword');
  expect(JSON.stringify(result.content)).not.toContain(String(created.shareUrl).split('#')[1]);
  await management(env, { ...input, action: 'rotate-share-link' }, 409);
  const rotate = { ...target, revision: created.revision };
  expect((await rpc(env, 'rotate_share_link', rotate)).error?.code).toBe(-32602);
  const rotated = await management(env, { ...rotate, action: 'rotate-share-link' });
  expect(rotated.shareUrl).toMatch(shareUrl);
  expect(rotated.shareUrl).not.toBe(created.shareUrl);
  const read = { ...env, MOTE_SHARE_LINKS: 'read' };
  expect(await management(read, capability)).toEqual({
    mode: 'read',
    actions: ['share-link-status', 'revoke-share-link'],
    create: [],
  });
  const next = { ...target, revision: rotated.revision };
  await management(read, { ...next, action: 'rotate-share-link' }, 403);
  const revoked = await rpc(read, 'revoke_share_link', next);
  expect(revoked.result.structuredContent).toMatchObject({ ...target, status: 'revoked' });
  expect(JSON.stringify(revoked)).not.toMatch(/shareUrl|generatedPassword/);
});
