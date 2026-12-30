import { legacyApi } from '../../cli/test/legacy-api.js';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Bundle } from '@mote/cli';

import { createMoteMcpServer } from '../src/server.js';
import { realDeps, type McpDeps } from '../src/tools.js';

const TOKEN = 'server-test-token';
const DOC_ID = '7Vk3mQ9x2NFaP4Ls';
const DOC_URL = `https://mote.pub/${DOC_ID}`;

// The SDK's callTool resolves content through a loose index-signature type,
// so narrow it to the shape our server actually returns.
interface ToolResult {
  isError?: boolean | undefined;
  content: { type: string; text?: string | undefined }[];
  structuredContent?: Record<string, unknown> | undefined;
}

const closers: (() => Promise<unknown>)[] = [];

async function connect(deps: McpDeps): Promise<Client> {
  const server = createMoteMcpServer(deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

const okDeps: McpDeps = {
  ...realDeps,
  buildBundle: async () => {
    throw new Error('buildBundle must not be called by publish_markdown');
  },
  publishBundle: async () => ({ id: DOC_ID, url: DOC_URL }),
  resolveConfig: async () => ({ apiUrl: 'https://api.test', token: TOKEN, authMode: 'token' }),
};

describe('MCP server (protocol level)', () => {
  it('lists publishing and owner management tools', async () => {
    const client = await connect(okDeps);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'check_site_files',
      'check_site_subdomain',
      'clear_publication_expiry',
      'create_share_link',
      'discard_site_draft',
      'get_document_link',
      'get_publication_operation',
      'get_publication_settings',
      'get_share_link_status',
      'get_site_link',
      'link_document',
      'link_site',
      'list_document_links',
      'list_document_versions',
      'list_pending_publication_operations',
      'list_site_drafts',
      'new_publication_operation_id',
      'promote_site_draft',
      'publish_html',
      'publish_html_file',
      'publish_html_file_with_access',
      'publish_html_with_access',
      'publish_markdown',
      'publish_markdown_file',
      'publish_markdown_file_with_access',
      'publish_markdown_with_access',
      'publish_site',
      'publish_site_with_access',
      'remove_publication_password',
      'remove_site_subdomain',
      'revoke_publication_sessions',
      'revoke_share_link',
      'rollback_document',
      'rotate_share_link',
      'save_html_draft',
      'save_site_draft',
      'set_publication_expiry',
      'set_publication_password',
      'set_site_subdomain',
      'unlink_document',
      'unlink_site',
    ]);
  });

  it('requires consent for password generation and returns the secret only in structured content', async () => {
    const generatedPassword = 'c'.repeat(32);
    const fetchImpl = vi.fn(async (_url: string | URL | Request, options?: RequestInit) => {
      expect(JSON.parse(String(options?.body))).toEqual({
        action: 'generate',
        kind: 'document',
        id: DOC_ID,
        revision: 3,
      });
      return Response.json({
        kind: 'document',
        id: DOC_ID,
        url: DOC_URL,
        state: 'active',
        expired: false,
        access: { mode: 'password', expiresAt: null },
        actions: ['password', 'generate', 'revoke'],
        changed: true,
        revision: 4,
        generatedPassword,
      });
    });
    const client = await connect({
      ...okDeps,
      resolveConfig: async () => ({ apiUrl: 'https://mote.pub', authMode: 'oauth' }),
      prepareAuth: async () => ({
        mode: 'oauth',
        headers: { Authorization: 'Bearer fixture-only' },
      }),
      fetchImpl,
    });
    const call = async (extra: Record<string, unknown>) =>
      client.callTool({
        name: 'set_publication_password',
        arguments: {
          kind: 'document',
          id: DOC_ID,
          revision: 3,
          passwordMode: 'generate',
          ...extra,
        },
      }) as Promise<ToolResult>;
    for (const input of [
      {},
      { allowPasswordInChat: true, password: 'private-test-value' },
      { passwordMode: 'pending', allowPasswordInChat: true },
    ]) {
      const rejected = await call(input);
      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(rejected)).not.toContain('private-test-value');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    const result = await call({ allowPasswordInChat: true });
    expect(result.structuredContent).toMatchObject({
      generatedPassword,
      actions: ['generate', 'revoke'],
    });
    expect(JSON.stringify(result.content)).not.toContain(generatedPassword);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    fetchImpl.mockResolvedValueOnce(
      Response.json({ error: { code: 'TARGET_UNAVAILABLE' } }, { status: 408 }),
    );
    const uncertain = await call({ allowPasswordInChat: true });
    expect(uncertain.isError).toBe(true);
    expect(JSON.stringify(uncertain.content)).toContain('RESULT_UNKNOWN');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('publish_markdown returns the URL in text and structured content', async () => {
    const client = await connect(okDeps);
    const result = (await client.callTool({
      name: 'publish_markdown',
      arguments: { markdown: '# Hi' },
    })) as ToolResult;

    expect(result.isError).toBeUndefined();
    const first = result.content[0];
    expect(first?.type).toBe('text');
    if (first?.type === 'text') {
      expect(first.text).toContain(DOC_URL);
    }
    expect(result.structuredContent).toEqual({ id: DOC_ID, url: DOC_URL });
  });

  it('publish_markdown_file surfaces a missing token as an error result', async () => {
    const markdownBytes = new TextEncoder().encode('# Hi');
    const bundle: Bundle = {
      entryName: 'README.md',
      markdownBytes,
      manifest: { version: 1, entry: 'README.md', assets: [] },
      assets: [],
      totalBytes: markdownBytes.length,
    };
    const deps: McpDeps = {
      ...realDeps,
      buildBundle: async () => bundle,
      publishBundle: async () => {
        throw new Error('publishBundle must not be called without a token');
      },
      resolveConfig: async () => ({ apiUrl: 'https://api.test', authMode: 'token' }),
    };

    const client = await connect(deps);
    const result = (await client.callTool({
      name: 'publish_markdown_file',
      arguments: { path: '/tmp/doc/README.md' },
    })) as ToolResult;

    expect(result.isError).toBe(true);
    const first = result.content[0];
    expect(first?.type).toBe('text');
    if (first?.type === 'text') {
      expect(first.text).toContain('no publish token');
    }
  });
});

it('runs Skill examples for a Markdown file with images, a locked site and a site update', async () => {
  const siteId = 'a'.repeat(20);
  const dir = await mkdtemp(join(tmpdir(), 'mote-skill-mcp-'));
  closers.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'dist'));
  await writeFile(join(dir, 'dist/index.html'), '<link rel="stylesheet" href="site.css">');
  await writeFile(join(dir, 'dist/site.css'), 'body { color: green }');
  await writeFile(join(dir, 'report.md'), '![Cover](cover.png)');
  await copyFile(
    new URL('../../../skills/mote/assets/icon.png', import.meta.url),
    join(dir, 'cover.png'),
  );

  const docAccess = {
    mode: 'link',
    expiresAt: new Date(Date.now() + 48 * 3600000).toISOString(),
  } as const;
  const siteAccess = {
    mode: 'pending',
    expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
  } as const;
  const publishBundle = vi.fn<McpDeps['publishBundle']>(async () => ({
    id: DOC_ID,
    url: DOC_URL,
    access: docAccess,
  }));
  const publishSite = vi.fn<McpDeps['publishSite']>(async (_options, _bundle, target) => ({
    siteId,
    url: 'https://' + siteId + '.mote.example',
    deploymentId: (target ? 'c' : 'b').repeat(20),
    version: target ? 2 : 1,
    customUrl: 'https://weekly.mote.example',
    ...(!target && { access: siteAccess }),
  }));
  const client = await connect({
    ...okDeps,
    buildBundle: realDeps.buildBundle,
    publishBundle,
    publishSite,
  });
  for (const [guide, expected] of [
    ['markdown', { id: DOC_ID, assetCount: 1, access: docAccess }],
    ['access-control', { siteId, version: 1, access: siteAccess }],
    ['sites', { siteId, version: 2 }],
  ] as const) {
    const source = await readFile(
      new URL('../../../skills/mote/references/' + guide + '.md', import.meta.url),
      'utf8',
    );
    const example = source.split('```json\n')[1]?.split('```')[0];
    if (!example) throw new Error('Missing MCP example in ' + guide);
    const params = JSON.parse(example.replace('<siteId>', siteId));
    const file = guide === 'markdown' ? 'report.md' : 'dist';
    expect(params.arguments.path).toBe('/project/' + file);
    expect(params.arguments.projectRoot).toBe('/project');
    params.arguments.projectRoot = dir;
    params.arguments.path = join(dir, file);
    const result = await client.callTool(params);
    expect(result.isError, guide).not.toBe(true);
    expect(result.structuredContent).toMatchObject(expected);
  }

  expect(publishBundle).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      access: { passwordMode: 'none', expiresIn: '48h' },
      recovery: expect.objectContaining({ projectRoot: dir }),
    }),
    expect.objectContaining({ assets: [expect.objectContaining({ references: ['cover.png'] })] }),
  );
  expect(publishSite).toHaveBeenCalledTimes(2);
  for (const [options] of publishSite.mock.calls) expect(options.recovery?.projectRoot).toBe(dir);
  expect(publishSite).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ access: { passwordMode: 'pending', expiresIn: '7d' } }),
    expect.objectContaining({
      files: [
        expect.objectContaining({ path: 'index.html' }),
        expect.objectContaining({ path: 'site.css' }),
      ],
    }),
    undefined,
    'weekly',
  );
  expect(publishSite).toHaveBeenNthCalledWith(
    2,
    expect.not.objectContaining({ access: expect.anything() }),
    expect.anything(),
    siteId,
  );
});

