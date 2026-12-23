import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openTestDatabase } from './test-db.js';
import { reserveDocument, activateDocument, isCommitted } from './documents.js';
import { createCatalog } from './catalog.js';

let fixture: Awaited<ReturnType<typeof openTestDatabase>>;
beforeAll(async () => {
  fixture = await openTestDatabase();
});
afterAll(async () => {
  await fixture?.close();
});

describe('catalog migration', () => {
  it('reserves public IDs across spaces but scopes uniqueness to the kind', async () => {
    const { db } = fixture;
    const insert = db.prepare(
      "INSERT INTO publications (kind, public_id, space_id, layout, state) VALUES (?, 'same', ?, ?, 'active')",
    );
    await insert.bind('document', 'personal', 'legacy').run();
    await expect(insert.bind('document', 'other', 'legacy').run()).rejects.toThrow(/unique/i);
    await insert.bind('site', 'personal', 'managed').run();
    const catalog = createCatalog(db);
    expect(await catalog.lookupPublication('document', 'same')).toEqual({
      status: 'active',
      layout: 'legacy',
    });
    expect(await catalog.lookupPublication('site', 'same')).toEqual({
      status: 'active',
      layout: 'managed',
    });
  });
  it('keeps a non-public row distinct from a missing row or a failed read', async () => {
    const { db } = fixture;
    const catalog = createCatalog(db);
    expect(await catalog.lookupPublication('document', 'missing')).toEqual({ status: 'missing' });
    for (const state of ['pending', 'disabled', 'deleting', 'deleted']) {
      await db
        .prepare(
          "INSERT INTO publications (kind,public_id,space_id,layout,state) VALUES('document',?,'personal','legacy',?)",
        )
        .bind(state, state)
        .run();
      expect(await catalog.lookupPublication('document', state)).toEqual({ status: 'hidden' });
    }
    const offline = createCatalog({
      prepare() {
        throw new Error('unavailable');
      },
    });
    await expect(offline.lookupPublication('document', 'id')).rejects.toThrow('unavailable');
  });
  it('rejects version collisions and a current deployment belonging to another site', async () => {
    const { db } = fixture;
    for (const id of ['one', 'two']) {
      await db
        .prepare(
          "INSERT INTO publications(kind,public_id,space_id,layout,state) VALUES ('site',?,'personal','managed','active')",
        )
        .bind(id)
        .run();
      await db
        .prepare('INSERT INTO sites(site_id,hostname) VALUES(?,?)')
        .bind(id, id + '.example')
        .run();
    }
    const version = db.prepare(
      "INSERT INTO deployments(site_id,deployment_id,preview_id,version,actor_id,manifest_key) VALUES (?,?,?,?,'agent','fake')",
    );
    await version.bind('one', 'a', 'p', 1).run();
    await expect(version.bind('one', 'b', 'q', 1).run()).rejects.toThrow(/unique/i);
    await expect(version.bind('two', 'c', 'p', 1).run()).rejects.toThrow(/unique/i);
    const point = db.prepare("UPDATE sites SET current_deployment = 'a' WHERE site_id=?");
    await expect(point.bind('one').run()).rejects.toThrow(/foreign key/i);
    await db.prepare("UPDATE deployments SET state='committed' WHERE site_id='one'").run();
    await point.bind('one').run();
    await expect(point.bind('two').run()).rejects.toThrow(/foreign key/i);
    await expect(
      db.prepare("UPDATE deployments SET state='deleted' WHERE site_id='one'").run(),
    ).rejects.toThrow(/foreign key/i);
  });
  it('does not reuse IDs or advance an operation in the wrong space', async () => {
    const { db } = fixture;
    const actor = { actorKind: 'service' as const, actorId: 'bot', spaceId: 'personal' };
    const doc = {
      id: 'doc',
      title: 'Test',
      filename: 'note.md',
      bytes: 8,
      createdAt: new Date().toISOString(),
    };
    expect(await reserveDocument(db, 'op', actor, 'rest', doc)).toBe(true);
    expect(await reserveDocument(db, 'collision', actor, 'mcp-http', doc)).toBe(false);
    expect(
      await db.prepare("SELECT * FROM operations WHERE operation_id='collision'").first(),
    ).toBeNull();
    await expect(activateDocument(db, 'op', 'other')).rejects.toThrow();
    expect(await createCatalog(db).lookupPublication('document', 'doc')).toEqual({
      status: 'hidden',
    });
    await activateDocument(db, 'op', 'personal');
    expect(await isCommitted(db, 'op', 'personal', 'doc')).toBe(true);
    expect(await isCommitted(db, 'op', 'personal', 'different')).toBe(false);
    await db.prepare("UPDATE publications SET state='deleted' WHERE public_id='doc'").run();
    expect(await reserveDocument(db, 'second', actor, 'rest', doc)).toBe(false);
  });
});
