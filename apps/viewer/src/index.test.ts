import {
  manageShareLink,
  setPublicationAccess,
  changeAccess,
  editDocument,
  resumeCleanup,
} from '@mote/storage';
import { aliasPolicy } from '@mote/core';
import { env, exports } from 'cloudflare:workers';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { DocumentManifest } from '@mote/protocol';
import {
  tocDocumentSecurityHeaders,
  TOC_SCRIPT,
  COPY_SCRIPT,
  IMAGE_SCRIPT,
  FOOTNOTE_SCRIPT,
  THEME_SCRIPT,
  PAGE_SCRIPT,
} from '@mote/renderer';
import { inspectHtml } from '../../../packages/renderer/src/test-helpers/html.js';
import { HOME_HTML } from './home.js';
import { HOME_SCRIPT } from './home-script.js';
import { FAVICON_BASE64, ICON_SVG } from './brand.generated.js';
import viewer from './index.js';

const workerFetch = (input: string, init?: RequestInit): Promise<Response> =>
  exports.default.fetch(input, init);

const ID = '7Vk3mQ9x2NFaP4Ls';
const ASSET_ID = 'Aq8K3pLm92Xq';
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const MANIFEST: DocumentManifest = {
  version: 1,
  id: ID,
  createdAt: '2026-09-03T06:00:00.000Z',
  source: { name: 'README.md', size: 64, sha256: 'a'.repeat(64) },
  assets: [
    {
      id: ASSET_ID,
      references: ['./images/demo.png'],
      contentType: 'image/png',
      size: PNG_BYTES.length,
      sha256: 'b'.repeat(64),
    },
  ],
};

const MARKDOWN = '# Hello Mote\n\n![demo](./images/demo.png)\n';

async function seedBundle(): Promise<void> {
  await env.DOCUMENTS.put(`documents/${ID}/assets/${ASSET_ID}`, PNG_BYTES, {
    httpMetadata: { contentType: 'image/png' },
  });
  await env.DOCUMENTS.put(`documents/${ID}/document.md`, MARKDOWN);
  await env.DOCUMENTS.put(`documents/${ID}/manifest.json`, JSON.stringify(MANIFEST));
}

async function seedReplacement() {
  const ref = crypto.randomUUID();
  const root = 'managed/document-versions/' + ID + '/' + ref;
  const image = 'B'.repeat(12);
  await env.DOCUMENTS.put(root + '/document.md', '# Corrected');
  await env.DOCUMENTS.put(root + '/assets/' + image, PNG_BYTES);
  await env.DOCUMENTS.put(
    root + '/manifest.json',
    JSON.stringify({ ...MANIFEST, assets: [{ ...MANIFEST.assets[0], id: image }] }),
  );
  return { ref, image };
}

async function seedVersionHistory(db: D1Database, ref: string) {
  await db
    .prepare(
      `INSERT INTO document_versions(publication_id,version,ref,source,bytes,asset_count,committed_at)
    VALUES(1,1,NULL,'unknown',20,1,'old'),(1,2,?,'rest',20,1,'new')`,
    )
    .bind(ref)
    .run();
}

beforeAll(seedBundle);

