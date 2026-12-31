import { FOOTNOTE_SCRIPT } from '../../../packages/renderer/src/footnote-script.js';
import { IMAGE_SCRIPT } from '../../../packages/renderer/src/image-script.js';
import { createHash } from 'node:crypto';
import { TOC_SCRIPT } from '../../../packages/renderer/src/toc-script.js';
import { THEME_SCRIPT } from '../../../packages/renderer/src/theme-script.js';
import { PAGE_SCRIPT } from '../../../packages/renderer/src/page-script.js';
import { COPY_SCRIPT } from '../../../packages/renderer/src/copy-script.js';
import { inspectHtml } from '../../../packages/renderer/src/test-helpers/html.js';
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';

import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { testSchema } from '../../../packages/storage/test-schema.js';
import { MAX_MARKDOWN_BYTES } from '@mote/core';

import { requestManagement, type ManagementOptions } from '@mote/protocol';
import apiWorker, { createApiWorker } from '../../api/src/index.js';
import siteWorker, { type SiteBindings } from '../../site/src/index.js';
import viewerWorker from '../../viewer/src/index.js';

import { run } from '../src/run.js';
import { ownerStore } from './owner-store.js';

type CatalogDatabase = NonNullable<SiteBindings['CATALOG']>;
const execFileAsync = promisify(execFile);

const TOKEN = 'e2e-token';
const VIEWER_BASE = 'http://viewer.local';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 9]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');

