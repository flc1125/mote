import {
  detectImageMimeType,
  extractDocumentTitle,
  extractLocalImageReferences,
  generateAssetId,
  generateDocumentId,
  MAX_BUNDLE_BYTES,
  sha256Hex,
  validateBundleSize,
  type RandomSource,
  type SupportedImageMimeType,
} from '@mote/core';
import {
  ErrorCode,
  InvalidAccess,
  type AccessReceipt,
  validatePublishManifest,
  type DocumentManifest,
  type PublishManifest,
  type PublishResponse,
} from '@mote/protocol';

import {
  activateDocument,
  checkOperationWrite,
  prepareAccess,
  documentRoot,
  isCommitted,
  reserveDocument,
  type CatalogDatabase,
  type Layout,
  type OperationLease,
  type PublicationActor,
} from '@mote/storage';

export type PublishTarget =
  | { mode: 'r2' }
  | {
      mode: 'managed' | 'migrating';
      db: CatalogDatabase;
      actor: PublicationActor;
      accessEnabled?: boolean;
      shareEnabled?: boolean;
    };

/** A publish failure that maps to a client-facing error response (§18). */
export class PublishError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PublishError';
  }
}

export const accessFields = [
  'access',
  'password',
  'passwordMode',
  'expiresIn',
  'expiresAt',
  'generatedPassword',
  'shareLink',
  'shareLinkExpiresIn',
  'shareLinkExpiresAt',
  'shareUrl',
  'allowShareLinkInChat',
];
// Validate the versioned envelope before passing the content-only manifest
// through the existing v1 validators. Secrets never enter a stored bundle.
export async function takeAccess(
  form: FormData,
  { enabled, update, shareDomain }: { enabled?: boolean; update?: boolean; shareDomain?: string },
) {
  const invalid = () => new PublishError(ErrorCode.MalformedRequest, 'invalid access settings');
  if (
    accessFields.some((k) => k !== 'password' && form.has(k)) ||
    form.getAll('manifest').length > 1
  )
    throw invalid();
  const raw = form.get('manifest');
  if (raw === null) throw invalid();
  let value;
  try {
    value = JSON.parse(typeof raw === 'string' ? raw : await raw.text());
  } catch {
    throw invalid();
  }
  if (!value || typeof value !== 'object') throw invalid();
  if (form.has('operationId') || 'operationId' in value)
    throw new PublishError(ErrorCode.MalformedRequest, 'unexpected operation ID');
  if (form.has('draft') || form.has('drafts') || 'draft' in value || 'drafts' in value)
    throw new PublishError(ErrorCode.MalformedRequest, 'drafts require the Site draft endpoint');
  if (accessFields.some((k) => k !== 'access' && k in value)) throw invalid();
  if (value.version !== 2) {
    if ('access' in value || form.has('password')) throw invalid();
    return;
  }
  if (!('access' in value))
    throw new PublishError(ErrorCode.InvalidDocument, 'missing access settings');
  if (update || form.getAll('password').length > 1) throw invalid();
  if (!enabled) throw new PublishError(ErrorCode.Forbidden, 'protected publishing disabled');
  const { access, ...manifest } = value;
  if (access?.shareLink === true && !shareDomain)
    throw new PublishError(ErrorCode.Forbidden, 'share links unavailable');
  const password = form.get('password') ?? undefined;
  try {
    const prepared = await prepareAccess(access, password, shareDomain);
    form.delete('password');
    form.set('manifest', JSON.stringify({ ...manifest, version: 1 }));
    return prepared;
  } catch (error) {
    if (error instanceof InvalidAccess) throw invalid();
    throw error;
  }
}

export interface PreparedAsset {
  id: string;
  references: string[];
  contentType: SupportedImageMimeType;
  bytes: Uint8Array;
  sha256: string;
}

export interface PreparedBundle {
  id: string;
  entryName: string;
  markdownBytes: Uint8Array;
  assets: PreparedAsset[];
}

export function documentReceipt(
  { id, access, generatedPassword, shareUrl, shareLinkExpiresAt }: PreparedBundle & AccessReceipt,
  origin: string,
): PublishResponse {
  return { id, url: origin + '/' + id, access, generatedPassword, shareUrl, shareLinkExpiresAt };
}

const MAX_ID_GENERATION_ATTEMPTS = 5;

/**
 * Generates a document ID and verifies it is unused by checking the commit
 * marker in R2 (baseline §5). Collisions are retried internally; clients
 * never see a 409 (baseline §18).
 */
export async function allocateDocumentId(bucket: R2Bucket, random?: RandomSource): Promise<string> {
  for (let attempt = 0; attempt < MAX_ID_GENERATION_ATTEMPTS; attempt++) {
    const id = generateDocumentId(random);
    if ((await bucket.head(`${documentRoot('legacy', id)}/manifest.json`)) === null) return id;
  }
  // Effectively unreachable: 94-bit IDs collide with negligible probability.
  throw new PublishError(ErrorCode.InternalError, 'could not allocate a document ID');
}

