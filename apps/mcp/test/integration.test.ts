import { mkdir, mkdtemp, rm, writeFile, truncate } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { run, type SitePublishResult } from '@mote/cli';
import { MAX_SITE_BYTES, MAX_SITE_FILES, MAX_SITE_FILE_BYTES } from '@mote/core';
import { testSchema } from '../../../packages/storage/test-schema.js';
import siteWorker, { type SiteBindings } from '../../site/src/index.js';
import apiWorker from '../../api/src/index.js';
import viewerWorker from '../../viewer/src/index.js';

import { createMoteMcpServer } from '../src/server.js';
import { realDeps, type McpDeps } from '../src/tools.js';

const TOKEN = 'mcp-e2e-token';
const VIEWER_BASE = 'http://viewer.local';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

let mf: Miniflare;
let bucket: R2Bucket;
let db: NonNullable<SiteBindings['CATALOG']>;
let siteRequests = 0;
let server: Server;
let apiUrl: string;
let workDir: string;
let client: Client;
let mcpServer: ReturnType<typeof createMoteMcpServer>;

function nodeHeadersToInit(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const init: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    init[key] = Array.isArray(value) ? value.join(', ') : value;
  }
  return init;
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'mote-mcp-e2e-'));

  // Real R2 implementation shared by both workers.
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {}',
      r2Buckets: ['DOCUMENTS'],
      d1Databases: ['CATALOG'],
    }),
  );
  bucket = (await mf.getR2Bucket('DOCUMENTS')) as unknown as R2Bucket;

  db = (await mf.getD1Database('CATALOG')) as unknown as typeof db;
  await db.batch(
    testSchema
      .split(';')
      .filter((s) => s.trim())
      .map((s) => db.prepare(s)),
  );
  // Serve the API worker over real HTTP so the MCP tools exercise the CLI's
  // actual network path (multipart encoding included).
  const apiEnv = { DOCUMENTS: bucket, MOTE_TOKEN: TOKEN, VIEWER_BASE_URL: VIEWER_BASE };
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks);
        const request = new Request(`http://api.local${req.url ?? '/'}`, {
          method: req.method,
          headers: nodeHeadersToInit(req.headers),
          body: body.length > 0 ? body : undefined,
        });
        const managed = req.url?.startsWith('/api/v1/sites') || req.url === '/api/mcp';
        const cli = req.headers.authorization === 'Bearer cli-test-token';
        if (managed) siteRequests++;
        const response = await apiWorker.fetch(
          request,
          managed || req.url === '/api/v1/operations'
            ? {
                ...apiEnv,
                MOTE_TOKEN: cli ? 'cli-test-token' : TOKEN,
                VIEWER_BASE_URL: 'https://mote.pub',
                CATALOG: db,
                MOTE_SITE_DOMAIN: 'mote.pub',
                MOTE_SITE_ALIASES: 'write',
                MOTE_ACCESS_WRITES: 'enabled',
                MOTE_STORAGE_MODE: 'managed',
                MOTE_PUBLISHERS: JSON.stringify({
                  spaceId: 'personal',
                  actors: { token: cli ? 'cli' : 'agent' },
                }),
              }
            : apiEnv,
        );
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      })().catch((error: unknown) => {
        res.writeHead(500);
        res.end(String(error));
      });
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // MCP server wired to the local API through the real build/publish chain.
  const deps: McpDeps = {
    ...realDeps,
    projectConfigPath: join(workDir, 'empty.json'),
    resolveConfig: async () => ({ apiUrl, token: TOKEN, authMode: 'token' }),
  };
  mcpServer = createMoteMcpServer(deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'integration-client', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), mcpServer.connect(serverTransport)]);
});

afterAll(async () => {
  await client.close();
  await mcpServer.close();
  await new Promise((resolveClose) => server.close(resolveClose));
  await mf.dispose();
  await rm(workDir, { recursive: true, force: true });
});

describe('MCP integration (publish -> view)', () => {
  it('publish_markdown_file publishes a Markdown file with a local PNG end to end', async () => {
    const dir = await mkdtemp(join(workDir, 'doc-'));
    await writeFile(join(dir, 'demo.png'), PNG);
    const markdownPath = join(dir, 'README.md');
    await writeFile(markdownPath, '# MCP E2E\n\n![demo](./demo.png)\n');

    const result = await client.callTool({
      name: 'publish_markdown_file',
      arguments: { path: markdownPath },
    });

    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as {
      id: string;
      url: string;
      markdownBytes: number;
      assetCount: number;
      totalBytes: number;
    };
    expect(structured.url).toBe(`${VIEWER_BASE}/${structured.id}`);
    expect(structured.assetCount).toBe(1);

    const page = await viewerWorker.fetch(new Request(structured.url), { DOCUMENTS: bucket });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<h1 id="mcp-e2e">MCP E2E<a class="heading-anchor"');
    expect(html).not.toContain('demo.png'); // original file name never leaks
    const assetPath = /src="(\/[^"]+\/a\/[^"]+)"/.exec(html)?.[1];
    expect(assetPath).toBeDefined();

    const asset = await viewerWorker.fetch(new Request(`${VIEWER_BASE}${assetPath}`), {
      DOCUMENTS: bucket,
    });
    expect(asset.status).toBe(200);
    expect(asset.headers.get('Content-Type')).toBe('image/png');
    expect(new Uint8Array(await asset.arrayBuffer())).toEqual(PNG);
  });
});