let mf: Miniflare;
let bucket: R2Bucket;
let db: CatalogDatabase;
let server: Server;
let apiUrl: string;
let workDir: string;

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
  workDir = await mkdtemp(join(tmpdir(), 'mote-e2e-'));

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

  db = (await mf.getD1Database('CATALOG')) as unknown as CatalogDatabase;
  await db.batch(
    testSchema
      .split(';')
      .filter((s) => s.trim())
      .map((s) => db.prepare(s)),
  );
  // Serve the API worker over real HTTP so the CLI exercises its actual
  // network path (multipart encoding included).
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
        const response = await apiWorker.fetch(
          request,
          req.url?.startsWith('/api/v1/sites')
            ? {
                ...apiEnv,
                CATALOG: db,
                MOTE_STORAGE_MODE: 'managed',
                MOTE_SITE_DOMAIN: 'mote.pub',
                VIEWER_BASE_URL: 'https://mote.pub',
                MOTE_PUBLISHERS: JSON.stringify({
                  spaceId: 'personal',
                  actors: { token: 'automation' },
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
});

afterAll(async () => {
  await new Promise((resolveClose) => server.close(resolveClose));
  await mf.dispose();
  await rm(workDir, { recursive: true, force: true });
});

async function makeDoc(files: Record<string, string | Uint8Array>): Promise<string> {
  const dir = await mkdtemp(join(workDir, 'doc-'));
  for (const [name, content] of Object.entries(files)) {
    if (name.includes('/')) await mkdir(join(dir, name.split('/')[0]!), { recursive: true });
    await writeFile(join(dir, name), content);
  }
  return join(dir, 'README.md');
}

async function runCli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(
    args,
    { stdout: (t) => out.push(t), stderr: (t) => err.push(t) },
    {
      env: {},
      configPath: join(workDir, 'no-config.json'),
    },
  );
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function view(path: string, init?: RequestInit): Promise<Response> {
  return viewerWorker.fetch(new Request(`${VIEWER_BASE}${path}`, init), { DOCUMENTS: bucket });
}

async function publishDoc(markdownPath: string): Promise<{ id: string; url: string }> {
  const result = await runCli([markdownPath, '--json', '--api', apiUrl, '--token', TOKEN]);
  expect(result.code).toBe(0);
  expect(result.err).toBe('');
  const parsed = JSON.parse(result.out) as { id: string; url: string };
  expect(parsed.url).toBe(`${VIEWER_BASE}/${parsed.id}`);
  return parsed;
}

function assetPaths(html: string): string[] {
  return [...html.matchAll(/src="(\/[^"]+\/a\/[^"]+)"/g)].flatMap((match) =>
    match[1] ? [match[1]] : [],
  );
}

function expectTocPolicy(
  response: Response,
  html: string,
  {
    copy = false,
    images = false,
    footnotes = false,
  }: {
    copy?: boolean;
    images?: boolean;
    footnotes?: boolean;
  } = {},
): void {
  const scripts = inspectHtml(html).scripts;
  expect(scripts).toEqual(
    [
      THEME_SCRIPT,
      TOC_SCRIPT,
      ...(copy ? [COPY_SCRIPT] : []),
      ...(images ? [IMAGE_SCRIPT] : []),
      ...(footnotes ? [FOOTNOTE_SCRIPT] : []),
      PAGE_SCRIPT,
    ].map((text) => ({ attributes: {}, text })),
  );
  const hashes = [
    TOC_SCRIPT,
    COPY_SCRIPT,
    IMAGE_SCRIPT,
    FOOTNOTE_SCRIPT,
    THEME_SCRIPT,
    PAGE_SCRIPT,
  ].map((script) => `'sha256-${createHash('sha256').update(script).digest('base64')}'`);
  const policy = response.headers.get('Content-Security-Policy')!;
  expect(policy.split('; ').find((directive) => directive.startsWith('script-src '))).toBe(
    `script-src ${hashes.join(' ')}`,
  );
  expect(policy).toContain("connect-src 'none'");
}

describe('E2E (§59)', () => {
  it('rejects script output not requested by the E2E input', async () => {
    const file = await makeDoc({ 'README.md': '# Script contract\n\nPlain text.\n' });
    const { id } = await publishDoc(file);
    const response = await view(`/${id}`);
    const html = await response.text();
    expectTocPolicy(response, html);
    for (const unsafe of [
      html + '<SCRIPT>unexpected()</SCRIPT>',
      html + '<script></script>',
      html + '<script src="https://example.invalid/a.js"></script>',
      html.replace(
        `<script>${THEME_SCRIPT}</script>`,
        `<script type="module">${THEME_SCRIPT}</script>`,
      ),
      // Even matching output markup must not opt the fixture into an extra script.
      html.replace(
        `<script>${PAGE_SCRIPT}</script>`,
        `<img src="https://example.invalid/x.png"><script>${IMAGE_SCRIPT}</script><script>${PAGE_SCRIPT}</script>`,
      ),
    ]) {
      inspectHtml(unsafe); // Parser errors must fail this test, not count as successful detection.
      expect(() => expectTocPolicy(response, unsafe)).toThrow(/^expected /);
    }
  });

  it('publishes abbreviation and footnote content with fixed preview CSP and unchanged source', async () => {
    const file = fileURLToPath(
      new URL('../../../docs/examples/markdown-reading.md', import.meta.url),
    );
    const source = await readFile(file, 'utf8');
    const { id } = await publishDoc(file);
    expect(await (await bucket.get(`documents/${id}/document.md`))?.text()).toBe(source);
    const response = await view(`/${id}`);
    const html = await response.text();
    expectTocPolicy(response, html, { copy: true, images: true, footnotes: true });
    expect(html).toContain('<abbr title="Application Programming Interface">API</abbr>');
    expect(html).toContain('href="#fnref1:1"');
    expect(new Set(assetPaths(html)).size).toBe(1);
    expect(html).not.toContain('src="not-an-asset.png"');
    const head = await view(`/${id}`, { method: 'HEAD' });
    expect(head.headers.get('Content-Security-Policy')).toBe(
      response.headers.get('Content-Security-Policy'),
    );
    expect(await head.text()).toBe('');
  });
  it('publishes images in multi-paragraph footnotes without uploading code examples (DEF-01)', async () => {
    const source = [
      '# Footnote assets',
      '',
      'Read[^note] and read again[^note].',
      '',
      '[^note]: ![first][asset]',
      '',
      '    ![alias](alias.png)',
      '',
      '    <picture><source srcset="dark.webp 2x"><img src="foot.png"></picture>',
      '',
      '    ```md',
      '    ![literal](missing-fence.png)',
      '    <img src="missing-html.png">',
      '    ```',
      '',
      '        ![literal](missing-indent.png)',
      '',
      '    $\\text{![literal](missing-math.png)}$',
      '',
      '[asset]: foot.png',
      '',
      '[^unused]: ![not rendered](missing-unused.png)',
      '',
    ].join('\r\n');
    const file = await makeDoc({
      'README.md': source,
      'foot.png': PNG,
      'alias.png': PNG,
      'dark.webp': WEBP,
    });
    const { id } = await publishDoc(file);
    expect(await (await bucket.get(`documents/${id}/document.md`))?.text()).toBe(source);
    const html = await (await view(`/${id}`)).text();
    expect(html).toContain('footnote-ref');
    expect(html).toContain('footnote-item');
    const images = assetPaths(html);
    expect(images).toHaveLength(3);
    expect(new Set(images).size).toBe(1);
    const png = await view(images[0]!);
    expect(new Uint8Array(await png.arrayBuffer())).toEqual(PNG);
    const webp = html.match(/srcset="(\/[^" ]+\/a\/[^" ]+) 2x"/)?.[1];
    expect(webp).toBeDefined();
    expect(new Uint8Array(await (await view(webp!)).arrayBuffer())).toEqual(WEBP);
    const manifest = JSON.parse(
      (await (await bucket.get(`documents/${id}/manifest.json`))?.text()) ?? '{}',
    ) as { assets: { references: string[] }[] };
    expect(manifest.assets).toHaveLength(2);
    expect(manifest.assets.map((asset) => asset.references)).toEqual([
      ['foot.png', 'alias.png'],
      ['dark.webp'],
    ]);
  });

  it('publishes code metadata without reading literal image examples and keeps GET/HEAD policy identical', async () => {
    const file = fileURLToPath(
      new URL('../../../docs/examples/markdown-code-blocks.md', import.meta.url),
    );
    const source = await readFile(file, 'utf8');
    const { id } = await publishDoc(file);
    expect(await (await bucket.get(`documents/${id}/document.md`))?.text()).toBe(source);
    const manifest = JSON.parse(
      (await (await bucket.get(`documents/${id}/manifest.json`))?.text()) ?? '{}',
    ) as { assets: unknown[] };
    expect(manifest.assets).toEqual([]);
    const page = await view(`/${id}`);
    const html = await page.text();
    expectTocPolicy(page, html, { copy: true });
    expect(html).toContain('class="code-title">config.ts</span>');
    expect(html).toContain('data-line="10"');
    expect(html.match(/code-line is-highlighted/g)).toHaveLength(3);
    expect(assetPaths(html)).toEqual([]);
    const head = await viewerWorker.fetch(new Request(`${VIEWER_BASE}/${id}`, { method: 'HEAD' }), {
      DOCUMENTS: bucket,
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('Content-Security-Policy')).toBe(
      page.headers.get('Content-Security-Policy'),
    );
  });
  it('publishes nested admonition images with unchanged source and matching GET/HEAD policy', async () => {
    const file = fileURLToPath(
      new URL('../../../docs/examples/markdown-admonitions.md', import.meta.url),
    );
    const source = await readFile(file, 'utf8');
    // The specimen includes nonexistent images in code and an unsupported container.
    const { id } = await publishDoc(file);
    expect(await (await bucket.get(`documents/${id}/document.md`))?.text()).toBe(source);
    const manifest = JSON.parse(
      (await (await bucket.get(`documents/${id}/manifest.json`))?.text()) ?? '{}',
    ) as { assets: unknown[] };
    expect(manifest.assets).toHaveLength(1);
    const response = await view(`/${id}`);
    const html = await response.text();
    expect(response.status).toBe(200);
    expectTocPolicy(response, html, { copy: true, images: true });
    expect(html.match(/<details id="mote-admonition-/g)).toHaveLength(4);
    expect(html.match(/class="markdown-alert markdown-alert-success" open=""/g)).toHaveLength(1);
    expect(html).toContain('<h3 id="nested-details">Nested details<a class="heading-anchor"');
    expect(html).toContain('<summary>Show the command (HTML)</summary>');
    expect(html).toContain('<details open><summary>Checks completed (HTML)</summary>');
    const paths = assetPaths(html);
    expect(paths).toHaveLength(3);
    expect(new Set(paths).size).toBe(1);
    expect(html).toContain(`srcset="${paths[0]} 2x"`);
    const image = await view(paths[0]!);
    expect(image.status).toBe(200);
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(
      new Uint8Array(
        await readFile(new URL('../../../docs/assets/favicon-32.png', import.meta.url)),
      ),
    );
    const head = await viewerWorker.fetch(new Request(`${VIEWER_BASE}/${id}`, { method: 'HEAD' }), {
      DOCUMENTS: bucket,
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('Content-Security-Policy')).toBe(
      response.headers.get('Content-Security-Policy'),
    );
  });

  it('publishes highlighted definitions with real assets and unchanged source', async () => {
    const file = fileURLToPath(
      new URL('../../../docs/examples/markdown-typography.md', import.meta.url),
    );
    const source = await readFile(file, 'utf8');
    const { id } = await publishDoc(file);
    expect(await (await bucket.get(`documents/${id}/document.md`))?.text()).toBe(source);
    const manifest = JSON.parse(
      (await (await bucket.get(`documents/${id}/manifest.json`))?.text()) ?? '{}',
    ) as { assets: unknown[] };
    expect(manifest.assets).toHaveLength(1);
    const response = await view(`/${id}`);
    const html = await response.text();
    expectTocPolicy(response, html, { copy: true, images: true, footnotes: true });
    expect(html).toContain('<mark>important conclusion</mark>');
    expect(html).toContain('<dt>Capability URL</dt>');
    expect(html).toContain('<figcaption>A visible caption inside a definition.</figcaption>');
    expect(new Set(assetPaths(html)).size).toBe(1);
    expect(html).not.toContain('src="code-example.png"');
  });

  it('publishes image widths and captions without changing source or duplicating assets', async () => {
    const file = fileURLToPath(
      new URL('../../../docs/examples/markdown-images.md', import.meta.url),
    );
    const source = await readFile(file, 'utf8');
    const { id } = await publishDoc(file);
    expect(await (await bucket.get(`documents/${id}/document.md`))?.text()).toBe(source);
    const manifest = JSON.parse(
      (await (await bucket.get(`documents/${id}/manifest.json`))?.text()) ?? '{}',
    ) as { assets: unknown[] };
    expect(manifest.assets).toHaveLength(3);
    const response = await view(`/${id}`);
    const html = await response.text();
    expectTocPolicy(response, html, { copy: true, images: true });
    expect(html.match(/<figure class="mote-figure">/g)).toHaveLength(4);
    expect(html).toContain('width="50%"');
    expect(html).toContain('<figcaption><strong>Content tabs</strong>');
    expect(new Set(assetPaths(html)).size).toBe(3);
    const head = await viewerWorker.fetch(new Request(`${VIEWER_BASE}/${id}`, { method: 'HEAD' }), {
      DOCUMENTS: bucket,
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('Content-Security-Policy')).toBe(
      response.headers.get('Content-Security-Policy'),
    );
  });

  it('publishes every tab panel with one deduplicated image and unchanged source', async () => {
    const file = fileURLToPath(new URL('../../../docs/examples/markdown-tabs.md', import.meta.url));
    const source = await readFile(file, 'utf8');
    const { id } = await publishDoc(file);
    expect(await (await bucket.get(`documents/${id}/document.md`))?.text()).toBe(source);
    const manifest = JSON.parse(
      (await (await bucket.get(`documents/${id}/manifest.json`))?.text()) ?? '{}',
    ) as { assets: unknown[] };
    expect(manifest.assets).toHaveLength(1);
    const response = await view(`/${id}`);
    const html = await response.text();
    expect(response.status).toBe(200);
    expectTocPolicy(response, html, { copy: true, images: true, footnotes: true });
    expect(html.match(/<div class="content-tabs">/g)).toHaveLength(7);
    expect(html.match(/<section class="content-panel"/g)).toHaveLength(12);
    expect(html).toContain('<h3 id="verify-the-installation">');
    const shellBlocks = Array.from(
      html.matchAll(/<code class="language-sh">[\s\S]*?<\/code>/g),
      ([block]) => inspectHtml(block).text,
    );
    expect(shellBlocks).toContain('pnpm add -g mote-cli\n');
    expect(html).toContain('aria-label="Mermaid diagram"');
    const paths = assetPaths(html);
    expect(paths).toHaveLength(2);
    expect(new Set(paths).size).toBe(1);
    expect((await view(paths[0]!)).status).toBe(200);
    const head = await viewerWorker.fetch(new Request(`${VIEWER_BASE}/${id}`, { method: 'HEAD' }), {
      DOCUMENTS: bucket,
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('Content-Security-Policy')).toBe(
      response.headers.get('Content-Security-Policy'),
    );
  });

  it('publishes the committed mixed specimen with one deduplicated image and unchanged source', async () => {
    const file = fileURLToPath(
      new URL('../../../docs/examples/markdown-compatibility.md', import.meta.url),
    );
    const source = await readFile(file, 'utf8');
    const { id } = await publishDoc(file);
    expect(await (await bucket.get(`documents/${id}/document.md`))?.text()).toBe(source);
    const page = await view(`/${id}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expectTocPolicy(page, html, { copy: true, images: true, footnotes: true });
    expect(html.match(/aria-label="Mermaid diagram"/g)).toHaveLength(4);
    expect(html.match(/<math\b/g)).toHaveLength(6);
    const paths = assetPaths(html);
    expect(paths).toHaveLength(2);
    expect(new Set(paths).size).toBe(1);
    const image = await view(paths[0]!);
    expect(image.status).toBe(200);
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(
      new Uint8Array(await readFile(new URL('../../../docs/assets/logo.png', import.meta.url))),
    );
  });
  it('keeps stored front matter intact while rendering only the body with highlighted code', async () => {
    const source =
      '---\ntitle: Hidden metadata\ndescription: "![hidden](missing.png)"\n---\n# Body title\n\n![image](body.png)\n\n~~~js\nconst message = "<hello>";\n~~~';
    const doc = await makeDoc({ 'README.md': source, 'body.png': PNG });
    const { id } = await publishDoc(doc);
    expect(await (await bucket.get(`documents/${id}/document.md`))?.text()).toBe(source);
    const response = await view(`/${id}`);
    const html = await response.text();
    expectTocPolicy(response, html, { copy: true, images: true });
    expect(html).toContain('<title>Body title</title>');
    expect(html).not.toContain('Hidden metadata');
    expect(html).not.toContain('missing.png');
    expect(html).toContain('<span class="hljs-keyword">const</span>');
    expect(html).toContain('&lt;hello&gt;');
    const paths = assetPaths(html);
    expect(paths).toHaveLength(1);
    expect((await view(paths[0]!)).status).toBe(200);
  });

  it('publishes alert and details images with Unicode/space paths through CLI, API and Viewer', async () => {
    const doc = await makeDoc({
      'README.md':
        '# Compatibility\n\n> [!NOTE]\n> **说明：**[![图][image]](https://example.com)\n\n[image]: <图片/a (1).png>\n\n<details><summary>More</summary>\n\n<p align="center"><picture><source srcset="%E5%9B%BE%E7%89%87/a%20(1).png 1x"><img src="图片/a (1).png" alt="raw"></picture></p>\n\n</details>',
      '图片/a (1).png': PNG,
    });
    const { id } = await publishDoc(doc);
    const page = await view(`/${id}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expectTocPolicy(page, html, { images: true });
    expect(html).toContain('class="markdown-alert markdown-alert-note"');
    expect(html).toContain('<strong>说明：</strong>');
    const paths = assetPaths(html);
    expect(paths).toHaveLength(2);
    expect(new Set(paths).size).toBe(1);
    expect(html).toContain(`srcset="${paths[0]} 1x"`);
    expect(html).not.toContain('a%20(1).png');
    expect(html).not.toContain('a (1).png');
    const asset = await view(paths[0]!);
    expect(asset.status).toBe(200);
    expect(new Uint8Array(await asset.arrayBuffer())).toEqual(PNG);
  });

  it('case 1: plain Markdown publishes and renders', async () => {
    const doc = await makeDoc({ 'README.md': '# Pure Markdown\n\nHello **world**.\n' });
    const { id } = await publishDoc(doc);

    const page = await view(`/${id}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(
      '<h1 id="pure-markdown">Pure Markdown<a class="heading-anchor" href="#pure-markdown"',
    );
    expect(html).toContain('<strong>world</strong>');
  });

  it('case 2: Markdown + PNG renders and serves the asset', async () => {
    const doc = await makeDoc({
      'README.md': '# With PNG\n\n![demo](./images/demo.png)\n',
      'images/demo.png': PNG,
    });
    const { id } = await publishDoc(doc);

    const html = await (await view(`/${id}`)).text();
    expect(html).not.toContain('demo.png'); // original file name never leaks
    const [assetPath] = assetPaths(html);
    expect(assetPath).toBeDefined();

    const asset = await view(assetPath!);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('Content-Type')).toBe('image/png');
    expect(new Uint8Array(await asset.arrayBuffer())).toEqual(PNG);
  });

  it('case 3: Markdown with multiple images serves them all', async () => {
    const doc = await makeDoc({
      'README.md': '# Multi\n\n![a](./a.png)\n\n![b](./b.webp)\n',
      'a.png': PNG,
      'b.webp': WEBP,
    });
    const { id } = await publishDoc(doc);

    const html = await (await view(`/${id}`)).text();
    const paths = assetPaths(html);
    expect(paths).toHaveLength(2);

    const types = await Promise.all(
      paths.map(async (path) => (await view(path)).headers.get('Content-Type')),
    );
    expect(types.sort()).toEqual(['image/png', 'image/webp']);
  });

  it('case 4: remote images stay untouched', async () => {
    const doc = await makeDoc({
      'README.md': '# Remote\n\n![ext](https://example.com/x.png)\n',
    });
    const { id } = await publishDoc(doc);

    const html = await (await view(`/${id}`)).text();
    expect(html).toContain('src="https://example.com/x.png"');
    expect(html).toContain('no-referrer');
  });

  it('case 5: a nonexistent document returns 404', async () => {
    const page = await view('/P8wQr4TmK2aX9NsV');
    expect(page.status).toBe(404);
  });

  it('case 6: an invalid token is rejected', async () => {
    const doc = await makeDoc({ 'README.md': '# Secret\n' });
    const result = await runCli([doc, '--json', '--api', apiUrl, '--token', 'wrong-token']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('UNAUTHORIZED');
    expect(result.err).not.toContain(TOKEN);
  });

  it('case 7: an unsupported SVG is rejected', async () => {
    const doc = await makeDoc({
      'README.md': '# SVG\n\n![icon](./icon.svg)\n',
      'icon.svg': SVG,
    });
    const result = await runCli([doc, '--json', '--api', apiUrl, '--token', TOKEN]);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/unsupported image type/);
  });

  it('case 8: an oversized bundle is rejected', async () => {
    const doc = await makeDoc({ 'README.md': 'x'.repeat(MAX_MARKDOWN_BYTES + 1) });
    const result = await runCli([doc, '--json', '--api', apiUrl, '--token', TOKEN]);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/limit is/);
  });
});

describe('M4 gate: built binary publishes end to end', () => {
  it('node dist/cli.js <file> --json completes publish -> view', async () => {
    // Exercise the shipped build configuration, including dependency interop.
    await execFileAsync(process.execPath, ['scripts/build.mjs']);

    const doc = await makeDoc({
      'README.md': '# Binary E2E\n\n![demo](./demo.png)\n',
      'demo.png': PNG,
    });

    const { stdout } = await execFileAsync(
      process.execPath,
      ['dist/cli.js', doc, '--json', '--api', apiUrl, '--token', TOKEN],
      { env: { PATH: process.env.PATH, XDG_CONFIG_HOME: workDir } },
    );
    const { id } = JSON.parse(stdout) as { id: string; url: string };

    const page = await view(`/${id}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(
      '<h1 id="binary-e2e">Binary E2E<a class="heading-anchor" href="#binary-e2e"',
    );
    expect(assetPaths(html)).toHaveLength(1);
  }, 60_000);
});

describe('static site publication', () => {
  const publish = async (path: string) => {
    const result = await runCli([path, '--json', '--api', apiUrl, '--token', TOKEN]);
    expect(result.code, result.err).toBe(0);
    expect(result.err).toBe('');
    const data = JSON.parse(result.out);
    expect(data).toEqual({
      siteId: expect.stringMatching(/^[a-z2-7]{20}$/),
      deploymentId: expect.any(String),
      version: 1,
      url: 'https://' + data.siteId + '.mote.pub',
    });
    return data.url;
  };
  const read = (url: string) =>
    siteWorker.fetch(new Request(url), {
      DOCUMENTS: bucket,
      CATALOG: db,
      MOTE_STORAGE_MODE: 'managed',
      MOTE_SITE_DOMAIN: 'mote.pub',
    });
  function ownerClient() {
    const ownerApi = createApiWorker(async () => ({ kind: 'user', subject: 'owner-fixture' }));
    const bindings = {
      DOCUMENTS: bucket,
      CATALOG: db,
      MOTE_STORAGE_MODE: 'managed',
      MOTE_SITE_DOMAIN: 'mote.pub',
      MOTE_SITE_ALIASES: 'write',
      MOTE_ACCESS_WRITES: 'enabled',
      VIEWER_BASE_URL: 'https://mote.pub',
      MOTE_AUTH_MODE: 'cloudflare-access',
      MOTE_MANAGEMENT_MODE: 'write',
      MOTE_SITE_DRAFTS: 'write',
      MOTE_MANAGEMENT_SUBJECT: 'owner-fixture',
      MOTE_PUBLISHERS: JSON.stringify({
        spaceId: 'personal',
        actors: { 'user:owner-fixture': 'owner' },
      }),
    };
    const client: ManagementOptions = {
      apiUrl: bindings.VIEWER_BASE_URL,
      authMode: 'oauth',
      headers: { Authorization: 'Bearer test-only' },
      fetchImpl: async (input, init) => ownerApi.fetch(new Request(input, init), bindings),
    };
    const get = (address: string) => siteWorker.fetch(new Request(address), bindings);
    return { client, get };
  }

  it('saves two private snapshots, promotes only the selected upload and discards the stale draft', async () => {
    const folder = dirname(await makeDoc({ 'index.html': 'original', 'old.js': 'one' }));
    const url = await publish(folder);
    const id = new URL(url).hostname.split('.')[0]!;
    const { client, get } = ownerClient();
    const store = ownerStore(workDir, client.apiUrl);
    const uploads: string[] = [];
    const owner = async (...args: string[]) => {
      const out: string[] = [],
        err: string[] = [];
      const code = await run(
        [...args, '--json'],
        {
          stdout: (s) => out.push(s),
          stderr: (s) => err.push(s),
        },
        {
          store,
          interactive: false,
          configPath: join(workDir, 'empty.json'),
          env: { MOTE_API_URL: client.apiUrl, MOTE_AUTH_MODE: 'oauth' },
          fetchImpl: async (url, init) => {
            if (init?.body instanceof FormData) uploads.push(String(url));
            return client.fetchImpl!(url, init);
          },
        },
      );
      expect(code, err.join()).toBe(0);
      return JSON.parse(out[0]!);
    };
    const file = join(folder, 'index.html');
    await writeFile(file, 'reviewed');
    const first = await owner(file, '--site', id, '--draft');
    await writeFile(file, 'newest');
    const second = await owner(folder, '--site', id, '--draft');
    await writeFile(file, 'local change');
    expect(first).toMatchObject({ status: 'draft', version: 2, liveVersion: 1 });
    expect(second).toMatchObject({ status: 'draft', version: 3, liveVersion: 1 });
    expect(await (await get(url)).text()).toBe('original');
    expect(await (await get(url + '/old.js')).text()).toBe('one');
    const result = await owner(
      'site',
      'promote',
      id,
      '--version',
      '2',
      '--if-revision',
      String(second.revision),
      '--yes',
    );
    expect(result).toMatchObject({
      status: 'live',
      version: 2,
      deploymentId: first.deploymentId,
      url,
    });
    expect(await (await get(url)).text()).toBe('reviewed');
    expect((await get(url + '/old.js')).status).toBe(404);
    const page = await owner('site', 'drafts', id);
    expect(page.items).toMatchObject([
      { deploymentId: second.deploymentId, stale: true, actions: ['discard'] },
    ]);
    const discard = await owner(
      'site',
      'discard',
      id,
      '--version',
      '3',
      '--if-revision',
      String(page.revision),
      '--yes',
    );
    expect(discard).toMatchObject({
      status: 'discarded',
      version: 3,
      deploymentId: second.deploymentId,
    });
    expect((await owner('site', 'drafts', id)).items).toEqual([]);
    expect(await (await get(url)).text()).toBe('reviewed');
    expect(uploads).toEqual(Array(2).fill(client.apiUrl + '/api/v1/sites/' + id + '/drafts'));
  });
  it('applies owner changes across aliases, previews and assets without changing a Site deployment', async () => {
    const folder = dirname(await makeDoc({ 'index.html': 'original', 'docs/app.js': 'one' }));
    const url = await publish(folder);
    const id = new URL(url).hostname.split('.')[0]!;
    const target = { kind: 'site' as const, id };
    const { client, get } = ownerClient();
    const initial = await requestManagement(client, { ...target, action: 'settings' });
    const bind = await requestManagement(client, {
      ...target,
      revision: initial.revision,
      action: 'set-subdomain',
      subdomain: 'weekly',
    });
    const old = 'https://weekly.mote.pub';
    const next = 'https://next-week.mote.pub';
    expect(await (await get(old + '/docs/app.js')).text()).toBe('one');
    const rename = await requestManagement(client, {
      ...target,
      revision: bind.revision,
      action: 'set-subdomain',
      subdomain: 'next-week',
    });
    expect(rename).toMatchObject({ version: 1, url, customUrl: next });
    expect((await get(old + '/docs/app.js')).status).toBe(404);
    const row = await db
      .prepare('SELECT preview_id FROM deployments WHERE site_id=? AND version=1')
      .bind(id)
      .first<{ preview_id: string }>();
    const preview = 'https://v-' + row!.preview_id + '.mote.pub';
    const addresses = [url, next, preview].flatMap((host) => [host, host + '/docs/app.js']);
    for (const address of addresses) expect((await get(address)).status).toBe(200);
    const locked = await requestManagement(client, {
      ...target,
      revision: rename.revision,
      action: 'lock',
    });
    for (const address of addresses) expect((await get(address)).status).toBe(404);
    const timed = await requestManagement(client, {
      ...target,
      revision: locked.revision,
      action: 'expiry',
      expiresIn: '7d',
    });
    expect(timed).toMatchObject({ version: 1, access: { mode: 'pending' } });
    const update = await runCli([
      folder,
      '--site',
      id,
      '--api',
      apiUrl,
      '--token',
      TOKEN,
      '--json',
    ]);
    expect(update.code, update.err).toBe(0);
    const updated = await requestManagement(client, { ...target, action: 'settings' });
    expect(updated).toMatchObject({
      version: 2,
      customUrl: next,
      access: expect.objectContaining({ mode: 'pending', expiresAt: expect.any(String) }),
    });
    for (const address of addresses) expect((await get(address)).status).toBe(404);
    await requestManagement(client, {
      ...target,
      revision: updated.revision,
      action: 'remove-password',
    });
    for (const address of addresses) expect((await get(address)).status).toBe(200);
  });
  it('replaces a directory with a single HTML and back on the same host', async () => {
    const folder = dirname(await makeDoc({ 'index.html': 'v1', 'old.js': 'one' }));
    const url = await publish(folder);
    const id = new URL(url).hostname.split('.')[0]!;
    const single = dirname(await makeDoc({ 'next.html': 'v2' }));
    for (const [input, version] of [
      [join(single, 'next.html'), 2],
      [folder, 3],
    ] as const) {
      const response = await runCli([
        'publish',
        input,
        '--site',
        id,
        '--api',
        apiUrl,
        '--token',
        TOKEN,
        '--json',
      ]);
      expect(response.code, response.err).toBe(0);
      expect(JSON.parse(response.out)).toMatchObject({ url, siteId: id, version });
      expect(await (await read(url)).text()).toBe(version === 2 ? 'v2' : 'v1');
      expect((await read(url + '/old.js')).status).toBe(version === 2 ? 404 : 200);
    }
  });
  it('keeps a standalone HTML byte-for-byte and never infers sibling assets', async () => {
    const html = '<h1>你好</h1><script>window.active=1</script>';
    const dir = dirname(await makeDoc({ 'report.html': html, 'app.js': 'alert(1)' }));
    const url = await publish(join(dir, 'report.html'));
    expect(await (await read(url)).text()).toBe(html);
    expect((await read(url + '/app.js')).status).toBe(404);
  });
  it('publishes a directory with modules and a nested page, showing exclusions before upload', async () => {
    const dir = dirname(
      await makeDoc({
        'index.html': '<script type="module" src="/app.mjs"></script>',
        'docs/index.html': 'docs',
        'app.mjs': 'export default 1',
        '.env': 'DO_NOT_UPLOAD',
        'private.key': 'DO_NOT_UPLOAD',
      }),
    );
    const result = await runCli(['publish', dir, '--api', apiUrl, '--token', TOKEN, '--verbose']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).toMatch(/Files.*3/);
    expect(result.err).toMatch(/Total.*B/);
    expect(result.err).toContain('.env');
    expect(result.err).toContain('private.key');
    expect(result.err).not.toContain('DO_NOT_UPLOAD');
    expect(result.err.indexOf('private.key')).toBeLessThan(result.err.indexOf('Publishing'));
    const url = result.out.match(/https:\/\/[a-z2-7]+\.mote\.pub/)?.[0];
    expect(url).toBeTruthy();
    expect(await (await read(url + '/docs/')).text()).toBe('docs');
    expect(await (await read(url + '/app.mjs')).text()).toBe('export default 1');
    expect((await read(url + '/missing')).status).toBe(404);
    expect(await publish(dir)).not.toBe(url);
  });
});
