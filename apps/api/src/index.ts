import { aliasPolicy, type AliasBindings, isSiteDomain } from '@mote/core';
import { handleManagement, managementScope, type ManagementBindings } from './management.js';
import { publishSiteRequest } from './sites.js';
import { handleDocumentVersions } from './document-versions.js';
import {
  MANAGEMENT_PATH,
  DOCUMENT_VERSIONS_PATH,
  DOCUMENT_HEADER,
  REVISION_HEADER,
  operationPath,
  ERROR_HTTP_STATUS,
  ErrorCode,
  errorResponse,
  OPERATIONS_PATH,
  OPERATION_HEADER,
  operationMode,
  PUBLISH_PATH,
  SITE_PUBLISH_PATH,
  deploymentSiteId,
  draftSiteId,
  type PublishResponse,
} from '@mote/protocol';

import {
  maintainOperations,
  storageFor,
  type StorageBindings,
  type OperationLease,
} from '@mote/storage';
import { authenticate, resolvePublisher, type AuthConfig } from './auth.js';
import { handleMcp } from './mcp.js';
import {
  publicationRoute,
  publication,
  queryOperations,
  recoveryFor,
  requireTracking,
} from './recovery.js';
import {
  accessFields,
  documentReceipt,
  publishDocument,
  publicationForm,
  type PublishTarget,
  PublishError,
} from './publish.js';

// Shared with Node-hosted CLI/MCP integration adapters. Keep generated Worker
// globals out of their type graph (notably NodeJS.ProcessEnv augmentation).
export interface Env extends AuthConfig, StorageBindings, AliasBindings, ManagementBindings {
  MOTE_PUBLICATION_RECOVERY?: string;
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

async function handlePublish(
  request: Request,
  env: Env,
  target: PublishTarget,
  operation?: OperationLease,
): Promise<PublishResponse> {
  const form = await publicationForm(request);
  const bundle = await publishDocument(form, env.DOCUMENTS, target, 'rest', operation);
  return documentReceipt(bundle, env.VIEWER_BASE_URL);
}

async function handleRequest(
  request: Request,
  env: Env,
  verify: typeof authenticate,
): Promise<Response> {
  const url = new URL(request.url);
  const { searchParams } = url;
  const trackedRoute = publicationRoute(url.pathname);
  const pathname = trackedRoute ?? url.pathname;

  if (pathname === '/api/health' && request.method === 'GET') {
    // Deliberately does not touch R2 (baseline §47).
    return new Response('{"status":"ok"}', { status: 200, headers: JSON_HEADERS });
  }

  const siteId = deploymentSiteId(pathname);
  const draftTarget = draftSiteId(pathname);
  const siteRequest = pathname === SITE_PUBLISH_PATH || siteId !== undefined;
  const versionWrite =
    pathname === operationPath('update-document') ||
    pathname === operationPath('rollback-document');
  const versionRoute = versionWrite || pathname === DOCUMENT_VERSIONS_PATH;
  if (
    !versionRoute &&
    !siteRequest &&
    draftTarget === undefined &&
    pathname !== OPERATIONS_PATH &&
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
  if (
    (request.headers.has(OPERATION_HEADER) && !trackedRoute && !versionWrite) ||
    (!versionWrite &&
      (request.headers.has(DOCUMENT_HEADER) || request.headers.has(REVISION_HEADER))) ||
    (versionRoute && (request.method !== 'POST' || url.search)) ||
    searchParams.has('documentId') ||
    Array.from(searchParams.keys()).some((key) => /^(?:mote-)?operation-?id$/i.test(key)) ||
    ((trackedRoute || pathname === OPERATIONS_PATH) && url.search)
  )
    return errorJson(ErrorCode.MalformedRequest, 'unexpected publication operation parameters');
  if ((trackedRoute || pathname === OPERATIONS_PATH) && request.method !== 'POST')
    return new Response(null, { status: 405, headers: { ...JSON_HEADERS, Allow: 'POST' } });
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

  const owner = managementScope(env, publisher, target, url);
  if (target.mode === 'managed')
    target.shareEnabled = owner?.shareCapabilities.create.includes('document');
  const domain = env.MOTE_SITE_DOMAIN;
  const sites =
    target.mode === 'managed' && isSiteDomain(domain) && env.VIEWER_BASE_URL === 'https://' + domain
      ? {
          db: target.db,
          accessEnabled: target.accessEnabled,
          shareEnabled: owner?.shareCapabilities.create.includes('site'),
          actor: target.actor,
          domain,
          bucket: env.DOCUMENTS,
          aliases: aliasPolicy(env),
        }
      : undefined;
  const recovery = () => recoveryFor(env, publisher, target, url, owner);
  if (versionRoute)
    return Response.json(
      await handleDocumentVersions(request, env, owner?.documents, await recovery()),
      { headers: JSON_HEADERS },
    );
  if (pathname === OPERATIONS_PATH)
    return Response.json(await queryOperations(request, await recovery()), {
      headers: JSON_HEADERS,
    });
  const tracking = trackedRoute
    ? requireTracking(await recovery(), request.headers.get(OPERATION_HEADER))
    : undefined;
  if (pathname === MANAGEMENT_PATH || draftTarget !== undefined)
    return handleManagement(request, owner, draftTarget, tracking);
  if (siteRequest) {
    if (request.method !== 'POST')
      return new Response(null, { status: 405, headers: { ...JSON_HEADERS, Allow: 'POST' } });
    if (!sites) return errorJson(ErrorCode.Forbidden, 'site publishing is disabled');
    const result = await publication(
      tracking,
      siteId ? 'deploy-site' : 'create-site',
      (operation) => publishSiteRequest(request, sites, siteId, operation),
    );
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
    const result = await publication(tracking, 'create-document', (operation) =>
      handlePublish(request, env, target, operation),
    );
    return Response.json(result, { status: 201, headers: JSON_HEADERS });
  }

  // Stateless remote MCP endpoint (plan 002), protected by the same boundary.
  if (pathname === '/api/mcp') {
    return handleMcp(request, env, target, await recovery(), sites, owner);
  }

  return errorJson(ErrorCode.MalformedRequest, 'not found');
}

export function createApiWorker(verify = authenticate) {
  return {
    async scheduled(_event, env: Env) {
      if (operationMode(env.MOTE_PUBLICATION_RECOVERY) === 'off') return;
      const storage = storageFor(env);
      if (storage.mode !== 'managed') return;
      try {
        await maintainOperations(storage.db, env.DOCUMENTS);
      } catch {
        // Report a failed run without exposing D1 diagnostics or R2 object keys.
        throw new Error('Publication maintenance failed');
      }
    },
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
