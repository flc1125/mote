import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { generateDocumentId, sha256Hex } from '@mote/core';
import { operationStatusSchema, type OperationAction } from '@mote/protocol';
import {
  activateDocument,
  changeAccess,
  checkOperationWrite,
  createSite,
  DAY,
  deleteHistoricalVersion,
  deploymentRoot,
  documentRoot,
  failOperation,
  maintainOperations,
  manageDraft,
  operationStatus,
  OperationLimited,
  OperationReused,
  prepareAccess,
  prepareDraft,
  reserveDocument,
  reserveOperation,
  saveDraft,
  setPublicationAccess,
  setSiteAlias,
  siteUpdateTarget,
  updateSite,
  type CatalogDatabase,
  type DraftScope,
  type RecoveryScope,
} from './index.js';
import { openTestDatabase } from './test-db.js';

const actor = { actorKind: 'user', actorId: 'owner', spaceId: 'personal' } as const;
const domain = 'mote.example';
const aliases = { readable: true, writable: true, reserved: '' };
let fixture: Awaited<ReturnType<typeof openTestDatabase>>;
let scope: RecoveryScope;
let draftScope: DraftScope;
let db: CatalogDatabase;

beforeAll(async () => {
  fixture = await openTestDatabase();
  db = fixture.db;
  scope = {
    db,
    domain,
    spaceId: actor.spaceId,
    subject: 'api:user:alice',
    aliases,
    canManageDrafts: true,
  };
  draftScope = { db, domain, ...actor, aliases, writable: true, bucket: fixture.bucket };
});
afterEach(() => vi.useRealTimers());
afterAll(async () => {
  await fixture?.close();
});

const files = async () => {
  const bytes = new TextEncoder().encode('private file');
  return [
    {
      bytes,
      size: bytes.length,
      path: 'index.html',
      contentType: 'text/html' as const,
      sha256: await sha256Hex(bytes),
    },
  ];
};
async function reserve(action: OperationAction, s = scope) {
  const id = crypto.randomUUID();
  return { id, lease: await reserveOperation(s, id, action) };
}
async function status(id: string, s = scope) {
  return operationStatusSchema.parse(await operationStatus(s, id));
}
function document() {
  return {
    id: generateDocumentId(),
    title: 'private doc',
    filename: 'private.md',
    bytes: 12,
    createdAt: new Date().toISOString(),
  };
}
function clock(days: number) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + days * DAY);
}
function dropped(n: number, beforeDisconnect?: () => Promise<void>) {
  let i = 0;
  return {
    prepare: db.prepare.bind(db),
    async batch(sql) {
      const result = await db.batch(sql);
      if (++i === n) {
        await beforeDisconnect?.();
        throw new Error('reply lost');
      }
      return result;
    },
  } satisfies CatalogDatabase;
}

it('reserves only once per instance and reveals no information across owners or spaces', async () => {
  const id = crypto.randomUUID();
  const unknown = { status: 'unknown', operationId: id };
  expect(await status(id)).toEqual(unknown);
  const attempts = await Promise.allSettled([
    reserveOperation(scope, id, 'create-site'),
    reserveOperation(scope, id, 'save-draft'),
  ]);
  expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(1);
  expect(attempts.find((a) => a.status === 'rejected')?.reason).toBeInstanceOf(OperationReused);
  for (const override of [
    { subject: 'api:user:bob' },
    { subject: 'admin:user:alice' },
    { domain: 'other.example' },
    { spaceId: 'other' },
  ]) {
    expect(await status(id, { ...scope, ...override })).toEqual(unknown);
  }
  await expect(
    reserveOperation({ ...scope, subject: 'other' }, id, 'deploy-site'),
  ).rejects.toBeInstanceOf(OperationReused);
  expect(await status(id)).toMatchObject({ status: 'pending' });
  expect(
    JSON.stringify(await db.prepare('SELECT * FROM publication_requests').all()),
  ).not.toContain(id);
});

