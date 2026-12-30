import { aliasPolicy, isSiteDomain } from '@mote/core';
import {
  draftRequest,
  InvalidAccess,
  MANAGEMENT_BYTES,
  managementRequest,
  ManagementError,
  managementStatuses,
  managementTools,
  shareLinkCapabilityRequest,
  shareLinkRequest,
  type DraftRequest,
  type ManagementTool,
  type ShareLinkCapabilities,
} from '@mote/protocol';
import {
  manageDraft,
  managePublication,
  manageShareLink,
  type DraftScope,
  type ManagementScope,
} from '@mote/storage';
import type { Env } from './index.js';
import type { Publisher } from './auth.js';
import { PublishError, type PublishTarget } from './publish.js';
import { readMessage } from './read-message.js';
import { publication, type Tracking } from './recovery.js';
import { saveDraftRequest } from './sites.js';

export interface ManagementBindings {
  MOTE_DOCUMENT_VERSIONS?: string;
  MOTE_MANAGEMENT_MODE?: string;
  MOTE_MANAGEMENT_SUBJECT?: string;
  MOTE_SHARE_LINKS?: string;
  MOTE_SITE_DRAFTS?: string;
}

export interface OwnerScope extends ManagementScope {
  drafts?: DraftScope;
  documents?: import('@mote/storage').DocumentScope;
  shareCapabilities: ShareLinkCapabilities;
}

function shareCapabilities(
  env: Env,
  canEditAccess: boolean,
  sites: boolean,
): ShareLinkCapabilities {
  const mode = env.MOTE_SHARE_LINKS;
  if (mode !== 'read' && mode !== 'write') return { mode: 'off', create: [], actions: [] };
  const actions: ShareLinkCapabilities['actions'] = ['share-link-status'];
  const create: ShareLinkCapabilities['create'] = [];
  if (!canEditAccess) return { mode: 'read', create, actions };
  if (mode === 'write') {
    actions.push('create-share-link', 'rotate-share-link');
    if (env.MOTE_PUBLICATION_RECOVERY === 'write') {
      create.push('document');
      if (sites) create.push('site');
    }
  }
  // Preserve owner revocation when issuance is rolled back.
  actions.push('revoke-share-link');
  return { mode, create, actions };
}

// The API Access assertion and a server-side publisher mapping have already
// been verified. Neither an owner cookie nor a client-provided space is used.
export function managementScope(
  env: Env,
  publisher: Publisher,
  target: PublishTarget,
  url: URL,
): OwnerScope | undefined {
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
  const scope = {
    db: target.db,
    actorId: target.actor.actorId,
    spaceId: target.actor.spaceId,
    domain: url.hostname,
    aliases,
  };
  const drafts = env.MOTE_SITE_DRAFTS;
  const versions = env.MOTE_DOCUMENT_VERSIONS;
  const canEditAccess = mode === 'write' && target.accessEnabled === true;
  const capabilities = shareCapabilities(env, canEditAccess, sites);
  return {
    ...scope,
    sites,
    shareLinks: capabilities.mode === 'off' ? undefined : capabilities.mode,
    shareCapabilities: capabilities,
    documents:
      versions === 'write' || versions === 'read'
        ? {
            ...scope,
            bucket: env.DOCUMENTS,
            writable:
              mode === 'write' && versions === 'write' && env.MOTE_PUBLICATION_RECOVERY === 'write',
          }
        : undefined,
    drafts:
      sites && (drafts === 'read' || drafts === 'write')
        ? { ...scope, bucket: env.DOCUMENTS, writable: mode === 'write' && drafts === 'write' }
        : undefined,
    canEditAliases: mode === 'write' && sites && aliases.writable,
    canEditAccess,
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

export function draftScope(
  owner: OwnerScope | undefined,
  action: DraftRequest['action'] | 'save-draft',
) {
  const scope = owner?.drafts;
  if (scope && (action === 'list-drafts' || scope.writable)) return scope;
}

export function managementFailure(error: unknown) {
  if (error instanceof InvalidAccess) return new ManagementError('INVALID_ARGUMENT');
  return error instanceof ManagementError ? error : new ManagementError('RESULT_UNKNOWN');
}

async function readManagement(request: Request) {
  if (
    request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
  )
    throw new ManagementError('INVALID_ARGUMENT');
  return readMessage(request, MANAGEMENT_BYTES).catch(() => undefined);
}

export async function handleManagement(
  request: Request,
  scope?: OwnerScope,
  draftSiteId?: string,
  tracking?: Tracking,
) {
  const headers = { 'Cache-Control': 'no-store' };
  if (request.method !== 'POST')
    return new Response(null, { status: 405, headers: { ...headers, Allow: 'POST' } });
  try {
    if (!scope) throw new ManagementError('FORBIDDEN');
    if (new URL(request.url).search) throw new ManagementError('INVALID_ARGUMENT');
    if (draftSiteId !== undefined) {
      const drafts = draftScope(scope, 'save-draft');
      if (!drafts) throw new ManagementError('FORBIDDEN');
      const saved = await publication(tracking, 'save-draft', (operation) =>
        saveDraftRequest(request, { ...drafts, operation }, draftSiteId),
      );
      return Response.json(saved, { status: 201, headers });
    }
    // /operations/promote never accepts other management actions.
    if (tracking) {
      const drafts = draftScope(scope, 'promote-draft');
      if (!drafts) throw new ManagementError('FORBIDDEN');
      const live = await publication(tracking, 'promote-draft', async (operation) => {
        const draft = draftRequest.safeParse(await readManagement(request));
        if (!draft.success || draft.data.action !== 'promote-draft')
          throw new ManagementError('INVALID_ARGUMENT');
        return manageDraft({ ...drafts, operation }, draft.data);
      });
      return Response.json(live, { headers });
    }
    const value = await readManagement(request);
    if (shareLinkCapabilityRequest.safeParse(value).success)
      return Response.json(scope.shareCapabilities, { headers });
    const share = shareLinkRequest.safeParse(value);
    if (share.success) {
      if (!scope.shareCapabilities.actions.includes(share.data.action))
        throw new ManagementError('FORBIDDEN');
      return Response.json(await manageShareLink(scope, share.data), { headers });
    }
    const parsed = managementRequest.safeParse(value);
    if (parsed.success)
      return Response.json(await managePublication(scope, parsed.data), { headers });
    const draft = draftRequest.safeParse(value);
    if (!draft.success) throw new ManagementError('INVALID_ARGUMENT');
    const drafts = draftScope(scope, draft.data.action);
    if (!drafts) throw new ManagementError('FORBIDDEN');
    return Response.json(await manageDraft(drafts, draft.data), { headers });
  } catch (error) {
    if (error instanceof PublishError) throw error;
    const { code, message } = managementFailure(error);
    return Response.json(
      { error: { code, message } },
      { status: managementStatuses[code], headers },
    );
  }
}
