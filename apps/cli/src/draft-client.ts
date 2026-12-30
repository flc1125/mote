import { aliasHostname, isSiteDomain, isSiteId } from '@mote/core';
import {
  draftDiscardedSchema,
  draftListSchema,
  draftLiveSchema,
  draftRequest,
  draftSavedSchema,
  isSiteUpload,
  MANAGEMENT_PATH,
  ManagementError,
  managementResponseError,
  siteDraftPath,
  type DraftRequest,
  type DraftResult,
  type DraftSaved,
} from '@mote/protocol';
import { beginOperation, isPublicationError, OperationError } from './operation-client.js';
import { apiOrigin } from './auth/urls.js';
import { appendSiteFiles, type PublishClientOptions } from './client.js';
import type { SiteBundle } from './site-bundle.js';

type Save = { action: 'save-draft'; id: string; bundle: SiteBundle };

function requireReceipt(condition: unknown): asserts condition {
  if (!condition) throw new ManagementError('RESULT_UNKNOWN');
}

function verifyPreview(url: string, domain: string, siteId: string, deploymentId: string) {
  const ref = url.slice(-20);
  requireReceipt(
    isSiteId(ref) &&
      ref !== siteId &&
      ref !== deploymentId &&
      url === 'https://admin.' + domain + '/#draft=' + ref,
  );
}

function receipt(
  input: Save | DraftRequest,
  raw: unknown,
  domain: string,
): DraftSaved | DraftResult {
  if (input.action === 'save-draft') {
    const saved = draftSavedSchema.parse(raw);
    requireReceipt(
      saved.siteId === input.id &&
        saved.liveVersion === saved.baseVersion &&
        saved.version > saved.baseVersion,
    );
    verifyPreview(saved.previewUrl, domain, input.id, saved.deploymentId);
    return saved;
  }
  const value =
    input.action === 'list-drafts'
      ? draftListSchema.parse(raw)
      : input.action === 'promote-draft'
        ? draftLiveSchema.parse(raw)
        : draftDiscardedSchema.parse(raw);
  requireReceipt(value.siteId === input.id);
  if (value.status !== 'discarded') {
    requireReceipt(value.url === 'https://' + input.id + '.' + domain);
    if (value.customUrl !== undefined) {
      const host = aliasHostname(new URL(value.customUrl).hostname.split('.')[0], domain);
      requireReceipt(host && value.customUrl === 'https://' + host);
    }
    requireReceipt(value.access.expiresAt !== null || !value.expired);
  }
  if (value.status === 'drafts') {
    requireReceipt(input.action === 'list-drafts');
    let before = input.before ?? Infinity;
    const ids = new Set<string>();
    for (const item of value.items) {
      requireReceipt(
        item.version < before &&
          item.version !== value.liveVersion &&
          item.version > item.baseVersion &&
          !ids.has(item.deploymentId),
      );
      ids.add(item.deploymentId);
      before = item.version;
      if (item.previewUrl !== undefined) {
        requireReceipt(value.state === 'active' && !item.cleanupPending);
        verifyPreview(item.previewUrl, domain, input.id, item.deploymentId);
      }
    }
    requireReceipt(value.nextBefore === null || value.nextBefore === value.items.at(-1)?.version);
  } else {
    requireReceipt(
      input.action !== 'list-drafts' &&
        value.revision === input.revision + 1 &&
        value.deploymentId === input.deploymentId &&
        value.version === input.version,
    );
  }
  return value;
}

/** @internal Owner operations are single-attempt and never use a publish endpoint. */
export async function requestDraft(
  options: PublishClientOptions,
  request: Save | DraftRequest,
): Promise<(DraftSaved | DraftResult) & { operationId?: string }> {
  if (options.authMode !== 'oauth' || !options.headers) throw new ManagementError('FORBIDDEN');
  const url = new URL(apiOrigin(options.apiUrl, true));
  if (url.port || !isSiteDomain(url.hostname) || options.access || options.password !== undefined)
    throw new ManagementError('INVALID_ARGUMENT');

  const headers = { ...options.headers };
  let path: string, body: FormData | string;
  if (request.action === 'save-draft') {
    const { id, bundle } = request;
    if (!isSiteId(id) || 'subdomain' in bundle.manifest || !isSiteUpload(bundle.manifest))
      throw new ManagementError('INVALID_ARGUMENT');
    path = siteDraftPath(id);
    body = new FormData();
    body.append('manifest', JSON.stringify(bundle.manifest));
    appendSiteFiles(body, bundle);
  } else {
    const parsed = draftRequest.safeParse(request);
    if (!parsed.success) throw new ManagementError('INVALID_ARGUMENT');
    path = MANAGEMENT_PATH;
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(parsed.data);
  }
  const operation =
    request.action === 'save-draft' || request.action === 'promote-draft'
      ? await beginOperation(options, request)
      : undefined;
  try {
    const save = request.action === 'save-draft';
    const response = await (options.fetchImpl ?? fetch)(url.origin + (operation?.path ?? path), {
      method: 'POST',
      redirect: 'error',
      headers: { ...headers, ...operation?.headers },
      body,
      signal: AbortSignal.timeout(save ? 60000 : 30000),
    });
    const raw: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      if (operation && response.status !== 401 && response.status !== 403) {
        const code = await operation.reject(response.status, raw);
        if (!code) throw new ManagementError('RESULT_UNKNOWN');
        if (isPublicationError(code))
          throw new OperationError(
            code,
            'Draft request rejected (' + code + '). Nothing was committed.',
          );
      }
      throw managementResponseError(response.status, raw);
    }
    requireReceipt(response.status === (save ? 201 : 200));
    const result = receipt(request, operation ? operation.unwrap(raw) : raw, url.hostname);
    return operation ? operation.complete(result) : result;
  } catch (error) {
    if (error instanceof ManagementError || error instanceof OperationError) throw error;
    throw new ManagementError('RESULT_UNKNOWN');
  }
}
