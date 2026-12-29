import { aliasPolicy, type AliasBindings, isSiteDomain } from '@mote/core';
import {
  checkReader,
  exchange,
  EXCHANGE,
  readSnapshotManifest,
  resolveSiteDeployment,
  type StorageBindings,
} from '@mote/storage';
import { siteRoute } from './route.js';
import { draftRoute } from './drafts.js';

export interface SiteBindings extends StorageBindings, AliasBindings {
  MOTE_SITE_DOMAIN?: string;
  MOTE_SITE_DRAFTS?: string;
  MOTE_SITE_DRAFTS_EPOCH?: string;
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
  const shares = env.MOTE_SHARE_LINKS === 'read' || env.MOTE_SHARE_LINKS === 'write';
  if (
    !isSiteDomain(domain) ||
    env.MOTE_STORAGE_MODE !== 'managed' ||
    !env.CATALOG ||
    !env.DOCUMENTS
  )
    return unavailable();
  const url = new URL(request.url);
  // Reserve every draft label before the reader exchange and alias routes.
  if (url.hostname.startsWith('v-d-')) {
    if (env.MOTE_SITE_DRAFTS !== 'read' && env.MOTE_SITE_DRAFTS !== 'write') return missing();
    const epoch = Number(env.MOTE_SITE_DRAFTS_EPOCH);
    if (!Number.isSafeInteger(epoch) || epoch <= 0) return missing();
    const result = await draftRoute(request, env.CATALOG, domain, epoch);
    if (!result) return missing();
    if (result.cookie !== undefined)
      return new Response(null, {
        status: 303,
        headers: { ...headers, 'Set-Cookie': result.cookie, Location: '/' },
      });
    return serveFile(request, env.DOCUMENTS, result.deployment, result.path, true);
  }
  if (request.method === 'POST' && url.pathname === EXCHANGE)
    return exchange(env.CATALOG, request, domain, shares);
  const aliases = aliasPolicy(env);
  const route = siteRoute(request, domain, aliases);
  if (!route) return missing();
  const deployment = await resolveSiteDeployment(
    env.CATALOG,
    domain,
    route.id,
    route.preview,
    aliases,
  );
  if (!deployment) return missing();

  const denied = await checkReader(
    env.CATALOG,
    request,
    deployment.policy,
    domain,
    /\.html?$/i.test(route.path),
    shares && !route.preview,
  );
  if (denied) return denied.status === 404 ? missing() : denied;
  return serveFile(
    request,
    env.DOCUMENTS,
    deployment,
    route.path,
    deployment.policy?.access_mode === 'password',
  );
}

async function serveFile(
  request: Request,
  bucket: R2Bucket,
  deployment: { siteId: string; deploymentId: string; prefix: string },
  path: string,
  sameOrigin: boolean,
) {
  const manifest = await readSnapshotManifest(bucket, deployment);
  if (!manifest) return missing();
  const file = manifest.files.find((item) => item.path === path);
  if (!file) return missing();

  // Never use user-controlled headers or return the bucket's metadata.
  const key = deployment.prefix + 'files/' + file.path;
  let body: ReadableStream<Uint8Array> | null = null;
  if (request.method === 'HEAD') {
    const metadata = await bucket.head(key);
    if (metadata?.size !== file.size) return missing();
  } else {
    const object = await bucket.get(key);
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
      ...(sameOrigin ? { 'Cross-Origin-Resource-Policy': 'same-origin' } : {}),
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