describe('GET /{document-id}', () => {
  it('logs the stored UTF-8 byte size for Chinese and emoji content', async () => {
    const id = 'R8wQr4TmK2aX9NsV';
    const source = '# 中文文档 🌱\n\n你好，世界。\n';
    const size = new TextEncoder().encode(source).length;
    await env.DOCUMENTS.put(`documents/${id}/document.md`, source);
    await env.DOCUMENTS.put(
      `documents/${id}/manifest.json`,
      JSON.stringify({ ...MANIFEST, id, source: { ...MANIFEST.source, size }, assets: [] }),
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const response = await viewer.fetch(new Request(`http://localhost/${id}`), env);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('中文文档 🌱');
      expect(size).toBeGreaterThan(source.length);
      expect(log).toHaveBeenCalledWith(
        JSON.stringify({ event: 'render', documentId: id, markdownBytes: size, assetCount: 0 }),
      );
    } finally {
      log.mockRestore();
    }
  });

  it('renders static math and diagrams with only the trusted scripts', async () => {
    const id = 'Q9vLm2NkR7xB4PaS';
    const source =
      '# Static extensions\n\n$E=mc^2$\n\n~~~mermaid\nflowchart LR\n A-->B\n~~~\n\n~~~mermaid\nsequenceDiagram\n Alice->>Bob: Hello\n~~~';
    await env.DOCUMENTS.put(`documents/${id}/document.md`, source);
    await env.DOCUMENTS.put(
      `documents/${id}/manifest.json`,
      JSON.stringify({
        ...MANIFEST,
        id,
        source: { ...MANIFEST.source, size: source.length },
        assets: [],
      }),
    );
    const globals = ['global', 'self', 'setTimeout'].map((key) =>
      Object.getOwnPropertyDescriptor(globalThis, key),
    );
    let previous = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      // Call the handler directly to exercise rendering again rather than a cache hit.
      const response = await viewer.fetch(new Request(`http://localhost/${id}`), env);
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Security-Policy')).toBe(
        (await tocDocumentSecurityHeaders())['Content-Security-Policy'],
      );
      const html = await response.text();
      expect(html).toContain('<math');
      expect(html.match(/aria-label="Mermaid diagram"/g)).toHaveLength(2);
      expect(html).not.toContain('fonts.googleapis');
      const { scripts, elements } = inspectHtml(html);
      expect(scripts).toEqual([
        { attributes: {}, text: THEME_SCRIPT },
        { attributes: {}, text: TOC_SCRIPT },
        { attributes: {}, text: COPY_SCRIPT },
        { attributes: {}, text: PAGE_SCRIPT },
      ]);
      expect(elements.filter(({ tag }) => ['foreignobject', 'image'].includes(tag))).toEqual([]);
      if (previous) expect(html).toBe(previous);
      previous = html;
    }
    expect(
      ['global', 'self', 'setTimeout'].map((key) =>
        Object.getOwnPropertyDescriptor(globalThis, key),
      ),
    ).toEqual(globals);
    expect(await (await env.DOCUMENTS.get(`documents/${id}/document.md`))?.text()).toBe(source);
  });

  it('renders the document with security and cache headers (§33, §35)', async () => {
    const response = await workerFetch(`http://localhost/${ID}`);
    expect(response.status).toBe(200);

    const html = await response.text();
    expect(html).toContain('<h1 id="hello-mote">Hello Mote<a class="heading-anchor"');
    // Local image reference rewritten to the opaque asset URL (§31)
    expect(html).toContain(`src="/${ID}/a/${ASSET_ID}"`);

    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('Content-Security-Policy')).toBe(
      (await tocDocumentSecurityHeaders())['Content-Security-Policy'],
    );
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow, noarchive');
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=300');
    expect(response.headers.get('Cloudflare-CDN-Cache-Control')).toBe('public, max-age=31536000');
  });

  it('answers HEAD with the same headers and no body', async () => {
    const response = await workerFetch(`http://localhost/${ID}`, { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(await response.text()).toBe('');
    const get = await workerFetch(`http://localhost/${ID}`);
    expect(response.headers.get('Content-Security-Policy')).toBe(
      get.headers.get('Content-Security-Policy'),
    );
  });
});

