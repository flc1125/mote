import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

import { MAX_SITE_FILE_BYTES, isDocumentId } from '@mote/core';
import { isDocumentManifest, type SitePublishResult } from '@mote/protocol';
import { rollbackSite } from '@mote/storage';

import api from './index.js';
import { managedEnv } from './test-catalog.js';
import { TEST_PUBLISH_TOKEN } from './test-token.js';

const MCP_URL = 'http://localhost/api/mcp';

function mcpPost(body: unknown, token = TEST_PUBLISH_TOKEN): Promise<Response> {
  return exports.default.fetch(MCP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function rpc(method: string, params?: unknown, id: unknown = 1): Record<string, unknown> {
  return { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
}

async function resultOf(response: Response): Promise<Record<string, unknown>> {
  const body = (await response.json()) as { result?: Record<string, unknown> };
  expect(body.result).toBeDefined();
  return body.result!;
}

describe('POST /api/mcp — protocol', () => {
  it('answers initialize with protocol version and server info', async () => {
    const response = await mcpPost(rpc('initialize', { protocolVersion: '2025-06-18' }));
    expect(response.status).toBe(200);

    const result = await resultOf(response);
    expect(result.protocolVersion).toBe('2025-06-18');
    expect(result.serverInfo).toEqual({ name: 'mote', version: '0.10.0' });
    expect(result.capabilities).toEqual({ tools: { listChanged: false } });
  });

  it('returns 202 for notifications (no response body)', async () => {
    const response = await mcpPost({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe('');
  });

  it('lists only publish_markdown in R2-only mode', async () => {
    const response = await mcpPost(rpc('tools/list'));
    const result = await resultOf(response);

    const tools = result.tools as { name: string; inputSchema: unknown; outputSchema: unknown }[];
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe('publish_markdown');
    expect(tools[0]?.inputSchema).toMatchObject({ required: ['markdown'] });
  });

  it('rejects GET with 405 (stateless, no SSE)', async () => {
    const response = await exports.default.fetch(MCP_URL, {
      headers: { Authorization: `Bearer ${TEST_PUBLISH_TOKEN}` },
    });
    expect(response.status).toBe(405);
  });
});

describe('POST /api/mcp — tools/call publish_markdown', () => {
  it('publishes markdown and returns a working document URL', async () => {
    const response = await mcpPost(
      rpc('tools/call', {
        name: 'publish_markdown',
        arguments: { markdown: '# MCP 远程发布', name: 'note.md' },
      }),
    );
    expect(response.status).toBe(200);

    const result = await resultOf(response);
    const structured = result.structuredContent as { id: string; url: string };
    expect(isDocumentId(structured.id)).toBe(true);
    expect(structured.url).toBe(`https://mote.pub/${structured.id}`);

    const content = result.content as { type: string; text: string }[];
    expect(content[0]?.text).toBe(structured.url);

    // The bundle landed in R2 through the normal pipeline.
    const manifestObject = await env.DOCUMENTS.get(`documents/${structured.id}/manifest.json`);
    expect(manifestObject).not.toBeNull();
    const manifest: unknown = JSON.parse(await manifestObject!.text());
    expect(isDocumentManifest(manifest)).toBe(true);
    if (isDocumentManifest(manifest)) {
      expect(manifest.source.name).toBe('note.md');
      expect(manifest.assets).toEqual([]);
    }
  });

  it('rejects site options in Markdown calls, including misplaced subdomains', async () => {
    for (const params of [
      { arguments: { markdown: 'report', subdomain: 'weekly' } },
      { arguments: { markdown: 'report', siteId: 'a'.repeat(20) } },
      { arguments: { markdown: 'report' }, subdomain: 'weekly' },
    ]) {
      const res = await mcpPost(rpc('tools/call', { name: 'publish_markdown', ...params }));
      expect(await res.json()).toMatchObject({ error: { code: -32602 } });
    }
  });

  it('returns INVALID_PARAMS for bad arguments', async () => {
    const response = await mcpPost(
      rpc('tools/call', { name: 'publish_markdown', arguments: { name: 'x.md' } }),
    );
    const body = (await response.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32602);
  });

  it('returns INVALID_PARAMS for an unknown tool', async () => {
    const response = await mcpPost(rpc('tools/call', { name: 'nope', arguments: {} }));
    const body = (await response.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32602);
  });

  it('returns isError (not a JSON-RPC error) when the bundle is too large', async () => {
    const big = 'x'.repeat(2 * 1024 * 1024 + 1);
    const response = await mcpPost(
      rpc('tools/call', { name: 'publish_markdown', arguments: { markdown: big } }),
    );
    const result = await resultOf(response);
    expect(result.isError).toBe(true);
    const content = result.content as { text: string }[];
    expect(content[0]?.text).toContain('BUNDLE_TOO_LARGE');
  });
});

describe('POST /api/mcp — error matrix', () => {
  it('rejects a missing token with 401', async () => {
    const response = await mcpPost(rpc('initialize'), 'wrong-token');
    expect(response.status).toBe(401);
  });

  it('rejects invalid JSON with 400 and a parse error', async () => {
    const response = await mcpPost('{not json');
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32700);
  });

  it('rejects batch requests', async () => {
    const response = await mcpPost([rpc('initialize')]);
    expect(response.status).toBe(400);
  });

  it('rejects non-JSON content type', async () => {
    const response = await exports.default.fetch(MCP_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TEST_PUBLISH_TOKEN}`, 'Content-Type': 'text/plain' },
      body: '{}',
    });
    expect(response.status).toBe(400);
  });

  it('returns METHOD_NOT_FOUND for unknown methods', async () => {
    const response = await mcpPost(rpc('resources/list'));
    const body = (await response.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32601);
  });
});

it('registers remote MCP in the same private catalog before returning a URL', async () => {
  const bindings = await managedEnv();
  const res = await api.fetch(
    new Request(MCP_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_PUBLISH_TOKEN}`,
      },
      body: JSON.stringify(
        rpc('tools/call', { name: 'publish_markdown', arguments: { markdown: 'hello' } }),
      ),
    }),
    bindings,
  );
  const result = await resultOf(res);
  const { id } = result.structuredContent as { id: string };
  expect(
    await bindings.CATALOG.prepare(
      'SELECT source, title, actor_id, state FROM publications WHERE public_id=?',
    )
      .bind(id)
      .first(),
  ).toEqual({
    source: 'mcp-http',
    title: 'document.md',
    actor_id: 'automation',
    state: 'active',
  });
  expect(await env.DOCUMENTS.head(`documents/${id}/manifest.json`)).toBeNull();
});

async function siteMcp() {
  const bindings = {
    ...(await managedEnv()),
    MOTE_STORAGE_MODE: 'managed',
    MOTE_SITE_DOMAIN: 'mote.pub',
    VIEWER_BASE_URL: 'https://mote.pub',
  };
  const request = (body: unknown, overrides = {}, headers = {}) =>
    api.fetch(
      new Request(MCP_URL, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + TEST_PUBLISH_TOKEN,
          'Content-Type': 'application/json',
          ...headers,
        },
        body:
          typeof body === 'string' || body instanceof ReadableStream ? body : JSON.stringify(body),
      }),
      { ...bindings, ...overrides },
    );
  const call = (args: unknown, overrides = {}) =>
    request(rpc('tools/call', { name: 'publish_html', arguments: args }), overrides);
  return { request, call, db: bindings.CATALOG };
}

