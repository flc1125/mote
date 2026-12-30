import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createBackfill } from './backfill.js';
import { createCatalog } from './catalog.js';
import { documentRoot, reserveDocument } from './documents.js';
import { editDocument } from './management.js';
import { changeAccess, resumeCleanup } from './lifecycle.js';
import { openTestDatabase } from './test-db.js';

let fixture: Awaited<ReturnType<typeof openTestDatabase>>;
beforeAll(async () => {
  fixture = await openTestDatabase();
});
afterAll(async () => {
  await fixture?.close();
});

async function seed(id: string, layout = 'legacy') {
  await fixture.db
    .prepare(
      `INSERT INTO publications(kind,public_id,space_id,layout,state,title,filename,note,display_name,favorite,bytes)
  VALUES('document',?,'personal',?,'active','Title','doc.md','private','alias',1,200)`,
    )
    .bind(id, layout)
    .run();
  return { id, spaceId: 'personal', actorId: 'owner', revision: 1 };
}

it('archives independently of visibility and serializes concurrent actions on a revision', async () => {
  const { db } = fixture;
  const target = await seed('A'.repeat(16));
  const lookup = () => createCatalog(db).lookupPublication('document', target.id);
  expect(await editDocument(db, target, { action: 'archive', value: true })).toMatchObject({
    revision: 2,
  });
  expect(await lookup()).toMatchObject({ status: 'active' });
  target.revision++;
  expect(await changeAccess(db, { ...target, spaceId: 'wrong' }, 'delete')).toBeNull();
  expect(await changeAccess(db, target, 'restore')).toBeNull();
  const writes = await Promise.all([
    changeAccess(db, target, 'disable'),
    changeAccess(db, target, 'disable'),
  ]);
  expect(writes.filter(Boolean)).toHaveLength(1);
  expect(await changeAccess(db, target, 'delete')).toBeNull();
  expect(await lookup()).toEqual({ status: 'hidden' });
  target.revision++;
  expect(await changeAccess(db, target, 'restore')).toMatchObject({ revision: 4 });
  expect(await lookup()).toMatchObject({ status: 'active' });
  expect(
    await db.prepare('SELECT archived FROM publications WHERE public_id=?').bind(target.id).first(),
  ).toEqual({ archived: 1 });
  expect(await db.prepare('SELECT count(*) n FROM cleanup_jobs').first()).toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) n FROM operations').first()).toEqual({ n: 3 });
});

