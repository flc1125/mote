import { isAssetId, isDocumentId } from '@mote/core';
import {
  documentHistorySchema,
  isDocumentManifest,
  type DocumentAction,
  type DocumentHistory,
} from '@mote/protocol';
import { inspectDocument, type LegacyBucket } from './backfill.js';
import { snapshotRoot, currentDocumentRoot } from './document-roots.js';
import { type CatalogDatabase, type Layout } from './catalog.js';
import type { DocumentMetadata } from './documents.js';
import { checkOperationWrite, RETENTION, type OperationLease } from './recovery.js';

export interface DocumentScope {
  db: CatalogDatabase;
  bucket: LegacyBucket;
  spaceId: string;
  actorId: string;
  domain: string;
  writable: boolean;
}
interface Head {
  id: number;
  layout: Layout;
  state: 'active' | 'disabled';
  revision: number;
  document_version: number | null;
  document_max: number | null;
  access_mode: DocumentHistory['access']['mode'];
  expires_at: number | null;
  hasPassword: number;
  title: string | null;
  filename: string | null;
  bytes: number;
  source: string;
  created_at: string;
}

export class DocumentConflict extends Error {}
export class MissingDocument extends Error {}

async function head(scope: DocumentScope, id: string) {
  if (!isDocumentId(id)) throw new MissingDocument();
  const row = await scope.db
    .prepare(
      `SELECT p.id,p.layout,p.state,p.revision,p.document_version,p.document_max,
 p.access_mode,p.expires_at,p.title,p.filename,p.bytes,p.source,p.created_at,
 EXISTS(SELECT 1 FROM publication_passwords WHERE publication_id=p.id) AS hasPassword
 FROM publications p WHERE p.kind='document' AND p.space_id=? AND p.public_id=? AND p.state IN ('active','disabled')`,
    )
    .bind(scope.spaceId, id)
    .first<Head>();
  if (!row) throw new MissingDocument();
  if ((row.access_mode === 'password') !== Boolean(row.hasPassword))
    throw new Error('Invalid access');
  return row;
}

function policy(row: Head) {
  return {
    mode: row.access_mode,
    expiresAt: row.expires_at === null ? null : new Date(row.expires_at).toISOString(),
  };
}

export async function listDocumentVersions(
  scope: DocumentScope,
  id: string,
  before?: number,
): Promise<DocumentHistory> {
  const row = await head(scope, id);
  const root = await currentDocumentRoot(scope.db, row.layout, id, row);
  const pageSize = 20;
  let items: DocumentHistory['items'] = [];
  if (row.document_version === null) {
    if (before === undefined || before > 1) {
      const marker = await scope.bucket.get(root + '/manifest.json');
      const manifest: unknown = marker ? JSON.parse(await marker.text()) : null;
      if (!isDocumentManifest(manifest) || manifest.id !== id)
        throw new Error('Invalid original manifest');
      items = [
        {
          version: 1,
          committedAt: row.created_at,
          source: row.source,
          title: row.title,
          filename: row.filename,
          bytes: row.bytes,
          assetCount: manifest.assets.length,
          state: 'committed',
        },
      ];
    }
  } else {
    items = (
      await scope.db
        .prepare(
          `SELECT version,title,filename,source,bytes,asset_count assetCount,
    committed_at committedAt,state FROM document_versions WHERE publication_id=? AND state!='deleted'
    AND version<? ORDER BY version DESC LIMIT ?`,
        )
        .bind(row.id, before ?? Number.MAX_SAFE_INTEGER, pageSize + 1)
        .all<DocumentHistory['items'][number]>()
    ).results;
  }
  if ((await head(scope, id)).revision !== row.revision) throw new DocumentConflict();
  return documentHistorySchema.parse({
    id,
    currentVersion: row.document_version ?? 1,
    currentTitle: row.title ?? row.filename,
    revision: row.revision,
    access: policy(row),
    expired: row.expires_at !== null && row.expires_at <= Date.now(),
    state: row.state,
    actions:
      row.state === 'active' && scope.writable
        ? ['update-document', ...(row.document_version ? ['rollback-document'] : [])]
        : [],
    items: items.slice(0, pageSize),
    nextBefore: items.length > pageSize ? items[pageSize - 1]!.version : null,
  });
}