it('advertises only text tools on managed Site instances and denies invalid targets without publishing', async () => {
  const { request, call, db } = await siteMcp();
  const tools = (await resultOf(await request(rpc('tools/list')))).tools as { name: string }[];
  expect(tools.map((t) => t.name)).toEqual(['publish_markdown', 'publish_html']);
  expect(tools[1]).toMatchObject({
    inputSchema: { required: ['html'], additionalProperties: false },
    outputSchema: {
      required: expect.arrayContaining(['siteId', 'deploymentId', 'url', 'version']),
    },
  });
  for (const overrides of [
    { MOTE_SITE_DOMAIN: 'other.test' },
    { MOTE_STORAGE_MODE: 'migrating' },
    { MOTE_STORAGE_MODE: 'r2' },
    { MOTE_SITE_DOMAIN: undefined },
  ]) {
    expect((await resultOf(await request(rpc('tools/list'), overrides))).tools).toHaveLength(1);
    expect(await (await call({ html: 'ok' }, overrides)).json()).toMatchObject({
      error: { code: -32602 },
    });
  }
  for (const name of [
    'publish_site',
    'publish_html_file',
    'publish_markdown_file',
    'delete_site',
    'rollback_site',
  ]) {
    expect(
      await (await request(rpc('tools/call', { name, arguments: { path: 'x' } }))).json(),
    ).toMatchObject({ error: { code: -32602 } });
  }
  for (const args of [
    {},
    { path: 'local.html' },
    { html: 'hello', path: 'local.html' },
    { html: 'x', siteID: 'a'.repeat(20) },
    { html: 'x', siteId: '' },
    { html: 'x', siteId: 'bad' },
    { html: '' },
  ]) {
    expect(await (await call(args)).json()).toMatchObject({ error: { code: -32602 } });
  }
  const misplaced = await request(
    rpc('tools/call', {
      name: 'publish_html',
      siteId: 'a'.repeat(20),
      arguments: { html: 'update' },
    }),
  );
  expect(await misplaced.json()).toMatchObject({ error: { code: -32602 } });
  const missing = await resultOf(await call({ html: '<html>', siteId: 'a'.repeat(20) }));
  expect(missing.isError).toBe(true);
  expect(JSON.stringify(missing.content)).toContain('NOT_FOUND');
  expect(await db.prepare("SELECT count(*) n FROM publications WHERE kind='site'").first()).toEqual(
    { n: 0 },
  );
});