describe('GET /{document-id}/a/{asset-id}', () => {
  it('serves the asset with manifest content type and immutable cache (§35)', async () => {
    const response = await workerFetch(`http://localhost/${ID}/a/${ASSET_ID}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');

    const body = new Uint8Array(await response.arrayBuffer());
    expect(body).toEqual(PNG_BYTES);
  });

  it('answers HEAD without a body', async () => {
    const response = await workerFetch(`http://localhost/${ID}/a/${ASSET_ID}`, { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(await response.text()).toBe('');
  });

  it('returns 404 for an unknown asset ID', async () => {
    const response = await workerFetch(`http://localhost/${ID}/a/X92LmNa81Pq2`);
    expect(response.status).toBe(404);
  });
});

describe('uniform 404 (§24)', () => {
  it('returns the identical response for malformed and nonexistent IDs', async () => {
    const malformed = await workerFetch('http://localhost/not-a-valid-id');
    const nonexistent = await workerFetch('http://localhost/P8wQr4TmK2aX9NsV');

    expect(malformed.status).toBe(404);
    expect(nonexistent.status).toBe(404);
    expect(await malformed.text()).toBe(await nonexistent.text());
    expect(malformed.headers.get('Content-Type')).toBe(nonexistent.headers.get('Content-Type'));
  });

  it('returns 404 when the manifest is absent even if document.md exists (§54)', async () => {
    const orphan = 'H3kR9mQ2xN7FaP4L';
    await env.DOCUMENTS.put(`documents/${orphan}/document.md`, '# orphan');
    // no manifest.json written

    const response = await workerFetch(`http://localhost/${orphan}`);
    expect(response.status).toBe(404);
  });

  it('returns 404 for unknown routes and unsupported methods', async () => {
    expect((await workerFetch('http://localhost/unknown-route')).status).toBe(404);
    expect((await workerFetch(`http://localhost/${ID}/extra/path`)).status).toBe(404);
    expect((await workerFetch(`http://localhost/${ID}`, { method: 'POST' })).status).toBe(404);
  });
});

describe('utility routes', () => {
  it('GET /robots.txt disallows everything (§34)', async () => {
    const response = await workerFetch('http://localhost/robots.txt');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('User-agent: *\nDisallow: /\n');
  });

  it('GET /health returns ok without touching R2 (§47)', async () => {
    const response = await workerFetch('http://localhost/health');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });
});

describe('public homepage and branding', () => {
  it('serves the homepage without published document information', async () => {
    const response = await workerFetch('http://localhost/');
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toBe(HOME_HTML);
    expect(html).toContain('Markdown &amp; static sites');
    expect(html).toContain('Files in.');
    expect(html).toContain('URL out.');
    expect(html).toContain(
      '<span class="prompt" aria-hidden="true"></span>npm install -g mote-cli\n' +
        '<span class="prompt" aria-hidden="true"></span>mote login\n' +
        '<span class="prompt" aria-hidden="true"></span>mote README.md',
    );
    expect(html).not.toContain('export MOTE_TOKEN');
    expect(html).toContain('<span class="method-num">01</span><h3>CLI</h3>');
    expect(html).toContain('<span class="method-num">02</span><h3>MCP</h3>');
    expect(html).toContain('<span class="method-num">03</span><h3>Skill</h3>');
    expect(html).toContain(
      'href="https://github.com/flc1125/mote/blob/main/docs/mcp.md" target="_blank" rel="noopener noreferrer">MCP guide</a>',
    );
    expect(html).toContain(
      'href="https://github.com/flc1125/mote/blob/main/docs/skill.md" target="_blank" rel="noopener noreferrer">Skill guide</a>',
    );
    expect(html).toContain('The skill uses your configured CLI or MCP tools');
    expect(html).toMatch(
      /<a href="https:\/\/mote\.pub\/[^" ]+" target="_blank" rel="noopener noreferrer" aria-label="see a live demo \(opens in a new tab\)">see a live demo<\/a>/,
    );
    const setupNoteIndex = html.indexOf('You need a Mote instance and permission to publish.');
    expect(setupNoteIndex).toBeGreaterThanOrEqual(0);
    expect(setupNoteIndex).toBeLessThan(html.indexOf('aria-label="CLI quick start commands"'));

    expect(html).toContain(
      'href="https://github.com/flc1125/mote/blob/main/docs/cli.md" target="_blank" rel="noopener noreferrer">Docs</a>',
    );
    expect(html).toContain('codex mcp add mote --url https://mote.pub/api/mcp');
    expect(html).toContain('codex mcp login mote');
    expect(html).toContain('npx skills add flc1125/mote --skill mote');
    expect(html).toContain('#ef5552');
    expect(html).toContain('prefers-color-scheme: dark');
    expect(inspectHtml(html).elements.filter(({ tag }) => ['form', 'input'].includes(tag))).toEqual(
      [],
    );
    expect(html).not.toContain(ID);
    expect(html).not.toContain(ASSET_ID);
    expect(html).not.toContain('Hello Mote');
    expect(html).toMatchSnapshot();
    const document = await workerFetch(`http://localhost/${ID}`, { method: 'HEAD' });
    const withoutCsp = (headers: Headers) =>
      [...headers].filter(([name]) => name !== 'content-security-policy');
    expect(withoutCsp(response.headers)).toEqual(withoutCsp(document.headers));
  });

  it('explains link behavior, reader restrictions and owner previews on the homepage', () => {
    expect(HOME_HTML).toContain('Each Markdown upload gets a new link');
    expect(HOME_HTML).toContain('update the whole site at the same URL');
    expect(HOME_HTML).toContain('Sites can run your JavaScript');
    expect(HOME_HTML).toContain('By default, anyone with the link can read');
    expect(HOME_HTML).toContain('a password or an expiration date');
    expect(HOME_HTML).toContain('Only the owner can preview a draft');
    expect(HOME_HTML).toContain('docs/cli.md#static-sites');
    expect(HOME_HTML).not.toContain('Every publish creates a new URL');
  });

  it('keeps selectable command text free of decorative prompts and spacing', async () => {
    const response = await workerFetch('http://localhost/');
    const html = await response.text();
    const section = html.split('id="use"')[1]!.split('</section>')[0]!;
    const commands = [...section.matchAll(/<pre\b[^>]*><code>([\s\S]*?)<\/code><\/pre>/g)].map(
      ([, code]) => code!,
    );
    expect(commands).toHaveLength(3);
    const inspections = commands.map((code) => inspectHtml(code));
    const text = inspections.map(({ text }) => text);
    expect(text).toEqual([
      'npm install -g mote-cli\nmote login\nmote README.md',
      'codex mcp add mote --url https://mote.pub/api/mcp\ncodex mcp login mote',
      'npx skills add flc1125/mote --skill mote',
    ]);
    for (const [index, { scripts, elements }] of inspections.entries()) {
      expect(scripts).toEqual([]);
      const prompts = elements.filter(({ attributes }) => attributes.class === 'prompt');
      expect(prompts).toHaveLength([3, 2, 1][index]!);
      for (const prompt of prompts) {
        expect(prompt).toEqual({
          tag: 'span',
          attributes: { class: 'prompt', 'aria-hidden': 'true' },
        });
      }
    }
  });

  it('isolates the homepage copy script from the document TOC script', async () => {
    const response = await workerFetch('http://localhost/');
    const html = await response.text();
    const scripts = inspectHtml(html).scripts;
    expect(scripts).toHaveLength(1);
    expect(scripts).toEqual([{ attributes: {}, text: HOME_SCRIPT }]);
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(scripts[0]!.text),
    );
    const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
    const policy = response.headers.get('Content-Security-Policy')!;
    expect(policy.split('; ').find((directive) => directive.startsWith('script-src '))).toBe(
      `script-src 'sha256-${hash}'`,
    );
    expect(policy).toContain("connect-src 'none'");
    expect(policy).toContain("form-action 'none'");
    const buttons = [...html.matchAll(/<button\b[^>]*data-copy-command[^>]*>/g)];
    expect(buttons).toHaveLength(3);
    for (const name of ['CLI commands', 'MCP commands', 'Skill command']) {
      expect(html).toContain(`aria-label="Copy ${name}" hidden`);
    }
    const document = await workerFetch(`http://localhost/${ID}`);
    const documentHtml = await document.text();
    const tocScript = inspectHtml(documentHtml).scripts;
    expect(tocScript).toEqual([
      { attributes: {}, text: THEME_SCRIPT },
      { attributes: {}, text: TOC_SCRIPT },
      { attributes: {}, text: IMAGE_SCRIPT },
      { attributes: {}, text: PAGE_SCRIPT },
    ]);
    const tocDigest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(TOC_SCRIPT));
    const tocHash = btoa(String.fromCharCode(...new Uint8Array(tocDigest)));
    const imageDigest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(IMAGE_SCRIPT),
    );
    const imageHash = btoa(String.fromCharCode(...new Uint8Array(imageDigest)));
    const footnoteDigest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(FOOTNOTE_SCRIPT),
    );
    const footnoteHash = btoa(String.fromCharCode(...new Uint8Array(footnoteDigest)));
    const themeDigest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(THEME_SCRIPT),
    );
    const themeHash = btoa(String.fromCharCode(...new Uint8Array(themeDigest)));
    const pageDigest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(PAGE_SCRIPT));
    const pageHash = btoa(String.fromCharCode(...new Uint8Array(pageDigest)));
    const copyDigest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(COPY_SCRIPT));
    const copyHash = btoa(String.fromCharCode(...new Uint8Array(copyDigest)));
    const documentPolicy = document.headers.get('Content-Security-Policy')!;
    expect(
      documentPolicy.split('; ').find((directive) => directive.startsWith('script-src ')),
    ).toBe(
      `script-src 'sha256-${tocHash}' 'sha256-${copyHash}' 'sha256-${imageHash}' 'sha256-${footnoteHash}' 'sha256-${themeHash}' 'sha256-${pageHash}'`,
    );
    expect(documentPolicy).not.toContain(hash);
    expect(policy).not.toContain(tocHash);
    expect(policy).not.toContain(copyHash);
    expect(policy).not.toContain(themeHash);
    expect(policy).not.toContain(pageHash);
  });

  it('opens document and external links in new tabs while preserving in-page navigation', async () => {
    const response = await workerFetch('http://localhost/');
    const html = await response.text();
    const links = [...html.matchAll(/<a\b[^>]*>/g)].map(([tag]) => tag);
    const externalLinks = links.filter((tag) => /href="https:\/\//.test(tag));
    expect(externalLinks).toHaveLength(14);
    for (const link of externalLinks) {
      expect(link).toContain('target="_blank"');
      expect(link).toContain('rel="noopener noreferrer"');
    }
    const inPageLinks = links.filter((tag) => tag.includes('href="#use"'));
    expect(inPageLinks).toHaveLength(1);
    expect(inPageLinks[0]).not.toContain('target=');
  });

  it.each(['/', '/favicon.ico', '/favicon.svg'])('%s never accesses R2', async (path) => {
    // A throwing binding catches every attempted R2 operation, including list().
    const isolatedEnv = {
      get DOCUMENTS(): R2Bucket {
        throw new Error('Static routes must not access R2');
      },
    };
    const response = await viewer.fetch(new Request(`http://localhost${path}`), isolatedEnv);
    expect(response.status).toBe(200);
  });

  it.each(['/', '/favicon.ico', '/favicon.svg'])(
    '%s supports HEAD and rejects writes',
    async (path) => {
      const get = await workerFetch(`http://localhost${path}`);
      const head = await workerFetch(`http://localhost${path}`, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect([...head.headers]).toEqual([...get.headers]);
      expect(await head.text()).toBe('');
      for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
        const response = await workerFetch(`http://localhost${path}`, { method });
        expect(response.status).toBe(404);
        expect(await response.text()).toBe('404 Not Found');
      }
    },
  );

  it('serves the exact SVG and ICO with safe cache and content headers', async () => {
    const svg = await workerFetch('http://localhost/favicon.svg');
    expect(svg.headers.get('Content-Type')).toBe('image/svg+xml');
    expect(await svg.text()).toBe(ICON_SVG);
    const ico = await workerFetch('http://localhost/favicon.ico');
    expect(ico.headers.get('Content-Type')).toBe('image/x-icon');
    expect(new Uint8Array(await ico.arrayBuffer())).toEqual(
      Uint8Array.from(atob(FAVICON_BASE64), (char) => char.charCodeAt(0)),
    );
    for (const response of [svg, ico]) {
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(response.headers.get('Cache-Control')).toBe('public, max-age=300');
      expect(response.headers.get('Cloudflare-CDN-Cache-Control')).toBe('public, max-age=31536000');
      expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    }
  });

  it.each(['/favicon.png', '/favicon.svg/extra', '/index.html'])(
    'keeps %s a uniform 404',
    async (path) => {
      const response = await workerFetch(`http://localhost${path}`);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe('404 Not Found');
    },
  );
});