export async function historicalRoot(
  scope: DocumentScope,
  id: string,
  version: number,
  revision?: number,
) {
  const row = await head(scope, id);
  if (row.state !== 'active' || (revision !== undefined && row.revision !== revision))
    throw new DocumentConflict();
  if (!row.document_version && version === 1)
    return currentDocumentRoot(scope.db, row.layout, id, row);
  const record = await scope.db
    .prepare(
      "SELECT ref FROM document_versions WHERE publication_id=? AND version=? AND state='committed'",
    )
    .bind(row.id, version)
    .first<{ ref: string | null }>();
  if (!record) throw new MissingDocument();
  return snapshotRoot(row.layout, id, version, record.ref);
}

export async function documentWriteHead(scope: DocumentScope, id: string, revision: number) {
  if (!scope.writable) throw new DocumentConflict();
  const row = await head(scope, id);
  if (row.state !== 'active' || row.revision !== revision) throw new DocumentConflict();
  await currentDocumentRoot(scope.db, row.layout, id, row);
  return row;
}

type Bundle = {
  metadata: DocumentMetadata;
  assets: string[];
  source: 'rest' | 'mcp-http';
  upload: (root: string) => Promise<void>;
};
type Statement = ReturnType<CatalogDatabase['prepare']>;
const held = `digest=? AND executor=? AND action=? AND status='pending' AND lease_until>CAST(unixepoch('subsec')*1000 AS INTEGER)`;

function rememberAssets(
  db: CatalogDatabase,
  publication: number,
  assets: string[],
  audit: string,
): Statement[] {
  if (!assets.length) return [];
  if (!assets.every(isAssetId)) throw new Error('Invalid image ID');
  return [
    db
      .prepare(
        `INSERT INTO document_asset_ids(publication_id,asset_id)
   SELECT ?,value FROM json_each(?) WHERE EXISTS (SELECT 1 FROM operations WHERE operation_id=? AND result='committed')`,
      )
      .bind(publication, JSON.stringify(assets), audit),
  ];
}