it('publishes escaped HTML once, honors the UTF-8 limit and preserves the site on errors', async () => {
  const { request, call, db } = await siteMcp();
  const input = '<script>const x = "你好";</script>';
  const html = input + '"'.repeat(MAX_SITE_FILE_BYTES - new TextEncoder().encode(input).length);
  const response = await request(
    JSON.stringify(rpc('tools/call', { name: 'publish_html', arguments: { html } })).replace(
      '你好',
      '\\u4f60\\u597d',
    ),
  );
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const first = await resultOf(response);
  const { siteId, deploymentId, url } = first.structuredContent as {
    siteId: string;
    deploymentId: string;
    url: string;
  };
  expect(first).toMatchObject({
    content: [{ type: 'text', text: 'https://' + siteId + '.mote.pub' }],
    structuredContent: { version: 1 },
  });
  const file = await env.DOCUMENTS.get(
    'sites/' + siteId + '/deployments/' + deploymentId + '/files/index.html',
  );
  expect(file?.size).toBe(MAX_SITE_FILE_BYTES);
  expect((await file!.text()).startsWith(input)).toBe(true);
  expect(
    await db
      .prepare('SELECT source,actor_id,revision FROM publications WHERE public_id=?')
      .bind(siteId)
      .first(),
  ).toEqual({ source: 'mcp-http', actor_id: 'automation', revision: 2 });
  for (const [text, code] of [
    ['中'.repeat(Math.floor(MAX_SITE_FILE_BYTES / 3)) + 'ab', 'BUNDLE_TOO_LARGE'],
    ['a\0b', 'UNSUPPORTED_MEDIA_TYPE'],
  ] as const) {
    const failed = await resultOf(await call({ html: text, siteId }));
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed.content)).toContain(code);
    expect(failed.structuredContent).toBeUndefined();
  }
  const foreign = await resultOf(
    await call(
      { html: 'other', siteId },
      { MOTE_PUBLISHERS: JSON.stringify({ spaceId: 'elsewhere', actors: { token: 'other' } }) },
    ),
  );
  expect(foreign.isError).toBe(true);
  expect(
    await db
      .prepare('SELECT current_deployment id FROM sites WHERE site_id=?')
      .bind(siteId)
      .first(),
  ).toEqual({ id: deploymentId });
  const second = await resultOf(await call({ html: 'new', siteId }));
  expect(second.structuredContent).toMatchObject({ url, siteId, version: 2 });
  expect((second.structuredContent as { deploymentId: string }).deploymentId).not.toBe(
    deploymentId,
  );
}, 15000);
it('bounds the MCP transport only after authentication', async () => {
  const { request } = await siteMcp();
  const body = rpc('tools/list');
  const headers = { 'Content-Length': String(70 * 1024 * 1024) };
  expect((await request(body, {}, headers)).status).toBe(413);
  expect((await request(body, {}, { ...headers, Authorization: 'Bearer wrong' })).status).toBe(401);
});

it('stops oversized JSON streams without a Content-Length and leaves unauthenticated bodies unread', async () => {
  const chunk = new Uint8Array(1024 * 1024).fill(32);
  for (const authorized of [false, true]) {
    let sent = 0;
    const request = new Request(MCP_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + (authorized ? TEST_PUBLISH_TOKEN : 'wrong'),
      },
      body: new ReadableStream({
        pull(controller) {
          if (sent++ < 18) controller.enqueue(chunk);
          else controller.close();
        },
      }),
    });
    expect(request.headers.has('Content-Length')).toBe(false);
    const response = await api.fetch(request, env);
    expect(response.status).toBe(authorized ? 413 : 401);
    expect(request.bodyUsed).toBe(authorized);
    expect(sent).toBeLessThan(18);
  }
});

