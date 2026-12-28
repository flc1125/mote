import { expect, it, vi } from 'vitest';
import { env as bindings } from 'cloudflare:workers';
import { operationIdSchema } from '@mote/protocol';
import { deleteDocumentVersion } from '@mote/storage';
import { createApiWorker, type Env } from './index.js';
import { ownerEnv } from './test-catalog.js';

const origin = 'https://mote.pub';
const endpoint = '/api/v1/operations';
const header = 'Mote-Operation-Id';
const owner = createApiWorker(async () => ({ kind: 'user', subject: 'fixture-owner' }));
const other = createApiWorker(async () => ({ kind: 'user', subject: 'other' }));
const fixture = async () => ({
  ...(await ownerEnv()),
  MOTE_SITE_DRAFTS: 'write',
  MOTE_PUBLICATION_RECOVERY: 'write',
});

function post(path: string, value: unknown, operationId?: string) {
  const headers = new Headers();
  if (operationId !== undefined) headers.set(header, operationId);
  if (!(value instanceof FormData)) headers.set('Content-Type', 'application/json');
  return new Request(origin + path, {
    method: 'POST',
    headers,
    body: value instanceof FormData ? value : JSON.stringify(value),
  });
}

function markdown() {
  const form = new FormData();
  form.set('document', new File(['![a](a.png)'], 'report.md'));
  form.set('asset_0', new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'a.png'));
  form.set(
    'manifest',
    JSON.stringify({
      version: 2,
      entry: 'report.md',
      assets: [{ field: 'asset_0', references: ['a.png'] }],
      access: { passwordMode: 'generate' },
    }),
  );
  return form;
}

function snapshot() {
  const form = new FormData();
  form.set('file_0', new File(['<p>new</p>'], 'index.html', { type: 'text/html' }));
  form.set(
    'manifest',
    JSON.stringify({
      version: 1,
      entry: 'index.html',
      files: [{ field: 'file_0', path: 'index.html' }],
    }),
  );
  return form;
}

async function send(env: Env, request: Request, status = 200, worker = owner) {
  const response = await worker.fetch(request, env);
  expect(response.status).toBe(status);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return response;
}

async function query(env: Env, operationId?: string, worker = owner) {
  const body = operationId ? { action: 'status', operationId } : { action: 'capabilities' };
  return (await send(env, post(endpoint, body), 200, worker)).json();
}

function call(name: string, args: unknown) {
  return { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name, arguments: args } };
}

async function rpc(env: Env, message: unknown, worker = owner) {
  return (await send(env, post('/api/mcp', message), 200, worker)).json<{
    result: {
      tools: {
        name: string;
        inputSchema: { properties: Record<string, unknown> };
        outputSchema: { properties: Record<string, unknown> };
      }[];
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    };
    error?: { code: number };
  }>();
}

it('authenticates, checks origin, scope, action and target before reading uploads', async () => {
  const env = await fixture();
  const id = 'e22a7830-463b-4907-84a3-688966042044';
  const url = endpoint + '/sites/' + 'a'.repeat(20);
  const upload = () => post(url + '/drafts', snapshot(), id);
  const denied = async (req: Request, status: number, config: Env = env, worker = owner) => {
    await send(config, req, status, worker);
    expect(req.bodyUsed).toBe(false);
  };
  await denied(
    post(endpoint, { action: 'capabilities' }),
    401,
    env,
    createApiWorker(async () => null),
  );
  await denied(upload(), 401, { ...env, MOTE_PUBLISHERS: '{}' });
  await denied(post(endpoint, { action: 'capabilities' }), 403, {
    ...env,
    VIEWER_BASE_URL: 'https://other.example',
  });
  const cross = upload();
  cross.headers.set('Origin', 'https://foreign.mote.pub');
  await denied(cross, 403);
  await denied(upload(), 403, env, other);
  await denied(post(endpoint + '/promote', {}, id), 403, env, other);
  await denied(upload(), 403, { ...env, MOTE_SITE_DRAFTS: 'read' });
  await denied(upload(), 404);
  await denied(post(url + '/deployments', snapshot(), crypto.randomUUID()), 404);
  for (const mode of ['r2', 'migrating'])
    await denied(post(endpoint + '/publish', markdown(), id), 403, {
      ...env,
      MOTE_STORAGE_MODE: mode,
    });
  const duplicate = post(endpoint + '/publish', markdown(), id);
  duplicate.headers.append(header, id);
  await denied(duplicate, 400);
  for (const invalid of [
    undefined,
    '',
    id.toUpperCase(),
    id.replace('-4907-', '-1907-'),
    id + ', ' + id,
  ])
    await denied(post(endpoint + '/publish', markdown(), invalid), 400);
  await denied(post(endpoint + '/sites?siteId=x', snapshot(), id), 400);
  await denied(post(endpoint + '/publish?unrelated=1', markdown(), id), 400);
});

