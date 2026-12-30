import { type AliasBindings, aliasPolicy, isAssetId, isDocumentId } from '@mote/core';
import { isDocumentManifest, type DocumentManifest } from '@mote/protocol';
import { documentSecurityHeaders, tocDocumentSecurityHeaders, render } from '@mote/renderer';

import {
  shareEntry,
  checkReader,
  unlock,
  createCatalog,
  documentRoot,
  currentDocumentRoot,
  storageFor,
  type StorageBindings,
} from '@mote/storage';
import { FAVICON_BASE64, ICON_SVG } from './brand.generated.js';
import { HOME_HTML } from './home.js';
import { HOME_SCRIPT } from './home-script.js';

export interface Env extends StorageBindings, AliasBindings {
  MOTE_SITE_DOMAIN?: string;
  DOCUMENTS: R2Bucket;
}

/**
 * Cache headers (baseline §35): browsers revalidate documents after 5 min
 * while the edge keeps them for a year; assets are immutable everywhere.
 */
const DOCUMENT_CACHE_HEADERS: Record<string, string> = {
  'Cache-Control': 'public, max-age=300',
  'Cloudflare-CDN-Cache-Control': 'public, max-age=31536000',
};

const ASSET_CACHE_HEADERS: Record<string, string> = {
  'Cache-Control': 'public, max-age=31536000, immutable',
  'Cloudflare-CDN-Cache-Control': 'public, max-age=31536000',
};

const NOT_FOUND_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'Content-Type': 'text/plain; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
};

/**
 * Uniform 404 (baseline §24): malformed IDs, unknown IDs, unknown routes,
 * and unsupported methods all return the exact same response so nothing
 * enumerable leaks.
 */
function notFound(): Response {
  return new Response('404 Not Found', { status: 404, headers: NOT_FOUND_HEADERS });
}

function internalError(): Response {
  return new Response('500 Internal Server Error', {
    status: 500,
    headers: NOT_FOUND_HEADERS,
  });
}

async function documentHeaders(): Promise<Record<string, string>> {
  return { ...(await tocDocumentSecurityHeaders()), ...DOCUMENT_CACHE_HEADERS };
}

let homeScriptHash: string | undefined;