it('recovers a document after a lost activation, keeping generated credentials out of the request and query', async () => {
  const { id, lease } = await reserve('create-document');
  const op = crypto.randomUUID(),
    doc = document();
  const access = await prepareAccess({ passwordMode: 'generate' });
  expect(await reserveDocument(db, op, actor, 'rest', doc, lease)).toBe(true);
  await expect(activateDocument(dropped(1), op, actor.spaceId, access, lease)).rejects.toThrow(
    'reply lost',
  );
  expect(await failOperation(scope, lease, 'INVALID_DOCUMENT')).toBe(false);
  const target = { ...actor, kind: 'document' as const, id: doc.id, revision: 2 };
  await setPublicationAccess(db, target, { action: 'remove-password' });
  const summary = await status(id);
  expect(summary).toMatchObject({
    status: 'committed',
    action: 'create-document',
    receipt: {
      id: doc.id,
      url: 'https://' + domain + '/' + doc.id,
      access: { mode: 'password' },
      generatedPasswordLost: true,
    },
    current: { access: { mode: 'link' } },
  });
  const data = JSON.stringify([
    summary,
    await db.prepare('SELECT * FROM publication_requests').all(),
  ]);
  for (const secret of [access.generated!, access.hash!, doc.filename, doc.title])
    expect(data).not.toContain(secret);
  await changeAccess(db, { ...target, revision: 3 }, 'delete');
  expect(await status(id)).toEqual({
    operationId: id,
    action: 'create-document',
    status: 'committed',
    receiptAvailable: false,
  });
});

it('keeps the historical receipt separate from a new pointer, alias, disabled target and deleted version', async () => {
  const { bucket } = fixture;
  const creation = await reserve('create-site');
  const first = await createSite(
    dropped(2),
    bucket,
    actor,
    domain,
    crypto.randomUUID(),
    await files(),
    'rest',
    'first-alias',
    undefined,
    creation.lease,
  );
  const { siteId } = first;
  const target = async () => (await siteUpdateTarget(db, actor, domain, siteId, aliases))!;
  const update = await reserve('deploy-site');
  const second = await updateSite(
    dropped(2),
    bucket,
    await target(),
    crypto.randomUUID(),
    await files(),
    update.lease,
  );
  expect(second?.version).toBe(2);
  await updateSite(db, bucket, await target(), crypto.randomUUID(), await files());
  const owner = { ...actor, id: siteId, domain, revision: 4, kind: 'site' as const };
  await setSiteAlias(db, owner, 'other-alias');
  expect(await status(creation.id)).toMatchObject({
    receipt: { siteId, version: 1 },
    current: { customUrl: 'https://other-alias.' + domain, liveVersion: 3 },
  });
  expect(await status(update.id)).toMatchObject({
    action: 'deploy-site',
    receipt: { siteId, version: 2, deploymentId: second!.deploymentId },
    current: { liveVersion: 3, isCurrent: false },
  });
  await changeAccess(db, { ...owner, revision: 5 }, 'disable');
  const disabled = await status(update.id);
  expect(disabled).toMatchObject({ current: { state: 'disabled' } });
  expect(JSON.stringify(disabled)).not.toContain('other-alias');
  await deleteHistoricalVersion(db, {
    ...owner,
    siteId,
    deploymentId: second!.deploymentId,
    revision: 6,
  });
  expect(await status(update.id)).toEqual({
    operationId: update.id,
    status: 'committed',
    action: 'deploy-site',
    receiptAvailable: false,
  });
});

