import {
  SITE_ENTRY,
  aliasHostname,
  siteAlias,
  type AliasPolicy,
  MAX_SITE_FILE_BYTES,
  MAX_SITE_BYTES,
  MAX_SITE_FILES,
  siteContentType,
  validSiteContent,
  validateSiteSize,
  sha256Hex,
} from '@mote/core';
import { ErrorCode, isSiteUpload, type SiteUpload } from '@mote/protocol';
import {
  createSite,
  AliasConflict,
  prepareDraft,
  saveDraft,
  siteUpdateTarget,
  updateSite,
  type CatalogDatabase,
  type DraftScope,
  type OperationLease,
  type PublicationActor,
  type PreparedSiteFile,
} from '@mote/storage';
import { PublishError, takeAccess } from './publish.js';

// The envelope has its own cap. The file limits are enforced separately on
// the decoded parts, even for chunked bodies and misleading Content-Length.
const maxEnvelopeBytes = 2 * 1024 * 1024;
const maxRequestBytes = MAX_SITE_BYTES + maxEnvelopeBytes;

function tooLarge(): never {
  throw new PublishError(ErrorCode.BundleTooLarge, 'site exceeds upload limits');
}
function malformed(): never {
  throw new PublishError(ErrorCode.MalformedRequest, 'invalid site multipart form');
}
function unsupported(): never {
  throw new PublishError(ErrorCode.UnsupportedMediaType, 'unsupported site file type or content');
}

async function parseForm(request: Request) {
  if (Number(request.headers.get('Content-Length')) > maxRequestBytes) tooLarge();
  const type = request.headers.get('Content-Type') ?? '';
  if (type.split(';')[0]?.trim().toLowerCase() !== 'multipart/form-data')
    throw new PublishError(ErrorCode.UnsupportedMediaType, 'expected multipart/form-data');
  if (!request.body) malformed();
  const reader = request.body.getReader();
  let total = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      total += value.byteLength;
      if (total > maxRequestBytes) {
        controller.error(new Error('Request too large'));
        await reader.cancel();
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  try {
    return await new Response(stream, { headers: { 'Content-Type': type } }).formData();
  } catch {
    if (total > maxRequestBytes) tooLarge();
    malformed();
  }
}

function parseManifest(form: FormData, draft = false): SiteUpload {
  const values = form.getAll('manifest');
  if (values.length !== 1 || typeof values[0] !== 'string') malformed();
  let manifest: unknown;
  try {
    manifest = JSON.parse(values[0]);
  } catch {
    malformed();
  }
  if (
    manifest &&
    typeof manifest === 'object' &&
    'files' in manifest &&
    Array.isArray(manifest.files) &&
    manifest.files.length > MAX_SITE_FILES
  )
    tooLarge();
  if (manifest && typeof manifest === 'object') {
    if (draft && Object.keys(manifest).some((key) => !['version', 'entry', 'files'].includes(key)))
      malformed();
    if ('subdomain' in manifest && !siteAlias(manifest.subdomain)) malformed();
  }
  if (!isSiteUpload(manifest))
    throw new PublishError(ErrorCode.InvalidDocument, 'invalid site manifest');
  return manifest;
}

async function prepareSite(form: FormData, manifest: SiteUpload) {
  let count = 0;
  form.forEach(() => count++);
  if (count !== manifest.files.length + 1) malformed();
  const parts = manifest.files.map(({ path, field }) => {
    const matches = form.getAll(field);
    const file = matches[0];
    if (matches.length !== 1 || !file || typeof file === 'string') malformed();
    return { path, file };
  });
  if (!validateSiteSize(parts.map((part) => part.file.size)).ok) tooLarge();
  const files: PreparedSiteFile[] = [];
  for (const { path, file } of parts) {
    const contentType = siteContentType(path);
    const declared = file.type.split(';')[0]?.trim().toLowerCase();
    if (
      !contentType ||
      (declared !== contentType &&
        !(contentType === 'text/javascript' && declared === 'application/javascript'))
    )
      unsupported();
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length !== file.size) malformed();
    if (!validSiteContent(path, bytes)) unsupported();
    files.push({
      path,
      bytes,
      size: bytes.byteLength,
      contentType,
      sha256: await sha256Hex(bytes),
    });
  }
  return files;
}

