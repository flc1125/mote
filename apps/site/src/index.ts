import { isSiteDomain } from '@mote/core';
import { isSiteManifest } from '@mote/protocol';
import { resolveSiteDeployment, type StorageBindings } from '@mote/storage';
import { siteRoute } from './route.js';

export interface SiteBindings extends StorageBindings {
  MOTE_SITE_DOMAIN?: string;
  DOCUMENTS: R2Bucket;
}

const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Referrer-Policy': 'no-referrer',
};
function missing() {
  return new Response('404 Not Found', { status: 404, headers });
}
function unavailable() {
  return new Response('503 Service Unavailable', { status: 503, headers });
}

async function serve(request: Request, env: SiteBindings) {
  const domain = env.MOTE_SITE_DOMAIN;
  if (
    !isSiteDomain(domain) ||
    env.MOTE_STORAGE_MODE !== 'managed' ||
    !env.CATALOG ||
    !env.DOCUMENTS
  )
    return unavailable();
  const route = siteRoute(request, domain);
  if (!route) return missing();
  const deployment = await resolveSiteDeployment(env.CATALOG, domain, route.id, route.preview);
  if (!deployment) return missing();

  const marker = await env.DOCUMENTS.get(deployment.prefix + 'manifest.json');
  if (!marker) return missing();
  const raw = await marker.text();
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch {
    return missing();
  }
  if (
    !isSiteManifest(manifest) ||
    manifest.siteId !== deployment.siteId ||
    manifest.deploymentId !== deployment.deploymentId
  )
    return missing();
  const file = manifest.files.find((item) => item.path === route.path);
  if (!file) return missing();

  // Never use user-controlled headers or return the bucket's metadata.
  const key = deployment.prefix + 'files/' + file.path;
  let body: ReadableStream<Uint8Array> | null = null;
  if (request.method === 'HEAD') {
    const metadata = await env.DOCUMENTS.head(key);
    if (metadata?.size !== file.size) return missing();
  } else {
    const object = await env.DOCUMENTS.get(key);
    if (!object) return missing();
    if (object.size !== file.size) {
      await object.body.cancel();
      return missing();
    }
    body = object.body;
  }
  const type = file.contentType;
  return new Response(body, {
    headers: {
      ...headers,
      'Content-Type':
        type.startsWith('text/') || type === 'application/json' ? type + '; charset=utf-8' : type,
      'Content-Length': String(file.size),
    },
  });
}

export default {
  async fetch(request: Request, env: SiteBindings): Promise<Response> {
    try {
      return await serve(request, env);
    } catch {
      return unavailable();
    }
  },
} satisfies ExportedHandler<SiteBindings>;