it('publishes inline HTML with an explicit target and no local reads', async () => {
  const siteId = 'a'.repeat(20);
  const data = {
    siteId,
    deploymentId: 'b'.repeat(20),
    version: 2,
    url: 'https://' + siteId + '.mote.pub',
  };
  const upload = vi.fn(async () => data);
  const client = await connect({
    ...okDeps,
    publishSite: upload,
    buildSiteBundle: async () => {
      throw new Error('unexpected read');
    },
  });
  const html = '<script>window.msg="好"</script>';
  const result = await client.callTool({ name: 'publish_html', arguments: { html, siteId } });
  expect(result.structuredContent).toEqual(data);
  expect(result.content).toEqual([{ type: 'text', text: data.url }]);
  expect(upload).toHaveBeenCalledWith(
    expect.objectContaining({ headers: { Authorization: 'Bearer ' + TOKEN } }),
    expect.objectContaining({
      manifest: {
        version: 1,
        entry: 'index.html',
        files: [{ field: 'file_0', path: 'index.html' }],
      },
      files: [
        {
          path: 'index.html',
          field: 'file_0',
          contentType: 'text/html',
          bytes: new TextEncoder().encode(html),
        },
      ],
    }),
    siteId,
  );
});

it('rejects invalid or mistyped update targets and avoids retrying an uncertain write', async () => {
  const upload = vi.fn(async () => {
    throw new Error('outcome unknown');
  });
  const client = await connect({ ...okDeps, publishSite: upload });
  for (const extra of [
    { siteId: '' },
    { siteId: 'bad' },
    { siteID: 'a'.repeat(20) },
    { path: 'a.html' },
  ]) {
    expect(
      (await client.callTool({ name: 'publish_html', arguments: { html: 'hello', ...extra } }))
        .isError,
    ).toBe(true);
  }
  const big = await client.callTool({
    name: 'publish_html',
    arguments: { html: '好'.repeat(3495254) },
  });
  expect(big.isError).toBe(true);
  expect(JSON.stringify(big.content)).toContain('BUNDLE_TOO_LARGE');
  expect(upload).not.toHaveBeenCalled();
  const response = await client.callTool({ name: 'publish_html', arguments: { html: 'hello' } });
  expect(response.isError).toBe(true);
  expect(upload).toHaveBeenCalledTimes(1);
});