export interface SitePublisher {
  db: CatalogDatabase;
  actor: PublicationActor;
  domain: string;
  bucket: R2Bucket;
  aliases: AliasPolicy;
  accessEnabled?: boolean;
  shareEnabled?: boolean;
}

function htmlForm(html: string, access?: unknown) {
  if (html.length > MAX_SITE_FILE_BYTES) tooLarge();
  const file = new File([html], SITE_ENTRY, { type: 'text/html' });
  const form = new FormData();
  form.append(
    'manifest',
    JSON.stringify({
      version: access ? 2 : 1,
      access,
      entry: SITE_ENTRY,
      files: [{ path: SITE_ENTRY, field: 'file_0' }],
    }),
  );
  form.append('file_0', file);
  return form;
}

async function siteForm(input: Request | { html: string; access?: unknown }) {
  const form = 'html' in input ? htmlForm(input.html, input.access) : await parseForm(input);
  // Enforce the limit on the original wire encoding before normalizing v2.
  const raw = form.get('manifest');
  if (typeof raw !== 'string') malformed();
  if (raw.length > maxEnvelopeBytes || new TextEncoder().encode(raw).length > maxEnvelopeBytes)
    tooLarge();
  return form;
}

export async function saveDraftRequest(
  input: Request | { html: string; beforeRead: number },
  scope: DraftScope,
  siteId: string,
) {
  const target = await prepareDraft(scope, siteId, 'html' in input ? input.beforeRead : undefined);
  const form = await siteForm(input);
  const files = await prepareSite(form, parseManifest(form, true));
  return saveDraft(scope, target, files);
}

export async function publishSiteRequest(
  input: Request | { html: string; beforeRead: number; subdomain?: string; access?: unknown },
  { bucket, db, actor, domain, aliases, accessEnabled, shareEnabled }: SitePublisher,
  siteId?: string,
  operation?: OperationLease,
) {
  // Pin the revision before parsing multipart data or preparing an MCP snapshot.
  const target =
    siteId === undefined
      ? null
      : await siteUpdateTarget(db, actor, domain, siteId, aliases).catch(() => {
          throw new PublishError(ErrorCode.InternalError, 'site state unavailable');
        });
  if (siteId !== undefined && !target) throw new PublishError(ErrorCode.NotFound, 'site not found');
  const fromMcp = 'html' in input;
  if (fromMcp && target && target.lastChange > input.beforeRead)
    throw new PublishError(ErrorCode.Conflict, 'site changed during upload');
  const form = await siteForm(input);
  const access = await takeAccess(form, {
    enabled: accessEnabled,
    update: !!target,
    shareDomain: shareEnabled ? operation?.domain : undefined,
  });
  const manifest = parseManifest(form);
  const subdomain = fromMcp ? input.subdomain : manifest.subdomain;
  if (subdomain !== undefined) {
    if (target || !aliasHostname(subdomain, domain, aliases.reserved)) malformed();
    if (!aliases.writable)
      throw new PublishError(ErrorCode.Forbidden, 'custom subdomains disabled');
  }
  const files = await prepareSite(form, manifest);
  const operationId = crypto.randomUUID();
  try {
    if (!target)
      return await createSite(
        db,
        bucket,
        actor,
        domain,
        operationId,
        files,
        fromMcp ? 'mcp-http' : 'rest',
        subdomain,
        access,
        operation,
      );
    const published = await updateSite(db, bucket, target, operationId, files, operation);
    if (!published) throw new PublishError(ErrorCode.Conflict, 'site changed during upload');
    return published;
  } catch (error) {
    if (error instanceof AliasConflict)
      throw new PublishError(ErrorCode.Conflict, 'subdomain unavailable');
    if (error instanceof PublishError) throw error;
    console.error(JSON.stringify({ event: 'site_publish_unconfirmed', operationId }));
    throw new PublishError(
      ErrorCode.InternalError,
      'site publish unconfirmed (operation ' + operationId + ')',
    );
  }
}
