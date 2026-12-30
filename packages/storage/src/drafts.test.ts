import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { sha256Hex } from '@mote/core';
import type { DraftSaved } from '@mote/protocol';
import { openTestDatabase } from './test-db.js';
import {
  createSite,
  siteUpdateTarget,
  updateSite,
  resolveSiteDeployment,
  rollbackSite,
  deleteHistoricalVersion,
  deploymentRoot,
} from './deployments.js';
import { changeAccess } from './lifecycle.js';
import { managePublication } from './settings.js';
import { readFileSync } from 'node:fs';
import { testSchema } from '../test-schema.js';
import { resumeSiteCleanup } from './site-cleanup.js';
import { maintainOperations } from './recovery-maintenance.js';
import {
  prepareDraft,
  saveDraft,
  manageDraft,
  retryDraftCleanup,
  type DraftScope,
} from './drafts.js';
import {
  issueDraftTicket,
  exchangeDraftTicket,
  resolveDraftPreview,
  lookupDraft,
} from './draft-preview.js';

let fixture: Awaited<ReturnType<typeof openTestDatabase>>;
const actor = { actorKind: 'user', actorId: 'owner', spaceId: 'mine' } as const;
const domain = 'mote.example';
const aliases = { readable: true, writable: true, reserved: '' };
let scope: DraftScope;
beforeAll(async () => {
  fixture = await openTestDatabase();
  scope = { db: fixture.db, bucket: fixture.bucket, ...actor, domain, aliases, writable: true };
});
afterAll(async () => {
  await fixture?.close();
});
async function files(content = 'draft') {
  const bytes = new TextEncoder().encode(content);
  return [
    {
      bytes,
      sha256: await sha256Hex(bytes),
      size: bytes.length,
      contentType: 'text/html' as const,
      path: 'index.html',
    },
  ];
}
async function create(name?: string) {
  return createSite(
    scope.db,
    scope.bucket,
    actor,
    domain,
    crypto.randomUUID(),
    await files('live'),
    'rest',
    name,
  );
}
async function save(id: string) {
  return saveDraft(scope, await prepareDraft(scope, id), await files());
}
const list = (id: string) => manageDraft(scope, { kind: 'site', id, action: 'list-drafts' });
const change = ({ siteId: id, deploymentId, version, revision }: DraftSaved) => ({
  kind: 'site' as const,
  id,
  deploymentId,
  version,
  revision,
});
const promote = (d: DraftSaved) => manageDraft(scope, { ...change(d), action: 'promote-draft' });
const discard = (d: DraftSaved) =>
  manageDraft(scope, {
    ...change(d),
    action: 'discard-draft',
    confirmDeploymentId: d.deploymentId,
  });
