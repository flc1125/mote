import { isAssetId, isDocumentId, sha256Hex, detectImageMimeType } from '@mote/core';
import { isDocumentManifest, operationIdSchema, operationStatusSchema } from '@mote/protocol';
import { buildAssetUrlMap, renderMarkdown } from '@mote/renderer';
import {
  deleteDocumentVersion,
  DocumentConflict,
  MissingDocument,
  failOperation,
  historicalRoot,
  listDocumentVersions,
  operationStatus,
  reserveOperation,
  switchDocumentVersion,
  OperationLimited,
  OperationReused,
  type RecoveryScope,
  type DocumentScope,
} from '@mote/storage';
import type { AdminBindings, Owner } from './auth.js';
import { InvalidRequest, type Input } from './catalog.js';
import { json, privateHeaders } from './headers.js';

type AdminDocuments = DocumentScope & { bucket: R2Bucket };
export function documentScope(env: AdminBindings, owner: Owner): AdminDocuments | undefined {
  const mode = env.MOTE_DOCUMENT_VERSIONS;
  if (!owner.writable || (mode !== 'read' && mode !== 'write')) return;
  return {
    db: env.CATALOG,
    bucket: env.DOCUMENTS,
    spaceId: owner.spaceId,
    actorId: owner.actorId,
    domain: owner.siteDomain,
    writable: mode === 'write' && env.MOTE_PUBLICATION_RECOVERY === 'write',
  };
}
function number(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new InvalidRequest();
  return value;
}
async function preview(
  scope: DocumentScope,
  id: string,
  revision: number,
  version: number,
  image?: string,
) {
  const root = await historicalRoot(scope, id, version, revision);
  const marker = await scope.bucket.get(root + '/manifest.json');
  const manifest: unknown = marker ? JSON.parse(await marker.text()) : null;
  if (!isDocumentManifest(manifest) || manifest.id !== id) throw new MissingDocument();
  if (image) {
    const entry = manifest.assets.find((a) => a.id === image);
    if (!entry) throw new MissingDocument();
    const file = await scope.bucket.get(root + '/assets/' + image);
    if (!file || file.size !== entry.size) throw new MissingDocument();
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (
      (await sha256Hex(bytes)) !== entry.sha256 ||
      detectImageMimeType(bytes) !== entry.contentType
    )
      throw new MissingDocument();
    return new Response(bytes, {
      headers: { ...privateHeaders, 'Content-Type': entry.contentType },
    });
  }
  const source = await scope.bucket.get(root + '/document.md');
  if (!source || source.size !== manifest.source.size) throw new MissingDocument();
  const bytes = new Uint8Array(await source.arrayBuffer());
  if ((await sha256Hex(bytes)) !== manifest.source.sha256) throw new MissingDocument();
  const { html } = renderMarkdown(
    new TextDecoder('utf8', { fatal: true }).decode(bytes),
    buildAssetUrlMap(manifest, id),
  );
  // Only placeholders for this exact snapshot leave the renderer. No URLs in
  // the fragment can make a browser fetch a reader image or third-party asset.
  const images = new Map<string, string>();
  const fragment = await new HTMLRewriter()
    .on('*', {
      element(el) {
        const src = el.getAttribute('src');
        for (const name of ['href', 'src', 'srcset', 'poster', 'xlink:href', 'target'])
          el.removeAttribute(name);
        if (el.tagName !== 'img' || !src) return;
        const asset = manifest.assets.find((a) => src === '/' + id + '/a/' + a.id);
        if (!asset) return;
        const token = images.get(asset.id) ?? crypto.randomUUID();
        images.set(asset.id, token);
        el.setAttribute('data-mote-image', token);
      },
    })
    .transform(new Response(html, { headers: { 'Content-Type': 'text/html;charset=UTF-8' } }))
    .text();
  return json(200, {
    fragment,
    images: Array.from(images, ([assetId, token]) => ({ assetId, token })),
  });
}

export async function documentAction(
  owner: Owner,
  scope: AdminDocuments,
  path: string,
  input: Input,
) {
  const recovery: RecoveryScope = {
    db: scope.db,
    domain: scope.domain,
    spaceId: scope.spaceId,
    subject: owner.recoverySubject,
    aliases: owner.aliases,
    canManageDrafts: false,
    canManageDocuments: true,
    canReadSettings: true,
  };
  const only = (...keys: string[]) => {
    if (Object.keys(input).some((k) => !keys.includes(k))) throw new InvalidRequest();
  };
  try {
    if (path === 'version-result') {
      only('operationId');
      const operation = operationIdSchema.safeParse(input.operationId);
      if (!operation.success) throw new InvalidRequest();
      return json(
        200,
        operationStatusSchema.parse(await operationStatus(recovery, operation.data)),
      );
    }
    const id = input.id;
    if (!isDocumentId(id)) throw new InvalidRequest();
    const revision = number(input.revision);
    if (path === 'versions') {
      only('id', 'revision', 'before');
      const result = await listDocumentVersions(
        scope,
        id,
        input.before == null ? undefined : number(input.before),
      );
      if (result.revision !== revision) throw new DocumentConflict();
      return json(200, result);
    }
    const version = number(input.version);
    if (path === 'preview' || path === 'preview-image') {
      const image = path === 'preview-image';
      only('id', 'revision', 'version', ...(image ? ['assetId'] : []));
      if (image && !isAssetId(input.assetId)) throw new InvalidRequest();
      return await preview(scope, id, revision, version, image ? String(input.assetId) : undefined);
    }
    if (!scope.writable) return json(403);
    if (path === 'rollback') {
      only('id', 'revision', 'version', 'operationId');
      const op = operationIdSchema.safeParse(input.operationId);
      if (!op.success) throw new InvalidRequest();
      const lease = await reserveOperation(recovery, op.data, 'rollback-document');
      try {
        const result = await switchDocumentVersion(scope, id, revision, lease, version);
        return json(200, { ...result, operationId: op.data });
      } catch (error) {
        if (error instanceof MissingDocument || error instanceof DocumentConflict)
          if (!(await failOperation(recovery, lease, 'CONFLICT')))
            throw new Error('Uncertain rollback', { cause: error });
        throw error;
      }
    }
    if (path === 'delete-version' || path === 'retry-version') {
      only('id', 'revision', 'version', 'confirmVersion');
      if (version !== input.confirmVersion) throw new InvalidRequest();
      const result = await deleteDocumentVersion(
        scope,
        scope.bucket,
        id,
        revision,
        version,
        path === 'retry-version',
      );
      return json(result.pending ? 202 : 200, result);
    }
    return json(404);
  } catch (error) {
    if (error instanceof OperationReused) return json(409, { error: 'OPERATION_ID_REUSED' });
    if (error instanceof OperationLimited) return json(429, { error: 'OPERATION_LIMITED' });
    if (error instanceof MissingDocument) return json(404);
    if (error instanceof DocumentConflict) return json(409);
    throw error;
  }
}
