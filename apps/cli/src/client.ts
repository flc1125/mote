import type { SiteBundle } from './site-bundle.js';
import { isSiteId } from '@mote/core';
import {
  PUBLISH_PATH,
  SITE_PUBLISH_PATH,
  siteDeploymentPath,
  isSitePublishResult,
} from '@mote/protocol';

import type { Bundle } from './bundle.js';
import { CliError } from './errors.js';
import { apiOrigin } from './auth/urls.js';

export interface PublishResponse {
  id: string;
  url: string;
}

export interface PublishClientOptions {
  apiUrl: string;
  token?: string;
  headers?: Record<string, string>;
  authMode?: 'token' | 'oauth' | 'service';
  /** fetch override, for tests. */
  fetchImpl?: typeof fetch;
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
  const form = new FormData();
  form.append(
    'document',
    new File([bundle.markdownBytes as Uint8Array<ArrayBuffer>], bundle.entryName, {
      type: 'text/markdown',
    }),
  );
  form.append('manifest', JSON.stringify(bundle.manifest));
  for (const asset of bundle.assets) {
    form.append(
      asset.field,
      new File([asset.bytes as Uint8Array<ArrayBuffer>], asset.field, {
        type: asset.contentType,
      }),
    );
  }
  const response = await upload(options, PUBLISH_PATH, form);
  try {
    const result = (await response.json()) as PublishResponse;
    const url = new URL(result.url);
    if (
      !/^[A-Za-z0-9_-]{16}$/.test(result.id) ||
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error();
    return { id: result.id, url: result.url };
  } catch {
    throw new CliError('invalid publish response; outcome unknown, upload was not retried');
  }
}

export interface SitePublishResult {
  siteId: string;
  url: string;
  deploymentId: string;
  version: number;
}

export async function publishSite(
  options: PublishClientOptions,
  bundle: SiteBundle,
  siteId?: string,
): Promise<SitePublishResult> {
  // An explicit target must never fall back to creating another site.
  if (siteId !== undefined && !isSiteId(siteId)) throw new CliError('Invalid site ID');
  const form = new FormData();
  form.append('manifest', JSON.stringify(bundle.manifest));
  for (const file of bundle.files) {
    form.append(
      file.field,
      new File([file.bytes as Uint8Array<ArrayBuffer>], file.field, { type: file.contentType }),
    );
  }
  const path = siteId === undefined ? SITE_PUBLISH_PATH : siteDeploymentPath(siteId);
  const response = await upload(options, path, form);
  try {
    const result: unknown = await response.json();
    if (
      !isSitePublishResult(result) ||
      (siteId === undefined ? result.version !== 1 : result.siteId !== siteId || result.version < 2)
    )
      throw new Error();
    const { url, deploymentId, version } = result;
    return { siteId: result.siteId, url, deploymentId, version };
  } catch {
    throw new CliError('invalid site response; outcome unknown, upload was not retried');
  }
}

async function upload(
  options: PublishClientOptions,
  path: string,
  form: FormData,
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const api = apiOrigin(
    options.apiUrl,
    options.authMode === 'oauth' || options.authMode === 'service',
  );
  const url = `${api}${path}`;

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: options.headers ?? { Authorization: `Bearer ${options.token ?? ''}` },
      body: form,
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
    });
  } catch {
    throw new CliError('network error while publishing; outcome unknown, upload was not retried');
  }

  if (response.status !== 201) {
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
    throw new CliError(`publish failed: HTTP ${response.status}; upload was not retried`);
  }

  return response;
}
