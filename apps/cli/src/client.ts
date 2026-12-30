import type { SiteBundle } from './site-bundle.js';
import { isDocumentId, isSiteId, siteAlias } from '@mote/core';
import {
  validateAccess,
  verifyReceipt,
  PUBLISH_PATH,
  SITE_PUBLISH_PATH,
  siteDeploymentPath,
  isSitePublishResult,
} from '@mote/protocol';

import { beginOperation } from './operation-client.js';
import type { Bundle } from './bundle.js';
import { CliError } from './errors.js';
import { apiOrigin } from './auth/urls.js';

export interface PublicationAccess {
  passwordMode: 'provided' | 'none' | 'pending' | 'generate';
  expiresAt?: string;
  expiresIn?: string;
  /** @internal Requires the tracked CLI or local MCP publication flow. */
  shareLink?: true;
  /** @internal */
  shareLinkExpiresAt?: string;
  /** @internal */
  shareLinkExpiresIn?: string;
}
interface Receipt {
  operationId?: string;
  access?: { mode: 'link' | 'pending' | 'password'; expiresAt: string | null };
  generatedPassword?: string;
  shareUrl?: string;
  shareLinkExpiresAt?: string | null;
}
const accessFields = ['access', 'generatedPassword', 'shareUrl', 'shareLinkExpiresAt'];
function attachManifest(form: FormData, manifest: object, options: PublishClientOptions) {
  const { access, password } = options;
  if ('access' in manifest || 'password' in manifest || (!access && password !== undefined))
    throw new CliError('Invalid access settings');
  if (access) {
    validateAccess(access, password);
    if (password !== undefined) form.append('password', password);
  }
  form.append('manifest', JSON.stringify(access ? { ...manifest, version: 2, access } : manifest));
  return Date.now();
}
function receipt(result: Receipt, options: PublishClientOptions, started: number): Receipt {
  if (!verifyReceipt(result, options.access, started, apiOrigin(options.apiUrl))) throw new Error();
  if (!result.access) return {};
  const { mode, expiresAt } = result.access;
  return {
    access: { mode, expiresAt },
    ...(result.generatedPassword ? { generatedPassword: result.generatedPassword } : {}),
    ...(result.shareUrl
      ? { shareUrl: result.shareUrl, shareLinkExpiresAt: result.shareLinkExpiresAt }
      : {}),
  };
}

export interface PublishResponse extends Receipt {
  id: string;
  url: string;
}

export interface PublishClientOptions {
  apiUrl: string;
  access?: PublicationAccess;
  password?: string;
  token?: string;
  headers?: Record<string, string>;
  authMode?: 'token' | 'oauth' | 'service';
  /** @internal The CLI and stdio server opt in after validating local input. */
  recovery?: {
    configPath?: string;
    projectRoot?: string;
    operationId?: string;
    warn?: (message: string) => void;
  };
  /** fetch override, for tests. */
  fetchImpl?: typeof fetch;
}

/** @internal Shared multipart encoder for new documents and replacements. */
export function documentForm(
  bundle: Bundle,
  options: PublishClientOptions,
): { form: FormData; started: number } {
  const form = new FormData();
  form.append(
    'document',
    new File([bundle.markdownBytes as Uint8Array<ArrayBuffer>], bundle.entryName, {
      type: 'text/markdown',
    }),
  );
  const started = attachManifest(form, bundle.manifest, options);
  for (const asset of bundle.assets) {
    form.append(
      asset.field,
      new File([asset.bytes as Uint8Array<ArrayBuffer>], asset.field, {
        type: asset.contentType,
      }),
    );
  }
  return { form, started };
}

/**
 * Uploads the bundle to the publish API (baseline §15–§17). The token is
 * sent only in the Authorization header — never in the URL, body, logs, or
 * error messages (baseline §21).
 */