it('saves private drafts from HTML, one local file or a directory, without publishing', async () => {
  const siteId = 'a'.repeat(20);
  const dir = await mkdtemp(join(tmpdir(), 'mote-mcp-draft-'));
  closers.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'index.html');
  await writeFile(path, '<h1>file</h1>');
  await writeFile(join(dir, 'style.css'), 'body{}');
  const saved = {
    status: 'draft',
    siteId,
    deploymentId: 'b'.repeat(20),
    version: 5,
    liveVersion: 4,
    baseVersion: 4,
    revision: 13,
    previewUrl: 'https://admin.mote.example/#draft=' + 'c'.repeat(20),
  };
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(saved, { status: 201 }));
  const publishSite = vi.fn<McpDeps['publishSite']>();
  const client = await connect({
    ...okDeps,
    publishSite,
    fetchImpl: legacyApi(fetchImpl),
    resolveConfig: async () => ({ apiUrl: 'https://mote.example' }),
    prepareAuth: async () => ({ mode: 'oauth', headers: { Authorization: 'Bearer fixture' } }),
  });
  for (const [name, args, files] of [
    ['save_html_draft', { siteId, html: '<h1>inline</h1>' }, 1],
    ['save_site_draft', { siteId, path }, 1],
    ['save_site_draft', { siteId, path: dir }, 2],
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    expect(result.structuredContent).toEqual(saved);
    expect(JSON.stringify(result.content)).toContain('Owner preview');
    const [url, options] = fetchImpl.mock.lastCall!;
    expect(url).toBe('https://mote.example/api/v1/sites/' + siteId + '/drafts');
    const body = options?.body as FormData;
    expect(JSON.parse(String(body.get('manifest'))).files).toHaveLength(files);
    expect(await (body.get('file_0') as File).text()).toBe(
      'html' in args ? args.html : '<h1>file</h1>',
    );
  }
  const tooBig = await client.callTool({
    name: 'save_html_draft',
    arguments: { siteId, html: '好'.repeat(3495254) },
  });
  expect(tooBig.isError).toBe(true);
  expect(JSON.stringify(tooBig.content)).not.toContain('好');
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(publishSite).not.toHaveBeenCalled();
});