async function homepageHeaders(): Promise<Record<string, string>> {
  // Calculate on first request, not during Worker module initialization.
  if (homeScriptHash === undefined) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(HOME_SCRIPT));
    homeScriptHash = `sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
  }
  const headers = { ...documentSecurityHeaders(), ...DOCUMENT_CACHE_HEADERS };
  headers['Content-Security-Policy'] = headers['Content-Security-Policy']!.replace(
    "script-src 'none'",
    `script-src '${homeScriptHash}'`,
  );
  return headers;
}

function assetHeaders(contentType: string): Record<string, string> {
  return {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    ...ASSET_CACHE_HEADERS,
  };
}

/**
 * Reads and validates the manifest, the document commit marker
 * (baseline §54): a document exists if and only if its manifest exists
 * and is well-formed.
 */
async function readManifest(env: Env, root: string, id: string): Promise<DocumentManifest | null> {
  const object = await env.DOCUMENTS.get(`${root}/manifest.json`);
  if (object === null) return null;

  let value: unknown;
  try {
    // text() + JSON.parse instead of object.json(): keeps the viewer free of
    // R2ObjectBody.json() which some local R2 implementations do not type.
    value = JSON.parse(await object.text());
  } catch {
    return null;
  }
  if (!isDocumentManifest(value) || value.id !== id) {
    console.error(JSON.stringify({ event: 'invalid_manifest' }));
    return null;
  }
  return value;
}

async function handleDocument(
  env: Env,
  root: string,
  manifest: DocumentManifest,
  method: string,
): Promise<Response> {
  const id = manifest.id;
  // HEAD answers with the document headers only; no render, no R2 re-read.
  if (method === 'HEAD') {
    return new Response(null, { status: 200, headers: await documentHeaders() });
  }

  const object = await env.DOCUMENTS.get(`${root}/document.md`);
  if (object === null) {
    // Manifest exists but the Markdown is gone: a broken bundle.
    console.error(JSON.stringify({ event: 'missing_document_md' }));
    return notFound();
  }

  const markdown = await object.text();
  const html = render(markdown, manifest, id);

  console.log(
    JSON.stringify({
      event: 'render',
      ...((env.MOTE_STORAGE_MODE ?? 'r2') === 'r2' ? { documentId: id } : {}),
      markdownBytes: manifest.source.size,
      assetCount: manifest.assets.length,
    }),
  );

  return new Response(html, { status: 200, headers: await documentHeaders() });
}

async function handleAsset(
  env: Env,
  root: string,
  manifest: DocumentManifest,
  assetId: string,
  method: string,
): Promise<Response> {
  const asset = manifest.assets.find((entry) => entry.id === assetId);
  if (!asset) return notFound();

  if (method === 'HEAD') {
    const head = await env.DOCUMENTS.head(`${root}/assets/${assetId}`);
    if (head === null) return notFound();
    return new Response(null, { status: 200, headers: assetHeaders(asset.contentType) });
  }

  const object = await env.DOCUMENTS.get(`${root}/assets/${assetId}`);
  if (object === null) return notFound();

  return new Response(object.body, { status: 200, headers: assetHeaders(asset.contentType) });
}

function route(
  pathname: string,
): { kind: 'document'; id: string } | { kind: 'asset'; id: string; assetId: string } | null {
  const segments = pathname.split('/').filter((segment) => segment !== '');

  if (segments.length === 1 && isDocumentId(segments[0])) {
    return { kind: 'document', id: segments[0] };
  }
  if (
    segments.length === 3 &&
    segments[1] === 'a' &&
    isDocumentId(segments[0]) &&
    isAssetId(segments[2])
  ) {
    return { kind: 'asset', id: segments[0], assetId: segments[2] };
  }
  return null;
}

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const method = request.method.toUpperCase();
  const { pathname } = new URL(request.url);

  const shares =
    env.MOTE_STORAGE_MODE === 'managed' &&
    (env.MOTE_SHARE_LINKS === 'read' || env.MOTE_SHARE_LINKS === 'write') &&
    env.MOTE_SITE_DOMAIN === new URL(request.url).hostname;
  if (pathname === '/s') {
    if (!shares || !env.CATALOG || !env.MOTE_SITE_DOMAIN) return notFound();
    try {
      return await shareEntry(env.CATALOG, request, env.MOTE_SITE_DOMAIN, aliasPolicy(env));
    } catch {
      return new Response('503 Service Unavailable', { status: 503, headers: NOT_FOUND_HEADERS });
    }
  }
  if (pathname === '/unlock' && env.CATALOG && env.MOTE_STORAGE_MODE !== 'r2') {
    try {
      return await unlock(env.CATALOG, request, shares);
    } catch {
      return new Response('503 Service Unavailable', { status: 503, headers: NOT_FOUND_HEADERS });
    }
  }
  if (method !== 'GET' && method !== 'HEAD') return notFound();

  if (pathname === '/') {
    return new Response(method === 'HEAD' ? null : HOME_HTML, {
      headers: await homepageHeaders(),
    });
  }

  if (pathname === '/favicon.ico' || pathname === '/favicon.svg') {
    const isSvg = pathname === '/favicon.svg';
    const body = isSvg
      ? ICON_SVG
      : Uint8Array.from(atob(FAVICON_BASE64), (char) => char.charCodeAt(0));
    return new Response(method === 'HEAD' ? null : body, {
      headers: {
        ...assetHeaders(isSvg ? 'image/svg+xml' : 'image/x-icon'),
        // Stable paths must revalidate; do not cache a changeable brand as immutable.
        'Cache-Control': 'public, max-age=300',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    });
  }

  if (pathname === '/health') {
    // Deliberately does not touch R2 (baseline §47).
    return new Response('{"status":"ok"}', {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  if (pathname === '/robots.txt') {
    // Not an access control mechanism, just polite no-index (baseline §34).
    return new Response('User-agent: *\nDisallow: /\n', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  const target = route(pathname);
  if (target === null) return notFound();

  let storage;
  let passwordProtected = false;
  let root = documentRoot('legacy', target.id);
  try {
    storage = storageFor(env);
    if (storage.mode !== 'r2') {
      const entry = await createCatalog(storage.db).lookupPublication('document', target.id);
      if (
        entry.status === 'hidden' ||
        (entry.status === 'missing' && storage.mode !== 'migrating')
      ) {
        return uncached(notFound());
      }
      if (entry.status === 'active') {
        const denied = await checkReader(
          storage.db,
          request,
          entry.policy,
          new URL(request.url).hostname,
          target.kind === 'document',
          shares,
        );
        if (denied) return denied.status === 404 ? notFound() : denied;
        passwordProtected = entry.policy?.access_mode === 'password';
        root = await currentDocumentRoot(storage.db, entry.layout, target.id, entry.pointer);
      }
    }
  } catch {
    return uncached(
      new Response('503 Service Unavailable', { status: 503, headers: NOT_FOUND_HEADERS }),
    );
  }

  const manifest = await readManifest(env, root, target.id);
  const response = !manifest
    ? notFound()
    : target.kind === 'document'
      ? await handleDocument(env, root, manifest, method)
      : await handleAsset(env, root, manifest, target.assetId, method);
  if (passwordProtected) response.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return storage.mode === 'r2' ? response : uncached(response);
}

function uncached(response: Response): Response {
  response.headers.set('Cache-Control', 'no-store');
  response.headers.delete('Cloudflare-CDN-Cache-Control');
  return response;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleRequest(request, env);
    } catch {
      console.error(JSON.stringify({ event: 'error' }));
      return uncached(internalError());
    }
  },
} satisfies ExportedHandler<Env>;