it.each(['managed', 'legacy'] as const)(
  'hides first, resumes %s cleanup and blocks stale imports and reuse',
  async (layout) => {
    const { db, bucket } = fixture;
    const id = (layout === 'managed' ? 'B' : 'C').repeat(16);
    const target = await seed(id, layout);
    const prefix = documentRoot(layout, id) + '/';
    const unrelated = [
      prefix.slice(0, -1) + 'X/document.md',
      documentRoot(layout === 'managed' ? 'legacy' : 'managed', id) + '/document.md',
    ];
    for (const key of [
      ...unrelated,
      prefix + 'document.md',
      prefix + 'assets/a',
      prefix + 'manifest.json',
    ])
      await bucket.put(key, 'fixture');
    const deletion = await changeAccess(db, target, 'delete');
    const jobId = deletion!.jobId!;
    expect(jobId).toBeGreaterThan(0);
    target.revision++;
    const lookup = () => createCatalog(db).lookupPublication('document', id);
    expect(await lookup()).toEqual({ status: 'hidden' });
    const list = vi.fn(bucket.list.bind(bucket));
    const failing = {
      list,
      delete: async () => {
        throw new Error('R2 interrupted');
      },
    };
    for (const unsafe of [{ spaceId: 'other' }, { id: 'D'.repeat(16) }, { revision: 1 }]) {
      expect(await resumeCleanup(db, failing, jobId, { ...target, ...unsafe })).toBeNull();
    }
    expect(list).not.toHaveBeenCalled();
    expect(await resumeCleanup(db, failing, jobId, target)).toEqual({ pending: true });
    expect(
      await db.prepare('SELECT state,attempts FROM cleanup_jobs WHERE id=?').bind(jobId).first(),
    ).toEqual({ state: 'failed', attempts: 1 });
    expect(await changeAccess(db, target, 'restore')).toBeNull();
    expect(await lookup()).toEqual({ status: 'hidden' });
    const partial = { list, delete: async (keys: string[]) => bucket.delete(keys[0]!) };
    expect(await resumeCleanup(db, partial, jobId, target)).toEqual({ pending: true });
    expect(await lookup()).toEqual({ status: 'hidden' });
    expect(await resumeCleanup(db, bucket, jobId, target)).toEqual({ pending: false });
    expect(await resumeCleanup(db, bucket, jobId, target)).toEqual({ pending: false });
    expect((await bucket.list({ prefix, limit: 100 })).objects).toEqual([]);
    for (const key of unrelated) expect(await (await bucket.get(key))!.text()).toBe('fixture');
    expect(await lookup()).toEqual({ status: 'hidden' });
    expect(
      await db
        .prepare(
          `SELECT p.*,o.result,j.state jobState FROM publications p JOIN operations o ON p.id=o.publication_id
    JOIN cleanup_jobs j ON j.operation_id=o.operation_id WHERE j.id=?`,
        )
        .bind(jobId)
        .first(),
    ).toMatchObject({
      public_id: expect.stringMatching(/^deleted:[0-9a-f]{64}$/),
      state: 'deleted',
      filename: null,
      title: null,
      display_name: null,
      note: null,
      bytes: 0,
      favorite: 0,
      actor_id: null,
      result: 'committed',
      jobState: 'done',
    });
    const doc = {
      id,
      title: 'stale',
      filename: 'old.md',
      bytes: 500,
      createdAt: new Date().toISOString(),
    };
    expect(
      await reserveDocument(
        db,
        'collision-' + id,
        { spaceId: 'other', actorId: 'token', actorKind: 'token' },
        'rest',
        doc,
      ),
    ).toBe(false);
    const backfill = createBackfill(bucket, db, target.spaceId);
    expect(await backfill.importLegacyPage({ candidates: [doc], errors: [] })).toEqual({
      inserted: 0,
      matched: 0,
      errors: [{ id, reason: 'deleted' }],
    });
    expect(
      await db.prepare('SELECT * FROM publications WHERE public_id=?').bind(id).first(),
    ).toBeNull();
  },
);

it('rolls back a failed queue insert and safely retries after losing the final D1 transaction', async () => {
  const { db, bucket } = fixture;
  const target = await seed('E'.repeat(16));
  const key = 'documents/' + target.id + '/document.md';
  await bucket.put(key, 'fixture');
  const lookup = () => createCatalog(db).lookupPublication('document', target.id);
  await db
    .prepare(
      "CREATE TRIGGER stop_insert BEFORE INSERT ON cleanup_jobs BEGIN SELECT RAISE(ABORT,'queue offline'); END",
    )
    .run();
  await expect(changeAccess(db, target, 'delete')).rejects.toThrow(/queue offline/);
  await db.prepare('DROP TRIGGER stop_insert').run();
  expect(await lookup()).toMatchObject({ status: 'active' });
  expect(await (await bucket.get(key))!.text()).toBe('fixture');
  const deletion = await changeAccess(db, target, 'delete');
  target.revision++;
  const resume = () => resumeCleanup(db, bucket, deletion!.jobId!, target);
  await db
    .prepare(
      "CREATE TRIGGER stop_finish BEFORE UPDATE ON cleanup_jobs WHEN NEW.state='done' BEGIN SELECT RAISE(ABORT,'finish offline'); END",
    )
    .run();
  await expect(resume()).rejects.toThrow(/finish offline/);
  await db.prepare('DROP TRIGGER stop_finish').run();
  expect(await lookup()).toEqual({ status: 'hidden' });
  expect(await bucket.get(key)).toBeNull();
  expect(await resume()).toEqual({ pending: false });
  expect(await lookup()).toEqual({ status: 'hidden' });
});