it('validates local draft tools strictly before requests and never downgrades draft intent', async () => {
  const siteId = 'a'.repeat(20);
  const deploymentId = 'b'.repeat(20);
  const target = { siteId, deploymentId, version: 5, revision: 13 };
  const fetchImpl = vi.fn<typeof fetch>();
  const publishSite = vi.fn<McpDeps['publishSite']>();
  const buildSiteBundle = vi.fn<McpDeps['buildSiteBundle']>();
  const client = await connect({ ...okDeps, fetchImpl, publishSite, buildSiteBundle });
  for (const [name, args] of [
    ['save_html_draft', { html: 'test' }],
    ['save_html_draft', { siteId, html: 'test', path: '/example' }],
    ['save_html_draft', { siteId, html: 'test', subdomain: 'weekly' }],
    ['save_site_draft', { siteId, path: 'relative' }],
    ['save_site_draft', { siteId, path: '/example', html: 'test' }],
    ['list_site_drafts', { siteId, before: -1 }],
    ['promote_site_draft', { siteId, version: 5, revision: 13 }],
    ['promote_site_draft', { ...target, html: 'test' }],
    ['discard_site_draft', target],
    ['discard_site_draft', { ...target, confirmDeploymentId: siteId }],
    ['publish_html', { html: 'test', siteId, draft: true }],
    ['publish_site', { path: '/example', siteId, draft: true }],
  ] as const) {
    expect((await client.callTool({ name, arguments: args })).isError, name).toBe(true);
  }
  for (const [name, args] of [
    ['save_html_draft', { siteId, html: 'test' }],
    ['save_site_draft', { siteId, path: join(tmpdir(), 'example.html') }],
    ['list_site_drafts', { siteId }],
    ['promote_site_draft', target],
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    expect(JSON.stringify(result.content)).toContain('FORBIDDEN');
  }
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(buildSiteBundle).not.toHaveBeenCalled();
  expect(publishSite).not.toHaveBeenCalled();
});

it('sends exactly the approved draft management request and verifies the response identity', async () => {
  const siteId = 'a'.repeat(20);
  const deploymentId = 'b'.repeat(20);
  const current = {
    siteId,
    revision: 13,
    url: 'https://' + siteId + '.mote.example',
    access: { mode: 'link', expiresAt: null },
    expired: false,
  };
  const target = { siteId, deploymentId, version: 5, revision: 13 };
  const listed = {
    ...current,
    status: 'drafts',
    state: 'active',
    liveVersion: 4,
    items: [],
    nextBefore: null,
  };
  const live = { ...current, ...target, revision: 14, status: 'live' };
  const discarded = { ...target, revision: 14, status: 'discarded', cleanupPending: true };
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(listed))
    .mockResolvedValueOnce(Response.json(live))
    .mockResolvedValueOnce(Response.json(discarded))
    .mockResolvedValueOnce(Response.json({ ...live, version: 6 }));
  const client = await connect({
    ...okDeps,
    fetchImpl: legacyApi(fetchImpl),
    resolveConfig: async () => ({ apiUrl: 'https://mote.example' }),
    prepareAuth: async () => ({ mode: 'oauth', headers: { Authorization: 'Bearer fixture' } }),
  });
  for (const [name, action, fields, reply] of [
    ['list_site_drafts', 'list-drafts', { before: 6 }, listed],
    ['promote_site_draft', 'promote-draft', { deploymentId, version: 5, revision: 13 }, live],
    [
      'discard_site_draft',
      'discard-draft',
      { deploymentId, confirmDeploymentId: deploymentId, version: 5, revision: 13 },
      discarded,
    ],
  ] as const) {
    const result = await client.callTool({ name, arguments: { siteId, ...fields } });
    expect(result.structuredContent).toEqual(reply);
    const [url, options] = fetchImpl.mock.lastCall!;
    expect(url).toBe('https://mote.example/api/v1/management');
    expect(JSON.parse(String(options?.body))).toEqual({
      kind: 'site',
      id: siteId,
      action,
      ...fields,
    });
  }
  const wrong = await client.callTool({ name: 'promote_site_draft', arguments: target });
  expect(JSON.stringify(wrong.content)).toContain('RESULT_UNKNOWN');
  expect(wrong.structuredContent).toBeUndefined();
  expect(fetchImpl).toHaveBeenCalledTimes(4);
});

it('shares operation recovery between local tools and fresh clients without replaying writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mote-mcp-recovery-'));
  closers.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'input.md');
  await writeFile(path, '# Private document');
  const prepareAuth = vi.fn<McpDeps['prepareAuth']>(async () => ({
    mode: 'token',
    headers: { Authorization: 'Bearer fixture' },
  }));
  const fetchImpl = vi.fn<typeof fetch>();
  const deps = {
    ...realDeps,
    projectConfigPath: join(root, 'config.json'),
    resolveConfig: async () => ({ apiUrl: 'https://mote.pub' }),
    prepareAuth,
    fetchImpl,
  };
  const client = await connect(deps);
  const tools = (await client.listTools()).tools;
  for (const tool of tools.filter(
    (t) =>
      t.name.startsWith('publish_') ||
      t.name.startsWith('save_') ||
      t.name === 'promote_site_draft',
  )) {
    expect(tool.inputSchema.properties?.operationId, tool.name).toBeDefined();
    expect(tool.inputSchema.properties?.projectRoot, tool.name).toBeDefined();
    expect(tool.inputSchema.required ?? []).not.toContain('projectRoot');
    expect(tool.outputSchema?.properties?.projectRoot).toBeUndefined();
    expect(tool.outputSchema?.properties?.operationId, tool.name).toBeDefined();
  }
  const fresh = await client.callTool({ name: 'new_publication_operation_id', arguments: {} });
  const operationId = (fresh.structuredContent as { operationId: string }).operationId;
  expect(operationId).toMatch(/^[0-9a-f-]{14}4[0-9a-f-]{21}$/);
  const pending = { name: 'list_pending_publication_operations', arguments: { projectRoot: root } };
  expect((await client.callTool(pending)).structuredContent).toEqual({ operations: [] });
  for (const args of [{ projectRoot: 'relative' }, { operationId: 'bad' }])
    expect(
      (await client.callTool({ name: 'publish_markdown_file', arguments: { path, ...args } }))
        .isError,
    ).toBe(true);
  expect(prepareAuth).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
  fetchImpl
    .mockResolvedValueOnce(
      Response.json({ mode: 'write', actions: ['create-document'], retentionDays: 30 }),
    )
    .mockRejectedValueOnce(new Error('fixture-secret'));
  const lost = await client.callTool({
    name: 'publish_markdown_file',
    arguments: { path, projectRoot: root, operationId },
  });
  expect(lost.isError).toBe(true);
  expect(JSON.stringify(lost)).not.toContain('fixture-secret');
  expect(new Headers(fetchImpl.mock.lastCall?.[1]?.headers).get('Mote-Operation-Id')).toBe(
    operationId,
  );
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
    'https://mote.pub/api/v1/operations',
    'https://mote.pub/api/v1/operations/publish',
  ]);
  const next = await connect(deps);
  expect((await next.callTool(pending)).structuredContent).toMatchObject({
    operations: [{ operationId, action: 'create-document' }],
  });
  expect(prepareAuth).toHaveBeenCalledTimes(1);
  fetchImpl.mockResolvedValueOnce(
    Response.json({
      operationId,
      status: 'committed',
      action: 'create-document',
      receipt: { id: DOC_ID },
    }),
  );
  const partial = await next.callTool({
    name: 'get_publication_operation',
    arguments: { operationId },
  });
  expect(partial.isError).toBe(true);
  expect((await next.callTool(pending)).structuredContent).toMatchObject({
    operations: [{ operationId, action: 'create-document' }],
  });
  for (const state of [
    { status: 'unknown' },
    { status: 'pending', action: 'create-document' },
    { status: 'committed', action: 'create-document', receipt: { id: DOC_ID, url: DOC_URL } },
    { status: 'failed', action: 'create-document', error: { code: 'INVALID_DOCUMENT' } },
  ]) {
    fetchImpl.mockResolvedValueOnce(Response.json({ ...state, operationId }));
    const checked = await next.callTool({
      name: 'get_publication_operation',
      arguments: { operationId },
    });
    expect(checked.isError).toBeUndefined();
    expect(checked.structuredContent).toEqual({ ...state, operationId });
  }
  expect((await next.callTool(pending)).structuredContent).toEqual({ operations: [] });
  expect(fetchImpl).toHaveBeenCalledTimes(7);
});

