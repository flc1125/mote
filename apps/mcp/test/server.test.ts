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
      'check_site_subdomain',
      'clear_publication_expiry',
      'get_publication_settings',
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
      'set_publication_expiry',
      'set_publication_password',
      'set_site_subdomain',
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