it('exposes only authorized actions and refuses to silently downgrade a tracked write', async () => {
  const env = await fixture();
  const id = crypto.randomUUID();
  const publish = post(endpoint + '/publish', markdown(), id);
  const actions = ['create-document', 'create-site', 'deploy-site'];
  expect(await query(env, undefined, other)).toEqual({ mode: 'write', actions, retentionDays: 30 });
  expect(await query(env)).toEqual({
    mode: 'write',
    actions: [...actions, 'save-draft', 'promote-draft'],
    retentionDays: 30,
  });
  expect(await query({ ...env, MOTE_SITE_DOMAIN: undefined })).toMatchObject({
    actions: ['create-document'],
  });
  for (const mode of [undefined, 'invalid', 'off', 'read']) {
    const config = { ...env, MOTE_PUBLICATION_RECOVERY: mode };
    expect(await query(config)).toEqual({
      mode: mode === 'read' ? 'read' : 'off',
      actions: [],
      retentionDays: 30,
    });
    await send(config, publish, 403);
    expect(publish.bodyUsed).toBe(false);
    if (mode !== 'read')
      await send(config, post(endpoint, { action: 'status', operationId: id }), 403);
    const response = await rpc(
      config,
      call('publish_markdown', { operationId: id, markdown: 'private' }),
    );
    expect(response.result.isError).toBe(true);
  }
  for (const path of ['/api/v1/publish', '/api/v1/sites', '/api/v1/management', '/api/mcp']) {
    await send(env, post(path, markdown(), id), 400);
    await send(env, post(path + '?operationId=' + id, markdown()), 400);
    await send(env, post(path + '?' + header + '=' + id, markdown()), 400);
  }
  const marked = markdown();
  marked.set('operationId', id);
  await send(env, post('/api/v1/publish', marked), 400);
  expect(await query(env, id)).toEqual({ operationId: id, status: 'unknown' });
  const legacy = await send(env, post('/api/v1/publish', markdown()), 201);
  expect(await legacy.json()).not.toHaveProperty('operationId');
});