async function cli(path: string, siteId?: string, subdomain?: string) {
  let out = '',
    err = '';
  const result = await run(
    [
      path,
      '--api',
      apiUrl,
      '--token',
      'cli-test-token',
      '--json',
      ...(siteId ? ['--site', siteId] : []),
      ...(subdomain ? ['--subdomain', subdomain] : []),
    ],
    {
      stdout: (t) => {
        out += t;
      },
      stderr: (t) => {
        err += t;
      },
    },
    { env: {}, configPath: join(workDir, 'empty.json') },
  );
  expect(result, err).toBe(0);
  return JSON.parse(out) as SitePublishResult;
}
const readSite = (url: string) =>
  siteWorker.fetch(new Request(url), {
    DOCUMENTS: bucket,
    CATALOG: db,
    MOTE_STORAGE_MODE: 'managed',
    MOTE_SITE_DOMAIN: 'mote.pub',
    MOTE_SITE_ALIASES: 'write',
  });
it('updates a CLI site from local and remote MCP, then updates an MCP site from CLI', async () => {
  const dir = await mkdtemp(join(workDir, 'site-'));
  const file = join(dir, 'index.html');
  await writeFile(file, '<h1>first</h1>');
  await writeFile(join(dir, 'app.js'), 'window.answer=42;');
  await writeFile(join(dir, '.env'), 'excluded-fixture');
  const { siteId, url } = await cli(file);
  const progress: string[] = [];
  const local = await client.callTool(
    { name: 'publish_site', arguments: { path: dir, siteId } },
    undefined,
    {
      onprogress: (event) => {
        progress.push(event.message ?? '');
      },
    },
  );
  expect(progress).toEqual(['2 files, 31 bytes. Excluded paths: [".env"]']);
  expect(local.structuredContent).toMatchObject({ siteId, url, version: 2 });
  expect(local.content).toEqual([
    { type: 'text', text: url },
    { type: 'text', text: 'Excluded paths: [".env"]' },
  ]);
  expect((await readSite(url + '/.env')).status).toBe(404);
  expect(await (await readSite(url + '/app.js')).text()).toBe('window.answer=42;');
  const remote = await fetch(apiUrl + '/api/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'publish_html', arguments: { html: '<script>42</script>', siteId } },
    }),
  });
  expect(await remote.json()).toMatchObject({
    result: { structuredContent: { siteId, url, version: 3 } },
  });
  expect((await readSite(url + '/app.js')).status).toBe(404);
  expect(await (await readSite(url)).text()).toBe('<script>42</script>');
  const created = (await client.callTool({ name: 'publish_html_file', arguments: { path: file } }))
    .structuredContent as unknown as SitePublishResult;
  expect(created.version).toBe(1);
  expect(created.siteId).not.toBe(siteId);
  expect(await cli(dir, created.siteId)).toMatchObject({
    siteId: created.siteId,
    url: created.url,
    version: 2,
  });
  expect(await (await readSite(created.url + '/app.js')).text()).toBe('window.answer=42;');
  const actors = await db
    .prepare('SELECT actor_id id FROM deployments WHERE site_id=? ORDER BY version')
    .bind(siteId)
    .all();
  expect(actors.results).toEqual([{ id: 'cli' }, { id: 'agent' }, { id: 'agent' }]);
});

it('reuses the verified CLI receipt across clients and keeps one-off copies separate', async () => {
  const projectRoot = await mkdtemp(join(workDir, 'project-'));
  const path = join(projectRoot, 'dist');
  await mkdir(path);
  const file = join(path, 'index.html');
  await writeFile(file, 'original');
  const start = siteRequests;
  const { siteId, url } = await cli(path);
  const saved = await client.callTool({
    name: 'link_site',
    arguments: { projectRoot, siteId, directory: 'dist' },
  });
  expect(saved.structuredContent).toMatchObject({ status: 'linked', changed: true });
  let status = '';
  expect(
    await run(
      ['site', 'status', '--project', projectRoot, '--api', apiUrl, '--json'],
      {
        stdout: (text) => {
          status = text;
        },
        stderr: (text) => {
          throw new Error(text);
        },
      },
      { env: {}, configPath: join(workDir, 'empty.json') },
    ),
  ).toBe(0);
  const project = JSON.parse(status);
  expect(project).toEqual({
    status: 'linked',
    directoryExists: true,
    link: { schemaVersion: 1, api: apiUrl, siteId, directory: 'dist' },
  });
  await writeFile(file, 'updated');
  const checked = await client.callTool({ name: 'check_site_files', arguments: { path } });
  expect(checked.structuredContent).toMatchObject({ ok: true });
  expect(siteRequests).toBe(start + 1);
  const updated = await client.callTool({
    name: 'publish_site',
    arguments: { path, siteId: project.link.siteId },
  });
  expect(updated.structuredContent).toMatchObject({ siteId, url, version: 2 });
  expect(await (await readSite(url)).text()).toBe('updated');
  await writeFile(file, 'copy');
  const copy = await client.callTool({ name: 'publish_site', arguments: { path } });
  expect(copy.structuredContent).toMatchObject({ siteId: expect.any(String), version: 1 });
  expect(copy.structuredContent).not.toMatchObject({ siteId });
  expect(await (await readSite(url)).text()).toBe('updated');
  expect(
    (await client.callTool({ name: 'get_site_link', arguments: { projectRoot } }))
      .structuredContent,
  ).toEqual(project);
  expect(siteRequests).toBe(start + 3);
});