it('never promotes on lookup, rechecks owner permissions and revokes preview and discarded receipts', async () => {
  const { siteId } = await createSite(
    db,
    fixture.bucket,
    actor,
    domain,
    crypto.randomUUID(),
    await files(),
  );
  const saved = await reserve('save-draft');
  const draft = await saveDraft(
    { ...draftScope, db: dropped(2), operation: saved.lease },
    await prepareDraft(draftScope, siteId),
    await files(),
  );
  expect(await status(saved.id, { ...scope, canManageDrafts: false })).toEqual({
    operationId: saved.id,
    status: 'unknown',
  });
  expect(await status(saved.id)).toMatchObject({
    receipt: { siteId, version: 2, baseVersion: 1, revision: 3 },
    current: { draft: 'saved', liveVersion: 1, previewUrl: draft.previewUrl },
  });
  const promoted = await reserve('promote-draft');
  const { deploymentId, version, revision } = draft;
  await expect(
    manageDraft(
      { ...draftScope, db: dropped(1), operation: promoted.lease },
      { kind: 'site', id: siteId, action: 'promote-draft', deploymentId, version, revision },
    ),
  ).rejects.toThrow('reply lost');
  expect(await failOperation(scope, promoted.lease, 'CONFLICT')).toBe(false);
  expect(await status(promoted.id)).toMatchObject({
    receipt: { siteId, version: 2, revision: 4 },
    current: { liveVersion: 2, isCurrent: true },
  });
  const result = await status(saved.id);
  expect(result).toMatchObject({ current: { draft: 'promoted' } });
  expect(JSON.stringify(result)).not.toContain(draft.previewUrl);
  const discarded = await reserve('save-draft');
  const d = await saveDraft(
    { ...draftScope, operation: discarded.lease },
    await prepareDraft(draftScope, siteId),
    await files(),
  );
  await manageDraft(draftScope, {
    kind: 'site',
    id: siteId,
    action: 'discard-draft',
    version: d.version,
    revision: d.revision,
    deploymentId: d.deploymentId,
    confirmDeploymentId: d.deploymentId,
  });
  expect(await status(discarded.id)).toEqual({
    status: 'committed',
    operationId: discarded.id,
    action: 'save-draft',
    receiptAvailable: false,
  });
});

it('fences a lost writer before marking it failed, drains puts and retries failed cleanup without reactivation', async () => {
  const { bucket } = fixture;
  const { id, lease } = await reserve('create-document');
  const op = crypto.randomUUID(),
    doc = document();
  const key = documentRoot('managed', doc.id) + '/manifest.json';
  await reserveDocument(db, op, actor, 'rest', doc, lease);
  await bucket.put(key, 'marker only');
  clock(1);
  expect(await status(id)).toMatchObject({ status: 'pending' });
  expect(() => checkOperationWrite(lease)).toThrow();
  await expect(activateDocument(db, op, actor.spaceId, undefined, lease)).rejects.toThrow();
  await maintainOperations(db, bucket);
  expect(await status(id)).toMatchObject({ status: 'failed' });
  expect(await bucket.get(key)).not.toBeNull();
  await expect(activateDocument(db, op, actor.spaceId, undefined, lease)).rejects.toThrow();
  vi.setSystemTime(Date.now() + DAY);
  await maintainOperations(db, {
    list: bucket.list.bind(bucket),
    delete: async () => {
      throw new Error('offline');
    },
  });
  expect(await bucket.get(key)).not.toBeNull();
  await maintainOperations(db, bucket);
  expect(await bucket.get(key)).toBeNull();
  const reserved = () =>
    db.prepare('SELECT 1 FROM publications WHERE creation_op=?').bind(op).first();
  expect(await reserved()).not.toBeNull();
  // The last R2 put completes after the first empty sweep. Require another
  // full quiet interval before retiring ownership of this prefix.
  await bucket.put(key, 'very late');
  vi.setSystemTime(Date.now() + 15 * 60_000);
  await maintainOperations(db, bucket);
  expect(await bucket.get(key)).toBeNull();
  expect(await reserved()).not.toBeNull();
  vi.setSystemTime(Date.now() + 14 * 60_000);
  await maintainOperations(db, bucket);
  expect(await reserved()).not.toBeNull();
  vi.setSystemTime(Date.now() + 60_000);
  await maintainOperations(db, bucket);
  expect(await reserved()).toBeNull();
  expect(await status(id)).toMatchObject({ status: 'failed' });
  vi.setSystemTime(Date.now() + 31 * DAY);
  expect(await status(id)).toEqual({ status: 'unknown', operationId: id });
  await maintainOperations(db, bucket);
  await expect(reserveOperation(scope, id, 'create-site')).rejects.toBeInstanceOf(OperationReused);
});