it('strictly bounds status queries, distinguishes an unavailable store and never echoes errors', async () => {
  const env = await fixture();
  const operationId = crypto.randomUUID();
  const status = { action: 'status', operationId };
  for (const req of [
    post(endpoint, status, operationId),
    post(endpoint + '?operationId=' + operationId, status),
    post(endpoint, { ...status, siteId: 'a'.repeat(20) }),
    post(endpoint, { ...status, action: 'capabilities' }),
    post(endpoint, { ...status, operationId: 'bad' }),
    post(endpoint, markdown()),
  ]) {
    expect(await (await send(env, req, 400)).text()).not.toContain(operationId);
  }
  const huge = post(endpoint, status);
  huge.headers.set('Content-Length', '20000');
  await send(env, huge, 413);
  expect(huge.bodyUsed).toBe(false);
  await send(env, new Request(origin + endpoint, { method: 'GET' }), 405);
  const broken = {
    ...env,
    CATALOG: {
      prepare() {
        throw new Error('private failure');
      },
    } as unknown as D1Database,
  };
  expect(await (await send(broken, post(endpoint, status), 500)).text()).not.toContain('private');
  const failed = await rpc(broken, call('get_publication_operation', { operationId }));
  expect(failed.result.isError).toBe(true);
  expect(JSON.stringify(failed)).not.toContain('private');
  const oversized = call('get_publication_operation', { operationId });
  expect(
    (
      await rpc(env, {
        ...oversized,
        params: { ...oversized.params, _meta: { padding: 'x'.repeat(9000) } },
      })
    ).error?.code,
  ).toBe(-32602);
  const limited = {
    ...env,
    CATALOG: {
      prepare: env.CATALOG.prepare.bind(env.CATALOG),
      async batch() {
        return [{ meta: { changes: 0 } }];
      },
    },
  };
  const rejected = await send(limited, post(endpoint, status), 429);
  expect(await rejected.json()).toMatchObject({ error: { code: 'OPERATION_LIMITED' } });
  expect(
    (await rpc(limited, call('get_publication_operation', { operationId }))).result.isError,
  ).toBe(true);
});

async function countPublications(env: Awaited<ReturnType<typeof fixture>>) {
  return env.CATALOG.prepare('SELECT COUNT(*) n FROM publications').first<number>('n');
}

it('reserves once, recovers the exact Markdown receipt across REST and MCP and never recovers the password', async () => {
  const env = await fixture();
  const before = await countPublications(env);
  const operationId = crypto.randomUUID();
  const upload = () => post(endpoint + '/publish', markdown(), operationId);
  const responses = await Promise.all([owner.fetch(upload(), env), owner.fetch(upload(), env)]);
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
  const success = await responses
    .find((r) => r.status === 201)!
    .json<{ id: string; url: string; generatedPassword: string; operationId: string }>();
  expect(success).toMatchObject({ operationId, generatedPassword: expect.any(String) });
  expect(await responses.find((r) => r.status === 409)!.json()).toMatchObject({
    error: { code: 'OPERATION_ID_REUSED' },
  });
  const result = await rpc(
    { ...env, MOTE_PUBLICATION_RECOVERY: 'read' },
    call('get_publication_operation', { operationId }),
  );
  expect(result.result.structuredContent).toMatchObject({
    operationId,
    status: 'committed',
    action: 'create-document',
    receipt: {
      id: success.id,
      url: success.url,
      access: { mode: 'password' },
      generatedPasswordLost: true,
    },
  });
  expect(JSON.stringify(result)).not.toContain(success.generatedPassword);
  const foreign = {
    ...env,
    MOTE_PUBLISHERS: JSON.stringify({ spaceId: 'personal', actors: { 'user:other': 'alice' } }),
  };
  expect(await query(foreign, operationId, other)).toEqual({ operationId, status: 'unknown' });
  const service = createApiWorker(async () => ({ kind: 'service', subject: 'fixture-owner' }));
  expect(await query(env, operationId, service)).toEqual({ operationId, status: 'unknown' });
  expect(
    await query(
      { ...env, MOTE_ACCESS_ISSUER: 'https://fixture-tenant.cloudflareaccess.com' },
      operationId,
    ),
  ).toEqual({ operationId, status: 'unknown' });
  expect(
    await query(
      {
        ...env,
        MOTE_PUBLISHERS: JSON.stringify({
          spaceId: 'elsewhere',
          actors: { 'user:fixture-owner': 'alice' },
        }),
      },
      operationId,
    ),
  ).toEqual({ operationId, status: 'unknown' });
  const reuse = post(endpoint + '/sites', snapshot(), operationId);
  await send(foreign, reuse, 409, other);
  expect(reuse.bodyUsed).toBe(false);
  expect(await countPublications(env)).toBe(before! + 1);
}, 15000);