describe('catalog visibility', () => {
  const db = (env as unknown as { TEST_CATALOG: D1Database }).TEST_CATALOG;
  it('serves only the selected version, including images, and never falls back through a broken head', async () => {
    const db = (env as unknown as { TEST_VERSIONS: D1Database }).TEST_VERSIONS;
    const schema = (env as unknown as { TEST_SCHEMA: string }).TEST_SCHEMA;
    await db.batch(
      schema
        .split(';')
        .filter((s) => s.trim())
        .map((s) => db.prepare(s)),
    );
    await seedBundle();
    const { ref, image } = await seedReplacement();
    await db
      .prepare(
        "INSERT INTO publications(kind,public_id,space_id,layout,state,document_version,document_max) VALUES('document',?,'personal','legacy','active',2,2)",
      )
      .bind(ID)
      .run();
    const read = (suffix = '', method = 'GET') =>
      viewer.fetch(new Request('https://example.com/' + ID + suffix, { method }), {
        DOCUMENTS: env.DOCUMENTS,
        MOTE_STORAGE_MODE: 'managed',
        CATALOG: db,
      });
    expect((await read()).status).toBe(503);
    await seedVersionHistory(db, ref);
    expect(await (await read('?version=1')).text()).toContain('Corrected');
    for (const method of ['GET', 'HEAD']) {
      expect((await read('/a/' + ASSET_ID, method)).status).toBe(404);
      const current = await read('/a/' + image, method);
      expect(current.status).toBe(200);
      expect(current.headers.get('Cache-Control')).toBe('no-store');
      await current.arrayBuffer();
    }
    await db.prepare('UPDATE publications SET document_version=1').run();
    expect(await (await read()).text()).toContain('Hello Mote');
    expect((await read('/a/' + image)).status).toBe(404);
    await db.prepare("UPDATE document_versions SET state='deleted' WHERE version=1").run();
    expect((await read('/a/' + ASSET_ID)).status).toBe(503);
  });
  it('rechecks warmed documents, images and request variants through archive, withdrawal and deletion', async () => {
    const db = (env as unknown as { TEST_LIFECYCLE: D1Database }).TEST_LIFECYCLE;
    const schema = (env as unknown as { TEST_SCHEMA: string }).TEST_SCHEMA;
    await db.batch(
      schema
        .split(';')
        .filter((s) => s.trim())
        .map((s) => db.prepare(s)),
    );
    await seedBundle();
    const target = { spaceId: 'personal', actorId: 'owner', id: ID, revision: 1 };
    await db
      .prepare(
        "INSERT INTO publications(kind,public_id,space_id,layout,state) VALUES('document',?,'personal','legacy','active')",
      )
      .bind(ID)
      .run();
    // Model the pre-Worker cache switch with the Viewer allowlist and a real
    // local cache. Leave the original R2-mode entries hot throughout cutover.
    const { TEST_EARLY_CACHE: earlyCache } = env as unknown as {
      TEST_EARLY_CACHE: Record<string, boolean>;
    };
    const cache = await caches.open('viewer-cutover');
    const fetchThroughCache = async (request: Request, mode: string) => {
      if (earlyCache[mode]) {
        const hit = await cache.match(request);
        if (hit) return hit;
      }
      return viewer.fetch(request, {
        DOCUMENTS: env.DOCUMENTS,
        MOTE_STORAGE_MODE: mode,
        CATALOG: db,
      });
    };
    const urls = ['', '/a/' + ASSET_ID].map((path) => 'https://example.com/' + ID + path);
    for (const url of urls) {
      const original = await fetchThroughCache(new Request(url), 'r2');
      expect(original.status).toBe(200);
      original.headers.set('X-Test-Cache', 'warm');
      await cache.put(new Request(url), original);
      const hit = await fetchThroughCache(new Request(url), 'r2');
      expect(hit.headers.get('X-Test-Cache')).toBe('warm');
      await hit.arrayBuffer();
    }
    const check = async (status: number, mode = 'managed') => {
      for (const path of ['', '/a/' + ASSET_ID]) {
        for (const method of ['GET', 'HEAD']) {
          for (const [index, headers] of (
            [
              {},
              { 'If-None-Match': '*' },
              { 'If-Modified-Since': 'Tue, 22 Dec 2037 12:00:00 GMT' },
              { Range: 'bytes=0-1' },
            ] as HeadersInit[]
          ).entries()) {
            const url = 'https://example.com/' + ID + path + (index ? '?cached=1' : '');
            const res = await fetchThroughCache(new Request(url, { method, headers }), mode);
            expect(res.headers.has('X-Test-Cache')).toBe(false);
            expect(res.status).toBe(status);
            expect(res.headers.get('Cache-Control')).toBe('no-store');
            expect(res.headers.get('Cloudflare-CDN-Cache-Control')).toBeNull();
            if (status === 404) expect(await res.text()).toBe('404 Not Found');
            else await res.arrayBuffer();
          }
        }
      }
    };
    await check(200);
    await editDocument(db, target, { action: 'archive', value: true });
    await check(200);
    target.revision++;
    await changeAccess(db, target, 'disable');
    await check(404);
    target.revision++;
    await changeAccess(db, target, 'restore');
    await check(200);
    target.revision++;
    const deletion = await changeAccess(db, target, 'delete');
    await check(404);
    target.revision++;
    await resumeCleanup(db, env.DOCUMENTS, deletion!.jobId!, target);
    await seedBundle();
    await check(404, 'migrating');
    for (const url of urls) {
      const stale = await cache.match(new Request(url));
      expect(stale?.headers.get('X-Test-Cache')).toBe('warm');
      await stale?.arrayBuffer();
    }
    const malformed = await viewer.fetch(new Request('https://example.com/bad'), {
      DOCUMENTS: env.DOCUMENTS,
      MOTE_STORAGE_MODE: 'managed',
      CATALOG: db,
    });
    expect(malformed.headers.get('Cache-Control')).toBe('no-store');
  });
  it.each(['GET', 'HEAD'])('gates both Markdown and assets on %s', async (method) => {
    await seedBundle();
    await db
      .prepare('CREATE TABLE publications(kind TEXT, public_id TEXT, state TEXT, layout TEXT)')
      .run();
    const read = (path: string, mode: string, catalog: D1Database | undefined) =>
      viewer.fetch(new Request('https://example.com/' + ID + path, { method }), {
        DOCUMENTS: env.DOCUMENTS,
        MOTE_STORAGE_MODE: mode,
        CATALOG: catalog,
      });
    for (const path of ['', '/a/' + ASSET_ID]) {
      for (const mode of ['migrating', 'managed', 'invalid']) {
        const unavailable = await read(path, mode, undefined);
        expect(unavailable.status).toBe(503);
        expect(unavailable.headers.get('Cache-Control')).toBe('no-store');
      }
      expect((await read(path, 'migrating', db)).status).toBe(200);
      expect((await read(path, 'managed', db)).status).toBe(404);
    }
    await db
      .prepare("INSERT INTO publications VALUES('document',?,'active','legacy')")
      .bind(ID)
      .run();
    for (const path of ['', '/a/' + ASSET_ID]) {
      const res = await read(path, 'managed', db);
      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('Cloudflare-CDN-Cache-Control')).toBeNull();
    }
    for (const state of ['pending', 'disabled', 'deleting', 'deleted']) {
      await db.prepare('UPDATE publications SET state=?').bind(state).run();
      for (const path of ['', '/a/' + ASSET_ID]) {
        expect((await read(path, 'migrating', db)).status).toBe(404);
      }
    }
    await db.prepare('DROP TABLE publications').run();
    for (const path of ['', '/a/' + ASSET_ID]) {
      expect((await read(path, 'migrating', db)).status).toBe(503);
    }
  });
});