it('probes the instance before local publication and only uses the ordinary route when allowed', async () => {
  const apiUrl = 'https://mote.pub';
  const off = () => Response.json({ mode: 'off', actions: [], retentionDays: 30 });
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(off())
    .mockResolvedValueOnce(Response.json({ id: DOC_ID, url: DOC_URL }, { status: 201 }))
    .mockResolvedValueOnce(off())
    .mockResolvedValueOnce(Response.json({ mode: 'read', actions: [], retentionDays: 30 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  const client = await connect({
    ...realDeps,
    fetchImpl,
    resolveConfig: async () => ({ apiUrl, token: TOKEN, authMode: 'token' }),
  });
  const publish = (extra = {}) =>
    client.callTool({ name: 'publish_markdown', arguments: { markdown: '# example', ...extra } });
  expect((await publish()).structuredContent).toEqual({ id: DOC_ID, url: DOC_URL });
  expect((await publish({ operationId: randomUUID() })).isError).toBe(true);
  expect((await publish()).isError).toBe(true);
  expect((await publish()).isError).toBe(true);
  const probe = apiUrl + '/api/v1/operations';
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
    probe,
    apiUrl + '/api/v1/publish',
    probe,
    probe,
    probe,
  ]);
});

it('finds interrupted inline writes by project across sessions and keeps untagged records visible without a filter', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mote-recovery-scope-'));
  closers.push(() => rm(root, { recursive: true, force: true }));
  const other = join(root, 'other');
  await mkdir(other);
  const siteId = 'a'.repeat(20);
  const access = { passwordMode: 'pending' };
  const writes = [
    ['publish_markdown', { markdown: '# hello' }],
    ['publish_markdown_with_access', { markdown: '# hello', access }],
    ['publish_html', { html: 'hello' }],
    ['publish_html_with_access', { html: 'hello', access }],
    ['save_html_draft', { siteId, html: 'draft' }],
    ['promote_site_draft', { siteId, deploymentId: 'b'.repeat(20), version: 5, revision: 13 }],
  ] as const;
  const fetchImpl = vi.fn<typeof fetch>(async (url) => {
    if (String(url).endsWith('/operations'))
      return Response.json({
        mode: 'write',
        actions: ['create-document', 'create-site', 'save-draft', 'promote-draft'],
        retentionDays: 30,
      });
    throw new Error('connection interrupted');
  });
  const deps: McpDeps = {
    ...realDeps,
    projectConfigPath: join(root, 'config.json'),
    resolveConfig: async () => ({ apiUrl: 'https://mote.example' }),
    prepareAuth: async () => ({ mode: 'oauth', headers: { Authorization: 'Bearer fixture' } }),
    fetchImpl,
  };
  const writer = await connect(deps);
  const ids: string[] = [];
  for (const [name, args] of writes) {
    const invalid = await writer.callTool({
      name,
      arguments: { ...args, projectRoot: 'relative' },
    });
    expect(invalid.isError, name).toBe(true);
    const operationId = randomUUID();
    ids.push(operationId);
    const result = await writer.callTool({
      name,
      arguments: { ...args, projectRoot: root, operationId },
    });
    expect(result.isError).toBe(true);
    expect(fetchImpl, name).toHaveBeenCalledTimes(ids.length * 2);
    const [url, init] = fetchImpl.mock.lastCall!;
    const headers = new Headers(init?.headers);
    expect(headers.get('Mote-Operation-Id'), name).toBe(operationId);
    const body = init?.body instanceof FormData ? Array.from(init.body.entries()) : init?.body;
    expect(JSON.stringify([url, Array.from(headers.entries()), body])).not.toContain(root);
  }
  const automatic = await writer.callTool({
    name: 'publish_markdown',
    arguments: { markdown: '# previous task' },
  });
  expect(automatic.isError).toBe(true);
  const untagged = new Headers(fetchImpl.mock.lastCall![1]?.headers).get('Mote-Operation-Id');
  expect(untagged).toBeTruthy();
  const reader = await connect(deps);
  const pending = async (args: { projectRoot?: string }) => {
    const r = await reader.callTool({
      name: 'list_pending_publication_operations',
      arguments: args,
    });
    const { operations } = r.structuredContent as { operations: { operationId: string }[] };
    return operations.map((item) => item.operationId).sort();
  };
  expect(await pending({ projectRoot: other })).toEqual([]);
  expect(await pending({ projectRoot: root })).toEqual(ids.sort());
  expect(await pending({})).toEqual([...ids, untagged].sort());
  expect(fetchImpl).toHaveBeenCalledTimes((writes.length + 1) * 2);
});