const ref = (d: DraftSaved) => d.previewUrl.split('#draft=')[1]!;
const grant = async (d: DraftSaved) => {
  const ticket = await issueDraftTicket(scope, ref(d));
  const token = await exchangeDraftTicket(scope.db, domain, ref(d), ticket);
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  return token!;
};
it('keeps pending snapshots private, promotes exactly the selected snapshot and preserves the alias', async () => {
  const { db, bucket } = scope;
  const first = await create('weekly');
  const a = await save(first.siteId);
  const b = await save(a.siteId);
  expect(a).toMatchObject({
    status: 'draft',
    version: 2,
    baseVersion: 1,
    liveVersion: 1,
    revision: 3,
  });
  expect(a).not.toHaveProperty('url');
  expect(b.version).toBe(3);
  expect(await list(a.siteId)).toMatchObject({
    revision: 4,
    liveVersion: 1,
    items: [{ version: 3 }, { version: 2 }],
  });
  expect(await resolveSiteDeployment(db, domain, 'weekly', false, aliases)).toMatchObject({
    deploymentId: first.deploymentId,
  });
  const preview = await db
    .prepare('SELECT preview_id id FROM deployments WHERE deployment_id=?')
    .bind(a.deploymentId)
    .first<{ id: string }>();
  expect(await resolveSiteDeployment(db, domain, preview!.id, true)).toBeNull();
  expect(await rollbackSite(db, bucket, { ...scope, ...a, revision: 4 })).toBeNull();
  expect(await deleteHistoricalVersion(db, { ...scope, ...a, revision: 4 })).toBeNull();
  await expect(promote(a)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  const token = await grant(a);
  expect(await promote({ ...a, revision: 4 })).toMatchObject({
    status: 'live',
    deploymentId: a.deploymentId,
    version: 2,
    revision: 5,
    customUrl: first.customUrl,
  });
  expect(await resolveDraftPreview(db, domain, ref(a), token)).toBeNull();
  expect(await resolveSiteDeployment(db, domain, 'weekly', false, aliases)).toMatchObject({
    deploymentId: a.deploymentId,
  });
  expect(await resolveSiteDeployment(db, domain, preview!.id, true)).toMatchObject({
    deploymentId: a.deploymentId,
  });
  expect(await list(a.siteId)).toMatchObject({
    items: [{ version: 3, stale: true, actions: ['discard'] }],
  });
  await expect(promote({ ...b, revision: 5 })).rejects.toMatchObject({ code: 'DRAFT_STALE' });
});
it('rejects stale promotion even when the live pointer returns to its base', async () => {
  const { db, bucket } = scope;
  const first = await create();
  const a = await save(first.siteId);
  const target = await siteUpdateTarget(db, actor, domain, a.siteId);
  expect(
    await updateSite(db, bucket, target!, crypto.randomUUID(), await files('next')),
  ).toMatchObject({ version: 3 });
  expect(await rollbackSite(db, bucket, { ...scope, ...first, revision: 4 })).toMatchObject({
    version: 1,
  });
  await expect(promote({ ...a, revision: 5 })).rejects.toMatchObject({ code: 'DRAFT_STALE' });
});
it('binds one-time grants to the draft, host, owner, epoch and active lifetime', async () => {
  const { db } = scope;
  const a = await save((await create()).siteId);
  const b = await save(a.siteId);
  const id = ref(a);
  expect(await lookupDraft({ ...scope, spaceId: 'another' }, id)).toBeNull();
  const ticket = await issueDraftTicket(scope, id);
  expect(await exchangeDraftTicket(db, domain, ref(b), ticket)).toBeNull();
  expect(await exchangeDraftTicket(db, 'other.example', id, ticket)).toBeNull();
  const tokens = await Promise.all([1, 2].map(() => exchangeDraftTicket(db, domain, id, ticket)));
  expect(tokens.filter(Boolean)).toHaveLength(1);
  const token = tokens.find(Boolean)!;
  expect(await resolveDraftPreview(db, domain, id, token)).toMatchObject({
    deploymentId: a.deploymentId,
  });
  expect(await resolveDraftPreview(db, domain, ref(b), token)).toBeNull();
  expect(await resolveDraftPreview(db, domain, id, token, Date.now() + 1)).toBeNull();
  const target = { kind: 'site' as const, id: a.siteId, domain, ...actor, revision: b.revision };
  await changeAccess(db, target, 'disable');
  expect(await lookupDraft(scope, id)).toBeNull();
  await changeAccess(db, { ...target, revision: target.revision + 1 }, 'restore');
  expect(await resolveDraftPreview(db, domain, id, token)).toBeNull();
});
it('blocks a damaged snapshot, withdraws before cleanup, retries cleanup and never recycles the version', async () => {
  const { db, bucket } = fixture;
  const a = await save((await create()).siteId);
  const token = await grant(a);
  await bucket.put(deploymentRoot(a.siteId, a.deploymentId) + 'files/index.html', 'other');
  await expect(promote(a)).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
  const blocked = {
    ...scope,
    bucket: {
      get: bucket.get.bind(bucket),
      put: bucket.put.bind(bucket),
      list: bucket.list.bind(bucket),
      delete: async () => {
        throw new Error('busy');
      },
    },
  };
  expect(
    await manageDraft(blocked, {
      ...change(a),
      action: 'discard-draft',
      confirmDeploymentId: a.deploymentId,
    }),
  ).toMatchObject({ cleanupPending: true });
  expect(await resolveDraftPreview(db, domain, ref(a), token)).toBeNull();
  expect(await list(a.siteId)).toMatchObject({ items: [{ cleanupPending: true, actions: [] }] });
  expect(await retryDraftCleanup(scope, a.siteId, a.deploymentId, a.revision + 1)).toEqual({
    pending: false,
  });
  expect(await list(a.siteId)).toMatchObject({ items: [] });
  expect((await save(a.siteId)).version).toBe(3);
});
it('allows only one of two competing actions and removes drafts on whole-site deletion', async () => {
  const { db, bucket } = scope;
  const a = await save((await create()).siteId);
  const results = await Promise.allSettled([promote(a), discard(a)]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const b = await save(a.siteId);
  const token = await grant(b);
  const deleted = await changeAccess(
    db,
    { kind: 'site', domain, id: b.siteId, ...actor, revision: b.revision },
    'delete',
  );
  expect(await resolveDraftPreview(db, domain, ref(b), token)).toBeNull();
  expect(
    await resumeSiteCleanup(db, bucket, deleted!.jobId!, {
      ...scope,
      siteId: b.siteId,
      revision: deleted!.revision,
    }),
  ).toEqual({ pending: false });
  expect(
    await db.prepare('SELECT 1 FROM site_drafts WHERE site_id=?').bind(b.siteId).first(),
  ).toBeNull();
});

it('expires both one-time tickets and established sessions at their deadlines', async () => {
  const { db } = scope;
  const draft = await save((await create()).siteId);
  const id = ref(draft);
  const token = await grant(draft);
  const ticket = await issueDraftTicket(scope, id);
  await db.prepare('UPDATE draft_grants SET deadline=? WHERE ref=?').bind(Date.now(), id).run();
  expect(await exchangeDraftTicket(db, domain, id, ticket)).toBeNull();
  expect(await resolveDraftPreview(db, domain, id, token)).toBeNull();
});

it('pins the revision and paginates strictly before the last returned version', async () => {
  const { siteId } = await create();
  for (let i = 0; i < 21; i++) await save(siteId);
  const page = await list(siteId);
  expect(page).toMatchObject({ status: 'drafts', liveVersion: 1, revision: 23, nextBefore: 3 });
  if (page.status !== 'drafts') throw new Error();
  expect(page.items.map((d) => d.version)).toEqual(Array.from({ length: 20 }, (_, i) => 22 - i));
  const last = await manageDraft(
    { ...scope, writable: false },
    { kind: 'site', id: siteId, action: 'list-drafts', before: page.nextBefore! },
  );
  expect(last).toMatchObject({
    nextBefore: null,
    revision: 23,
    items: [{ version: 2, actions: [] }],
  });
}, 20000);

it('holds whole-site cleanup until an in-flight draft loses its revision', async () => {
  const { db, bucket } = fixture;
  const { siteId } = await create();
  const target = await prepareDraft(scope, siteId);
  let jobId = 0;
  const deleting = { ...scope, siteId, revision: target.revision + 1 };
  const paused = {
    ...scope,
    bucket: {
      get: bucket.get.bind(bucket),
      list: bucket.list.bind(bucket),
      delete: bucket.delete.bind(bucket),
      async put(...args: Parameters<typeof bucket.put>) {
        const result = await bucket.put(...args);
        if (args[0].endsWith('manifest.json')) {
          const job = await changeAccess(
            db,
            { kind: 'site', id: siteId, domain, ...actor, revision: target.revision },
            'delete',
          );
          jobId = job!.jobId!;
          expect(await resumeSiteCleanup(db, bucket, jobId, deleting)).toEqual({ pending: true });
        }
        return result;
      },
    },
  };
  await expect(saveDraft(paused, target, await files())).rejects.toMatchObject({
    code: 'REVISION_CONFLICT',
  });
  expect(await resumeSiteCleanup(db, bucket, jobId, deleting)).toEqual({ pending: false });
  expect((await bucket.list({ prefix: 'sites/' + siteId + '/', limit: 1 })).objects).toHaveLength(
    0,
  );
});

function interceptUpload(put: DraftScope['bucket']['put']): DraftScope['bucket'] {
  const { bucket } = fixture;
  return {
    get: bucket.get.bind(bucket),
    list: bucket.list.bind(bucket),
    delete: bucket.delete.bind(bucket),
    put,
  };
}

async function upload(action: string, siteId: string, writer: DraftScope) {
  const target = await prepareDraft(scope, siteId);
  const content = await files();
  return action === 'deploy'
    ? updateSite(writer.db, writer.bucket, target, crypto.randomUUID(), content)
    : saveDraft(writer, target, content);
}

it.each(['deploy', 'save-draft'])(
  'drains an interrupted untracked %s and lets whole-site deletion finish',
  async (action) => {
    const { db, bucket } = fixture;
    const { siteId, deploymentId } = await create();
    const target = await prepareDraft(scope, siteId);
    const live = deploymentRoot(siteId, deploymentId) + 'manifest.json';
    let abandoned = '';
    // The first object reaches R2, then the Worker loses access to D1
    // before it can close the reservation, including in its catch block.
    const interrupted: DraftScope = {
      ...scope,
      db: {
        prepare(sql) {
          if (abandoned) throw new Error('interrupted');
          return db.prepare(sql);
        },
        batch: db.batch.bind(db),
      },
      bucket: interceptUpload(async (...args) => {
        await bucket.put(...args);
        abandoned = args[0];
        throw new Error('interrupted');
      }),
    };
    await expect(upload(action, siteId, interrupted)).rejects.toThrow('interrupted');
    expect(await bucket.get(abandoned)).not.toBeNull();
    const job = await changeAccess(
      db,
      { kind: 'site', id: siteId, domain, ...actor, revision: target.revision },
      'delete',
    );
    const resume = () =>
      resumeSiteCleanup(db, bucket, job!.jobId!, { ...scope, siteId, revision: job!.revision });
    expect(await resolveSiteDeployment(db, domain, siteId, false)).toBeNull();
    expect(await resume()).toEqual({ pending: true });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now');
    const maintain = async (minutes: number) => {
      clock.mockReturnValue(now + minutes * 60_000);
      await maintainOperations(db, bucket);
    };
    try {
      await maintain(14);
      await maintain(16);
      await maintain(30);
      expect(await bucket.get(abandoned)).not.toBeNull();
      expect(await resume()).toEqual({ pending: true });
      await maintain(31);
      expect(await bucket.get(abandoned)).toBeNull();
      expect(await bucket.get(live)).not.toBeNull();
      expect(await resume()).toEqual({ pending: true });
      await bucket.put(abandoned, 'late put');
      await maintain(46);
      expect(await bucket.get(abandoned)).toBeNull();
      expect(await resume()).toEqual({ pending: true });
      await maintain(61);
      expect(await resume()).toEqual({ pending: false });
      expect(await resume()).toEqual({ pending: false });
      expect((await bucket.list({ prefix: 'sites/' + siteId + '/', limit: 1 })).objects).toEqual(
        [],
      );
    } finally {
      clock.mockRestore();
    }
  },
);

it.each(['deploy', 'save-draft'])(
  'stops an untracked %s before the next put once the writer expires',
  async (action) => {
    const { siteId } = await create();
    const clock = vi.spyOn(Date, 'now');
    const puts: string[] = [];
    const bucket = interceptUpload(async (...args) => {
      puts.push(args[0]);
      const result = await fixture.bucket.put(...args);
      clock.mockReturnValue(Date.now() + 15 * 60_000);
      return result;
    });
    try {
      await expect(upload(action, siteId, { ...scope, bucket })).rejects.toThrow('lease expired');
      expect(puts).toEqual([expect.stringContaining('/files/index.html')]);
      for (const minutes of [16, 15, 15]) {
        clock.mockReturnValue(Date.now() + minutes * 60_000);
        await maintainOperations(fixture.db, fixture.bucket);
      }
      expect(await fixture.bucket.get(puts[0]!)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  },
);

it.each(['deploy', 'save-draft'])(
  'fences an untracked %s at commit even if the Worker clock still permits it',
  async (action) => {
    const { db, bucket } = fixture;
    const live = await create();
    const { siteId } = live;
    const draft = await save(siteId);
    let abandoned = '';
    const delayed = interceptUpload(async (...args) => {
      const result = await bucket.put(...args);
      if (args[0].endsWith('/manifest.json')) {
        abandoned = args[0];
        await db
          .prepare(
            `UPDATE operations SET created_at='2000-01-01T00:00:00.000Z'
           WHERE publication_id=(SELECT id FROM publications WHERE public_id=?)
           AND action=? AND result='pending'`,
          )
          .bind(siteId, action)
          .run();
      }
      return result;
    });
    await expect(upload(action, siteId, { ...scope, bucket: delayed })).rejects.toThrow();
    expect(abandoned).not.toBe('');
    expect(await list(siteId)).toMatchObject({
      liveVersion: 1,
      revision: draft.revision,
      items: [{ deploymentId: draft.deploymentId }],
    });
    const clock = vi.spyOn(Date, 'now');
    try {
      await maintainOperations(db, bucket);
      clock.mockReturnValue(Date.now() + 15 * 60_000);
      await maintainOperations(db, bucket);
      expect(await bucket.get(abandoned)).toBeNull();
      for (const version of [live, draft]) {
        expect(
          await bucket.get(deploymentRoot(siteId, version.deploymentId) + 'manifest.json'),
        ).not.toBeNull();
      }
    } finally {
      clock.mockRestore();
    }
  },
);

it.each(['lost reservation', 'schema unavailable'])(
  'releases writers before deletion after %s',
  async (failure) => {
    const { siteId } = await create();
    const { db, bucket } = scope;
    const target = await prepareDraft(scope, siteId);
    const interrupted: DraftScope['db'] = {
      batch: db.batch.bind(db),
      prepare(sql) {
        if (failure === 'schema unavailable' && sql.includes('sqlite_master'))
          throw new Error(failure);
        const stmt = db.prepare(sql);
        if (failure !== 'lost reservation' || !sql.includes('INSERT INTO operations')) return stmt;
        return {
          ...stmt,
          bind(...values) {
            const bound = stmt.bind(...values);
            return {
              ...bound,
              async run() {
                await bound.run();
                throw new Error(failure);
              },
            };
          },
        };
      },
    };
    await expect(
      failure === 'lost reservation'
        ? saveDraft({ ...scope, db: interrupted }, target, await files())
        : updateSite(interrupted, bucket, target, crypto.randomUUID(), await files()),
    ).rejects.toThrow(failure);
    const job = await changeAccess(
      db,
      { kind: 'site', id: siteId, domain, ...actor, revision: target.revision },
      'delete',
    );
    expect(
      await resumeSiteCleanup(db, bucket, job!.jobId!, {
        ...scope,
        siteId,
        revision: job!.revision,
      }),
    ).toEqual({ pending: false });
  },
);

it('reconciles a lost save response without deleting the committed snapshot', async () => {
  const { siteId } = await create();
  const { db } = scope;
  const interrupted: DraftScope['db'] = {
    prepare: db.prepare.bind(db),
    async batch(sql) {
      await db.batch(sql);
      throw new Error('lost response');
    },
  };
  const draft = await saveDraft(
    { ...scope, db: interrupted },
    await prepareDraft(scope, siteId),
    await files(),
  );
  expect(await promote(draft)).toMatchObject({ status: 'live', version: 2 });
});

it('distinguishes an unavailable deployment from a changed selection', async () => {
  const a = await save((await create()).siteId);
  const b = await save((await create()).siteId);
  await expect(promote({ ...a, deploymentId: b.deploymentId })).rejects.toMatchObject({
    code: 'TARGET_UNAVAILABLE',
  });
  await expect(promote({ ...a, version: a.version + 1 })).rejects.toMatchObject({
    code: 'STATE_CONFLICT',
  });
});
it('does not complete a cleanup if removal of the draft record was skipped', async () => {
  const { db } = scope;
  const draft = await save((await create()).siteId);
  const token = await grant(draft);
  await db
    .prepare(
      'CREATE TRIGGER skip_removal BEFORE DELETE ON site_drafts BEGIN SELECT RAISE(IGNORE); END',
    )
    .run();
  try {
    await expect(discard(draft)).rejects.toThrow();
  } finally {
    await db.prepare('DROP TRIGGER skip_removal').run();
  }
  expect(await resolveDraftPreview(db, domain, ref(draft), token)).toBeNull();
  expect(await list(draft.siteId)).toMatchObject({ items: [{ cleanupPending: true }] });
  expect(
    await retryDraftCleanup(scope, draft.siteId, draft.deploymentId, draft.revision + 1),
  ).toEqual({ pending: false });
  expect(
    await db.prepare('SELECT 1 FROM draft_grants WHERE ref=?').bind(ref(draft)).first(),
  ).toBeNull();
});

it('requires renewed confirmation after renaming and changing access, preserving the reviewed settings on promotion', async () => {
  const draft = await save((await create()).siteId);
  const owner = { ...scope, sites: true, canEditAccess: true, canEditAliases: true };
  const site = { kind: 'site' as const, id: draft.siteId };
  await managePublication(owner, {
    ...site,
    action: 'set-subdomain',
    subdomain: 'demos',
    revision: 3,
  });
  await managePublication(owner, {
    ...site,
    action: 'password',
    password: 'private-fixture-only',
    revision: 4,
  });
  const settings = await managePublication(owner, {
    ...site,
    action: 'expiry',
    expiresIn: '7d',
    revision: 5,
  });
  if (!('access' in settings)) throw new Error('No access settings');
  await expect(promote(draft)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  const access = () =>
    scope.db
      .prepare(
        `SELECT p.access_mode mode,p.expires_at deadline,p.access_revision revision,c.password_hash hash
 FROM publications p JOIN publication_passwords c ON c.publication_id=p.id WHERE p.kind='site' AND p.public_id=?`,
      )
      .bind(draft.siteId)
      .first();
  const before = await access();
  expect(before).toMatchObject({
    mode: 'password',
    deadline: Date.parse(settings.access.expiresAt!),
  });
  expect(await list(draft.siteId)).toMatchObject({
    revision: 6,
    items: [{ version: 2, stale: false }],
  });
  expect(await promote({ ...draft, revision: 6 })).toMatchObject({
    status: 'live',
    revision: 7,
    customUrl: 'https://demos.' + domain,
    access: settings.access,
  });
  expect(await access()).toEqual(before);
});

it('upgrades an existing Site with a live snapshot and rollback history in place', async () => {
  const migration = readFileSync(
    new URL('../migrations/0007_site_drafts.sql', import.meta.url),
    'utf8',
  );
  const before = testSchema.indexOf(migration);
  expect(before).toBeGreaterThan(0);
  const legacy = await openTestDatabase(testSchema.slice(0, before));
  const { db, bucket } = legacy;
  try {
    const first = await createSite(
      db,
      bucket,
      actor,
      domain,
      crypto.randomUUID(),
      await files('v1'),
    );
    const target = await siteUpdateTarget(db, actor, domain, first.siteId);
    await updateSite(db, bucket, target!, crypto.randomUUID(), await files('v2'));
    const old = await db
      .prepare('SELECT preview_id id FROM deployments WHERE site_id=? AND version=1')
      .bind(first.siteId)
      .first<{ id: string }>();
    await db.batch(
      migration
        .split(';')
        .filter((s) => s.trim())
        .map((s) => db.prepare(s)),
    );
    expect(await resolveSiteDeployment(db, domain, old!.id, true)).toMatchObject({
      deploymentId: first.deploymentId,
    });
    const migrated = { ...scope, db, bucket };
    const draft = await saveDraft(
      migrated,
      await prepareDraft(migrated, first.siteId),
      await files('v3'),
    );
    expect(draft).toMatchObject({ version: 3, baseVersion: 2, revision: 4 });
    expect(await rollbackSite(db, bucket, { ...migrated, ...first, revision: 4 })).toMatchObject({
      version: 1,
    });
    await expect(
      manageDraft(migrated, { ...change(draft), action: 'promote-draft', revision: 5 }),
    ).rejects.toMatchObject({ code: 'DRAFT_STALE' });
  } finally {
    await legacy.close();
  }
});