it('binds recovery to the current verified token, including rotation', async () => {
  const env = { ...(await fixture()), MOTE_AUTH_MODE: 'token' };
  const worker = createApiWorker();
  const operationId = crypto.randomUUID();
  const authorized = (req: Request, token = env.MOTE_TOKEN) => {
    req.headers.set('Authorization', 'Bearer ' + token);
    return req;
  };
  await send(env, authorized(post(endpoint + '/sites', snapshot(), operationId)), 201, worker);
  const status = () => post(endpoint, { action: 'status', operationId });
  const result = await (await send(env, authorized(status()), 200, worker)).json();
  expect(result).toMatchObject({ operationId, status: 'committed', action: 'create-site' });
  expect(result).not.toHaveProperty('current.access');
  const rotated = { ...env, MOTE_TOKEN: 'rotated-fixture-token' };
  const old = authorized(status());
  await send(rotated, old, 401, worker);
  expect(old.bodyUsed).toBe(false);
  expect(
    await (await send(rotated, authorized(status(), rotated.MOTE_TOKEN), 200, worker)).json(),
  ).toEqual({ status: 'unknown', operationId });
});

it('keeps ambiguous writes pending and never repeats a storage write on lookup', async () => {
  const env = await fixture();
  const operationId = crypto.randomUUID();
  const put = vi.fn(async () => {
    throw new Error('private storage failure');
  });
  const config = { ...env, DOCUMENTS: { put } as unknown as R2Bucket };
  const response = await send(config, post(endpoint + '/sites', snapshot(), operationId), 500);
  expect(await response.text()).not.toContain(operationId);
  const pending = await rpc(config, call('get_publication_operation', { operationId }));
  expect(pending.result.isError).not.toBe(true);
  expect(pending.result.structuredContent).toMatchObject({
    operationId,
    status: 'pending',
    action: 'create-site',
  });
  await send(config, post(endpoint + '/sites', snapshot(), operationId), 409);
  expect(put).toHaveBeenCalledTimes(1);
});

it('reports a definitive rejection as failed without retrying it or treating it as a tool error', async () => {
  const env = await fixture();
  const operationId = crypto.randomUUID();
  await send(env, post(endpoint + '/publish', new FormData(), operationId), 400);
  const result = await rpc(env, call('get_publication_operation', { operationId }));
  expect(result.result.isError).not.toBe(true);
  expect(result.result.structuredContent).toEqual({
    operationId,
    action: 'create-document',
    status: 'failed',
    error: { code: 'MALFORMED_REQUEST' },
  });
  await send(env, post(endpoint + '/publish', markdown(), operationId), 409);
});