it('protects the target from a stale MCP stream without conflicting with other sites', async () => {
  const { request, call, db } = await siteMcp();
  const first = (await resultOf(await call({ html: 'initial' }))).structuredContent as {
    siteId: string;
    deploymentId: string;
  };
  const { siteId } = first;
  const send = (during: () => Promise<void>) => {
    const text = JSON.stringify(
      rpc('tools/call', { name: 'publish_html', arguments: { siteId, html: 'slow' } }),
    );
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream(
      {
        async pull(controller) {
          controller.enqueue(bytes.slice(0, -6));
          await during();
          controller.enqueue(bytes.slice(-6));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    return request(stream);
  };
  let winningId: string | undefined;
  const stale = await send(async () => {
    const winner = (await resultOf(await call({ siteId, html: 'winner' }))).structuredContent as {
      deploymentId: string;
    };
    winningId = winner.deploymentId;
  });
  expect(await stale.json()).toMatchObject({
    id: 1,
    result: { isError: true, content: [{ text: expect.stringContaining('CONFLICT') }] },
  });
  expect(
    await db
      .prepare('SELECT current_deployment id FROM sites WHERE site_id=?')
      .bind(siteId)
      .first(),
  ).toEqual({ id: winningId });
  const rolledBack = await send(async () => {
    const result = await rollbackSite(db, env.DOCUMENTS, {
      siteId,
      deploymentId: first.deploymentId,
      revision: 3,
      spaceId: 'personal',
      domain: 'mote.pub',
      actorId: 'owner',
    });
    expect(result?.version).toBe(1);
  });
  expect(await rolledBack.json()).toMatchObject({
    result: { isError: true, content: [{ text: expect.stringContaining('CONFLICT') }] },
  });
  const separate = await send(async () => {
    const other = await resultOf(await call({ html: 'unrelated' }));
    expect(other.structuredContent).toMatchObject({ version: 1 });
  });
  expect(await separate.json()).toMatchObject({
    result: { structuredContent: { siteId, version: 3 } },
  });
});

it.each(['sequence', 'target'])(
  'preserves the RPC id and sanitizes a failed %s lookup',
  async (phase) => {
    const { call, db } = await siteMcp();
    const response = await call(
      { html: 'update', siteId: 'a'.repeat(20) },
      {
        CATALOG: {
          prepare(sql: string) {
            if (phase === 'target' && sql.includes('MAX(site_change)')) return db.prepare(sql);
            throw new Error('private fixture value');
          },
        },
      },
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      id: 1,
      result: { isError: true, content: [{ text: expect.stringContaining('INTERNAL_ERROR') }] },
    });
    expect(JSON.stringify(body)).not.toContain('private fixture value');
  },
);

it('advertises alias input only when writable and shares the alias as the first result', async () => {
  const { request, call } = await siteMcp();
  const on = { MOTE_SITE_ALIASES: 'write' };
  const list = async (overrides = {}) =>
    JSON.stringify((await resultOf(await request(rpc('tools/list'), overrides))).tools);
  expect(await list()).not.toContain('"subdomain"');
  expect(await list(on)).toContain('"subdomain"');
  const input = { html: '<h1>Report</h1>', subdomain: 'mcp-report' };
  expect(await (await call(input)).json()).toMatchObject({ error: { code: -32602 } });
  const { structuredContent, content } = await resultOf(await call(input, on));
  const { siteId, url } = structuredContent as SitePublishResult;
  const customUrl = 'https://mcp-report.mote.pub';
  expect(content).toEqual([{ type: 'text', text: customUrl }]);
  expect(structuredContent).toMatchObject({ customUrl, url: 'https://' + siteId + '.mote.pub' });
  expect(await (await call({ ...input, siteId }, on)).json()).toMatchObject({
    error: { code: -32602 },
  });
  expect(await resultOf(await call({ html: 'updated', siteId }, on))).toMatchObject({
    structuredContent: { siteId, url, version: 2, customUrl },
  });
  expect(await resultOf(await call(input, on))).toMatchObject({ isError: true });
});