it('fences an inconsistent audit without guessing failure or removing the object', async () => {
  const { id, lease } = await reserve('create-document');
  const op = crypto.randomUUID(),
    doc = document();
  await reserveDocument(db, op, actor, 'rest', doc, lease);
  await db.prepare("UPDATE operations SET result='committed' WHERE operation_id=?").bind(op).run();
  clock(31);
  await maintainOperations(db, fixture.bucket);
  expect(await failOperation(scope, lease, 'CONFLICT')).toBe(false);
  expect(await status(id)).toMatchObject({ status: 'pending' });
  expect(
    await db.prepare('SELECT state FROM publications WHERE creation_op=?').bind(op).first(),
  ).toEqual({ state: 'pending' });
});

it('limits pending writes and status queries independently per identity', async () => {
  const s = { ...scope, spaceId: 'limits' };
  for (let n = 0; n < 8; n++) await reserve('create-site', s);
  await expect(reserve('create-document', s)).rejects.toBeInstanceOf(OperationLimited);
  const id = crypto.randomUUID();
  for (let n = 0; n < 60; n++) await status(id, s);
  await expect(status(id, s)).rejects.toBeInstanceOf(OperationLimited);
  expect(await status(id, { ...s, subject: 'other' })).toMatchObject({ status: 'unknown' });
});

it('rolls back partial publication when the final request update was ignored', async () => {
  const { lease, id } = await reserve('create-document');
  const doc = document(),
    op = crypto.randomUUID();
  await reserveDocument(db, op, actor, 'rest', doc, lease);
  await db
    .prepare(
      "CREATE TRIGGER skip_request BEFORE UPDATE ON publication_requests WHEN NEW.status='committed' BEGIN SELECT RAISE(IGNORE); END",
    )
    .run();
  try {
    await expect(activateDocument(db, op, actor.spaceId, undefined, lease)).rejects.toThrow();
  } finally {
    await db.prepare('DROP TRIGGER skip_request').run();
  }
  expect(await status(id)).toMatchObject({ status: 'pending' });
  expect(
    await db.prepare('SELECT state FROM publications WHERE creation_op=?').bind(op).first(),
  ).toEqual({ state: 'pending' });
  expect(
    await db.prepare('SELECT result FROM operations WHERE operation_id=?').bind(op).first(),
  ).toEqual({ result: 'pending' });
});

it('leaves a tracked upload under its own lease even when the audit appears old', async () => {
  const { bucket } = fixture;
  const { siteId } = await createSite(
    db,
    bucket,
    actor,
    domain,
    crypto.randomUUID(),
    await files(),
  );
  const { lease, id } = await reserve('deploy-site');
  const op = crypto.randomUUID();
  const paused = {
    async put(...args: Parameters<typeof bucket.put>) {
      if (args[0].endsWith('/manifest.json')) {
        await db
          .prepare(
            "UPDATE operations SET created_at='2000-01-01T00:00:00.000Z' WHERE operation_id=?",
          )
          .bind(op)
          .run();
        await maintainOperations(db, bucket);
        expect(await status(id)).toMatchObject({ status: 'pending' });
        expect(
          await db.prepare('SELECT 1 FROM publication_cleanup WHERE audit_id=?').bind(op).first(),
        ).toBeNull();
      }
      return bucket.put(...args);
    },
  };
  const target = (await siteUpdateTarget(db, actor, domain, siteId))!;
  expect(await updateSite(db, paused, target, op, await files(), lease)).toMatchObject({
    version: 2,
  });
  expect(await status(id)).toMatchObject({ status: 'committed' });
});

