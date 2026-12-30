import { randomUUID } from 'node:crypto';
import { aliasHostname, isSiteId } from '@mote/core';
import {
  accessMode,
  deadline,
  ERROR_HTTP_STATUS,
  documentCapabilitiesSchema,
  DOCUMENT_VERSIONS_PATH,
  ErrorCode,
  OPERATION_HEADER,
  OPERATIONS_PATH,
  operationCapabilitiesSchema,
  operationIdSchema,
  operationPath,
  operationStatusSchema,
  receiptShape,
  requestShareLinkCapabilities,
  type OperationAction,
  type OperationStatus,
  type OperationReceipt,
} from '@mote/protocol';
import { apiOrigin } from './auth/urls.js';
import type { PublishClientOptions } from './client.js';
import { CliError } from './errors.js';
import {
  forgetOperation,
  pendingRecord,
  recordOperation,
  targetDigest,
  type PendingRecord,
} from './operation-store.js';

/** @internal */
export class OperationError extends CliError {
  constructor(
    readonly code:
      'OPERATION_UNAVAILABLE' | ErrorCode | 'OPERATION_UNCONFIRMED' | 'OPERATION_STORAGE',
    message: string,
  ) {
    super(message);
  }
}
function unavailable() {
  return new OperationError(
    'OPERATION_UNAVAILABLE',
    'Cannot verify publication recovery on this instance. Check your login and server support. No upload attempted.',
  );
}
function invalidResult() {
  return new OperationError(
    'OPERATION_UNCONFIRMED',
    'Cannot confirm this operation. Keep its ID and verify with the original account. Do not resubmit.',
  );
}
function instance(options: PublishClientOptions) {
  const apiUrl = apiOrigin(
    options.apiUrl,
    options.authMode === 'oauth' || options.authMode === 'service',
  );
  return { apiUrl, configPath: options.recovery?.configPath };
}

function refusal(raw: unknown) {
  if (!raw || typeof raw !== 'object' || !('error' in raw) || Object.keys(raw).length !== 1) return;
  const error = raw.error;
  if (!error || typeof error !== 'object' || Object.keys(error).length !== 2) return;
  if (!('code' in error) || typeof error.code !== 'string') return;
  if (!('message' in error) || typeof error.message !== 'string') return;
  return { code: error.code, message: error.message };
}

/** @internal */
export function isPublicationError(code: string): code is ErrorCode {
  return Object.hasOwn(ERROR_HTTP_STATUS, code);
}

// Probing and querying are independent, small authenticated POST requests. A status
// query never depends on the current ability to submit new writes.
async function post(options: PublishClientOptions, operationId?: string, versions = false) {
  const { apiUrl } = instance(options);
  const id = operationId ?? options.recovery?.operationId;
  if (id && apiUrl.includes(id)) throw invalidResult();
  const headers = options.headers ?? { Authorization: 'Bearer ' + (options.token ?? '') };
  try {
    const response = await (options.fetchImpl ?? fetch)(
      apiUrl + (versions ? DOCUMENT_VERSIONS_PATH : OPERATIONS_PATH),
      {
        method: 'POST',
        redirect: 'error',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(
          operationId ? { action: 'status', operationId } : { action: 'capabilities' },
        ),
        signal: AbortSignal.timeout(15000),
      },
    );
    if (response.status === 401 || response.status === 403)
      throw new OperationError(
        'OPERATION_UNAVAILABLE',
        response.status === 401
          ? 'UNAUTHORIZED: check the original publishing credentials.'
          : 'FORBIDDEN: check the original publishing identity and permissions.',
      );
    const raw: unknown = await response.json();
    if (response.status === 200) return raw;
    if (!operationId && (response.status === 400 || response.status === 404)) {
      const error = refusal(raw);
      if (
        error?.code ===
          (response.status === 400 ? ErrorCode.MalformedRequest : ErrorCode.NotFound) &&
        error.message === 'not found'
      )
        return { mode: 'off', actions: [], retentionDays: 30 };
    }
  } catch (error) {
    if (error instanceof OperationError) throw error;
  }
  throw operationId ? invalidResult() : unavailable();
}

