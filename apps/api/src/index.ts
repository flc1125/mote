import { aliasPolicy, type AliasBindings, isSiteDomain } from '@mote/core';
import { handleManagement, managementScope, type ManagementBindings } from './management.js';
import { publishSiteRequest } from './sites.js';
import {
  MANAGEMENT_PATH,
  ERROR_HTTP_STATUS,
  ErrorCode,
  errorResponse,
  PUBLISH_PATH,
  SITE_PUBLISH_PATH,
  deploymentSiteId,
  draftSiteId,
  type PublishResponse,
} from '@mote/protocol';

import { storageFor, type StorageBindings } from '@mote/storage';
import { authenticate, resolvePublisher, type AuthConfig } from './auth.js';
import { handleMcp } from './mcp.js';
import {
  accessFields,
  publishDocument,
  isDefinitelyTooLarge,
  type PublishTarget,
  PublishError,
} from './publish.js';

// Shared with Node-hosted CLI/MCP integration adapters. Keep generated Worker
// globals out of their type graph (notably NodeJS.ProcessEnv augmentation).
export interface Env extends AuthConfig, StorageBindings, AliasBindings, ManagementBindings {
  MOTE_ACCESS_WRITES?: string;
  MOTE_PUBLISHERS?: string;
  MOTE_SITE_DOMAIN?: string;
  DOCUMENTS: Parameters<typeof publishDocument>[1];
  VIEWER_BASE_URL: string;
}

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

function errorJson(code: ErrorCode, message: string): Response {
  return new Response(JSON.stringify(errorResponse(code, message)), {
    status: ERROR_HTTP_STATUS[code],
    headers: JSON_HEADERS,
  });
}

async function handlePublish(request: Request, env: Env, target: PublishTarget): Promise<Response> {
  // Early reject before buffering the body (§14).
  const contentLength = Number(request.headers.get('Content-Length') ?? '0');
  if (isDefinitelyTooLarge(contentLength)) {
    return errorJson(ErrorCode.BundleTooLarge, 'request body exceeds the bundle limit');
  }

  const contentType = request.headers.get('Content-Type') ?? '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    return errorJson(ErrorCode.UnsupportedMediaType, 'Content-Type must be multipart/form-data');
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return errorJson(ErrorCode.MalformedRequest, 'could not parse multipart body');
  }

  const bundle = await publishDocument(form, env.DOCUMENTS, target, 'rest');
  const body: PublishResponse = {
    id: bundle.id,
    ...(bundle.access
      ? { access: bundle.access, generatedPassword: bundle.generatedPassword }
      : {}),
    url: `${env.VIEWER_BASE_URL}/${bundle.id}`,
  };
  return new Response(JSON.stringify(body), { status: 201, headers: JSON_HEADERS });
}

async function handleRequest(
  request: Request,
  env: Env,
  verify: typeof authenticate,
): Promise<Response> {
  const url = new URL(request.url);
  const { pathname, searchParams } = url;

  if (pathname === '/api/health' && request.method === 'GET') {
    // Deliberately does not touch R2 (baseline §47).
    return new Response('{"status":"ok"}', { status: 200, headers: JSON_HEADERS });
  }

  const siteId = deploymentSiteId(pathname);
  const draftTarget = draftSiteId(pathname);
  const siteRequest = pathname === SITE_PUBLISH_PATH || siteId !== undefined;
  if (
    !siteRequest &&
    draftTarget === undefined &&
    pathname !== MANAGEMENT_PATH &&
    pathname !== PUBLISH_PATH &&
    pathname !== '/api/mcp' &&
    pathname !== '/api/auth/session'
  ) {
    return errorJson(ErrorCode.MalformedRequest, 'not found');
  }

  // One trust boundary for all protected routes, before body parsing or R2 access.
  const publisher = await verify(request, env);
  if (!publisher) return errorJson(ErrorCode.Unauthorized, 'missing or invalid credentials');

  // A browser on another mote.pub origin must not publish using ambient Access cookies.
  const origin = request.headers.get('Origin');
  if (request.method === 'POST' && origin !== null && origin !== url.origin) {
    return errorJson(ErrorCode.Forbidden, 'origin not allowed');
  }
  const storage = storageFor(env);
  let target: PublishTarget = { mode: 'r2' };
  if (storage.mode !== 'r2') {
    const actor = resolvePublisher(publisher, env.MOTE_PUBLISHERS);
    if (!actor) return errorJson(ErrorCode.Unauthorized, 'missing or invalid credentials');
    target = {
      mode: storage.mode,
      accessEnabled: storage.mode === 'managed' && env.MOTE_ACCESS_WRITES === 'enabled',
      db: storage.db,
      actor: { ...actor, actorKind: publisher.kind },
    };
  }

  // An ignored target in the query would silently create an unintended Site.
  if (
    request.method === 'POST' &&
    (siteRequest || pathname === PUBLISH_PATH || pathname === '/api/mcp') &&
    (accessFields.some((field) => searchParams.has(field)) ||
      searchParams.has('subdomain') ||
      searchParams.has('draft') ||
      searchParams.has('drafts') ||
      searchParams.has('deploymentId') ||
      searchParams.has('siteId') ||
      searchParams.has('siteID'))
  )
    return errorJson(
      ErrorCode.MalformedRequest,
      'Publication options are not allowed in the query',
    );

  const domain = env.MOTE_SITE_DOMAIN;
  const sites =
    target.mode === 'managed' && isSiteDomain(domain) && env.VIEWER_BASE_URL === 'https://' + domain
      ? {
          db: target.db,
          accessEnabled: target.accessEnabled,
          actor: target.actor,
          domain,
          bucket: env.DOCUMENTS,
          aliases: aliasPolicy(env),
        }
      : undefined;
  if (pathname === MANAGEMENT_PATH || draftTarget !== undefined)
    return handleManagement(request, managementScope(env, publisher, target, url), draftTarget);
  if (siteRequest) {
    if (request.method !== 'POST')
      return new Response(null, { status: 405, headers: { ...JSON_HEADERS, Allow: 'POST' } });
    if (!sites) return errorJson(ErrorCode.Forbidden, 'site publishing is disabled');
    const result = await publishSiteRequest(request, sites, siteId);
    return Response.json(result, { status: 201, headers: JSON_HEADERS });
  }

  if (pathname === '/api/auth/session') {
    if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { ...JSON_HEADERS, Allow: 'GET' } });
    }
    return new Response(JSON.stringify({ authenticated: true, publisher }), {
      headers: JSON_HEADERS,
    });
  }

  if (pathname === PUBLISH_PATH && request.method === 'POST') {
    return handlePublish(request, env, target);
  }

  // Stateless remote MCP endpoint (plan 002), protected by the same boundary.
  if (pathname === '/api/mcp') {
    return handleMcp(request, env, target, sites, managementScope(env, publisher, target, url));
  }

  return errorJson(ErrorCode.MalformedRequest, 'not found');
}

export function createApiWorker(verify = authenticate) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      try {
        return await handleRequest(request, env, verify);
      } catch (error) {
        if (error instanceof PublishError) {
          return errorJson(error.code, error.message);
        }
        console.error(
          JSON.stringify({
            event: 'error',
          }),
        );
        return errorJson(ErrorCode.InternalError, 'internal error');
      }
    },
  } satisfies ExportedHandler<Env>;
}

export default createApiWorker();