it('rolls back untracked cleanup if fencing is skipped, then retries the same reservation', async () => {
  const { bucket } = fixture;
  const { siteId } = await createSite(
    db,
    bucket,
    actor,
    domain,
    crypto.randomUUID(),
    await files(),
  );
  const op = crypto.randomUUID();
  const target = (await siteUpdateTarget(db, actor, domain, siteId))!;
  const paused = {
    async put(...args: Parameters<typeof bucket.put>) {
      const result = await bucket.put(...args);
      if (args[0].endsWith('/manifest.json')) {
        clock(1);
        await db
          .prepare(
            "CREATE TRIGGER skip_fence BEFORE UPDATE ON operations WHEN NEW.result='failed' BEGIN SELECT RAISE(IGNORE); END",
          )
          .run();
        try {
          await expect(maintainOperations(db, bucket)).rejects.toThrow();
          expect(
            await db.prepare('SELECT 1 FROM publication_cleanup WHERE audit_id=?').bind(op).first(),
          ).toBeNull();
        } finally {
          await db.prepare('DROP TRIGGER skip_fence').run();
        }
        await maintainOperations(db, bucket);
        vi.useRealTimers();
      }
      return result;
    },
  };
  await expect(updateSite(db, paused, target, op, await files())).rejects.toThrow(
    'Site change was not applied',
  );
  expect(
    await db
      .prepare(
        `SELECT result FROM operations JOIN publication_cleanup ON audit_id=operation_id
    WHERE operation_id=?`,
      )
      .bind(op)
      .first(),
  ).toEqual({ result: 'failed' });
  expect(await siteUpdateTarget(db, actor, domain, siteId)).toEqual(target);
});

it('cleans only the failed deployment, preserving history, drafts and live versions', async () => {
  const { bucket } = fixture;
  const site = await createSite(db, bucket, actor, domain, crypto.randomUUID(), await files());
  const { siteId } = site;
  const draft = await saveDraft(draftScope, await prepareDraft(draftScope, siteId), await files());
  const { lease, id } = await reserve('deploy-site');
  const target = async () => (await siteUpdateTarget(db, actor, domain, siteId))!;
  let abandoned = '';
  const interrupted = {
    async put(...args: Parameters<typeof bucket.put>) {
      const written = await bucket.put(...args);
      if (args[0].endsWith('manifest.json')) {
        abandoned = args[0];
        throw new Error('lost');
      }
      return written;
    },
  };
  await expect(
    updateSite(db, interrupted, await target(), crypto.randomUUID(), await files(), lease),
  ).rejects.toThrow();
  const live = await updateSite(db, bucket, await target(), crypto.randomUUID(), await files());
  clock(1);
  await maintainOperations(db, bucket);
  expect(await status(id)).toMatchObject({ status: 'failed' });
  vi.setSystemTime(Date.now() + DAY);
  await maintainOperations(db, bucket);
  expect(await bucket.get(abandoned)).toBeNull();
  for (const deployment of [site, draft, live!])
    expect(
      await bucket.get(deploymentRoot(siteId, deployment.deploymentId) + 'manifest.json'),
    ).not.toBeNull();
});