it('tracks a local draft save and promotion with distinct headers and the original strict bodies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mote-mcp-recovery-drafts-'));
  closers.push(() => rm(dir, { recursive: true, force: true }));
  const siteId = 'a'.repeat(20);
  const deploymentId = 'b'.repeat(20);
  const apiUrl = 'https://mote.example';
  const saveId = 'e22a7830-463b-4907-84a3-688966042044';
  const promoteId = 'e22a7830-463b-4907-84a3-688966042045';
  const target = { siteId, deploymentId, version: 5, revision: 13 };
  const capability = () =>
    Response.json({ mode: 'write', actions: ['save-draft', 'promote-draft'], retentionDays: 30 });
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(capability())
    .mockResolvedValueOnce(
      Response.json(
        {
          ...target,
          status: 'draft',
          liveVersion: 4,
          baseVersion: 4,
          previewUrl: 'https://admin.mote.example/#draft=' + 'c'.repeat(20),
          operationId: saveId,
        },
        { status: 201 },
      ),
    )
    .mockResolvedValueOnce(capability())
    .mockResolvedValueOnce(
      Response.json({
        ...target,
        status: 'live',
        url: 'https://' + siteId + '.mote.example',
        revision: 14,
        expired: false,
        access: { mode: 'link', expiresAt: null },
        operationId: promoteId,
      }),
    );
  const client = await connect({
    ...realDeps,
    fetchImpl,
    projectConfigPath: join(dir, 'config.json'),
    resolveConfig: async () => ({ apiUrl }),
    prepareAuth: async () => ({ mode: 'oauth', headers: { Authorization: 'Bearer fixture' } }),
  });
  const saved = await client.callTool({
    name: 'save_html_draft',
    arguments: { siteId, html: 'v5', operationId: saveId, projectRoot: dir },
  });
  expect(saved.structuredContent).toMatchObject({ ...target, operationId: saveId });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  const promoted = await client.callTool({
    name: 'promote_site_draft',
    arguments: { ...target, operationId: promoteId, projectRoot: dir },
  });
  expect(promoted.structuredContent).toMatchObject({
    siteId,
    deploymentId,
    version: 5,
    operationId: promoteId,
  });
  const requests = fetchImpl.mock.calls;
  const base = apiUrl + '/api/v1/operations';
  expect(requests.map(([url]) => url)).toEqual([
    base,
    base + '/sites/' + siteId + '/drafts',
    base,
    base + '/promote',
  ]);
  expect(requests.map(([, init]) => new Headers(init?.headers).get('Mote-Operation-Id'))).toEqual([
    null,
    saveId,
    null,
    promoteId,
  ]);
  expect((requests[1]![1]!.body as FormData).get('manifest')).not.toContain(saveId);
  expect(JSON.parse(String(requests[3]![1]?.body))).toEqual({
    kind: 'site',
    action: 'promote-draft',
    id: siteId,
    deploymentId,
    version: 5,
    revision: 13,
  });
  expect(
    (await client.callTool({ name: 'list_pending_publication_operations', arguments: {} }))
      .structuredContent,
  ).toEqual({ operations: [] });
});