it('recovers exact Site versions and promotions without rewriting the live site', async () => {
  const env = await fixture();
  const create = crypto.randomUUID();
  const { siteId } = await (
    await send(env, post(endpoint + '/sites', snapshot(), create), 201)
  ).json<{ siteId: string }>();
  const site = endpoint + '/sites/' + siteId;
  const deploy = crypto.randomUUID();
  const updated = await (
    await send(env, post(site + '/deployments', snapshot(), deploy), 201)
  ).json<{ deploymentId: string }>();
  expect(updated).toMatchObject({ siteId, operationId: deploy, version: 2 });
  const save = crypto.randomUUID();
  const saved = await (
    await send(env, post(site + '/drafts', snapshot(), save), 201)
  ).json<{ deploymentId: string; version: number; revision: number; previewUrl: string }>();
  const { deploymentId, version, revision } = saved;
  expect(saved).toMatchObject({ operationId: save, version: 3, liveVersion: 2 });
  expect(await query(env, save)).toMatchObject({
    status: 'committed',
    action: 'save-draft',
    current: { previewUrl: saved.previewUrl },
  });
  expect(await query({ ...env, MOTE_MANAGEMENT_MODE: 'off' }, save)).toEqual({
    operationId: save,
    status: 'unknown',
  });
  const promote = crypto.randomUUID();
  const body = {
    id: siteId,
    kind: 'site',
    action: 'promote-draft',
    deploymentId,
    version,
    revision,
  };
  await send(
    env,
    post(
      endpoint + '/promote',
      { ...body, action: 'discard-draft', confirmDeploymentId: deploymentId },
      crypto.randomUUID(),
    ),
    400,
  );
  expect(await (await send(env, post(endpoint + '/promote', body, promote))).json()).toMatchObject({
    operationId: promote,
    siteId,
    status: 'live',
    version,
  });
  const read = { ...env, MOTE_SITE_DRAFTS: 'read', MOTE_PUBLICATION_RECOVERY: 'read' };
  expect(await query(read, promote)).toMatchObject({
    status: 'committed',
    action: 'promote-draft',
    receipt: { siteId, deploymentId, version },
  });
  expect(await query(read, create)).toMatchObject({
    status: 'committed',
    action: 'create-site',
    receipt: { siteId, version: 1 },
  });
  expect(await query({ ...read, MOTE_SITE_DOMAIN: undefined }, create)).not.toHaveProperty(
    'current.access',
  );
  expect(await query(read, deploy)).toMatchObject({
    status: 'committed',
    action: 'deploy-site',
    receipt: { siteId, deploymentId: updated.deploymentId, version: 2 },
    current: { liveVersion: 3, isCurrent: false },
  });
  expect(JSON.stringify(await query(read, save))).not.toContain(saved.previewUrl);
  await send(env, post(endpoint + '/promote', body, promote), 409);
  expect(
    await env.CATALOG.prepare('SELECT COUNT(*) n FROM deployments WHERE site_id=?')
      .bind(siteId)
      .first(),
  ).toEqual({ n: 3 });
});

it('advertises remote capabilities by mode, issues random IDs and rejects misplaced or unsupported tracking', async () => {
  const env = await fixture();
  const before = await countPublications(env);
  const tools = async (mode: string) =>
    (await rpc({ ...env, MOTE_PUBLICATION_RECOVERY: mode }, { id: 42, method: 'tools/list' }))
      .result.tools;
  const writes = [
    'publish_markdown',
    'publish_markdown_with_access',
    'publish_html',
    'publish_html_with_access',
    'save_html_draft',
    'promote_site_draft',
  ];
  for (const mode of ['off', 'read', 'write']) {
    const list = await tools(mode);
    expect(list.some((t) => 'projectRoot' in t.inputSchema.properties)).toBe(false);
    expect(list.some((t) => t.name === 'new_publication_operation_id')).toBe(mode === 'write');
    expect(list.some((t) => t.name === 'get_publication_operation')).toBe(mode !== 'off');
    expect(list.some((t) => t.name === 'list_pending_publication_operations')).toBe(false);
    for (const t of list.filter(
      (t) => t.name !== 'get_publication_operation' && t.name !== 'new_publication_operation_id',
    )) {
      const enabled = mode === 'write' && writes.includes(t.name);
      expect('operationId' in t.inputSchema.properties).toBe(enabled);
      expect('operationId' in t.outputSchema.properties).toBe(enabled);
    }
  }
  const generated = await rpc(env, call('new_publication_operation_id', {}));
  const operationId = generated.result.structuredContent.operationId;
  expect(operationIdSchema.safeParse(operationId).success).toBe(true);
  const args = { markdown: 'private' };
  const plain = call('publish_markdown', args);
  for (const message of [
    { ...plain, operationId },
    { ...plain, params: { ...plain.params, operationId } },
    { ...plain, params: { ...plain.params, _meta: { operationId } } },
    call('publish_markdown', { ...args, operationId: null }),
    call('publish_markdown', { ...args, operationId, projectRoot: '/private' }),
    call('get_publication_operation', { operationId, projectRoot: '/private' }),
    call('new_publication_operation_id', { operationId }),
    call('list_site_drafts', { siteId: 'a'.repeat(20), operationId }),
  ])
    expect((await rpc(env, message)).error?.code).toBe(-32602);
  expect(
    (await rpc(env, call('get_publication_operation', { operationId }))).result.structuredContent,
  ).toEqual({ operationId, status: 'unknown' });
  expect(await countPublications(env)).toBe(before);
});