type Target = {
  action: OperationAction;
  id?: string;
  deploymentId?: string;
  version?: number;
  revision?: number;
};
function target(input: Target, access: PublishClientOptions['access']) {
  if (input.action === 'update-document' || input.action === 'rollback-document')
    return targetDigest(input.id, input.revision! + 1, input.version);
  if (input.action === 'create-document' || input.action === 'create-site') {
    const mode = access ? accessMode(access) : 'link';
    const generated = access?.passwordMode === 'generate';
    if (access?.expiresIn) return targetDigest(mode, generated, 'relative', deadline(access, 0));
    return targetDigest(
      mode,
      generated,
      'absolute',
      access?.expiresAt ? Date.parse(access.expiresAt) : null,
    );
  }
  return input.action === 'promote-draft'
    ? targetDigest(input.id, input.deploymentId, input.version, input.revision! + 1)
    : targetDigest(input.id);
}

function matches(record: PendingRecord, receipt: OperationReceipt) {
  if (record.action === 'update-document' || record.action === 'rollback-document')
    return (
      record.target ===
      targetDigest(
        receipt.id,
        receipt.revision,
        record.action === 'rollback-document' ? receipt.version : undefined,
      )
    );
  if (record.action === 'promote-draft')
    return (
      record.target ===
      targetDigest(receipt.siteId, receipt.deploymentId, receipt.version, receipt.revision)
    );
  if (record.action === 'deploy-site' || record.action === 'save-draft')
    return record.target === targetDigest(receipt.siteId);
  const mode = receipt.access?.mode ?? 'link';
  const generated = !!receipt.generatedPasswordLost;
  const expiry = receipt.access?.expiresAt ? Date.parse(receipt.access.expiresAt) : null;
  if (record.target === targetDigest(mode, generated, 'absolute', expiry)) return true;
  if (!expiry) return false;
  // A timed-out upload can still commit during the server's 15-minute lease.
  // Check only whole-minute durations within admission, lease and clock bounds.
  const elapsed = expiry - Date.parse(record.createdAt);
  const minute = 60_000;
  const skew = 30_000;
  const maxDelay = minute + 15 * minute + skew;
  for (
    let duration = Math.ceil((elapsed - maxDelay) / minute) * minute;
    duration <= elapsed + skew;
    duration += minute
  ) {
    if (record.target === targetDigest(mode, generated, 'relative', duration)) return true;
  }
  return false;
}

