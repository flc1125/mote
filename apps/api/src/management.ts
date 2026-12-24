import { aliasPolicy, isSiteDomain } from '@mote/core';
import {
  InvalidAccess,
  MANAGEMENT_BYTES,
  managementRequest,
  ManagementError,
  managementTools,
  type ManagementCode,
  type ManagementTool,
} from '@mote/protocol';
import { managePublication, type ManagementScope } from '@mote/storage';
import type { Env } from './index.js';
import type { Publisher } from './auth.js';
import type { PublishTarget } from './publish.js';
import { readMessage } from './read-message.js';

export interface ManagementBindings {
  MOTE_MANAGEMENT_MODE?: string;
  MOTE_MANAGEMENT_SUBJECT?: string;
}

// The API Access assertion and a server-side publisher mapping have already
// been verified. Neither an owner cookie nor a client-provided space is used.
export function managementScope(
  env: Env,
  publisher: Publisher,
  target: PublishTarget,
  url: URL,
): ManagementScope | undefined {
  const mode = env.MOTE_MANAGEMENT_MODE;
  if (
    (mode !== 'read' && mode !== 'write') ||
    env.MOTE_AUTH_MODE !== 'cloudflare-access' ||
    publisher.kind !== 'user' ||
    !env.MOTE_MANAGEMENT_SUBJECT?.trim() ||
    publisher.subject !== env.MOTE_MANAGEMENT_SUBJECT ||
    target.mode !== 'managed' ||
    url.protocol !== 'https:' ||
    url.port ||
    env.VIEWER_BASE_URL !== url.origin ||
    !isSiteDomain(url.hostname)
  )
    return;
  const sites = env.MOTE_SITE_DOMAIN === url.hostname;
  const aliases = aliasPolicy(env);
  return {
    db: target.db,
    actorId: target.actor.actorId,
    spaceId: target.actor.spaceId,
    domain: url.hostname,
    sites,
    aliases,
    canEditAliases: mode === 'write' && sites && aliases.writable,
    canEditAccess: mode === 'write' && target.accessEnabled === true,
  };
}

export function ownerTools(scope?: ManagementScope): ManagementTool[] {
  if (!scope) return [];
  return managementTools.filter(
    (t) =>
      t.action === 'settings' ||
      (t.action.endsWith('-subdomain') ? scope.canEditAliases : scope.canEditAccess),
  );
}
const statuses: Record<ManagementCode, number> = {
  INVALID_ARGUMENT: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  TARGET_UNAVAILABLE: 404,
  MANAGEMENT_UNAVAILABLE: 404,
  REVISION_CONFLICT: 409,
  SUBDOMAIN_UNAVAILABLE: 409,
  STATE_CONFLICT: 409,
  RESULT_UNKNOWN: 500,
};
export function managementFailure(error: unknown) {
  if (error instanceof InvalidAccess) return new ManagementError('INVALID_ARGUMENT');
  return error instanceof ManagementError ? error : new ManagementError('RESULT_UNKNOWN');
}

export async function handleManagement(request: Request, scope?: ManagementScope) {
  const headers = { 'Cache-Control': 'no-store' };
  if (request.method !== 'POST')
    return new Response(null, { status: 405, headers: { ...headers, Allow: 'POST' } });
  try {
    if (!scope) throw new ManagementError('FORBIDDEN');
    if (
      new URL(request.url).search ||
      request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !==
        'application/json'
    )
      throw new ManagementError('INVALID_ARGUMENT');
    const value = await readMessage(request, MANAGEMENT_BYTES).catch(() => undefined);
    const parsed = managementRequest.safeParse(value);
    if (!parsed.success) throw new ManagementError('INVALID_ARGUMENT');
    return Response.json(await managePublication(scope, parsed.data), { headers });
  } catch (error) {
    const { code, message } = managementFailure(error);
    return Response.json({ error: { code, message } }, { status: statuses[code], headers });
  }
}
