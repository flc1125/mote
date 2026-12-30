import {
  DOCUMENT_HEADER,
  DOCUMENT_VERSIONS_PATH,
  REVISION_HEADER,
  documentCapabilitiesSchema,
  documentHistorySchema,
  documentReceiptSchema,
  documentIdSchema,
  type DocumentHistory,
} from '@mote/protocol';
import type { Bundle } from './bundle.js';
import { documentForm, type PublishClientOptions } from './client.js';
import { apiOrigin } from './auth/urls.js';
import { CliError } from './errors.js';
import { beginOperation } from './operation-client.js';

function origin(options: PublishClientOptions) {
  if (options.authMode !== 'oauth' || !options.headers)
    throw new CliError('Document management requires owner OAuth.');
  return apiOrigin(options.apiUrl, true);
}
async function query(options: PublishClientOptions, body: object) {
  const url = origin(options) + DOCUMENT_VERSIONS_PATH;
  const response = await (options.fetchImpl ?? fetch)(url, {
    method: 'POST',
    redirect: 'error',
    headers: { ...options.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  if (response?.status !== 200)
    throw new CliError(
      'Cannot read document versions. Verify owner login, target and server support.',
    );
  return response.json().catch(() => null) as Promise<unknown>;
}
export async function requireDocumentUpdates(options: PublishClientOptions) {
  const parsed = documentCapabilitiesSchema.safeParse(
    await query(options, { action: 'capabilities' }),
  );
  if (!parsed.success || !parsed.data.actions.includes('update-document'))
    throw new CliError('Document updates are unavailable. No upload attempted.');
}
/** @internal */
export async function documentVersions(
  options: PublishClientOptions,
  documentId: string,
  before?: number,
): Promise<DocumentHistory> {
  if (!documentIdSchema.safeParse(documentId).success) throw new CliError('Invalid document ID.');
  const parsed = documentHistorySchema.safeParse(
    await query(options, { action: 'list', documentId, before }),
  );
  if (!parsed.success || parsed.data.id !== documentId)
    throw new CliError('Could not verify the document history.');
  return parsed.data;
}

/** @internal */
export async function writeDocumentVersion(
  options: PublishClientOptions,
  history: DocumentHistory,
  revision: number,
  input: Bundle | number,
) {
  const api = origin(options);
  const { id, currentVersion, access } = history;
  const rollback = typeof input === 'number';
  const action = rollback ? 'rollback-document' : 'update-document';
  if (
    options.access ||
    options.password !== undefined ||
    history.revision !== revision ||
    history.state !== 'active' ||
    !history.actions.includes(action) ||
    (rollback && (!Number.isSafeInteger(input) || input < 1 || input === currentVersion))
  )
    throw new CliError(
      'Review the current document, revision and available actions before continuing.',
    );
  const body = rollback ? JSON.stringify({ version: input }) : documentForm(input, options).form;
  const operation = await beginOperation(options, {
    action,
    id,
    revision,
    version: rollback ? input : undefined,
  });
  if (!operation) throw new CliError('Document updates require publication recovery.');
  const response = await (options.fetchImpl ?? fetch)(api + operation.path, {
    method: 'POST',
    redirect: 'error',
    headers: {
      ...options.headers,
      ...operation.headers,
      [DOCUMENT_HEADER]: id,
      [REVISION_HEADER]: String(revision),
      ...(rollback ? { 'Content-Type': 'application/json' } : {}),
    },
    body,
    signal: AbortSignal.timeout(60000),
  }).catch(() => null);
  const raw = await response?.json().catch(() => null);
  if (response && response.status !== 200) {
    const rejection = await operation.reject(response.status, raw);
    if (rejection)
      throw new CliError(
        rejection + ' — document change refused. Refresh the history before continuing.',
      );
  }
  const parsed = documentReceiptSchema.safeParse(raw);
  if (
    response?.status !== 200 ||
    !parsed.success ||
    parsed.data.id !== id ||
    parsed.data.url !== api + '/' + id ||
    parsed.data.revision !== revision + 1 ||
    parsed.data.previousVersion !== currentVersion ||
    (rollback ? parsed.data.version !== input : parsed.data.version <= currentVersion) ||
    parsed.data.access.mode !== access.mode ||
    parsed.data.access.expiresAt !== access.expiresAt
  )
    throw new CliError(
      'Unconfirmed document change. Check mote operation pending and status. Do not resubmit.',
    );
  operation.unwrap(parsed.data);
  return operation.complete(parsed.data);
}