// The audit ID is also the private, unique R2 directory for an upload. A
// rollback never reserves storage and thus never owns a cleanup prefix.
export async function switchDocumentVersion(
  scope: DocumentScope,
  id: string,
  revision: number,
  lease: OperationLease,
  input: Bundle | number,
) {
  const { db, spaceId, domain, actorId, bucket } = scope;
  if (spaceId !== lease.spaceId || domain !== lease.domain) throw new DocumentConflict();
  const row = await documentWriteHead(scope, id, revision);
  const previousVersion = row.document_version ?? 1;
  const action: DocumentAction =
    typeof input === 'number' ? 'rollback-document' : 'update-document';
  const version = typeof input === 'number' ? input : (row.document_max ?? 1) + 1;
  if (!Number.isSafeInteger(version) || version < 1 || version === previousVersion)
    throw new DocumentConflict();
  const audit = crypto.randomUUID();
  const original: string[] = [];
  const conditions = `kind='document' AND public_id=? AND space_id=? AND state='active' AND revision=?
   AND id=? AND COALESCE(document_version,1)=?`;
  const match = [id, spaceId, revision, row.id, previousVersion];
  const claim = [lease.key, lease.executor, action];
  checkOperationWrite(lease);
  const reserve = db
    .prepare(
      `INSERT INTO operations(operation_id,publication_id,actor_kind,actor_id,action,
   previous_version,next_version,result,expected_revision)
   SELECT ?,id,'user',?,?,?,?,'pending',revision FROM publications WHERE ${conditions}
   AND EXISTS(SELECT 1 FROM publication_requests WHERE ${held} AND audit_id IS NULL)`,
    )
    .bind(
      audit,
      actorId,
      action,
      String(previousVersion),
      action === 'update-document' ? audit : String(version),
      ...match,
      ...claim,
    );
  const bind = db
    .prepare(
      `UPDATE publication_requests SET audit_id=?,publication_id=?,expected_revision=?,version=?,base_version=?
   WHERE ${held} AND audit_id IS NULL AND EXISTS(SELECT 1 FROM operations WHERE operation_id=?)`,
    )
    .bind(audit, row.id, revision, version, previousVersion, ...claim, audit);
  const reservation = [
    reserve,
    bind,
    db
      .prepare(
        `INSERT INTO publication_requests(digest) SELECT NULL
   WHERE EXISTS(SELECT 1 FROM operations WHERE operation_id=?) AND NOT EXISTS(SELECT 1 FROM publication_requests WHERE audit_id=?)`,
      )
      .bind(audit, audit),
  ];
  const writes: Statement[] = [];
  if (typeof input === 'number') {
    const root = await historicalRoot(scope, id, version, revision);
    if (typeof (await inspectDocument(bucket, id, root)) === 'string') throw new MissingDocument();
    writes.push(...reservation);
  } else {
    if (input.metadata.id !== id) throw new DocumentConflict();
    if (!row.document_version) {
      const root = await currentDocumentRoot(db, row.layout, id, row);
      if (
        typeof (await inspectDocument(bucket, id, root, (ids) => original.push(...ids))) ===
        'string'
      )
        throw new MissingDocument();
    }
    const result = await db.batch(reservation);
    if (result[0]?.meta.changes !== 1) throw new DocumentConflict();
    checkOperationWrite(lease);
    await input.upload(snapshotRoot(row.layout, id, version, audit));
  }
  checkOperationWrite(lease);
  const now = Date.now();
  const time = new Date(now).toISOString();
  const committed = "EXISTS(SELECT 1 FROM operations WHERE operation_id=? AND result='committed')";
  writes.push(
    db
      .prepare(
        `UPDATE operations SET result='committed',finished_at=? WHERE operation_id=? AND result='pending'
   AND EXISTS(SELECT 1 FROM publications WHERE ${conditions})
   AND EXISTS(SELECT 1 FROM publication_requests WHERE ${held} AND audit_id=?)
   ${typeof input === 'number' ? "AND EXISTS(SELECT 1 FROM document_versions WHERE publication_id=? AND version=? AND state='committed')" : ''}`,
      )
      .bind(
        time,
        audit,
        ...match,
        ...claim,
        audit,
        ...(typeof input === 'number' ? [row.id, version] : []),
      ),
  );
  if (typeof input !== 'number') {
    if (!row.document_version)
      writes.push(
        db
          .prepare(
            `INSERT INTO document_versions(publication_id,version,actor_id,source,title,filename,bytes,asset_count,committed_at)
       SELECT id,1,actor_id,source,title,filename,bytes,?,created_at FROM publications WHERE id=? AND ${committed}`,
          )
          .bind(original.length, row.id, audit),
        ...rememberAssets(db, row.id, original, audit),
      );
    const { title, filename, bytes } = input.metadata;
    writes.push(
      db
        .prepare(
          `INSERT INTO document_versions(publication_id,version,ref,actor_id,source,title,filename,bytes,asset_count,committed_at)
    SELECT ?,?,?,?,?,?,?,?,?,? WHERE ${committed}`,
        )
        .bind(
          row.id,
          version,
          audit,
          actorId,
          input.source,
          title,
          filename,
          bytes,
          input.assets.length,
          time,
          audit,
        ),
      ...rememberAssets(db, row.id, input.assets, audit),
    );
  }
  writes.push(
    db
      .prepare(
        `UPDATE publications AS p SET document_version=v.version,document_max=MAX(COALESCE(p.document_max,1),v.version),
     title=v.title,filename=v.filename,bytes=v.bytes,revision=p.revision+1,updated_at=?
     FROM document_versions v WHERE p.id=? AND v.publication_id=p.id AND v.version=? AND v.state='committed' AND ${committed}`,
      )
      .bind(time, row.id, version, audit),
    db
      .prepare(
        `UPDATE publication_requests SET status='committed',executor=NULL,finished_at=?,retain_until=?,
     access_mode=p.access_mode,expires_at=p.expires_at FROM publications p
     WHERE audit_id=? AND p.id=? AND p.document_version=? AND p.revision=? AND ${held} AND ${committed}`,
      )
      .bind(now, now + RETENTION, audit, row.id, version, revision + 1, ...claim, audit),
    db
      .prepare(
        `INSERT INTO publication_requests(digest) SELECT NULL WHERE ${committed} AND NOT EXISTS(
     SELECT 1 FROM publication_requests WHERE digest=? AND audit_id=? AND status='committed')`,
      )
      .bind(audit, lease.key, audit),
  );
  const results = await db.batch(writes);
  if (results.at(-2)?.meta.changes !== 1) throw new DocumentConflict();
  return {
    id,
    url: 'https://' + domain + '/' + id,
    version,
    previousVersion,
    revision: revision + 1,
    access: policy(row),
  };
}