it('accepts a fragment through the trusted root form and gates both the document and asset', async () => {
  const { TEST_SHARES: db, TEST_SCHEMA: schema } = env as unknown as {
    TEST_SHARES: D1Database;
    TEST_SCHEMA: string;
  };
  await db.batch(
    schema
      .split(';')
      .filter((s) => s.trim())
      .map((s) => db.prepare(s)),
  );
  await seedBundle();
  const domain = 'mote.pub',
    origin = 'https://' + domain;
  const cfg = {
    ...env,
    CATALOG: db,
    MOTE_STORAGE_MODE: 'managed',
    MOTE_SHARE_LINKS: 'read',
    MOTE_SITE_DOMAIN: domain,
  };
  const owner = { actorId: 'owner', spaceId: 'personal' };
  await db
    .prepare(
      "INSERT INTO publications(kind,public_id,space_id,layout,state) VALUES('document',?,'personal','legacy','active')",
    )
    .bind(ID)
    .run();
  await setPublicationAccess(db, { ...owner, id: ID, revision: 1 }, { action: 'generate' });
  const scope = {
    ...owner,
    domain,
    db,
    canEditAccess: true,
    canEditAliases: false,
    sites: false,
    aliases: aliasPolicy({}),
    shareLinks: 'write' as const,
  };
  const input = { kind: 'document' as const, id: ID };
  const receipt = await manageShareLink(scope, {
    ...input,
    action: 'create-share-link',
    revision: 2,
  });
  const get = (path: string, cookie = '') =>
    viewer.fetch(new Request(origin + path, { headers: { Cookie: cookie } }), cfg);
  const entry = await get('/s');
  expect(entry.headers.get('Cache-Control')).toBe('no-store, no-transform');
  expect(entry.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
  expect((await get('/s?pwd=example')).status).toBe(404);
  expect((await viewer.fetch(new Request('https://other.example/s'), cfg)).status).toBe(404);
  expect(
    (await viewer.fetch(new Request(origin + '/s'), { ...cfg, MOTE_SHARE_LINKS: 'off' })).status,
  ).toBe(404);
  const cookie = entry.headers.get('Set-Cookie')!.split(';')[0]!;
  const csrf = (await entry.text()).match(/name="csrf" value="([^"]+)"/)![1]!;
  const secret = receipt.shareUrl!.split('#')[1]!;
  const unlock = await viewer.fetch(
    new Request(origin + '/s', {
      method: 'POST',
      body: new URLSearchParams({ secret, csrf }),
      headers: { Origin: origin, Cookie: cookie },
    }),
    cfg,
  );
  expect(unlock.status).toBe(303);
  expect(unlock.headers.get('Location')).toBe(origin + '/' + ID);
  const image = '/' + ID + '/a/' + ASSET_ID;
  expect((await get(image)).status).toBe(404);
  expect(await (await get('/' + ID, cookie)).text()).toContain('Hello Mote');
  expect(new Uint8Array(await (await get(image, cookie)).arrayBuffer())).toEqual(PNG_BYTES);
  const next = await seedReplacement();
  const replacement = '/' + ID + '/a/' + next.image;
  await seedVersionHistory(db, next.ref);
  await db
    .prepare('UPDATE publications SET document_version=2,document_max=2,revision=revision+1')
    .run();
  expect(await (await get('/' + ID, cookie)).text()).toContain('Corrected');
  expect((await get(image, cookie)).status).toBe(404);
  expect((await get(replacement, cookie)).status).toBe(200);
  await db.prepare('UPDATE publications SET document_version=1,revision=revision+1').run();
  expect(await (await get('/' + ID, cookie)).text()).toContain('Hello Mote');
  expect((await get(image, cookie)).status).toBe(200);
  expect((await get(replacement, cookie)).status).toBe(404);
  await manageShareLink(scope, { ...input, action: 'revoke-share-link', revision: 5 });
  expect((await get(image, cookie)).status).toBe(404);
});
