import { extractDocumentTitle } from '@mote/core';
import {
  documentReceiptSchema,
  documentQuerySchema,
  documentWriteInput,
  documentRollbackInput,
  operationPath,
  ErrorCode,
  OPERATION_HEADER,
  DOCUMENT_HEADER,
  REVISION_HEADER,
  DOCUMENT_VERSIONS_PATH,
  type DocumentAction,
} from '@mote/protocol';
import {
  DocumentConflict,
  MissingDocument,
  documentWriteHead,
  listDocumentVersions,
  switchDocumentVersion,
  type DocumentScope,
} from '@mote/storage';
import type { Env } from './index.js';
import {
  publicationForm,
  commitBundle,
  takeAccess,
  prepareBundle,
  PublishError,
} from './publish.js';
import { readMessage } from './read-message.js';
import { getOperation, publication, requireTracking, type Recovery } from './recovery.js';

const invalid = () =>
  new PublishError(ErrorCode.MalformedRequest, 'invalid document version request');
function unavailable(): never {
  throw new PublishError(ErrorCode.Forbidden, 'document versions unavailable');
}
async function body(request: Request) {
  if (
    request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
  )
    throw invalid();
  return readMessage(request, 1024).catch(() => {
    throw invalid();
  });
}
function failure(error: unknown): never {
  if (error instanceof MissingDocument)
    throw new PublishError(ErrorCode.NotFound, 'document version unavailable');
  if (error instanceof DocumentConflict)
    throw new PublishError(
      ErrorCode.Conflict,
      'document changed or unavailable, review current settings',
    );
  throw error;
}

export async function writeDocument(
  env: Pick<Env, 'DOCUMENTS'>,
  scope: DocumentScope | undefined,
  recovery: Recovery,
  target: { documentId: string; revision: number; operationId: string },
  content: () => Promise<number | FormData>,
  action: DocumentAction,
  source: 'rest' | 'mcp-http',
) {
  if (!scope?.writable) unavailable();
  const { documentId: id, revision, operationId } = target;
  const tracking = { ...requireTracking(recovery, operationId), actions: [action] };
  const result = await publication(tracking, action, async (lease) => {
    if (!lease) unavailable();
    try {
      await documentWriteHead(scope, id, revision);
      const data = await content();
      if (typeof data === 'number') {
        if (action !== 'rollback-document') throw invalid();
        return await switchDocumentVersion(scope, id, revision, lease, data);
      }
      if (action !== 'update-document' || data.getAll('document').length !== 1) throw invalid();
      await takeAccess(data, { update: true });
      const bundle = await prepareBundle(data, env.DOCUMENTS, undefined, id);
      const { entryName, markdownBytes, assets } = bundle;
      const createdAt = new Date().toISOString();
      return await switchDocumentVersion(scope, id, revision, lease, {
        metadata: {
          id,
          title: extractDocumentTitle(new TextDecoder().decode(markdownBytes), entryName),
          filename: entryName,
          bytes: assets.reduce((n, a) => n + a.bytes.length, markdownBytes.length),
          createdAt,
        },
        source,
        assets: assets.map((a) => a.id),
        upload: (root) => commitBundle(env.DOCUMENTS, bundle, 'managed', createdAt, lease, root),
      });
    } catch (error) {
      failure(error);
    }
  });
  return documentReceiptSchema.parse(result);
}

export async function handleDocumentVersions(
  request: Request,
  env: Env,
  scope: DocumentScope | undefined,
  recovery: Recovery,
) {
  if (!scope) unavailable();
  const path = new URL(request.url).pathname;
  if (path === DOCUMENT_VERSIONS_PATH) {
    const parsed = documentQuerySchema.safeParse(await body(request));
    if (!parsed.success) throw invalid();
    const query = parsed.data;
    if (query.action === 'capabilities')
      return {
        mode: scope.writable ? 'write' : 'read',
        actions: scope.writable ? ['update-document', 'rollback-document'] : [],
        retentionDays: 30,
      };
    if (query.action === 'status') return getOperation(recovery, query.operationId);
    return listDocumentVersions(scope, query.documentId, query.before).catch(failure);
  }
  const raw = request.headers.get(REVISION_HEADER);
  const target = documentWriteInput.safeParse({
    documentId: request.headers.get(DOCUMENT_HEADER),
    operationId: request.headers.get(OPERATION_HEADER),
    revision: raw && /^[1-9][0-9]*$/.test(raw) ? Number(raw) : null,
  });
  if (!target.success) throw invalid();
  const rollback = path === operationPath('rollback-document');
  return writeDocument(
    env,
    scope,
    recovery,
    target.data,
    async () => {
      if (!rollback) return publicationForm(request);
      const data = documentRollbackInput.pick({ version: true }).safeParse(await body(request));
      if (!data.success) throw invalid();
      return data.data.version;
    },
    rollback ? 'rollback-document' : 'update-document',
    'rest',
  );
}