function isFile(value: FormDataValue | null): value is File {
  return typeof File !== 'undefined' && value instanceof File;
}

// The embedded workerd types do not export FormDataEntryValue.
type FormDataValue = File | string;

/**
 * Validates the multipart form of a publish request and prepares the
 * immutable bundle. Throws PublishError with the agreed error codes (§18):
 * 400 malformed request, 413 too large, 415 unsupported type, 422 invalid
 * bundle.
 */
export async function prepareBundle(
  form: FormData,
  bucket: R2Bucket,
  random?: RandomSource,
  targetId?: string,
): Promise<PreparedBundle> {
  if (form.has('documentId') || form.has('revision') || form.has('subdomain') || form.has('siteId'))
    throw new PublishError(ErrorCode.MalformedRequest, 'Site options are invalid for Markdown');
  // --- document field ---
  const documentField = form.get('document');
  if (!isFile(documentField)) {
    throw new PublishError(ErrorCode.MalformedRequest, 'multipart field "document" must be a file');
  }
  const markdownBytes = new Uint8Array(await documentField.arrayBuffer());
  if (markdownBytes.length === 0) {
    throw new PublishError(ErrorCode.InvalidDocument, 'document must not be empty');
  }
  try {
    // Strict UTF-8 check; the document is stored as-is but must be text.
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(markdownBytes);
  } catch {
    throw new PublishError(ErrorCode.InvalidDocument, 'document must be valid UTF-8');
  }

  // --- manifest field ---
  const manifestField = form.get('manifest');
  if (manifestField === null) {
    throw new PublishError(ErrorCode.MalformedRequest, 'multipart field "manifest" is required');
  }
  const manifestText =
    typeof manifestField === 'string' ? manifestField : await manifestField.text();
  let manifestValue: unknown;
  try {
    manifestValue = JSON.parse(manifestText);
  } catch {
    throw new PublishError(ErrorCode.MalformedRequest, 'manifest must be valid JSON');
  }
  const manifestResult = validatePublishManifest(manifestValue);
  if (!manifestResult.ok) {
    throw new PublishError(manifestResult.code, manifestResult.issues.join('; '));
  }
  const manifest = manifestValue as PublishManifest;

  // --- assets ---
  const assetEntries: {
    references: string[];
    bytes: Uint8Array;
    contentType: SupportedImageMimeType;
  }[] = [];
  for (const asset of manifest.assets) {
    const field = form.get(asset.field);
    if (!isFile(field)) {
      throw new PublishError(
        ErrorCode.InvalidDocument,
        `manifest asset ${asset.field} has no matching multipart file`,
      );
    }
    const bytes = new Uint8Array(await field.arrayBuffer());
    // Magic bytes decide the type (§13); the declared type is not trusted.
    const contentType = detectImageMimeType(bytes);
    if (contentType === null) {
      throw new PublishError(
        ErrorCode.UnsupportedMediaType,
        `${asset.field}: not a supported image (png/jpeg/webp/gif/avif)`,
      );
    }
    assetEntries.push({ references: asset.references, bytes, contentType });
  }

  // --- size limits (§14) ---
  const sizeResult = validateBundleSize({
    markdownBytes: markdownBytes.length,
    assetSizes: assetEntries.map((entry) => entry.bytes.length),
  });
  if (!sizeResult.ok) {
    throw new PublishError(ErrorCode.BundleTooLarge, sizeResult.issues.join('; '));
  }

  if (targetId) {
    // A replacement is a complete snapshot. A missing image must not silently
    // disappear when an inline MCP call or a partial manifest omits its bytes.
    const supplied = new Set<string>();
    for (const { references } of assetEntries) {
      for (const reference of references) {
        if (supplied.has(reference))
          throw new PublishError(ErrorCode.InvalidDocument, 'ambiguous document image reference');
        supplied.add(reference);
      }
    }
    const images = extractLocalImageReferences(new TextDecoder().decode(markdownBytes));
    if (images.some((reference) => !supplied.has(reference)))
      throw new PublishError(
        ErrorCode.InvalidDocument,
        'include all local images in the replacement',
      );
  }

  // --- IDs & hashes ---
  const id = targetId ?? (await allocateDocumentId(bucket, random));

  const usedAssetIds = new Set<string>();
  const assets: PreparedAsset[] = [];
  for (const entry of assetEntries) {
    let assetId = generateAssetId(random);
    while (usedAssetIds.has(assetId)) assetId = generateAssetId(random);
    usedAssetIds.add(assetId);
    assets.push({
      id: assetId,
      references: entry.references,
      contentType: entry.contentType,
      bytes: entry.bytes,
      sha256: await sha256Hex(entry.bytes),
    });
  }

  return { id, entryName: manifest.entry, markdownBytes, assets };
}