it('rejects missing, mismatched, terminated and replayed executors without changing visibility or access', async () => {
  const { lease, id } = await reserve('create-document');
  const doc = document(),
    op = crypto.randomUUID();
  await expect(
    reserveDocument(db, op, actor, 'rest', doc, { ...lease, executor: 'other' }),
  ).rejects.toThrow();
  expect(
    await db.prepare('SELECT 1 FROM publications WHERE creation_op=?').bind(op).first(),
  ).toBeNull();
  expect(await reserveDocument(db, op, actor, 'rest', doc, lease)).toBe(true);
  await expect(activateDocument(db, op, actor.spaceId)).rejects.toThrow();
  expect(await failOperation({ ...scope, subject: 'other' }, lease, 'INVALID_DOCUMENT')).toBe(
    false,
  );
  expect(await status(id)).toMatchObject({ status: 'pending' });
  expect(await failOperation(scope, lease, 'secret/path')).toBe(true);
  expect(await failOperation(scope, lease, 'INVALID_DOCUMENT')).toBe(false);
  await expect(activateDocument(db, op, actor.spaceId, undefined, lease)).rejects.toThrow();
  expect(await status(id)).toMatchObject({ status: 'failed', error: { code: 'PUBLISH_REJECTED' } });
  expect(
    await db.prepare('SELECT state FROM publications WHERE creation_op=?').bind(op).first(),
  ).toEqual({ state: 'pending' });

  const tracked = await reserve('create-document');
  const next = crypto.randomUUID();
  expect(await reserveDocument(db, next, actor, 'rest', doc, tracked.lease)).toBe(false);
  expect(await reserveDocument(db, next, actor, 'rest', document(), tracked.lease)).toBe(true);
  await activateDocument(db, next, actor.spaceId, undefined, tracked.lease);
  const access = await prepareAccess({ passwordMode: 'pending' });
  await expect(activateDocument(db, next, actor.spaceId, access, tracked.lease)).rejects.toThrow();
  expect(await status(tracked.id)).toMatchObject({ current: { access: { mode: 'link' } } });
});

it('expires aliases, hides owner controls, and retains only a digest at the terminal deadline', async () => {
  const { lease, id } = await reserve('create-site');
  const access = await prepareAccess({ passwordMode: 'pending', expiresIn: '1h' });
  const op = crypto.randomUUID();
  await expect(
    createSite(
      dropped(2),
      fixture.bucket,
      actor,
      domain,
      op,
      await files(),
      'rest',
      'expired-alias',
      access,
      lease,
    ),
  ).rejects.toThrow('reply lost');
  const site = await db
    .prepare('SELECT public_id siteId FROM publications WHERE creation_op=?')
    .bind(op)
    .first<{ siteId: string }>();
  const siteId = site!.siteId;
  const nonowner = await status(id, { ...scope, canReadSiteSettings: false });
  expect(nonowner).toMatchObject({
    receipt: { siteId, access: { mode: 'pending' } },
    current: { liveVersion: 1 },
  });
  expect(nonowner).not.toHaveProperty('current.access');
  clock(1);
  const expired = await status(id);
  expect(expired).toMatchObject({ receipt: { siteId }, current: { expired: true } });
  expect(expired).not.toHaveProperty('current.customUrl');
  vi.setSystemTime(Date.now() + 30 * DAY);
  expect(await status(id)).toEqual({ operationId: id, status: 'unknown' });
  await maintainOperations(db, fixture.bucket);
  const row = await db
    .prepare('SELECT * FROM publication_requests WHERE digest=?')
    .bind(lease.key)
    .first<Record<string, unknown>>();
  expect(Object.entries(row!).filter(([, value]) => value !== null)).toEqual([
    ['digest', lease.key],
  ]);
  await expect(reserveOperation(scope, id, 'create-site')).rejects.toBeInstanceOf(OperationReused);
});

