import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { generateDocumentId, sha256Hex } from '@mote/core';
import { testSchema } from '../test-schema.js';
import { openTestDatabase } from './test-db.js';
import {
  changeAccess,
  deleteDocumentVersion,
  documentRoot,
  DocumentConflict,
  editDocument,
  failOperation,
  listDocumentVersions,
  maintainOperations,
  operationStatus,
  reserveOperation,
  resumeCleanup,
  switchDocumentVersion,
  type RecoveryScope,
} from './index.js';

let fixture: Awaited<ReturnType<typeof openTestDatabase>>;
beforeAll(async () => {
  fixture = await openTestDatabase();
});
afterAll(async () => {
  await fixture?.close();
});

async function original(layout: 'legacy' | 'managed' = 'managed') {
  const { db, bucket } = fixture;
  const id = generateDocumentId();
  const scope = {
    db,
    bucket,
    actorId: 'owner',
    spaceId: 'personal',
    domain: 'mote.example',
    writable: true,
  };
  const recovery: RecoveryScope = {
    ...scope,
    subject: 'alice',
    canManageDrafts: false,
    canManageDocuments: true,
    canReadSettings: true,
    aliases: { readable: false, writable: false, reserved: '' },
  };
  await db
    .prepare(
      `INSERT INTO publications(kind,public_id,space_id,layout,state,title,filename,bytes,favorite,note,archived,display_name,expires_at)
 VALUES('document',?,'personal',?,'active','First','first.md',7,1,'private',1,'Original',1)`,
    )
    .bind(id, layout)
    .run();
  const upload = async (root: string, text = '# Second') => {
    const bytes = new TextEncoder().encode(text);
    await bucket.put(root + '/document.md', bytes);
    await bucket.put(
      root + '/manifest.json',
      JSON.stringify({
        version: 1,
        id,
        createdAt: '2026-10-01T00:00:00.000Z',
        source: { name: 'file.md', size: bytes.byteLength, sha256: await sha256Hex(bytes) },
        assets: [],
      }),
    );
  };
  const root = documentRoot(layout, id);
  await upload(root, '# First');
  const bundle = {
    metadata: {
      id,
      title: 'Second',
      filename: 'file.md',
      bytes: 8,
      createdAt: new Date().toISOString(),
    },
    source: 'rest' as const,
    assets: [],
    upload,
  };
  async function reserve() {
    const op = crypto.randomUUID();
    const lease = await reserveOperation(recovery, op, 'update-document');
    return { lease, op };
  }
  const target = { spaceId: scope.spaceId, id, actorId: scope.actorId, revision: 1 };
  return { db, bucket, scope, recovery, target, id, bundle, reserve, root };
}

it('keeps a rolled-back current title across history pages and skips deleted versions', async () => {
  const { db, scope, id, bundle, reserve, recovery } = await original();
  await switchDocumentVersion(scope, id, 1, (await reserve()).lease, bundle);
  // Only listing reads these summaries. Rollback must still verify the real v1 objects.
  await db.batch([
    ...Array.from({ length: 21 }, (_, n) =>
      db
        .prepare(
          `INSERT INTO document_versions(publication_id,version,ref,state,source,title,bytes,asset_count,committed_at)
      SELECT id,?,?,?,'rest','Later',8,0,created_at FROM publications WHERE public_id=?`,
        )
        .bind(n + 3, crypto.randomUUID(), n === 10 ? 'deleted' : 'committed', id),
    ),
    db.prepare('UPDATE publications SET document_max=23 WHERE public_id=?').bind(id),
  ]);
  const lease = await reserveOperation(recovery, crypto.randomUUID(), 'rollback-document');
  await switchDocumentVersion(scope, id, 2, lease, 1);
  const first = await listDocumentVersions(scope, id);
  expect(first).toMatchObject({ currentTitle: 'First', currentVersion: 1, nextBefore: 3 });
  expect(first.items.map((item) => item.version)).toEqual(
    Array.from({ length: 21 }, (_, i) => 23 - i).filter((v) => v !== 13),
  );
  const last = await listDocumentVersions(scope, id, first.nextBefore!);
  expect(last).toMatchObject({ nextBefore: null, items: [{ version: 2 }, { version: 1 }] });
  await expect(listDocumentVersions({ ...scope, spaceId: 'other' }, id)).rejects.toThrow();
  await db.prepare("UPDATE publications SET state='disabled' WHERE public_id=?").bind(id).run();
  expect(await listDocumentVersions(scope, id)).toMatchObject({ state: 'disabled', actions: [] });
});

it('preserves pending and expired operation identities across the action-table migration', async () => {
  const migration = readFileSync(
    new URL('../migrations/0010_document_versions.sql', import.meta.url),
    'utf8',
  );
  const old = await openTestDatabase(testSchema.slice(0, testSchema.indexOf(migration)));
  try {
    const { db } = old;
    await db
      .prepare(
        "INSERT INTO publication_requests(digest,action,status,executor,lease_until) VALUES('test','create-site','pending','live',123),('retired',NULL,NULL,NULL,NULL)",
      )
      .run();
    await db.batch(
      migration
        .split(';')
        .filter((s) => s.trim())
        .map((s) => db.prepare(s)),
    );
    expect(
      await db
        .prepare(
          "SELECT action,status,executor,lease_until FROM publication_requests WHERE digest='test'",
        )
        .first(),
    ).toEqual({ action: 'create-site', status: 'pending', executor: 'live', lease_until: 123 });
    await expect(
      db.prepare("INSERT INTO publication_requests(digest) VALUES('retired')").run(),
    ).rejects.toThrow(/UNIQUE/);
  } finally {
    await old.close();
  }
});

