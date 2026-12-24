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
      'discard_site_draft',
      'get_publication_settings',
      'get_site_link',
      'link_site',
      'list_site_drafts',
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
      'save_html_draft',
      'save_site_draft',
      'set_publication_expiry',
      'set_publication_password',
      'set_site_subdomain',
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
    params.arguments.path = join(dir, file);
    const result = await client.callTool(params);
    expect(result.isError, guide).not.toBe(true);
    expect(result.structuredContent).toMatchObject(expected);
  }

  expect(publishBundle).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ access: { passwordMode: 'none', expiresIn: '48h' } }),
    expect.objectContaining({ assets: [expect.objectContaining({ references: ['cover.png'] })] }),
  );
  expect(publishSite).toHaveBeenCalledTimes(2);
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
    fetchImpl,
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
    fetchImpl,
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