it('uses one Markdown history across local file MCP, remote text MCP and owner rollback', async () => {
  const { openTestDatabase } = await import('../../../packages/storage/src/test-db.js');
  const { createApiWorker } = await import('../../api/src/index.js');
  const fixture = await openTestDatabase();
  closers.push(fixture.close);
  const root = await mkdtemp(join(tmpdir(), 'mote-version-mcp-'));
  closers.push(() => rm(root, { recursive: true, force: true }));
  const projectRoot = join(root, 'project');
  await mkdir(projectRoot);
  const file = 'guide.md',
    path = join(projectRoot, file);
  await writeFile(path, '# First');
  const apiUrl = 'https://mote.example';
  const worker = createApiWorker(async () => ({ kind: 'user', subject: 'owner' }));
  const env = {
    DOCUMENTS: fixture.bucket as unknown as R2Bucket,
    CATALOG: fixture.db,
    MOTE_AUTH_MODE: 'cloudflare-access',
    MOTE_MANAGEMENT_MODE: 'write',
    MOTE_MANAGEMENT_SUBJECT: 'owner',
    MOTE_STORAGE_MODE: 'managed',
    MOTE_DOCUMENT_VERSIONS: 'write',
    MOTE_PUBLICATION_RECOVERY: 'write',
    MOTE_PUBLISHERS: JSON.stringify({ spaceId: 'personal', actors: { 'user:owner': 'owner' } }),
    VIEWER_BASE_URL: apiUrl,
  };
  const client = await connect({
    ...realDeps,
    projectConfigPath: join(root, 'private', 'config.json'),
    resolveConfig: async () => ({ apiUrl, authMode: 'oauth' }),
    prepareAuth: async () => ({ mode: 'oauth', headers: { Authorization: 'Bearer fake' } }),
    fetchImpl: async (url, init) => worker.fetch(new Request(url, init), env),
  });
  const local = async (name: string, args: object) =>
    (await client.callTool({ name, arguments: { ...args } })) as ToolResult;
  const remote = async (name?: string, args?: object) => {
    const request = new Request(apiUrl + '/api/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: name ? 'tools/call' : 'tools/list',
        params: name ? { name, arguments: args } : {},
      }),
    });
    const res = await worker.fetch(request, env);
    return (await res.json()) as {
      result: ToolResult & {
        tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[];
      };
      error?: unknown;
    };
  };
  const tools = (await remote()).result.tools;
  expect(tools.map((t) => t.name)).toEqual(
    expect.arrayContaining(['list_document_versions', 'rollback_document']),
  );
  expect(
    tools.find((t) => t.name === 'publish_markdown')?.inputSchema.properties.documentId,
  ).toBeTruthy();
  expect(tools.map((t) => t.name)).not.toContain('link_document');
  const create = await local('publish_markdown_file', { path });
  const documentId = create.structuredContent!.id;
  expect(
    (await local('link_document', { projectRoot, file, documentId })).structuredContent,
  ).toMatchObject({ status: 'linked' });
  expect((await local('get_document_link', { projectRoot, file })).structuredContent).toMatchObject(
    { documentId },
  );
  expect((await local('publish_markdown', { markdown: 'oops', documentId })).isError).toBe(true);
  expect(
    (await remote('publish_markdown', { markdown: 'oops', documentId, revision: 2 })).error,
  ).toBeDefined();
  const incomplete = { markdown: '![local][ref]\n\n[ref]: chart.png', documentId, revision: 2 };
  expect(
    (await local('publish_markdown', { ...incomplete, operationId: randomUUID() })).isError,
  ).toBe(true);
  expect(
    (await remote('publish_markdown', { ...incomplete, operationId: randomUUID() })).result.isError,
  ).toBe(true);
  const text = await remote('publish_markdown', {
    markdown: '# Next',
    documentId,
    revision: 2,
    operationId: randomUUID(),
  });
  expect(text.result.structuredContent).toMatchObject({ id: documentId, version: 2, revision: 3 });
  await writeFile(path, '# Third\n\n![image](img.png)');
  await writeFile(
    join(projectRoot, 'img.png'),
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]),
  );
  const updated = await local('publish_markdown_file', {
    path,
    documentId,
    revision: 3,
    operationId: randomUUID(),
  });
  expect(updated.structuredContent).toMatchObject({ version: 3, revision: 4, assetCount: 1 });
  expect(updated.content).toEqual([
    expect.objectContaining({ text: expect.stringContaining('v2 → v3') }),
  ]);
  const list = await remote('list_document_versions', { documentId });
  expect(list.result.structuredContent).toMatchObject({ currentVersion: 3, revision: 4 });
  const rolled = await local('rollback_document', {
    documentId,
    revision: 4,
    version: 1,
    operationId: randomUUID(),
  });
  expect(rolled.structuredContent).toMatchObject({ version: 1, revision: 5 });
  const again = await remote('rollback_document', {
    documentId,
    revision: 5,
    version: 3,
    operationId: randomUUID(),
  });
  expect(again.result.structuredContent).toMatchObject({ version: 3, revision: 6 });
  expect((await local('list_document_versions', { documentId })).structuredContent).toMatchObject({
    currentVersion: 3,
    revision: 6,
  });
  expect(
    (await local('unlink_document', { projectRoot, file, ifDocumentId: documentId }))
      .structuredContent,
  ).toMatchObject({ changed: true });
  env.MOTE_DOCUMENT_VERSIONS = 'off';
  expect(
    (
      await remote('publish_markdown', {
        markdown: 'no fallback',
        documentId,
        revision: 6,
        operationId: randomUUID(),
      })
    ).error,
  ).toBeDefined();
  expect(
    await fixture.db.prepare("SELECT count(*) n FROM publications WHERE kind='document'").first(),
  ).toEqual({ n: 1 });
});