it.each(['create-site', 'deploy-site', 'save-draft', 'promote-draft'] as const)(
  'rolls back the business change on an ignored %s receipt and fences any abandoned snapshot',
  async (action) => {
    const { bucket } = fixture;
    const { lease, id } = await reserve(action);
    const content = await files();
    const { siteId, deploymentId } = await createSite(
      db,
      bucket,
      actor,
      domain,
      crypto.randomUUID(),
      content,
    );
    const draft =
      action === 'promote-draft'
        ? await saveDraft(draftScope, await prepareDraft(draftScope, siteId), content)
        : null;
    const before = (await siteUpdateTarget(db, actor, domain, siteId))!;
    const operation = crypto.randomUUID();
    await db
      .prepare(
        "CREATE TRIGGER ignore_commit BEFORE UPDATE ON publication_requests WHEN NEW.status='committed' BEGIN SELECT RAISE(IGNORE); END",
      )
      .run();
    try {
      switch (action) {
        case 'create-site':
          await expect(
            createSite(
              db,
              bucket,
              actor,
              domain,
              operation,
              content,
              'rest',
              'uncommitted-alias',
              undefined,
              lease,
            ),
          ).rejects.toThrow();
          expect(
            await db
              .prepare('SELECT 1 FROM site_aliases WHERE hostname=?')
              .bind('uncommitted-alias.' + domain)
              .first(),
          ).toBeNull();
          expect(
            await db
              .prepare('SELECT state FROM publications WHERE creation_op=?')
              .bind(operation)
              .first(),
          ).toEqual({ state: 'pending' });
          break;
        case 'deploy-site':
          await expect(updateSite(db, bucket, before, operation, content, lease)).rejects.toThrow();
          break;
        case 'save-draft':
          await expect(
            saveDraft(
              { ...draftScope, operation: lease },
              await prepareDraft(draftScope, siteId),
              content,
            ),
          ).rejects.toThrow();
          break;
        case 'promote-draft':
          await expect(
            manageDraft(
              { ...draftScope, operation: lease },
              {
                action,
                kind: 'site',
                id: siteId,
                version: draft!.version,
                revision: draft!.revision,
                deploymentId: draft!.deploymentId,
              },
            ),
          ).rejects.toThrow();
          break;
      }
    } finally {
      await db.prepare('DROP TRIGGER ignore_commit').run();
    }
    expect(await siteUpdateTarget(db, actor, domain, siteId)).toEqual(before);
    expect(await status(id)).toMatchObject({ status: 'pending' });
    clock(1);
    await maintainOperations(db, bucket);
    expect(await status(id)).toMatchObject({ status: 'failed' });
    vi.setSystemTime(Date.now() + DAY);
    await maintainOperations(db, bucket);
    vi.setSystemTime(Date.now() + 15 * 60_000);
    await maintainOperations(db, bucket);
    expect(await bucket.get(deploymentRoot(siteId, deploymentId) + 'manifest.json')).not.toBeNull();
    if (action === 'create-site')
      expect(
        await db.prepare('SELECT 1 FROM publications WHERE creation_op=?').bind(operation).first(),
      ).toBeNull();
    const drafts = await manageDraft(draftScope, {
      action: 'list-drafts',
      kind: 'site',
      id: siteId,
    });
    expect(drafts).toMatchObject({ items: draft ? [{ deploymentId: draft.deploymentId }] : [] });
  },
);

it('does not report a terminal transition again after a lost failure acknowledgement', async () => {
  const { id, lease } = await reserve('create-document');
  await db
    .prepare(
      "CREATE TRIGGER ignore_failure BEFORE UPDATE ON publication_requests WHEN NEW.status='failed' BEGIN SELECT RAISE(IGNORE); END",
    )
    .run();
  try {
    expect(await failOperation(scope, lease, 'CONFLICT')).toBe(false);
    expect(await status(id)).toMatchObject({ status: 'pending' });
  } finally {
    await db.prepare('DROP TRIGGER ignore_failure').run();
  }
  await expect(
    failOperation({ ...scope, db: dropped(1) }, lease, 'INVALID_DOCUMENT'),
  ).rejects.toThrow('reply lost');
  expect(await failOperation(scope, lease, 'CONFLICT')).toBe(false);
  expect(await status(id)).toMatchObject({ status: 'failed', error: { code: 'INVALID_DOCUMENT' } });
});

