import { env, exports } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';

import { isAssetId, isDocumentId, MAX_MARKDOWN_BYTES } from '@mote/core';
import { isDocumentManifest, type ErrorResponse, type PublishResponse } from '@mote/protocol';

import { TEST_PUBLISH_TOKEN } from './test-token.js';
import viewer from '../../viewer/src/index.js';
import { managedEnv } from './test-catalog.js';
import apiWorker from './index.js';

const PUBLISH_URL = 'http://localhost/api/v1/publish';
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

function authorized(): HeadersInit {
  return { Authorization: `Bearer ${TEST_PUBLISH_TOKEN}` };
}

function buildForm(options?: {
  markdown?: string | Uint8Array;
  manifest?: unknown;
  assets?: { field: string; bytes: Uint8Array }[];
}): FormData {
  const markdown = options?.markdown ?? '# Hello\n\n![a](./a.png)\n';
  const manifest = options?.manifest ?? {
    version: 1,
    entry: 'README.md',
    assets: [{ field: 'asset_0', references: ['./a.png'] }],
  };
  const assets = options?.assets ?? [{ field: 'asset_0', bytes: PNG_BYTES }];

  const form = new FormData();
  const documentPart = typeof markdown === 'string' ? markdown : new Uint8Array(markdown);
  form.append('document', new File([documentPart], 'README.md', { type: 'text/markdown' }));
  form.append('manifest', JSON.stringify(manifest));
  for (const asset of assets) {
    form.append(
      asset.field,
      new File([new Uint8Array(asset.bytes)], 'a.png', { type: 'image/png' }),
    );
  }
  return form;
}

async function publish(form: FormData, headers?: HeadersInit): Promise<Response> {
  return exports.default.fetch(PUBLISH_URL, { method: 'POST', headers, body: form });
}

describe('GET /api/health', () => {
  it('returns ok without auth', async () => {
    const response = await exports.default.fetch('http://localhost/api/health');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });
});

describe('authentication (§38)', () => {
  it('denies cross-origin browser writes on REST and MCP before consuming their bodies', async () => {
    for (const path of ['/api/v1/publish', '/api/mcp']) {
      for (const origin of [
        'null',
        'https://site.mote.pub',
        'https://mote.pub:8000',
        'http://mote.pub',
      ]) {
        const req = new Request('https://mote.pub' + path, {
          method: 'POST',
          headers: { ...authorized(), Origin: origin },
          body: 'fake',
        });
        const res = await apiWorker.fetch(req, {
          ...env,
          MOTE_AUTH_MODE: 'token',
          MOTE_TOKEN: TEST_PUBLISH_TOKEN,
        });
        expect(res.status).toBe(403);
        expect(req.bodyUsed).toBe(false);
      }
    }
    expect(
      (await publish(buildForm(), { ...authorized(), Origin: 'http://localhost' })).status,
    ).toBe(201);
  });
  it('rejects a missing token with 401 UNAUTHORIZED', async () => {
    const response = await publish(buildForm());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: expect.any(String) },
    });
  });

  it('rejects a wrong token', async () => {
    const response = await publish(buildForm(), { Authorization: 'Bearer wrong' });
    expect(response.status).toBe(401);
  });
});