/** @internal Prepare after validation, immediately before the single authorized write. */
export async function beginOperation(options: PublishClientOptions, input: Target) {
  const tracking = options.recovery;
  if (options.access?.shareLink) {
    if (
      !tracking ||
      options.authMode !== 'oauth' ||
      !options.headers ||
      (input.action !== 'create-document' && input.action !== 'create-site')
    )
      throw new CliError('One-click share links require a tracked creation with owner OAuth.');
    const capability = await requestShareLinkCapabilities(options);
    const kind = input.action === 'create-document' ? 'document' : 'site';
    if (capability.mode !== 'write' || !capability.create.includes(kind))
      throw new CliError(
        'One-click share links are unavailable for this publication. No upload attempted.',
      );
  }
  if (!tracking) return;
  if (
    tracking.operationId !== undefined &&
    !operationIdSchema.safeParse(tracking.operationId).success
  )
    throw unavailable();
  const versions = input.action === 'update-document' || input.action === 'rollback-document';
  const probe = (versions ? documentCapabilitiesSchema : operationCapabilitiesSchema).safeParse(
    await post(options, undefined, versions),
  );
  if (!probe.success) throw unavailable();
  if (probe.data.mode === 'off' && !tracking.operationId && !options.access?.shareLink) {
    tracking.warn?.(
      'This instance cannot recover publication results. The upload will be untracked.',
    );
    return;
  }
  if (probe.data.mode !== 'write' || !probe.data.actions.some((a) => a === input.action))
    throw unavailable();
  const scope = instance(options);
  const operationId = tracking.operationId ?? randomUUID();
  const path = operationPath(input.action, input.id);
  const record = await recordOperation(
    scope,
    { operationId, action: input.action, target: target(input, options.access) },
    tracking.projectRoot,
  ).catch((error: CliError) => {
    throw new OperationError('OPERATION_STORAGE', error.message);
  });
  async function finish() {
    await forgetOperation(scope, record).catch(() => {
      // The receipt, including a once-only generated password, still has to be delivered.
      tracking?.warn?.(
        'Could not clear the local pending record. Verify its status before further changes.',
      );
    });
  }
  return {
    path,
    headers: { [OPERATION_HEADER]: operationId },
    unwrap(value: unknown) {
      if (!value || typeof value !== 'object' || !('operationId' in value)) throw invalidResult();
      const { operationId: echo, ...result } = value;
      if (
        echo !== operationId ||
        ('access' in result && !receiptShape.access.safeParse(result.access).success)
      )
        throw invalidResult();
      return result;
    },
    async complete<T extends object>(result: T) {
      await finish();
      return { ...result, operationId };
    },
    async reject(status: number, raw: unknown) {
      const code = refusal(raw)?.code;
      // Only a recognized, definite refusal can settle this attempt. In
      // particular an auth failure, malformed reply or timeout remains pending.
      if (typeof code !== 'string' || status === 401 || status === 403 || status >= 500) return;
      if (
        (isPublicationError(code) && ERROR_HTTP_STATUS[code] === status) ||
        (status === 409 && ['REVISION_CONFLICT', 'STATE_CONFLICT', 'DRAFT_STALE'].includes(code)) ||
        (status === 404 && code === 'TARGET_UNAVAILABLE') ||
        (status === 400 && code === 'INVALID_ARGUMENT')
      ) {
        await finish();
        if (code === ErrorCode.OperationIdReused)
          throw new OperationError(
            'OPERATION_ID_REUSED',
            'Operation ID already used. Check the original operation without resubmitting. Its receipt may belong to a different request.',
          );
        return code;
      }
    },
  };
}

function verifyStatus(api: string, result: OperationStatus, record?: PendingRecord) {
  if (result.status === 'unknown') return;
  if (record && result.action !== record.action) throw invalidResult();
  if (result.status !== 'committed' || !result.receipt) return;
  const { receipt, current } = result;
  const { siteId, deploymentId, url } = receipt;
  const domain = new URL(api).hostname;
  if (record && !matches(record, receipt)) throw invalidResult();
  if (
    url !== undefined &&
    url !== (siteId ? 'https://' + siteId + '.' + domain : api + '/' + receipt.id)
  )
    throw invalidResult();
  if (current?.customUrl) {
    const host = aliasHostname(new URL(current.customUrl).hostname.split('.')[0], domain);
    if (!host || current.customUrl !== 'https://' + host) throw invalidResult();
  }
  if (current?.previewUrl) {
    const ref = current.previewUrl.slice(-20);
    if (
      !isSiteId(ref) ||
      ref === siteId ||
      ref === deploymentId ||
      current.previewUrl !== 'https://admin.' + domain + '/#draft=' + ref
    )
      throw invalidResult();
  }
}

/** @internal */
export async function queryOperation(
  options: PublishClientOptions,
  operationId: string,
): Promise<OperationStatus> {
  if (!operationIdSchema.safeParse(operationId).success) throw invalidResult();
  const scope = instance(options);
  const record = await pendingRecord(scope, operationId);
  const versions = record?.action === 'update-document' || record?.action === 'rollback-document';
  const parsed = operationStatusSchema.safeParse(await post(options, operationId, versions));
  if (!parsed.success || parsed.data.operationId !== operationId) throw invalidResult();
  const result = parsed.data;
  verifyStatus(scope.apiUrl, result, record);
  if (record && (result.status === 'committed' || result.status === 'failed'))
    await forgetOperation(scope, record);
  return result;
}