export async function publishBundle(
  options: PublishClientOptions,
  bundle: Bundle,
): Promise<PublishResponse> {
  const { form, started } = documentForm(bundle, options);
  const operation = await beginOperation(options, { action: 'create-document' });
  const response = await upload(options, PUBLISH_PATH, form, operation);
  try {
    const raw: unknown = await response.json();
    const result = (operation ? operation.unwrap(raw) : raw) as PublishResponse;
    if (
      operation &&
      (Object.keys(result).some((key) => !['id', 'url', ...accessFields].includes(key)) ||
        result.url !== apiOrigin(options.apiUrl) + '/' + result.id)
    )
      throw new Error();
    const url = new URL(result.url);
    if (
      !isDocumentId(result.id) ||
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error();
    const confirmed = { id: result.id, url: result.url, ...receipt(result, options, started) };
    return operation ? operation.complete(confirmed) : confirmed;
  } catch {
    throw new CliError('invalid publish response; outcome unknown, upload was not retried');
  }
}

export interface SitePublishResult extends Receipt {
  customUrl?: string;
  siteId: string;
  url: string;
  deploymentId: string;
  version: number;
}

/** @internal */
export function appendSiteFiles(form: FormData, bundle: SiteBundle) {
  for (const file of bundle.files) {
    form.append(
      file.field,
      new File([file.bytes as Uint8Array<ArrayBuffer>], file.field, { type: file.contentType }),
    );
  }
}

export async function publishSite(
  options: PublishClientOptions,
  bundle: SiteBundle,
  siteId?: string,
  subdomain?: string,
): Promise<SitePublishResult> {
  if (siteId !== undefined && options.access)
    throw new CliError('Change existing access settings in Admin');
  // An explicit target must never fall back to creating another site.
  if (siteId !== undefined && !isSiteId(siteId)) throw new CliError('Invalid site ID');
  const label = subdomain === undefined ? undefined : siteAlias(subdomain);
  if (label === null || (label && siteId !== undefined) || 'subdomain' in bundle.manifest)
    throw new CliError('Invalid subdomain or conflicting update target');
  const form = new FormData();
  const started = attachManifest(form, { ...bundle.manifest, subdomain: label }, options);
  appendSiteFiles(form, bundle);
  const path = siteId === undefined ? SITE_PUBLISH_PATH : siteDeploymentPath(siteId);
  const operation = await beginOperation(options, {
    action: siteId ? 'deploy-site' : 'create-site',
    id: siteId,
  });
  const response = await upload(options, path, form, operation, Boolean(label));
  try {
    const raw: unknown = await response.json();
    const result: unknown = operation ? operation.unwrap(raw) : raw;
    if (
      !isSitePublishResult(result) ||
      (operation &&
        (Object.keys(result).some(
          (key) =>
            !['siteId', 'url', 'deploymentId', 'version', 'customUrl', ...accessFields].includes(
              key,
            ),
        ) ||
          result.url !== 'https://' + result.siteId + '.' + new URL(options.apiUrl).hostname)) ||
      (siteId === undefined ? result.version !== 1 : result.siteId !== siteId || result.version < 2)
    )
      throw new Error();
    const { url, customUrl, deploymentId, version } = result;
    if (label && (!customUrl || new URL(customUrl).hostname.split('.')[0] !== label))
      throw new Error();
    if (!siteId && !label && customUrl) throw new Error();
    if (
      customUrl &&
      new URL(options.apiUrl).protocol === 'https:' &&
      new URL(url).hostname !== result.siteId + '.' + new URL(options.apiUrl).hostname
    )
      throw new Error();
    const confirmed = {
      ...receipt(result, options, started),
      siteId: result.siteId,
      url,
      deploymentId,
      version,
      ...(customUrl ? { customUrl } : {}),
    };
    return operation ? operation.complete(confirmed) : confirmed;
  } catch {
    throw new CliError(
      'invalid site response; outcome unknown, upload was not retried' +
        (label ? '. Check Admin before publishing again.' : ''),
    );
  }
}

async function upload(
  options: PublishClientOptions,
  path: string,
  form: FormData,
  operation: Awaited<ReturnType<typeof beginOperation>>,
  requestingAlias = false,
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const api = apiOrigin(
    options.apiUrl,
    options.authMode === 'oauth' || options.authMode === 'service',
  );
  const url = api + (operation?.path ?? path);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        ...(options.headers ?? { Authorization: `Bearer ${options.token ?? ''}` }),
        ...operation?.headers,
      },
      body: form,
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
    });
  } catch {
    throw new CliError('network error while publishing; outcome unknown, upload was not retried');
  }

  if (response.status !== 201) {
    if (operation) {
      const raw: unknown = await response.json().catch(() => null);
      const rejection = await operation.reject(response.status, raw);
      if (rejection) {
        if (requestingAlias && rejection === 'CONFLICT')
          throw new CliError('HTTP 409: subdomain unavailable. No site was created.');
        throw new CliError(
          'HTTP ' +
            response.status +
            ' (' +
            rejection +
            '). Publication rejected. Nothing was committed.',
        );
      }
      if (response.status !== 401)
        throw new CliError(
          'HTTP ' +
            response.status +
            '. Check the original operation and pending records before proceeding. Upload was not retried.',
        );
    }
    // Never echo untrusted server errors that may reflect authentication headers.
    if (response.status === 401)
      throw new CliError(
        options.authMode === 'oauth'
          ? 'UNAUTHORIZED: run mote auth login; upload was not retried'
          : 'UNAUTHORIZED: check the configured publishing credentials',
      );
    if (path !== PUBLISH_PATH && (response.status === 408 || response.status >= 500)) {
      throw new CliError(
        `HTTP ${response.status}, site publication outcome unknown. Upload was not retried.`,
      );
    }
    if (requestingAlias && response.status === 409)
      throw new CliError('HTTP 409: subdomain unavailable. No site was created.');
    if (requestingAlias && (response.status === 403 || response.status === 422))
      throw new CliError(
        'HTTP ' +
          response.status +
          ': check subdomain support and permissions on this instance. Upload was not retried.',
      );
    throw new CliError(`publish failed: HTTP ${response.status}; upload was not retried`);
  }

  return response;
}
