import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '@mote/core';
import { createBackfill } from './backfill.js';
import { openTestDatabase } from './test-db.js';

let fixture: Awaited<ReturnType<typeof openTestDatabase>>;
beforeAll(async () => {
  fixture = await openTestDatabase();
});
afterAll(async () => {
  await fixture?.close();
});

const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const assetId = 'Aq8K3pLm92Xq';
const createdAt = '2026-08-13T01:02:03.000Z';
const markdown = '---\ntitle: hidden\n---\n## Ignore\n# **Mote** [one](./a) `two`\n# Later';
const encode = (value: string) => new TextEncoder().encode(value);
const first = '2'.repeat(16);
const second = '4'.repeat(16);
const late = '1'.repeat(16);

async function seed(id: string, source = markdown) {
  const { bucket } = fixture;
  const root = 'documents/' + id;
  const bytes = encode(source);
  const manifest = {
    version: 1,
    id,
    createdAt,
    source: { name: 'README.md', size: bytes.length, sha256: await sha256Hex(bytes) },
    assets: [
      {
        id: assetId,
        contentType: 'image/png',
        references: ['./a.png'],
        size: image.length,
        sha256: await sha256Hex(image),
      },
    ],
  };
  await bucket.put(root + '/document.md', bytes);
  await bucket.put(root + '/assets/' + assetId, image);
  await bucket.put(root + '/manifest.json', JSON.stringify(manifest));
  return manifest;
}

describe('legacy inventory and import', () => {
  it('resumes after a page boundary and reconciles late writes without resetting metadata', async () => {
    const { bucket, db } = fixture;
    await seed(first);
    await seed(second, 'no heading');
    await bucket.put('documents/' + first + '/nested/manifest.json', '{}');
    await bucket.put('managed/documents/' + first + '/manifest.json', '{}');
    await bucket.put('documents/orphan/document.md', 'orphan');
    const inventory = createBackfill(bucket, db, 'personal', 3);
    const page = await inventory.scanLegacyPage();
    expect(page.cursor).toBeTruthy();
    expect(page.candidates.map((d) => d.id)).toEqual([first]);
    expect(await db.prepare('SELECT * FROM publications').first()).toBeNull();
    expect(await inventory.importLegacyPage(page)).toEqual({ inserted: 1, matched: 1, errors: [] });
    expect(await db.prepare('SELECT * FROM publications').first()).toMatchObject({
      public_id: first,
      title: 'Mote one two',
      filename: 'README.md',
      state: 'active',
      actor_id: null,
      source: 'unknown',
      layout: 'legacy',
      space_id: 'personal',
      bytes: encode(markdown).length + image.length,
      created_at: createdAt,
    });
    await db.prepare("UPDATE publications SET note='private', state='disabled', revision=8").run();
    const resumed = createBackfill(bucket, db, 'personal', 3);
    let cursor = page.cursor;
    while (cursor) {
      const next = await resumed.scanLegacyPage(cursor);
      await resumed.importLegacyPage(next);
      cursor = next.cursor;
    }
    expect(
      await db.prepare('SELECT title FROM publications WHERE public_id=?').bind(second).first(),
    ).toEqual({ title: 'README.md' });
    await seed(late);
    const all = createBackfill(bucket, db, 'personal');
    const snapshot = await all.scanLegacyPage();
    expect(snapshot.errors).toEqual([]);
    expect(snapshot.candidates).toHaveLength(3);
    expect(await all.importLegacyPage(snapshot)).toEqual({ inserted: 1, matched: 3, errors: [] });
    expect(await all.importLegacyPage(snapshot)).toEqual({ inserted: 0, matched: 3, errors: [] });
    expect(await all.countLegacyDocuments()).toBe(3);
    expect(
      await db
        .prepare('SELECT state,note,revision FROM publications WHERE public_id=?')
        .bind(first)
        .first(),
    ).toEqual({ note: 'private', state: 'disabled', revision: 8 });
    expect(await createBackfill(bucket, db, 'other').importLegacyPage(snapshot)).toEqual({
      inserted: 0,
      matched: 0,
      errors: [late, first, second].map((id) => ({ id, reason: 'catalog-conflict' })),
    });
    expect(await (await bucket.get('documents/' + first + '/document.md'))!.text()).toBe(markdown);
  });
  it('excludes deleted rows and privately identifies conflicts before and during import', async () => {
    const { bucket, db } = fixture;
    const gone = 'B'.repeat(16);
    const foreign = 'C'.repeat(16);
    const raced = 'D'.repeat(16);
    await seed(gone);
    await seed(foreign);
    await seed(raced);
    const insert = db.prepare(
      "INSERT INTO publications (kind,public_id,space_id,layout,state) VALUES ('document',?,?,'legacy',?)",
    );
    await insert.bind(gone, 'owned', 'deleted').run();
    await insert.bind(foreign, 'foreign', 'active').run();
    const scan = createBackfill(bucket, db, 'owned');
    const page = await scan.scanLegacyPage();
    expect(page.errors).toEqual(
      expect.arrayContaining([
        { id: gone, reason: 'deleted' },
        { id: foreign, reason: 'catalog-conflict' },
      ]),
    );
    expect(page.candidates.map((d) => d.id)).toEqual([raced]);
    await insert.bind(raced, 'owned', 'deleting').run();
    expect(await scan.importLegacyPage(page)).toEqual({
      inserted: 0,
      matched: 0,
      errors: [{ id: raced, reason: 'deleted' }],
    });
    expect(await scan.countLegacyDocuments()).toBe(0);
    for (const id of [gone, foreign, raced])
      await bucket.delete('documents/' + id + '/manifest.json');
  });
  it('separates malformed, incomplete and corrupt bundles without changing R2', async () => {
    const { bucket, db } = fixture;
    const ids = ['5', '6', '7', '8', '9', 'A'].map((c) => c.repeat(16));
    for (const id of ids) await seed(id);
    await bucket.delete('documents/' + ids[0] + '/assets/' + assetId);
    await bucket.delete('documents/' + ids[1] + '/document.md');
    await bucket.put('documents/' + ids[2] + '/manifest.json', '{');
    await bucket.put('documents/' + ids[3] + '/document.md', markdown.replace('Mote', 'Gone'));
    await bucket.put('documents/' + ids[4] + '/assets/' + assetId, new Uint8Array(image.length));
    await bucket.put('documents/' + ids[5] + '/manifest.json', JSON.stringify(await seed(first)));
    const { errors } = await createBackfill(bucket, db, 'personal').scanLegacyPage();
    expect(errors.map((e) => e.reason)).toEqual([
      'missing-asset',
      'missing-document',
      'invalid-manifest',
      'invalid-document',
      'invalid-asset',
      'id-mismatch',
    ]);
    expect(await (await bucket.get('documents/' + ids[2] + '/manifest.json'))!.text()).toBe('{');
  });
});