describe('request validation (§18)', () => {
  it('rejects 51 asset entries with 413 before accessing storage', async () => {
    const head = vi.fn();
    const put = vi.fn();
    const form = buildForm({
      manifest: {
        version: 1,
        entry: 'a.md',
        assets: Array.from({ length: 51 }, (_, i) => ({
          field: `asset_${i}`,
          references: [`./${i}.png`],
        })),
      },
      assets: [],
    });
    const response = await apiWorker.fetch(
      new Request(PUBLISH_URL, { method: 'POST', headers: authorized(), body: form }),
      {
        MOTE_TOKEN: TEST_PUBLISH_TOKEN,
        VIEWER_BASE_URL: 'https://mote.example.com',
        DOCUMENTS: { head, put } as unknown as R2Bucket,
      },
    );
    expect(response.status).toBe(413);
    expect(((await response.json()) as ErrorResponse).error.code).toBe('BUNDLE_TOO_LARGE');
    expect(head).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it.each([
    {
      assets: [
        { field: 'asset_0', references: ['./a.png'] },
        { field: 'asset_0', references: ['./b.png'] },
      ],
    },
    { assets: [{ field: 'asset_0', references: [] }] },
  ])('keeps invalid asset structure at 422: %j', async ({ assets }) => {
    const response = await publish(
      buildForm({ manifest: { version: 1, entry: 'a.md', assets } }),
      authorized(),
    );
    expect(response.status).toBe(422);
    expect(((await response.json()) as ErrorResponse).error.code).toBe('INVALID_DOCUMENT');
  });

  it('rejects a non-multipart Content-Type with 415', async () => {
    const response = await exports.default.fetch(PUBLISH_URL, {
      method: 'POST',
      headers: { ...authorized(), 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(415);
    expect(((await response.json()) as ErrorResponse).error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('rejects a missing document field with 400', async () => {
    const form = new FormData();
    form.append('manifest', JSON.stringify({ version: 1, entry: 'a.md', assets: [] }));
    const response = await publish(form, authorized());
    expect(response.status).toBe(400);
    expect(((await response.json()) as ErrorResponse).error.code).toBe('MALFORMED_REQUEST');
  });

  it('rejects invalid manifest JSON with 400', async () => {
    const form = new FormData();
    form.append('document', new File(['# hi'], 'a.md'));
    form.append('manifest', '{nope');
    const response = await publish(form, authorized());
    expect(response.status).toBe(400);
  });

  it('rejects a manifest failing validation with 422', async () => {
    const response = await publish(
      buildForm({ manifest: { version: 2, entry: 'a.md', assets: [] } }),
      authorized(),
    );
    expect(response.status).toBe(422);
    expect(((await response.json()) as ErrorResponse).error.code).toBe('INVALID_DOCUMENT');
  });

  it('rejects a manifest asset without its multipart file with 422', async () => {
    const response = await publish(
      buildForm({
        manifest: {
          version: 1,
          entry: 'a.md',
          assets: [{ field: 'asset_0', references: ['./a.png'] }],
        },
        assets: [], // asset_0 declared but not uploaded
      }),
      authorized(),
    );
    expect(response.status).toBe(422);
  });

  it('rejects an SVG asset with 415 (§13)', async () => {
    const response = await publish(
      buildForm({ assets: [{ field: 'asset_0', bytes: SVG_BYTES }] }),
      authorized(),
    );
    expect(response.status).toBe(415);
    expect(((await response.json()) as ErrorResponse).error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('rejects an oversized Markdown with 413 (§14)', async () => {
    const big = 'x'.repeat(MAX_MARKDOWN_BYTES + 1);
    const response = await publish(
      buildForm({
        markdown: big,
        manifest: { version: 1, entry: 'big.md', assets: [] },
        assets: [],
      }),
      authorized(),
    );
    expect(response.status).toBe(413);
    expect(((await response.json()) as ErrorResponse).error.code).toBe('BUNDLE_TOO_LARGE');
  });
});

describe('successful publish (§17)', () => {
  it('accepts exactly 50 assets and commits them to R2', async () => {
    const assets = Array.from({ length: 50 }, (_, i) => ({
      field: `asset_${i}`,
      references: [`./${i}.png`],
    }));
    const response = await publish(
      buildForm({
        manifest: { version: 1, entry: 'a.md', assets },
        assets: assets.map(({ field }) => ({ field, bytes: PNG_BYTES })),
      }),
      authorized(),
    );
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as PublishResponse;
    const object = await env.DOCUMENTS.get(`documents/${id}/manifest.json`);
    const manifest = await object!.json();
    expect(isDocumentManifest(manifest)).toBe(true);
    if (!isDocumentManifest(manifest)) throw new Error('Expected a committed manifest');
    expect(manifest.assets).toHaveLength(50);
    const last = manifest.assets[49]!;
    expect(last.references).toEqual(['./49.png']);
    const image = await env.DOCUMENTS.get(`documents/${id}/assets/${last.id}`);
    expect(new Uint8Array(await image!.arrayBuffer())).toEqual(PNG_BYTES);
  });

  it('returns 201 with id and url, and writes the bundle to R2', async () => {
    const response = await publish(buildForm(), authorized());
    expect(response.status).toBe(201);

    const body = (await response.json()) as PublishResponse;
    expect(isDocumentId(body.id)).toBe(true);
    expect(body.url).toBe(`https://mote.pub/${body.id}`);

    // R2 bundle: manifest (commit marker) + document + asset
    const manifestObject = await env.DOCUMENTS.get(`documents/${body.id}/manifest.json`);
    expect(manifestObject).not.toBeNull();
    const manifest: unknown = await manifestObject!.json();
    expect(isDocumentManifest(manifest)).toBe(true);
    if (isDocumentManifest(manifest)) {
      expect(manifest.id).toBe(body.id);
      expect(manifest.source.name).toBe('README.md');
      expect(manifest.assets).toHaveLength(1);
      expect(isAssetId(manifest.assets[0]?.id)).toBe(true);
      expect(manifest.assets[0]?.contentType).toBe('image/png');
      expect(manifest.assets[0]?.references).toEqual(['./a.png']);
      // The public asset URL must not leak the original file name (§11).
      expect(manifest.assets[0]?.id).not.toContain('.png');
    }

    const documentObject = await env.DOCUMENTS.get(`documents/${body.id}/document.md`);
    expect(await documentObject!.text()).toBe('# Hello\n\n![a](./a.png)\n');

    if (isDocumentManifest(manifest)) {
      const assetId = manifest.assets[0]!.id;
      const assetObject = await env.DOCUMENTS.get(`documents/${body.id}/assets/${assetId}`);
      expect(assetObject).not.toBeNull();
      expect(new Uint8Array(await assetObject!.arrayBuffer())).toEqual(PNG_BYTES);
      expect(assetObject!.httpMetadata?.contentType).toBe('image/png');
    }
  });

  it('publishes twice and gets two different immutable URLs (§3)', async () => {
    const first = (await (await publish(buildForm(), authorized())).json()) as PublishResponse;
    const second = (await (await publish(buildForm(), authorized())).json()) as PublishResponse;
    expect(first.id).not.toBe(second.id);
    expect(first.url).not.toBe(second.url);
  });
});

describe('managed publish', () => {
  it('refuses missing bindings or an unmapped publisher before reading the body', async () => {
    const bindings = await managedEnv();
    for (const override of [
      { CATALOG: undefined },
      { MOTE_PUBLISHERS: undefined },
      { MOTE_PUBLISHERS: '{}' },
      { MOTE_STORAGE_MODE: 'typo' },
      { MOTE_STORAGE_MODE: undefined },
    ]) {
      const request = new Request(PUBLISH_URL, {
        method: 'POST',
        headers: authorized(),
        body: buildForm(),
      });
      const response = await apiWorker.fetch(request, { ...bindings, ...override });
      expect(response.ok).toBe(false);
      expect(request.bodyUsed).toBe(false);
    }
  });
  it('reconciles an acknowledgement lost after commit without replaying writes', async () => {
    const bindings = await managedEnv();
    const db = bindings.CATALOG;
    let batches = 0;
    const response = await apiWorker.fetch(
      new Request(PUBLISH_URL, {
        method: 'POST',
        headers: authorized(),
        body: buildForm(),
      }),
      {
        ...bindings,
        CATALOG: {
          prepare: db.prepare.bind(db),
          async batch(statements: D1PreparedStatement[]) {
            const result = await db.batch(statements);
            if (++batches === 2) throw new Error('simulated lost acknowledgement');
            return result;
          },
        },
      },
    );
    expect(response.status).toBe(201);
    expect(batches).toBe(2);
    const { url } = (await response.json()) as PublishResponse;
    expect((await viewer.fetch(new Request(url), bindings)).status).toBe(200);
  });

  it.each([
    ['abort', "BEFORE UPDATE OF state ON publications BEGIN SELECT RAISE(ABORT, 'simulated'); END"],
    ['skip', 'BEFORE UPDATE OF result ON operations BEGIN SELECT RAISE(IGNORE); END'],
  ])('leaves a complete R2 bundle hidden on D1 %s', async (_case, trigger) => {
    const bindings = await managedEnv();
    const old = await publish(buildForm(), authorized());
    const { url } = (await old.json()) as PublishResponse;
    await bindings.CATALOG.prepare('CREATE TRIGGER fail_commit ' + trigger).run();
    const request = new Request(PUBLISH_URL, {
      method: 'POST',
      headers: authorized(),
      body: buildForm(),
    });
    const response = await apiWorker.fetch(request, bindings);
    await bindings.CATALOG.prepare('DROP TRIGGER fail_commit').run();
    expect(response.status).toBe(500);
    const op = (await response.text()).match(/operation ([0-9a-f-]+)/)?.[1];
    expect(op).toBeDefined();
    const row = await bindings.CATALOG.prepare(
      'SELECT public_id, state, result FROM publications JOIN operations ON publications.id = operations.publication_id WHERE operation_id=?',
    )
      .bind(op)
      .first<{ public_id: string }>();
    expect(row).toMatchObject({ state: 'pending', result: 'pending' });
    const id = row!.public_id;
    const marker = await env.DOCUMENTS.get(`managed/documents/${id}/manifest.json`);
    const { assets } = await marker!.json<{ assets: { id: string }[] }>();
    expect(
      (
        await viewer.fetch(
          new Request('https://example.com/' + id + '/a/' + assets[0]!.id),
          bindings,
        )
      ).status,
    ).toBe(404);
    expect((await viewer.fetch(new Request('https://example.com/' + id), bindings)).status).toBe(
      404,
    );
    expect((await viewer.fetch(new Request('https://example.com/' + id), env)).status).toBe(404);
    expect((await viewer.fetch(new Request(url), bindings)).status).toBe(200);
  });
});
