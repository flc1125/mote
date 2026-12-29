import { isSiteDomain, siteAlias } from '@mote/core';
import { deadline } from './access.js';
import {
  checkSchema,
  MANAGEMENT_PATH,
  ManagementError,
  managementStatuses,
  managementRequest,
  settingsSchema,
  type ManagementCode,
  type ManagementRequest,
  type ManagementResult,
  type PublicationSettings,
} from './management.js';

export interface ManagementOptions {
  apiUrl: string;
  authMode?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

function requireReceipt(condition: unknown): asserts condition {
  if (!condition) throw new ManagementError('RESULT_UNKNOWN');
}

function checkEffect(input: ManagementRequest, value: PublicationSettings, started: number) {
  const { mode, expiresAt } = value.access;
  const { action } = input;
  if (action === 'settings') {
    requireReceipt(value.changed === undefined);
  } else if ('revision' in input) {
    requireReceipt(
      value.changed !== undefined && value.revision === input.revision + Number(value.changed),
    );
  }
  requireReceipt((action === 'generate') === (value.generatedPassword !== undefined));
  switch (action) {
    case 'generate':
    case 'password':
    case 'revoke':
      requireReceipt(value.changed && mode === 'password');
      break;
    case 'lock':
      requireReceipt(mode === 'pending');
      break;
    case 'remove-password':
      requireReceipt(mode === 'link');
      break;
    case 'set-subdomain':
      requireReceipt(value.subdomain === siteAlias(input.subdomain));
      break;
    case 'remove-subdomain':
      requireReceipt(value.subdomain === null);
      break;
    case 'clear-expiry':
      requireReceipt(expiresAt === null);
      break;
    case 'expiry': {
      const requested = deadline(input, started)!;
      const time = Date.parse(expiresAt ?? '');
      requireReceipt(
        input.expiresAt !== undefined
          ? time === requested
          : time >= requested - 30000 && time <= deadline(input)! + 30000,
      );
    }
  }
}

function receipt(
  input: ManagementRequest,
  raw: unknown,
  origin: URL,
  started: number,
): ManagementResult {
  if (input.action === 'check-subdomain') {
    const data = checkSchema.parse(raw);
    requireReceipt(data.subdomain === siteAlias(input.subdomain));
    return data;
  }
  const data = settingsSchema.parse(raw);
  requireReceipt(data.id === input.id && data.kind === input.kind);
  if (input.kind === 'document') {
    requireReceipt(
      data.url === origin.origin + '/' + input.id &&
        data.version === undefined &&
        data.subdomain === undefined &&
        data.customUrl === undefined,
    );
  } else {
    requireReceipt(
      data.url === 'https://' + input.id + '.' + origin.hostname &&
        data.version !== undefined &&
        data.subdomain !== undefined,
    );
    const alias = data.subdomain;
    requireReceipt(
      alias === null
        ? data.customUrl === undefined
        : siteAlias(alias) === alias &&
            data.customUrl === 'https://' + alias + '.' + origin.hostname,
    );
  }
  const end = data.access.expiresAt;
  requireReceipt(end === null ? !data.expired : new Date(end).toISOString() === end);
  checkEffect(input, data, started);
  return data;
}

export function managementResponseError(status: number, value: unknown): ManagementError {
  const code = (value as { error?: { code?: unknown } } | null)?.error?.code;
  if (typeof code === 'string' && Object.hasOwn(managementStatuses, code)) {
    const known = code as ManagementCode;
    return new ManagementError(managementStatuses[known] === status ? known : 'RESULT_UNKNOWN');
  }
  // Access and older instances can reject the request before it reaches management.
  if (status === 401 && code === undefined) return new ManagementError('UNAUTHORIZED');
  if (status === 403 && code === undefined) return new ManagementError('FORBIDDEN');
  if (
    (status === 404 && (code === undefined || code === 'NOT_FOUND')) ||
    (status === 400 && code === 'MALFORMED_REQUEST')
  )
    return new ManagementError('MANAGEMENT_UNAVAILABLE');
  return new ManagementError('RESULT_UNKNOWN');
}

// CLI and local stdio share the same authenticated, single-attempt REST client.
// A response body is untrusted, including diagnostic text from older instances.
export async function requestManagement(
  options: ManagementOptions,
  request: ManagementRequest,
): Promise<ManagementResult> {
  const parsed = managementRequest.safeParse(request);
  if (!parsed.success) throw new ManagementError('INVALID_ARGUMENT');
  return postManagement(options, parsed.data, (raw, url, started) =>
    receipt(parsed.data, raw, url, started),
  );
}
export async function postManagement<T>(
  options: ManagementOptions,
  body: unknown,
  verify: (raw: unknown, url: URL, started: number) => T,
): Promise<T> {
  if (options.authMode !== 'oauth' || !options.headers) throw new ManagementError('FORBIDDEN');
  const url = new URL(options.apiUrl);
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !isSiteDomain(url.hostname)
  )
    throw new ManagementError('INVALID_ARGUMENT');
  const started = Date.now();
  try {
    const response = await (options.fetchImpl ?? fetch)(url.origin + MANAGEMENT_PATH, {
      method: 'POST',
      redirect: 'error',
      headers: { ...options.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    const raw: unknown = await response.json().catch(() => null);
    if (!response.ok) throw managementResponseError(response.status, raw);
    requireReceipt(response.status === 200);
    return verify(raw, url, started);
  } catch (error) {
    if (error instanceof ManagementError) throw error;
    throw new ManagementError('RESULT_UNKNOWN');
  }
}