/**
 * Writes the bundle to R2 with the manifest LAST: the manifest is the
 * document commit marker (baseline §10, §54), so a failed publish never
 * produces a half-visible document.
 */
export async function commitBundle(
  bucket: R2Bucket,
  bundle: PreparedBundle,
  layout: Layout = 'legacy',
  createdAt = new Date().toISOString(),
  operation?: OperationLease,
  root = documentRoot(layout, bundle.id),
): Promise<void> {
  for (const asset of bundle.assets) {
    checkOperationWrite(operation);
    await bucket.put(`${root}/assets/${asset.id}`, asset.bytes, {
      httpMetadata: { contentType: asset.contentType },
    });
  }

  checkOperationWrite(operation);
  await bucket.put(`${root}/document.md`, bundle.markdownBytes);

  const manifest: DocumentManifest = {
    version: 1,
    id: bundle.id,
    createdAt,
    source: {
      name: bundle.entryName,
      size: bundle.markdownBytes.length,
      sha256: await sha256Hex(bundle.markdownBytes),
    },
    assets: bundle.assets.map((asset) => ({
      id: asset.id,
      references: asset.references,
      contentType: asset.contentType,
      size: asset.bytes.length,
      sha256: asset.sha256,
    })),
  };

  checkOperationWrite(operation);
  await bucket.put(`${root}/manifest.json`, JSON.stringify(manifest));
}

/** REST and remote MCP share this commit boundary. Only ID collisions can be retried. */
export async function publishDocument(
  form: FormData,
  bucket: R2Bucket,
  target: PublishTarget,
  source: 'rest' | 'mcp-http',
  operation?: OperationLease,
) {
  const access = await takeAccess(form, {
    enabled: target.mode === 'managed' && target.accessEnabled,
    shareDomain: target.mode === 'managed' && target.shareEnabled ? operation?.domain : undefined,
  });
  const bundle: PreparedBundle & AccessReceipt = await prepareBundle(form, bucket);
  const assetBytes = bundle.assets.reduce((sum, asset) => sum + asset.bytes.length, 0);
  const stats = {
    event: 'publish',
    source,
    markdownBytes: bundle.markdownBytes.length,
    assetCount: bundle.assets.length,
    assetBytes,
  };
  if (target.mode === 'r2') {
    await commitBundle(bucket, bundle);
    console.log(JSON.stringify({ ...stats, documentId: bundle.id }));
    return bundle;
  }

  const operationId = crypto.randomUUID();
  const { db, actor } = target;
  const metadata = {
    filename: bundle.entryName,
    title: extractDocumentTitle(new TextDecoder().decode(bundle.markdownBytes), bundle.entryName),
    bytes: bundle.markdownBytes.length + assetBytes,
    createdAt: new Date().toISOString(),
  };
  try {
    for (let attempt = 0; attempt < MAX_ID_GENERATION_ATTEMPTS; attempt++) {
      if (attempt > 0) bundle.id = await allocateDocumentId(bucket);
      if (
        !(await reserveDocument(
          db,
          operationId,
          actor,
          source,
          { ...metadata, id: bundle.id },
          operation,
        ))
      )
        continue;
      await commitBundle(bucket, bundle, 'managed', metadata.createdAt, operation);
      Object.assign(
        bundle,
        await activateDocument(db, operationId, actor.spaceId, access, operation),
      );
      console.log(
        JSON.stringify(
          operation ? { event: 'publish', source, operationId } : { ...stats, operationId },
        ),
      );
      return bundle;
    }
  } catch {
    // A timeout is ambiguous. Confirm the exact operation before reporting success.
    if (
      !access &&
      (await isCommitted(db, operationId, actor.spaceId, bundle.id).catch(() => false))
    )
      return bundle;
  }
  console.error(JSON.stringify({ event: 'publish_unconfirmed', operationId }));
  throw new PublishError(ErrorCode.InternalError, `publish unconfirmed (operation ${operationId})`);
}

/** Early body-size guard before multipart parsing (§14). */
export function isDefinitelyTooLarge(contentLength: number): boolean {
  // 1 MiB slack for multipart boundaries, headers and the manifest part.
  return contentLength > MAX_BUNDLE_BYTES + 1024 * 1024;
}

export async function publicationForm(request: Request) {
  // Early reject before buffering the body (§14).
  const contentLength = Number(request.headers.get('Content-Length') ?? '0');
  if (isDefinitelyTooLarge(contentLength)) {
    throw new PublishError(ErrorCode.BundleTooLarge, 'request body exceeds the bundle limit');
  }

  const contentType = request.headers.get('Content-Type') ?? '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    throw new PublishError(
      ErrorCode.UnsupportedMediaType,
      'Content-Type must be multipart/form-data',
    );
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new PublishError(ErrorCode.MalformedRequest, 'could not parse multipart body');
  }

  return form;
}