it('uses tracked owner calls for every protected local input and keeps share credentials out of summaries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mote-mcp-share-'));
  closers.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'dist');
  await mkdir(path);
  await writeFile(join(path, 'index.html'), '<h1>Example</h1>');
  await writeFile(join(root, 'report.md'), '# Report');
  const apiUrl = 'https://mote.pub';
  const generatedPassword = 'a'.repeat(32);
  const shareUrl = apiUrl + '/s#' + 'b'.repeat(64);
  const shareLinkExpiresAt = '2099-01-01T00:00:00.000Z';
  const access = { passwordMode: 'generate', shareLink: true, shareLinkExpiresAt };
  const siteId = 'c'.repeat(20);
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    if (url === apiUrl + '/api/v1/management')
      return Response.json({
        mode: 'write',
        create: ['document', 'site'],
        actions: [
          'share-link-status',
          'create-share-link',
          'rotate-share-link',
          'revoke-share-link',
        ],
      });
    if (url === apiUrl + '/api/v1/operations')
      return Response.json({
        mode: 'write',
        actions: ['create-document', 'create-site'],
        retentionDays: 30,
      });
    const target = String(url).endsWith('/sites')
      ? { siteId, deploymentId: 'd'.repeat(20), version: 1, url: 'https://' + siteId + '.mote.pub' }
      : { id: DOC_ID, url: DOC_URL };
    return Response.json(
      {
        ...target,
        shareUrl,
        generatedPassword,
        shareLinkExpiresAt,
        access: { mode: 'password', expiresAt: null },
        operationId: new Headers(init?.headers).get('Mote-Operation-Id'),
      },
      { status: 201 },
    );
  });
  const client = await connect({
    ...realDeps,
    fetchImpl,
    projectConfigPath: join(root, 'config.json'),
    resolveConfig: async () => ({ apiUrl }),
    prepareAuth: async () => ({ mode: 'oauth', headers: { Authorization: 'Bearer fake' } }),
  });
  const tools = (await client.listTools()).tools;
  for (const [name, fields] of [
    ['publish_markdown_with_access', { markdown: '# Report' }],
    ['publish_markdown_file_with_access', { path: join(root, 'report.md') }],
    ['publish_html_with_access', { html: '<h1>Example</h1>' }],
    ['publish_html_file_with_access', { path: join(path, 'index.html') }],
    ['publish_site_with_access', { path }],
  ] as const) {
    const tool = tools.find((t) => t.name === name)!;
    expect(tool.outputSchema?.properties?.shareUrl).toBeDefined();
    expect(tool.outputSchema?.properties?.shareLinkExpiresAt).toBeDefined();
    const operationId = randomUUID();
    const result = await client.callTool({ name, arguments: { ...fields, operationId, access } });
    expect(result.structuredContent, JSON.stringify(result.content)).toMatchObject({
      generatedPassword,
      shareUrl,
      shareLinkExpiresAt,
      operationId,
    });
    expect(JSON.stringify(result.content)).not.toContain(shareUrl);
    expect(JSON.stringify(result.content)).not.toContain(generatedPassword);
    const body = fetchImpl.mock.lastCall![1]!.body as FormData;
    expect(JSON.parse(String(body.get('manifest'))).access).toEqual(access);
  }
  const calls = fetchImpl.mock.calls.length;
  for (const invalid of [
    { ...access, passwordMode: 'pending' },
    { ...access, passwordMode: 'provided', password: 'invalid' },
    { ...access, shareLink: false },
    { passwordMode: 'generate', shareLinkExpiresAt },
    { ...access, shareLinkExpiresIn: '1h' },
  ]) {
    const result = await client.callTool({
      name: 'publish_markdown_with_access',
      arguments: { markdown: '# Example', access: invalid },
    });
    expect(result.isError).toBe(true);
  }
  expect(fetchImpl).toHaveBeenCalledTimes(calls);
});

it('requires consent and an exact revision to issue or rotate a share link, and keeps status read-only', async () => {
  const apiUrl = 'https://mote.pub';
  const shareUrl = apiUrl + '/s#' + 'e'.repeat(64);
  const target = { kind: 'document', id: DOC_ID };
  const none = {
    ...target,
    status: 'none',
    revision: 4,
    issuedAt: null,
    followsPublication: true,
    expiresAt: null,
    actions: ['create-share-link'],
  };
  const active = {
    ...none,
    status: 'active',
    revision: 5,
    issuedAt: new Date().toISOString(),
    changed: true,
    shareUrl,
    actions: ['rotate-share-link', 'revoke-share-link'],
  };
  const revoked = {
    ...none,
    status: 'revoked',
    revision: 7,
    issuedAt: active.issuedAt,
    changed: true,
  };
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(none))
    .mockResolvedValueOnce(Response.json(active))
    .mockResolvedValueOnce(Response.json({ ...active, revision: 6 }))
    .mockResolvedValueOnce(Response.json(revoked))
    .mockResolvedValueOnce(Response.json({ ...none, shareUrl }));
  const client = await connect({
    ...realDeps,
    fetchImpl,
    resolveConfig: async () => ({ apiUrl }),
    prepareAuth: async () => ({ mode: 'oauth', headers: { Authorization: 'Bearer fake' } }),
  });
  const call = (name: string, fields = {}) =>
    client.callTool({ name, arguments: { ...target, ...fields } });
  for (const name of ['create_share_link', 'rotate_share_link']) {
    expect((await call(name, { revision: 4 })).isError).toBe(true);
    expect((await call(name, { allowShareLinkInChat: true })).isError).toBe(true);
    expect(
      (await call(name, { revision: 4, allowShareLinkInChat: true, password: 'private' })).isError,
    ).toBe(true);
  }
  expect(fetchImpl).not.toHaveBeenCalled();
  expect((await call('get_share_link_status')).structuredContent).toEqual(none);
  for (const [name, revision] of [
    ['create_share_link', 4],
    ['rotate_share_link', 5],
  ] as const) {
    const result = await call(name, { revision, allowShareLinkInChat: true });
    expect(result.structuredContent).toMatchObject({ shareUrl, revision: revision + 1 });
    expect(JSON.stringify(result.content)).not.toContain(shareUrl);
  }
  expect((await call('revoke_share_link', { revision: 6 })).structuredContent).toEqual(revoked);
  const invalid = await call('get_share_link_status');
  expect(invalid.isError).toBe(true);
  expect(JSON.stringify(invalid)).not.toContain(shareUrl);
  expect(fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { ...target, action: 'share-link-status' },
    { ...target, action: 'create-share-link', revision: 4 },
    { ...target, action: 'rotate-share-link', revision: 5 },
    { ...target, action: 'revoke-share-link', revision: 6 },
    { ...target, action: 'share-link-status' },
  ]);
});