it('shares one write boundary for all remote MCP publications and owner tools', async () => {
  const env = await fixture();
  const publish = async (name: string, action: string, args: object) => {
    const operationId = crypto.randomUUID();
    const message = call(name, { ...args, operationId });
    const result = (await rpc(env, message)).result.structuredContent;
    expect(result.operationId).toBe(operationId);
    expect(await query(env, operationId)).toMatchObject({
      operationId,
      action,
      status: 'committed',
    });
    expect((await rpc(env, message)).result.isError).toBe(true);
    return result;
  };
  const access = { passwordMode: 'pending' };
  await publish('publish_markdown', 'create-document', { markdown: 'a' });
  await publish('publish_markdown_with_access', 'create-document', { markdown: 'a', access });
  const { siteId } = await publish('publish_html_with_access', 'create-site', {
    html: 'a',
    access,
  });
  await publish('publish_html', 'deploy-site', { html: 'b', siteId });
  const { deploymentId, version, revision } = await publish('save_html_draft', 'save-draft', {
    html: 'c',
    siteId,
  });
  await publish('promote_site_draft', 'promote-draft', { siteId, deploymentId, version, revision });
});

it('recovers an interrupted remote MCP draft without creating a client operation', async () => {
  const env = await fixture();
  const { CATALOG: db } = env;
  const site = (await rpc(env, call('publish_html', { html: 'live' }))).result.structuredContent;
  const { siteId } = site;
  expect(site).not.toHaveProperty('operationId');
  await db
    .prepare(
      `CREATE TRIGGER interrupt_save BEFORE UPDATE ON operations WHEN NEW.action='save-draft'
     AND NEW.result<>'pending' BEGIN SELECT RAISE(ABORT,'interrupted'); END`,
    )
    .run();
  try {
    const draft = await rpc(env, call('save_html_draft', { siteId, html: 'draft' }));
    expect(draft.result.isError).toBe(true);
  } finally {
    await db.prepare('DROP TRIGGER interrupt_save').run();
  }
  const audit = await db
    .prepare(
      `SELECT operation_id FROM operations WHERE action='save-draft' AND result='pending'
     AND publication_id=(SELECT id FROM publications WHERE public_id=?)`,
    )
    .bind(siteId)
    .first<{ operation_id: string }>();
  const op = audit!.operation_id;
  await db
    .prepare("UPDATE operations SET created_at='2000-01-01T00:00:00.000Z' WHERE operation_id=?")
    .bind(op)
    .run();
  await owner.scheduled({} as ScheduledController, { ...env, MOTE_PUBLICATION_RECOVERY: 'read' });
  expect(
    await db
      .prepare(
        `SELECT result FROM operations JOIN publication_cleanup ON audit_id=operation_id
     WHERE operation_id=?`,
      )
      .bind(op)
      .first(),
  ).toEqual({ result: 'failed' });
  expect(
    await db.prepare('SELECT 1 FROM publication_requests WHERE audit_id=?').bind(op).first(),
  ).toBeNull();
});

it('leaves maintenance disabled unless explicitly enabled on managed storage', async () => {
  const env = await fixture();
  const prepare = vi.fn();
  for (const diff of [
    { MOTE_PUBLICATION_RECOVERY: 'off' },
    { MOTE_STORAGE_MODE: 'migrating' },
    { MOTE_STORAGE_MODE: 'r2' },
  ]) {
    await owner.scheduled({} as ScheduledController, {
      ...env,
      ...diff,
      CATALOG: { prepare } as unknown as D1Database,
    });
  }
  expect(prepare).not.toHaveBeenCalled();
  for (const mode of ['read', 'write']) {
    const config = { ...env, MOTE_PUBLICATION_RECOVERY: mode };
    await owner.scheduled({} as ScheduledController, config);
    const broken = {
      ...config,
      CATALOG: {
        prepare() {
          throw new Error('private storage key');
        },
      } as unknown as D1Database,
    };
    await expect(owner.scheduled({} as ScheduledController, broken)).rejects.toThrow(
      'Publication maintenance failed',
    );
  }
});