it('keeps the private owner preview after reader expiry, then revokes it on disable', async () => {
  const { siteId } = await createSite(
    db,
    fixture.bucket,
    actor,
    domain,
    crypto.randomUUID(),
    await files(),
    'rest',
    undefined,
    await prepareAccess({ passwordMode: 'pending', expiresIn: '1h' }),
  );
  const { id, lease } = await reserve('save-draft');
  const draft = await saveDraft(
    { ...draftScope, operation: lease },
    await prepareDraft(draftScope, siteId),
    await files(),
  );
  clock(1);
  expect(await status(id)).toMatchObject({
    current: { expired: true, previewUrl: draft.previewUrl },
  });
  await changeAccess(
    db,
    { ...actor, id: siteId, kind: 'site', domain, revision: draft.revision },
    'disable',
  );
  expect(await status(id)).not.toHaveProperty('current.previewUrl');
});

it('does not deliver a stale creation alias or live version after a lost batch acknowledgement', async () => {
  const { bucket } = fixture;
  const created = await reserve('create-site');
  const operation = crypto.randomUUID();
  let siteId = '';
  const changed = dropped(2, async () => {
    const row = await db
      .prepare('SELECT public_id id FROM publications WHERE creation_op=?')
      .bind(operation)
      .first<{ id: string }>();
    siteId = row!.id;
    await setSiteAlias(
      db,
      { ...actor, domain, id: siteId, kind: 'site', revision: 2 },
      'replacement',
    );
  });
  await expect(
    createSite(
      changed,
      bucket,
      actor,
      domain,
      operation,
      await files(),
      'rest',
      'outdated',
      undefined,
      created.lease,
    ),
  ).rejects.toThrow();
  expect(await status(created.id)).toMatchObject({
    current: { customUrl: 'https://replacement.' + domain },
  });
  const target = async () => (await siteUpdateTarget(db, actor, domain, siteId, aliases))!;
  const update = await reserve('deploy-site');
  const superseded = dropped(2, async () => {
    await updateSite(db, bucket, await target(), crypto.randomUUID(), await files());
  });
  await expect(
    updateSite(
      superseded,
      bucket,
      await target(),
      crypto.randomUUID(),
      await files(),
      update.lease,
    ),
  ).rejects.toThrow();
  expect(await status(update.id)).toMatchObject({
    receipt: { version: 2 },
    current: { liveVersion: 3, isCurrent: false },
  });
});

it.each(['promote', 'disable', 'discard'] as const)(
  'does not confirm a lost draft response after a concurrent %s',
  async (action) => {
    const { siteId } = await createSite(
      db,
      fixture.bucket,
      actor,
      domain,
      crypto.randomUUID(),
      await files(),
    );
    const saved = await reserve('save-draft');
    const stale = dropped(2, async () => {
      const row = await db
        .prepare('SELECT deployment_id deploymentId FROM site_drafts WHERE site_id=?')
        .bind(siteId)
        .first<{ deploymentId: string }>();
      const target = {
        id: siteId,
        kind: 'site' as const,
        revision: 3,
        deploymentId: row!.deploymentId,
        version: 2,
      };
      if (action === 'disable') await changeAccess(db, { ...target, domain, ...actor }, 'disable');
      else if (action === 'promote')
        await manageDraft(draftScope, { ...target, action: 'promote-draft' });
      else
        await manageDraft(draftScope, {
          ...target,
          action: 'discard-draft',
          confirmDeploymentId: target.deploymentId,
        });
    });
    await expect(
      saveDraft(
        { ...draftScope, db: stale, operation: saved.lease },
        await prepareDraft(draftScope, siteId),
        await files(),
      ),
    ).rejects.toThrow();
    const result = await status(saved.id);
    expect(result).not.toHaveProperty('current.previewUrl');
    expect(result).toMatchObject(
      action === 'discard'
        ? { receiptAvailable: false }
        : action === 'promote'
          ? { current: { draft: 'promoted' } }
          : { current: { state: 'disabled' } },
    );
  },
);