it('keeps file and directory selection distinct and enforces all site limits before upload', async () => {
  const before = siteRequests;
  const dir = await mkdtemp(join(workDir, 'limits-')),
    file = join(dir, 'index.html');
  await writeFile(file, 'ok');
  for (const [name, path] of [
    ['publish_html_file', dir],
    ['publish_site', file],
  ] as const) {
    expect((await client.callTool({ name, arguments: { path } })).isError).toBe(true);
  }
  async function tooBig() {
    const result = await client.callTool({ name: 'publish_site', arguments: { path: dir } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('BUNDLE_TOO_LARGE');
  }
  await truncate(file, MAX_SITE_FILE_BYTES + 1);
  await tooBig();
  await writeFile(file, 'a'.repeat(MAX_SITE_FILE_BYTES));
  const other = join(dir, 'a.js');
  await writeFile(other, 'a'.repeat(MAX_SITE_BYTES - MAX_SITE_FILE_BYTES));
  await writeFile(join(dir, 'z.js'), 'a');
  await tooBig();
  await writeFile(file, 'ok');
  await writeFile(other, 'ok');
  for (let i = 3; i <= MAX_SITE_FILES; i++) await writeFile(join(dir, i + '.js'), 'a');
  await tooBig();
  expect(siteRequests).toBe(before);
}, 15000);

it('shares a CLI alias with local MCP, and creates aliases with all three Site tools', async () => {
  const dir = await mkdtemp(join(workDir, 'alias-'));
  const path = join(dir, 'index.html');
  await writeFile(path, '<h1>one</h1>');
  const first = await cli(dir, undefined, 'WeeKly');
  const customUrl = 'https://weekly.mote.pub';
  expect(first.customUrl).toBe(customUrl);
  const updated = await client.callTool({
    name: 'publish_html',
    arguments: { html: 'two', siteId: first.siteId },
  });
  expect(updated.structuredContent).toMatchObject({ customUrl, url: first.url, version: 2 });
  expect(updated.content).toEqual([{ type: 'text', text: customUrl }]);
  expect(await (await readSite(customUrl)).text()).toBe('two');
  for (const [name, subdomain, args] of [
    ['publish_html', 'inline', { html: 'ok' }],
    ['publish_html_file', 'standalone', { path }],
    ['publish_site', 'build', { path: dir }],
  ] as const) {
    const result = await client.callTool({ name, arguments: { ...args, subdomain } });
    expect(result.structuredContent).toMatchObject({
      customUrl: 'https://' + subdomain + '.mote.pub',
      version: 1,
    });
    const count = siteRequests;
    const denied = await client.callTool({
      name,
      arguments: { ...args, subdomain, siteId: first.siteId },
    });
    expect(denied.isError).toBe(true);
    expect(siteRequests).toBe(count);
  }
});

it('creates protected sites on the versioned API and preserves restrictions on ordinary updates', async () => {
  const path = join(workDir, 'protected.html');
  await writeFile(path, '<p>private</p>');
  const pending = await client.callTool({
    name: 'publish_html_file_with_access',
    arguments: { path, access: { passwordMode: 'pending' } },
  });
  expect(pending.structuredContent).toMatchObject({ access: { mode: 'pending', expiresAt: null } });
  const item = pending.structuredContent as SitePublishResult;
  expect((await readSite(item.url)).status).toBe(404);
  expect((await cli(path, item.siteId)).version).toBe(2);
  expect((await readSite(item.url)).status).toBe(404);
  const generated = await client.callTool({
    name: 'publish_html_with_access',
    arguments: {
      html: '<p>private</p>',
      subdomain: 'locked',
      access: { passwordMode: 'generate', expiresIn: '7d' },
    },
  });
  expect(generated.structuredContent).toMatchObject({
    access: { mode: 'password', expiresAt: expect.any(String) },
    generatedPassword: expect.any(String),
    customUrl: 'https://locked.mote.pub',
  });
  expect((await readSite('https://locked.mote.pub')).status).toBe(404);
  const denied = await client.callTool({
    name: 'publish_html_with_access',
    arguments: { html: 'private', siteId: item.siteId, access: { passwordMode: 'pending' } },
  });
  expect(denied.isError).toBe(true);
});