it('keeps untracked publication working on the previous catalog through migration 0007', async () => {
  const { TEST_PRE_RECOVERY_CATALOG: db, TEST_SCHEMA: sql } = bindings as unknown as {
    TEST_PRE_RECOVERY_CATALOG: D1Database;
    TEST_SCHEMA: string;
  };
  const statements = sql.split(';');
  const boundary = statements.findIndex((statement) =>
    statement.includes('CREATE TABLE publication_requests'),
  );
  expect(boundary).toBeGreaterThan(0);
  await db.batch(
    statements
      .slice(0, boundary)
      .filter((s) => s.trim())
      .map((s) => db.prepare(s)),
  );
  const env = { ...(await fixture()), CATALOG: db, MOTE_PUBLICATION_RECOVERY: 'off' };
  const publish = async (name: string, args: object) => {
    const result = (await rpc(env, call(name, args))).result;
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).not.toHaveProperty('operationId');
    return result.structuredContent;
  };
  await publish('publish_markdown', { markdown: 'compatibility' });
  const site = await (
    await send(env, post('/api/v1/sites', snapshot()), 201)
  ).json<{ siteId: string }>();
  expect(site).not.toHaveProperty('operationId');
  const { siteId } = site;
  await publish('publish_html', { siteId, html: 'v2' });
  const { deploymentId, version, revision } = await publish('save_html_draft', {
    siteId,
    html: 'v3',
  });
  expect(
    await publish('promote_site_draft', { siteId, deploymentId, version, revision }),
  ).toMatchObject({ status: 'live', version: 3 });
  // An accidental early switch must fail before any untracked publication.
  const tracked = post(endpoint + '/sites', snapshot(), crypto.randomUUID());
  await send({ ...env, MOTE_PUBLICATION_RECOVERY: 'write' }, tracked, 500);
  expect(tracked.bodyUsed).toBe(false);
  expect(await db.prepare('SELECT COUNT(*) n FROM publications').first()).toEqual({ n: 2 });
});

it('does not turn an unconfirmed terminal transition into a definite refusal', async () => {
  const env = await fixture();
  const operationId = crypto.randomUUID();
  await env.CATALOG.prepare(
    "CREATE TRIGGER skip_rejection BEFORE UPDATE ON publication_requests WHEN NEW.status='failed' BEGIN SELECT RAISE(IGNORE); END",
  ).run();
  try {
    await send(env, post(endpoint + '/publish', new FormData(), operationId), 500);
    expect(await query(env, operationId)).toMatchObject({ status: 'pending' });
  } finally {
    await env.CATALOG.prepare('DROP TRIGGER skip_rejection').run();
  }
});

const versions = '/api/v1/document-versions';
function versionWrite(
  id: string,
  revision: number,
  data: FormData | number,
  operationId: string = crypto.randomUUID(),
) {
  const req =
    typeof data === 'number'
      ? post(versions + '/rollback', { version: data }, operationId)
      : post(versions + '/update', data, operationId);
  req.headers.set('Mote-Document-Id', id);
  req.headers.set('Mote-If-Revision', String(revision));
  return req;
}
function replacement() {
  const form = markdown();
  form.set(
    'manifest',
    JSON.stringify({
      version: 1,
      entry: 'report.md',
      assets: [{ field: 'asset_0', references: ['a.png'] }],
    }),
  );
  form.set('document', new File(['# Updated\n\n![a](a.png)'], 'report.md'));
  return form;
}

