import { aliasPolicy, isSiteDomain, isSiteId } from '@mote/core';
import {
  ErrorCode,
  ManagementError,
  MANAGEMENT_PATH,
  operationIdSchema,
  operationMode,
  operationPath,
  operationRequestSchema,
  operationStatusSchema,
  PUBLISH_PATH,
  SITE_PUBLISH_PATH,
  siteDeploymentPath,
  siteDraftPath,
  type OperationAction,
  type OperationCapabilities,
} from '@mote/protocol';
import {
  digest,
  failOperation,
  OperationLimited,
  OperationReused,
  operationStatus,
  reserveOperation,
  type OperationLease,
  type RecoveryScope,
} from '@mote/storage';
import type { Publisher } from './auth.js';
import type { Env } from './index.js';
import type { OwnerScope } from './management.js';
import { PublishError, type PublishTarget } from './publish.js';
import { readMessage } from './read-message.js';

// Only exact, supported operation routes may enter the legacy business handlers.
export function publicationRoute(path: string) {
  if (path === operationPath('create-document')) return PUBLISH_PATH;
  if (path === operationPath('create-site')) return SITE_PUBLISH_PATH;
  if (path === operationPath('promote-draft')) return MANAGEMENT_PATH;
  const siteId = path.split('/')[5];
  if (!isSiteId(siteId)) return;
  if (path === operationPath('deploy-site', siteId)) return siteDeploymentPath(siteId);
  if (path === operationPath('save-draft', siteId)) return siteDraftPath(siteId);
}

export interface Recovery {
  capabilities: OperationCapabilities;
  scope?: RecoveryScope;
}

export async function recoveryFor(
  env: Env,
  publisher: Publisher,
  target: PublishTarget,
  url: URL,
  owner?: OwnerScope,
): Promise<Recovery> {
  const mode = operationMode(env.MOTE_PUBLICATION_RECOVERY);
  const domain = url.hostname;
  const off: Recovery = { capabilities: { mode: 'off', actions: [], retentionDays: 30 } };
  if (mode === 'off' || target.mode !== 'managed') return off;
  if (
    url.origin !== env.VIEWER_BASE_URL ||
    url.origin !== 'https://' + domain ||
    !isSiteDomain(domain)
  ) {
    // An ambiguous probe must not tell the client it can fall back to a legacy write.
    if (url.pathname === '/api/mcp') return off;
    unavailable();
  }

  // Actor IDs can be shared. Bind the result to the verified principal, including
  // token rotation for installations with a single shared publishing credential.
  let subject: string;
  if (publisher.kind === 'token') {
    if (!env.MOTE_TOKEN) unavailable();
    subject = 'api:token:' + (await digest(env.MOTE_TOKEN));
  } else {
    subject = JSON.stringify([
      'api',
      env.MOTE_ACCESS_ISSUER ?? '',
      publisher.kind,
      publisher.subject,
    ]);
  }
  const actions: OperationCapabilities['actions'] = [];
  if (mode === 'write') {
    actions.push('create-document');
    if (env.MOTE_SITE_DOMAIN === domain) actions.push('create-site', 'deploy-site');
    if (owner?.drafts?.writable) actions.push('save-draft', 'promote-draft');
  }
  return {
    capabilities: { mode, actions, retentionDays: 30 },
    scope: {
      db: target.db,
      domain,
      subject,
      spaceId: target.actor.spaceId,
      aliases: aliasPolicy(env),
      canReadSettings: !!owner,
      canManageDocuments: !!owner?.documents,
      canReadSiteSettings: !!owner?.sites,
      canManageDrafts: !!owner?.drafts,
    },
  };
}

function unavailable(): never {
  throw new PublishError(ErrorCode.Forbidden, 'publication recovery unavailable');
}

function operationFailure(error: unknown): never {
  if (error instanceof OperationReused)
    throw new PublishError(ErrorCode.OperationIdReused, 'operation ID already used');
  if (error instanceof OperationLimited)
    throw new PublishError(ErrorCode.OperationLimited, 'publication operation limit reached');
  throw new PublishError(ErrorCode.InternalError, 'publication result unavailable');
}

export async function getOperation(recovery: Recovery, operationId: string) {
  if (!recovery.scope) unavailable();
  try {
    return operationStatusSchema.parse(await operationStatus(recovery.scope, operationId));
  } catch (error) {
    operationFailure(error);
  }
}

export async function queryOperations(request: Request, recovery: Recovery) {
  const invalid = () => new PublishError(ErrorCode.MalformedRequest, 'invalid operation query');
  if (
    request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
  )
    throw invalid();
  const body = await readMessage(request, 1024).catch(() => {
    throw invalid();
  });
  if (body === undefined)
    throw new PublishError(ErrorCode.BundleTooLarge, 'operation query exceeds size limit');
  const input = operationRequestSchema.safeParse(body);
  if (!input.success) throw invalid();
  return input.data.action === 'capabilities'
    ? recovery.capabilities
    : getOperation(recovery, input.data.operationId);
}

export interface Tracking {
  operationId: string;
  scope: RecoveryScope;
  actions: OperationAction[];
}

export function requireTracking(recovery: Recovery, value: unknown): Tracking {
  const parsed = operationIdSchema.safeParse(value);
  if (!parsed.success)
    throw new PublishError(ErrorCode.MalformedRequest, 'expected one canonical operation ID');
  if (!recovery.scope || recovery.capabilities.mode !== 'write') unavailable();
  return {
    operationId: parsed.data,
    scope: recovery.scope,
    actions: recovery.capabilities.actions,
  };
}

/** Reserve before any business write. Only a definitive rejection may close
 * a lease here. Timeouts and other ambiguous errors are left for reconciliation. */
export async function publication<T extends object>(
  tracking: Tracking | undefined,
  action: OperationAction,
  write: (lease?: OperationLease) => Promise<T>,
) {
  if (!tracking) return write();
  const { scope, operationId, actions } = tracking;
  if (!actions.includes(action)) unavailable();
  const lease = await reserveOperation(scope, operationId, action).catch(operationFailure);
  try {
    return { ...(await write(lease)), operationId };
  } catch (error) {
    if (
      (error instanceof PublishError && error.code !== ErrorCode.InternalError) ||
      (error instanceof ManagementError && error.code !== 'RESULT_UNKNOWN')
    ) {
      const rejected = await failOperation(scope, lease, error.code).catch(operationFailure);
      if (rejected) throw error;
      // A lost acknowledgement can race with a successful commit, or with
      // withdrawal of its receipt. Do not tell clients to discard the ID.
    }
    operationFailure(error);
  }
}