it('only one of two concurrent conversions wins, never changes policy and drains only the losing prefix', async () => {
  const { scope, recovery, id, bundle, reserve, root, bucket, db } = await original('legacy');
  const first = await reserve(),
    winner = await reserve();
  let lost = '';
  const slow = switchDocumentVersion(scope, id, 1, first.lease, {
    ...bundle,
    upload: async (prefix) => {
      lost = prefix;
      await bundle.upload(prefix);
      expect((await listDocumentVersions(scope, id)).currentVersion).toBe(1);
      await switchDocumentVersion(scope, id, 1, winner.lease, bundle);
    },
  });
  await expect(slow).rejects.toBeInstanceOf(DocumentConflict);
  expect(await failOperation(recovery, first.lease, 'CONFLICT')).toBe(true);
  expect(await operationStatus(recovery, first.op)).toMatchObject({ status: 'failed' });
  expect(await operationStatus({ ...recovery, subject: 'mallory' }, winner.op)).toMatchObject({
    status: 'unknown',
  });
  expect(await operationStatus(recovery, winner.op)).toMatchObject({
    status: 'committed',
    current: { expired: true, isCurrent: true },
  });
  expect(
    await db
      .prepare(
        'SELECT revision,access_revision,favorite,archived,display_name,note,expires_at FROM publications WHERE public_id=?',
      )
      .bind(id)
      .first(),
  ).toMatchObject({
    revision: 2,
    favorite: 1,
    archived: 1,
    display_name: 'Original',
    note: 'private',
    expires_at: 1,
  });
  const sweep = async () => {
    await db
      .prepare('UPDATE publication_cleanup SET ready_at=1 WHERE audit_id=?')
      .bind(lost.split('/').at(-1))
      .run();
    await maintainOperations(db, bucket);
  };
  await sweep();
  expect(await bucket.get(lost + '/document.md')).toBeNull();
  await bucket.put(lost + '/late', 'late');
  await sweep();
  await sweep();
  expect(await bucket.get(lost + '/late')).toBeNull();
  expect(
    (await bucket.list({ prefix: 'managed/document-versions/' + id + '/', limit: 10 })).objects,
  ).toHaveLength(2);
  expect(await (await bucket.get(root + '/document.md'))!.text()).toBe('# First');
  expect(await listDocumentVersions(scope, id, 2)).toMatchObject({
    currentVersion: 2,
    items: [{ version: 1 }],
  });
});

it('fences an interrupted first update during whole-document cleanup, even without a response', async () => {
  const { scope, recovery, id, bundle, reserve, target, root, db, bucket } = await original();
  const { lease, op } = await reserve();
  let staged = '';
  await expect(
    switchDocumentVersion(scope, id, 1, lease, {
      ...bundle,
      upload: async (prefix) => {
        staged = prefix;
        await bucket.put(prefix + '/assets/partial', 'partial');
        throw new Error('interrupted');
      },
    }),
  ).rejects.toThrow('interrupted');
  expect((await listDocumentVersions(scope, id)).currentVersion).toBe(1);
  const job = await changeAccess(db, target, 'delete');
  const resume = () => resumeCleanup(db, bucket, job!.jobId!, { ...target, revision: 2 });
  expect(await resume()).toEqual({ pending: true });
  await db
    .prepare('UPDATE publication_requests SET lease_until=1 WHERE digest=?')
    .bind(lease.key)
    .run();
  await maintainOperations(db, bucket);
  expect(await operationStatus(recovery, op)).toMatchObject({ status: 'failed' });
  for (let n = 0; n < 2; n++) {
    await db
      .prepare('UPDATE publication_cleanup SET ready_at=1 WHERE audit_id=?')
      .bind(staged.split('/').at(-1))
      .run();
    await maintainOperations(db, bucket);
  }
  expect(await resume()).toEqual({ pending: false });
  expect(await bucket.get(staged + '/assets/partial')).toBeNull();
  expect(await bucket.get(root + '/document.md')).toBeNull();
});

it('rejects an intervening metadata edit and stale history deletion and resumes a partial single-version delete', async () => {
  const { scope, id, bundle, reserve, target, root, db, bucket, recovery } = await original();
  const { lease } = await reserve();
  await expect(
    switchDocumentVersion(scope, id, 1, lease, {
      ...bundle,
      upload: async (prefix) => {
        await bundle.upload(prefix);
        await editDocument(db, target, { action: 'favorite', value: false });
      },
    }),
  ).rejects.toBeInstanceOf(DocumentConflict);
  await failOperation(recovery, lease, 'CONFLICT');
  await switchDocumentVersion(scope, id, 2, (await reserve()).lease, bundle);
  await expect(deleteDocumentVersion(scope, bucket, id, 2, 1, false)).rejects.toBeInstanceOf(
    DocumentConflict,
  );
  const fail = {
    list: bucket.list.bind(bucket),
    delete: async () => {
      throw new Error('unavailable');
    },
  };
  expect(await deleteDocumentVersion(scope, fail, id, 3, 1, false)).toMatchObject({
    pending: true,
    revision: 4,
  });
  expect((await listDocumentVersions(scope, id)).items[1]?.state).toBe('deleting');
  expect(await deleteDocumentVersion(scope, bucket, id, 4, 1, true)).toMatchObject({
    pending: false,
  });
  expect(await bucket.get(root + '/document.md')).toBeNull();
  expect(await listDocumentVersions(scope, id)).toMatchObject({
    currentVersion: 2,
    items: [{ version: 2 }],
  });
});