it('requires an owner and a live matching revision before reading a replacement', async () => {
  const env = { ...(await fixture()), MOTE_DOCUMENT_VERSIONS: 'write' };
  const id = 'A'.repeat(16);
  for (const [config, worker, status] of [
    [env, other, 403],
    [{ ...env, MOTE_DOCUMENT_VERSIONS: 'read' }, owner, 403],
    [{ ...env, MOTE_MANAGEMENT_MODE: 'read' }, owner, 403],
    [{ ...env, MOTE_STORAGE_MODE: 'migrating' }, owner, 403],
    [{ ...env, MOTE_PUBLICATION_RECOVERY: 'off' }, owner, 403],
    [env, owner, 404],
  ] as const) {
    const req = versionWrite(id, 2, replacement());
    await send(config, req, status, worker);
    expect(req.bodyUsed).toBe(false);
  }
  const create = post('/api/v1/publish', replacement());
  create.headers.set('Mote-Document-Id', id);
  await send(env, create, 400);
  expect(create.bodyUsed).toBe(false);
  const misplaced = replacement();
  misplaced.set(
    'manifest',
    JSON.stringify({ version: 1, entry: 'report.md', assets: [], documentId: id, revision: 2 }),
  );
  await send(env, post('/api/v1/publish', misplaced), 400);
  expect(await query(env)).not.toHaveProperty(
    'actions',
    expect.arrayContaining(['update-document']),
  );
});

it('keeps complete snapshots, the original URL and password, rejects stale writes and recovers historical receipts', async () => {
  const env = { ...(await fixture()), MOTE_DOCUMENT_VERSIONS: 'write' };
  const createId = crypto.randomUUID();
  const { id, url } = await (
    await send(env, post(endpoint + '/publish', markdown(), createId), 201)
  ).json<{ id: string; url: string }>();
  const list = async () =>
    (await send(env, post(versions, { action: 'list', documentId: id }))).json();
  expect(await list()).toMatchObject({
    currentVersion: 1,
    revision: 2,
    items: [{ version: 1, assetCount: 1 }],
  });
  await send(env, versionWrite(id, 2, markdown()), 400);
  const op = crypto.randomUUID();
  expect(await (await send(env, versionWrite(id, 2, replacement(), op))).json()).toMatchObject({
    operationId: op,
    id,
    url,
    version: 2,
    previousVersion: 1,
    revision: 3,
    access: { mode: 'password' },
  });
  expect(await list()).toMatchObject({
    revision: 3,
    currentVersion: 2,
    items: [
      { version: 2, assetCount: 1 },
      { version: 1, assetCount: 1 },
    ],
  });
  const stale = versionWrite(id, 2, replacement());
  await send(env, stale, 409);
  expect(stale.bodyUsed).toBe(false);
  await send(env, versionWrite(id, 3, replacement(), op), 409);
  expect(await (await send(env, versionWrite(id, 3, 1))).json()).toMatchObject({
    id,
    url,
    revision: 4,
    version: 1,
    previousVersion: 2,
  });
  expect(await query(env, op)).toMatchObject({
    action: 'update-document',
    status: 'committed',
    receipt: { version: 2, revision: 3, id, url },
    current: { liveVersion: 1, isCurrent: false },
  });
  expect(await query(env, op, other)).toMatchObject({ status: 'unknown' });
  const next = await send(env, versionWrite(id, 4, replacement()));
  expect(await next.json()).toMatchObject({ version: 3, previousVersion: 1, revision: 5 });
  expect(await query(env, createId)).toMatchObject({ status: 'committed', receipt: { id, url } });
  await deleteDocumentVersion(
    {
      db: env.CATALOG,
      bucket: env.DOCUMENTS,
      domain: 'mote.pub',
      spaceId: 'personal',
      actorId: 'alice',
      writable: true,
    },
    env.DOCUMENTS,
    id,
    5,
    1,
    false,
  );
  const retired = await query(env, createId);
  expect(retired).toMatchObject({ status: 'committed', receiptAvailable: false });
  expect(retired).not.toHaveProperty('receipt');
  expect(await query(env, op)).toMatchObject({ receipt: { version: 2, id, url } });
});
