import { readFileSync } from 'node:fs';
import { testSchema } from '../test-schema.js';
import { AliasConflict, setSiteAlias } from './aliases.js';
import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { sha256Hex } from '@mote/core';
import {
  createSite,
  deleteHistoricalVersion,
  resolveSiteDeployment,
  rollbackSite,
  deploymentRoot,
  siteUpdateTarget,
  updateSite,
  type PreparedSiteFile,
} from './deployments.js';
import { resumeSiteCleanup } from './site-cleanup.js';
import { openTestDatabase } from './test-db.js';
import { changeAccess } from './lifecycle.js';
import { capabilityTombstone, type CatalogDatabase } from './catalog.js';

let fixture: Awaited<ReturnType<typeof openTestDatabase>>;
beforeAll(async () => {
  fixture = await openTestDatabase();
});
afterAll(async () => {
  await fixture?.close();
});
const actor = { spaceId: 'personal', actorKind: 'service', actorId: 'ci' } as const;
const domain = 'mote.pub';
async function html(text: string): Promise<PreparedSiteFile> {
  const bytes = new TextEncoder().encode(text);
  return {
    path: 'index.html',
    contentType: 'text/html',
    size: bytes.length,
    bytes,
    sha256: await sha256Hex(bytes),
  };
}
async function create(content = 'first') {
  return createSite(fixture.db, fixture.bucket, actor, domain, crypto.randomUUID(), [
    await html(content),
  ]);
}
async function target(id: string) {
  const site = await siteUpdateTarget(fixture.db, actor, domain, id);
  if (!site) throw new Error('missing target');
  return site;
}
async function current(id: string) {
  return resolveSiteDeployment(fixture.db, domain, id, false);
}
async function deploy(id: string, text: string) {
  const result = await updateSite(
    fixture.db,
    fixture.bucket,
    await target(id),
    crypto.randomUUID(),
    [await html(text)],
  );
  if (!result) throw new Error('unexpected conflict');
  return result;
}
async function history(id: string) {
  return (
    await fixture.db
      .prepare(
        'SELECT deployment_id id, preview_id preview, version,state FROM deployments WHERE site_id=? ORDER BY version',
      )
      .bind(id)
      .all<{ id: string; preview: string; version: number; state: string }>()
  ).results;
}

it('serializes two completed snapshots based on one revision, keeping the losing preview private', async () => {
  const { bucket, db } = fixture;
  const { siteId } = await create();
  const version = await target(siteId);
  let reached = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const paused = {
    async put(...args: Parameters<typeof bucket.put>) {
      const saved = await bucket.put(...args);
      if (args[0].endsWith('/manifest.json')) {
        if (++reached === 2) release();
        await gate;
      }
      return saved;
    },
  };
  const submissions = await Promise.all(
    ['one', 'two'].map(async (text) =>
      updateSite(db, paused, version, crypto.randomUUID(), [await html(text)]),
    ),
  );
  const winners = submissions.filter((r) => r !== null);
  expect(winners).toHaveLength(1);
  expect(winners[0]).toMatchObject({ siteId, version: 2 });
  expect((await current(siteId))?.deploymentId).toBe(winners[0]!.deploymentId);
  const versions = await history(siteId);
  expect(versions.map((v) => v.version)).toEqual([1, 2]);
  for (const item of versions)
    expect((await resolveSiteDeployment(db, domain, item.preview, true))?.deploymentId).toBe(
      item.id,
    );
  expect(
    (
      await db
        .prepare(
          "SELECT result FROM operations WHERE action='deploy' AND publication_id=(SELECT id FROM publications WHERE public_id=?) ORDER BY result",
        )
        .bind(siteId)
        .all()
    ).results,
  ).toEqual([{ result: 'committed' }, { result: 'failed' }]);
  expect((await deploy(siteId, 'three')).version).toBe(3);
});

it.each(['file', 'manifest', 'd1', 'pointer', 'revision', 'audit'])(
  'does not expose a candidate on %s failure',
  async (kind) => {
    const { db, bucket } = fixture;
    const first = await create();
    const { siteId } = first;
    const job = await target(siteId);
    const broken = {
      async put(...args: Parameters<typeof bucket.put>) {
        if (kind === 'file' || (kind === 'manifest' && args[0].endsWith('/manifest.json')))
          throw new Error('write failed');
        return bucket.put(...args);
      },
    };
    const trigger =
      kind === 'd1'
        ? "BEFORE INSERT ON deployments BEGIN SELECT RAISE(ABORT, 'injected error')"
        : kind === 'pointer'
          ? 'BEFORE UPDATE ON sites BEGIN SELECT RAISE(IGNORE)'
          : kind === 'revision'
            ? 'BEFORE UPDATE ON publications BEGIN SELECT RAISE(IGNORE)'
            : kind === 'audit'
              ? "BEFORE UPDATE ON operations WHEN NEW.result='committed' BEGIN SELECT RAISE(IGNORE)"
              : null;
    if (trigger) await db.prepare('CREATE TRIGGER skip_switch ' + trigger + '; END').run();
    try {
      await expect(
        updateSite(db, broken, job, crypto.randomUUID(), [await html('second')]),
      ).rejects.toThrow();
    } finally {
      if (trigger) await db.prepare('DROP TRIGGER skip_switch').run();
    }
    expect((await current(siteId))?.deploymentId).toBe(first.deploymentId);
    expect((await target(siteId)).revision).toBe(job.revision);
    expect(await history(siteId)).toHaveLength(1);
    expect((await deploy(siteId, 'retry')).version).toBe(2);
  },
);

it('reconciles an acknowledged update after another deployment without replaying writes', async () => {
  const { db, bucket } = fixture;
  const { siteId } = await create();
  const count = vi.fn();
  const interrupted: CatalogDatabase = {
    prepare: db.prepare.bind(db),
    batch: async (sql) => {
      count();
      await db.batch(sql);
      await deploy(siteId, 'third');
      throw new Error('lost batch response');
    },
  };
  const result = await updateSite(interrupted, bucket, await target(siteId), crypto.randomUUID(), [
    await html('second'),
  ]);
  expect(result?.version).toBe(2);
  expect(count).toHaveBeenCalledTimes(1);
  expect((await history(siteId)).map((v) => v.version)).toEqual([1, 2, 3]);
});

const owner = { domain, spaceId: 'personal', actorId: 'owner' };
it('retains previews over time and 20 MiB of history and rolls back without writing files', async () => {
  const { db, bucket } = fixture;
  const large = 'x'.repeat(10 * 1024 * 1024);
  const { siteId, deploymentId } = await create(large);
  await deploy(siteId, large);
  const latest = await deploy(siteId, 'third');
  await db
    .prepare("UPDATE deployments SET committed_at='2000-01-01T00:00:00Z' WHERE site_id=?")
    .bind(siteId)
    .run();
  const original = await history(siteId);
  const { revision } = await target(siteId);
  const readOnly = { get: bucket.get.bind(bucket) };
  const result = await rollbackSite(db, readOnly, { ...owner, siteId, deploymentId, revision });
  expect(result).toMatchObject({ revision: revision + 1, version: 1, deploymentId });
  expect((await current(siteId))?.deploymentId).toBe(deploymentId);
  expect(await history(siteId)).toEqual(original);
  expect(
    await db
      .prepare('SELECT bytes,revision FROM publications WHERE public_id=?')
      .bind(siteId)
      .first(),
  ).toEqual({ bytes: large.length, revision: revision + 1 });
  expect(
    await db
      .prepare(
        'SELECT actor_kind,actor_id,previous_version,next_version,result FROM operations WHERE operation_id=?',
      )
      .bind(result!.operationId)
      .first(),
  ).toEqual({
    actor_kind: 'user',
    actor_id: 'owner',
    previous_version: latest.deploymentId,
    next_version: deploymentId,
    result: 'committed',
  });
  expect((await deploy(siteId, 'fourth')).version).toBe(4);
  for (const item of original)
    expect((await resolveSiteDeployment(db, domain, item.preview, true))?.deploymentId).toBe(
      item.id,
    );
  expect(await db.prepare('SELECT count(*) AS n FROM cleanup_jobs').first()).toEqual({ n: 0 });
}, 30000);

it('refuses stale, foreign, current, disabled and unavailable rollback targets', async () => {
  const { db, bucket } = fixture;
  const { siteId, deploymentId } = await create();
  const other = await create();
  const second = await deploy(siteId, 'next');
  const { revision } = await target(siteId);
  const request = { ...owner, siteId, deploymentId, revision };
  const get = vi.fn(bucket.get.bind(bucket));
  for (const diff of [
    { revision: revision - 1 },
    { domain: 'other.test' },
    { spaceId: 'other' },
    { deploymentId: other.deploymentId },
    { deploymentId: second.deploymentId },
    { deploymentId: 'x'.repeat(20) },
  ]) {
    expect(await rollbackSite(db, { get }, { ...request, ...diff })).toBeNull();
  }
  for (const state of ['pending', 'deleting', 'deleted']) {
    await db
      .prepare('UPDATE deployments SET state=? WHERE site_id=? AND deployment_id=?')
      .bind(state, siteId, deploymentId)
      .run();
    expect(await rollbackSite(db, { get }, request)).toBeNull();
    expect(
      await resolveSiteDeployment(db, domain, (await history(siteId))[0]!.preview, true),
    ).toBeNull();
  }
  await db.prepare("UPDATE deployments SET state='committed' WHERE site_id=?").bind(siteId).run();
  await db.prepare("UPDATE publications SET state='disabled' WHERE public_id=?").bind(siteId).run();
  expect(await rollbackSite(db, { get }, request)).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

it.each(['manifest', 'ownership', 'missing', 'truncated', 'digest', 'count'])(
  'keeps the prior version when rollback fails integrity checks (%s)',
  async (reason) => {
    const { db, bucket } = fixture;
    const { siteId, deploymentId } = await create('first');
    const next = await deploy(siteId, 'second');
    const { revision } = await target(siteId);
    const prefix = deploymentRoot(siteId, deploymentId);
    const key = prefix + 'files/index.html';
    if (reason === 'missing') await bucket.delete(key);
    if (reason === 'digest') await bucket.put(key, 'other');
    if (reason === 'truncated') await bucket.put(key, 'x');
    if (reason === 'manifest') await bucket.put(prefix + 'manifest.json', '{}');
    if (reason === 'ownership')
      await db
        .prepare(
          "UPDATE deployments SET manifest_key='outside' WHERE site_id=? AND deployment_id=?",
        )
        .bind(siteId, deploymentId)
        .run();
    if (reason === 'count')
      await db
        .prepare(
          'UPDATE deployments SET file_count=file_count+1 WHERE site_id=? AND deployment_id=?',
        )
        .bind(siteId, deploymentId)
        .run();
    expect(await rollbackSite(db, bucket, { ...owner, siteId, deploymentId, revision })).toBeNull();
    expect((await current(siteId))?.deploymentId).toBe(next.deploymentId);
    expect((await target(siteId)).revision).toBe(revision);
  },
);

it('lets a rollback win against an in-flight upload on the same revision', async () => {
  const { db, bucket } = fixture;
  const { siteId, deploymentId } = await create();
  await deploy(siteId, 'live');
  const job = await target(siteId);
  const delayed = {
    async put(...args: Parameters<typeof bucket.put>) {
      const stored = await bucket.put(...args);
      if (args[0].endsWith('/manifest.json')) {
        expect(
          await rollbackSite(db, bucket, {
            ...owner,
            siteId,
            deploymentId,
            revision: job.revision,
          }),
        ).toMatchObject({ version: 1 });
      }
      return stored;
    },
  };
  expect(await updateSite(db, delayed, job, crypto.randomUUID(), [await html('loser')])).toBeNull();
  expect(await history(siteId)).toHaveLength(2);
  expect((await current(siteId))?.deploymentId).toBe(deploymentId);
  expect((await target(siteId)).revision).toBe(job.revision + 1);
});

it('rechecks a rollback revision after reading historical files', async () => {
  const { db, bucket } = fixture;
  const { siteId, deploymentId } = await create();
  await deploy(siteId, 'second');
  const job = await target(siteId);
  const delayed = {
    async get(key: string) {
      const item = await bucket.get(key);
      if (key.endsWith('/files/index.html')) await deploy(siteId, 'third');
      return item;
    },
  };
  expect(
    await rollbackSite(db, delayed, { ...owner, siteId, deploymentId, revision: job.revision }),
  ).toBeNull();
  expect((await history(siteId))[2]?.id).toBe((await current(siteId))?.deploymentId);
});

it.each(['disabled', 'deleting'])(
  'cannot reactivate a site marked %s during an upload',
  async (state) => {
    const { db, bucket } = fixture;
    const first = await create();
    const { siteId } = first;
    const delayed = {
      async put(...args: Parameters<typeof bucket.put>) {
        const saved = await bucket.put(...args);
        if (args[0].endsWith('/manifest.json')) {
          await db
            .prepare('UPDATE publications SET state=?,revision=revision+1 WHERE public_id=?')
            .bind(state, siteId)
            .run();
        }
        return saved;
      },
    };
    expect(
      await updateSite(db, delayed, await target(siteId), crypto.randomUUID(), [
        await html('later'),
      ]),
    ).toBeNull();
    expect(await current(siteId)).toBeNull();
    const records = await history(siteId);
    expect(records).toHaveLength(1);
    expect(records[0]!.id).toBe(first.deploymentId);
    expect(await resolveSiteDeployment(db, domain, records[0]!.preview, true)).toBeNull();
  },
);

it('checks every historical asset before switching and refuses same-length corruption', async () => {
  const { db, bucket } = fixture;
  const page = await html('main');
  const extra = { ...(await html('other')), path: 'docs/index.html' };
  const { siteId, deploymentId } = await createSite(
    db,
    bucket,
    actor,
    domain,
    crypto.randomUUID(),
    [page, extra],
  );
  const latest = await deploy(siteId, 'second');
  const { revision } = await target(siteId);
  await bucket.put(deploymentRoot(siteId, deploymentId) + 'files/docs/index.html', 'wrong');
  expect(await rollbackSite(db, bucket, { ...owner, siteId, deploymentId, revision })).toBeNull();
  expect((await current(siteId))?.deploymentId).toBe(latest.deploymentId);
});

it('protects the live deployment after rollback, retires only v3 and assigns v4 next', async () => {
  const { db, bucket } = fixture;
  const { siteId, deploymentId } = await create();
  const second = await deploy(siteId, 'second');
  const third = await deploy(siteId, 'third');
  const foreign = await create();
  const versions = await history(siteId);
  const restored = await rollbackSite(db, bucket, { ...owner, siteId, deploymentId, revision: 4 });
  expect(restored?.version).toBe(1);
  const input = { ...owner, siteId, revision: 5, deploymentId: third.deploymentId };
  for (const diff of [
    { deploymentId },
    { revision: 4 },
    { spaceId: 'other' },
    { domain: 'other.test' },
    { deploymentId: foreign.deploymentId },
  ]) {
    expect(await deleteHistoricalVersion(db, { ...input, ...diff })).toBeNull();
  }
  const job = await deleteHistoricalVersion(db, input);
  expect(job).toMatchObject({ revision: 6 });
  const retry = { ...input, revision: 6 };
  const preview = (n: number) => resolveSiteDeployment(db, domain, versions[n]!.preview, true);
  expect(await preview(2)).toBeNull();
  expect(await rollbackSite(db, bucket, retry)).toBeNull();
  expect(await resumeSiteCleanup(db, bucket, job!.jobId, { ...retry, deploymentId })).toBeNull();
  const failing = {
    list: bucket.list.bind(bucket),
    delete: async (keys: string[]) => {
      await bucket.delete(keys[0]!);
      throw new Error('interrupted');
    },
  };
  expect(await resumeSiteCleanup(db, failing, job!.jobId, retry)).toEqual({ pending: true });
  expect((await current(siteId))?.deploymentId).toBe(deploymentId);
  expect((await preview(1))?.deploymentId).toBe(second.deploymentId);
  expect(await resumeSiteCleanup(db, bucket, job!.jobId, retry)).toEqual({ pending: false });
  expect(
    (await bucket.list({ prefix: deploymentRoot(siteId, third.deploymentId), limit: 1 })).objects,
  ).toHaveLength(0);
  expect((await history(siteId))[2]).toMatchObject({
    state: 'deleted',
    preview: expect.not.stringContaining(versions[2]!.preview),
  });
  expect(await preview(0)).not.toBeNull();
  expect(await preview(1)).not.toBeNull();
  expect(await preview(2)).toBeNull();
  expect(await rollbackSite(db, bucket, retry)).toBeNull();
  expect((await deploy(siteId, 'fourth')).version).toBe(4);
});

it('allows exactly one rollback or deletion at a revision, with no losing job', async () => {
  const { db, bucket } = fixture;
  for (const wins of ['rollback', 'delete']) {
    const { siteId, deploymentId } = await create();
    await deploy(siteId, 'two');
    const input = { ...owner, siteId, deploymentId, revision: 3 };
    let job: Awaited<ReturnType<typeof deleteHistoricalVersion>> = null;
    const rollback = await rollbackSite(
      db,
      {
        async get(key) {
          if (wins === 'delete' && !job) job = await deleteHistoricalVersion(db, input);
          return bucket.get(key);
        },
      },
      input,
    );
    if (wins === 'rollback') job = await deleteHistoricalVersion(db, input);
    expect(Boolean(rollback)).toBe(wins === 'rollback');
    expect(Boolean(job)).toBe(wins === 'delete');
    expect(
      await db
        .prepare(
          'SELECT count(*) n FROM cleanup_jobs j JOIN operations o ON o.operation_id=j.operation_id JOIN publications p ON p.id=o.publication_id WHERE p.public_id=?',
        )
        .bind(siteId)
        .first(),
    ).toEqual({ n: wins === 'delete' ? 1 : 0 });
  }
});

it('rolls back preview revocation when the cleanup job is skipped', async () => {
  const { db } = fixture;
  const { siteId, deploymentId } = await create();
  await deploy(siteId, 'two');
  await db
    .prepare(
      'CREATE TRIGGER skip_enqueue BEFORE INSERT ON cleanup_jobs BEGIN SELECT RAISE(IGNORE); END',
    )
    .run();
  try {
    await expect(
      deleteHistoricalVersion(db, { ...owner, siteId, deploymentId, revision: 3 }),
    ).rejects.toThrow();
  } finally {
    await db.prepare('DROP TRIGGER skip_enqueue').run();
  }
  expect((await target(siteId)).revision).toBe(3);
  expect((await history(siteId))[0]?.state).toBe('committed');
});

it('waits for a reserved upload, sweeps orphan files in batches and subsumes pending version jobs', async () => {
  const { db, bucket } = fixture;
  const { siteId, deploymentId } = await create();
  await deploy(siteId, 'two');
  const versionJob = await deleteHistoricalVersion(db, {
    ...owner,
    siteId,
    deploymentId,
    revision: 3,
  });
  const prefix = 'sites/' + siteId + '/';
  const other = await create();
  const site = { ...owner, siteId, revision: 5 };
  let jobId = 0;
  const paused = {
    async put(...args: Parameters<typeof bucket.put>) {
      if (!jobId) {
        const removed = await changeAccess(
          db,
          { ...owner, kind: 'site', id: siteId, revision: 4 },
          'delete',
        );
        jobId = removed!.jobId!;
        expect(await current(siteId)).toBeNull();
        const list = vi.fn(bucket.list.bind(bucket));
        expect(
          await resumeSiteCleanup(db, { list, delete: bucket.delete.bind(bucket) }, jobId, site),
        ).toEqual({ pending: true });
        expect(list).not.toHaveBeenCalled();
      }
      return bucket.put(...args);
    },
  };
  expect(
    await updateSite(db, paused, await target(siteId), crypto.randomUUID(), [
      await html('in-flight'),
    ]),
  ).toBeNull();
  expect(await resumeSiteCleanup(db, bucket, jobId, { ...site, siteId: other.siteId })).toBeNull();
  expect(await resumeSiteCleanup(db, bucket, jobId, { ...site, deploymentId })).toBeNull();
  const page = {
    list: ({ prefix }: { prefix: string }) => bucket.list({ prefix, limit: 1 }),
    delete: bucket.delete.bind(bucket),
  };
  expect(await resumeSiteCleanup(db, page, jobId, site)).toEqual({ pending: true });
  expect(await resumeSiteCleanup(db, bucket, jobId, site)).toEqual({ pending: false });
  expect(await resumeSiteCleanup(db, bucket, jobId, site)).toEqual({ pending: false });
  expect((await bucket.list({ prefix, limit: 1 })).objects).toEqual([]);
  expect(await history(siteId)).toEqual([]);
  expect(await db.prepare('SELECT * FROM sites WHERE site_id=?').bind(siteId).first()).toBeNull();
  expect(
    await db
      .prepare('SELECT state,actor_id,display_name,note,bytes FROM publications WHERE public_id=?')
      .bind(await capabilityTombstone(siteId))
      .first(),
  ).toEqual({ state: 'deleted', actor_id: null, display_name: null, note: null, bytes: 0 });
  expect(
    await db.prepare('SELECT state FROM cleanup_jobs WHERE id=?').bind(versionJob!.jobId).first(),
  ).toEqual({ state: 'done' });
  expect(await current(other.siteId)).not.toBeNull();
});

it('reserves retired site and preview IDs against allocation and guards the deleted deployment prefix', async () => {
  const { db, bucket } = fixture;
  const { siteId, deploymentId } = await create();
  const preview = (await history(siteId))[0]!.preview;
  await deploy(siteId, 'new');
  const input = { ...owner, siteId, deploymentId, revision: 3 };
  const job = await deleteHistoricalVersion(db, input);
  await resumeSiteCleanup(db, bucket, job!.jobId, { ...input, revision: 4 });
  const spy = vi.spyOn(crypto, 'getRandomValues');
  const forceId = (id: string) =>
    spy.mockImplementationOnce((array) => {
      (array as Uint8Array).set([...id].map((x) => 'abcdefghijklmnopqrstuvwxyz234567'.indexOf(x)));
      return array;
    });
  try {
    forceId(deploymentId);
    const put = vi.fn(bucket.put.bind(bucket));
    expect(
      await updateSite(db, { put }, await target(siteId), crypto.randomUUID(), [
        await html('retired'),
      ]),
    ).toBeNull();
    expect(put).not.toHaveBeenCalled();
    forceId('f'.repeat(20));
    forceId(preview);
    await expect(deploy(siteId, 'preview collision')).rejects.toThrow();
    expect(await resolveSiteDeployment(db, domain, preview, true)).toBeNull();
    const deletion = await changeAccess(
      db,
      { ...owner, id: siteId, kind: 'site', revision: 4 },
      'delete',
    );
    expect(
      await resumeSiteCleanup(db, bucket, deletion!.jobId!, { ...owner, siteId, revision: 5 }),
    ).toEqual({ pending: false });
    forceId(siteId);
    await expect(create()).rejects.toThrow();
    expect(await current(siteId)).toBeNull();
  } finally {
    spy.mockRestore();
  }
});

it('preserves existing deployments across migration and supports cleanup before migration', async () => {
  const migration = readFileSync(
    new URL('../migrations/0005_site_aliases.sql', import.meta.url),
    'utf8',
  );
  const before = testSchema.indexOf(migration);
  expect(before).toBeGreaterThan(0);
  const legacy = await openTestDatabase(testSchema.slice(0, before));
  try {
    const { db, bucket } = legacy;
    const files = [await html('legacy')];
    const createOld = () => createSite(db, bucket, actor, domain, crypto.randomUUID(), files);
    const kept = await createOld();
    const { siteId } = await createOld();
    const deleted = await changeAccess(
      db,
      { ...owner, id: siteId, kind: 'site', revision: 2 },
      'delete',
    );
    expect(
      await resumeSiteCleanup(db, bucket, deleted!.jobId!, { ...owner, siteId, revision: 3 }),
    ).toEqual({ pending: false });
    await db.batch(
      migration
        .split(';')
        .filter((s) => s.trim())
        .map((s) => db.prepare(s)),
    );
    const existing = { ...owner, id: kept.siteId, kind: 'site' as const, revision: 2 };
    const policies = { readable: true, writable: false, reserved: '' };
    expect(await setSiteAlias(db, existing, 'prior')).toMatchObject({ url: kept.url, revision: 3 });
    const snapshot = await resolveSiteDeployment(db, domain, kept.siteId, false);
    expect(snapshot).toMatchObject({ deploymentId: kept.deploymentId });
    expect(await resolveSiteDeployment(db, domain, 'prior', false, policies)).toEqual(snapshot);
    expect(await resolveSiteDeployment(db, domain, 'prior', false)).toBeNull();
  } finally {
    await legacy.close();
  }
});

it('commits only one site for a contested hostname and removes the losing reservation', async () => {
  const { db, bucket } = fixture;
  const files = [await html('weekly')];
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  const results = await Promise.allSettled(
    ids.map((op, i) =>
      createSite(db, bucket, actor, domain, op, files, 'rest', i ? 'weekly' : 'Weekly'),
    ),
  );
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const winner = results.find((r) => r.status === 'fulfilled')!;
  expect(winner.value.customUrl).toBe('https://weekly.mote.pub');
  expect(results.find((r) => r.status === 'rejected')!.reason).toBeInstanceOf(AliasConflict);
  expect(
    await db
      .prepare('SELECT COUNT(*) n FROM publications WHERE creation_op IN (?,?)')
      .bind(...ids)
      .first(),
  ).toEqual({ n: 1 });
});

it('makes alias changes revision guarded, reserves old hosts, and retires all names on deletion', async () => {
  const { db, bucket } = fixture;
  const first = await create();
  const other = await create();
  const id = first.siteId;
  const old = await target(id);
  const input = { ...owner, id, kind: 'site' as const, revision: old.revision };
  const bind = (revision: number, name: string | null) =>
    setSiteAlias(db, { ...input, revision }, name);
  const report = await bind(2, 'report');
  expect(report).toMatchObject({ revision: 3, customUrl: 'https://report.mote.pub' });
  expect(await bind(2, 'too-late')).toBeNull();
  expect(await bind(3, 'report')).toMatchObject({ revision: 3 });
  expect(await updateSite(db, bucket, old, crypto.randomUUID(), [await html('old')])).toBeNull();
  expect(await bind(3, 'other-report')).toMatchObject({ revision: 4 });
  expect(await setSiteAlias(db, { ...input, id: other.siteId }, 'report')).toBeNull();
  expect(await bind(4, null)).toMatchObject({ revision: 5 });
  expect(await bind(5, 'report')).toMatchObject({ revision: 6 });
  expect(await history(id)).toHaveLength(1);
  const removal = await changeAccess(db, { ...input, revision: 6 }, 'delete');
  const interrupted = {
    list: bucket.list.bind(bucket),
    delete: async () => {
      throw new Error('offline');
    },
  };
  expect(
    await resumeSiteCleanup(db, interrupted, removal!.jobId!, {
      ...owner,
      siteId: id,
      revision: 7,
    }),
  ).toEqual({ pending: true });
  for (const name of ['report', 'other-report'])
    expect(await setSiteAlias(db, { ...input, id: other.siteId }, name)).toBeNull();
  expect(
    await resumeSiteCleanup(db, bucket, removal!.jobId!, { ...owner, siteId: id, revision: 7 }),
  ).toEqual({ pending: false });
  for (const name of ['report', 'other-report']) {
    expect(await setSiteAlias(db, { ...input, id: other.siteId }, name)).toBeNull();
  }
  expect(
    await db
      .prepare(
        "SELECT count(*) n FROM site_aliases WHERE state='retired' AND hostname IS NULL AND site_id IS NULL",
      )
      .first(),
  ).toEqual({ n: 2 });
});

it('keeps the first binding and revision on a failed rename, including a skipped write', async () => {
  const { db } = fixture;
  const first = await create(),
    second = await create();
  const a = { ...owner, kind: 'site' as const, id: first.siteId, revision: 2 };
  const b = { ...a, id: second.siteId };
  await setSiteAlias(db, a, 'budget');
  await setSiteAlias(db, b, 'calendar');
  const edit = { ...a, revision: 3 };
  expect(await setSiteAlias(db, edit, 'calendar')).toBeNull();
  await db
    .prepare(
      'CREATE TRIGGER skip_alias BEFORE INSERT ON site_aliases BEGIN SELECT RAISE(IGNORE); END',
    )
    .run();
  try {
    await expect(setSiteAlias(db, edit, 'accidental')).rejects.toThrow();
  } finally {
    await db.prepare('DROP TRIGGER skip_alias').run();
  }
  expect((await target(a.id)).revision).toBe(3);
  expect(await setSiteAlias(db, edit, 'budget')).toMatchObject({
    revision: 3,
    customUrl: 'https://budget.mote.pub',
  });
  expect(await setSiteAlias(db, b, 'budget')).toBeNull();
  const access = await changeAccess(db, edit, 'disable');
  expect(await setSiteAlias(db, { ...edit, revision: access!.revision }, null)).toBeNull();
});

it('keeps an alias change made during upload and rejects the stale version', async () => {
  const { db, bucket } = fixture;
  const first = await create();
  const id = first.siteId;
  const alias = { ...owner, id, kind: 'site' as const, revision: 2 };
  await setSiteAlias(db, alias, 'sunday');
  const concurrent = {
    async put(...args: Parameters<typeof bucket.put>) {
      const saved = await bucket.put(...args);
      if (args[0].endsWith('/manifest.json'))
        expect(await setSiteAlias(db, { ...alias, revision: 3 }, 'monday')).toMatchObject({
          revision: 4,
        });
      return saved;
    },
  };
  expect(
    await updateSite(db, concurrent, await target(id), crypto.randomUUID(), [await html('stale')]),
  ).toBeNull();
  const policy = { readable: true, writable: true, reserved: '' };
  expect(await resolveSiteDeployment(db, domain, 'sunday', false, policy)).toBeNull();
  expect(await resolveSiteDeployment(db, domain, 'monday', false, policy)).toMatchObject({
    deploymentId: first.deploymentId,
  });
  expect(await history(id)).toHaveLength(1);
});

it('never leaves a failed alias publish online or discards a committed one after losing the reply', async () => {
  const { db, bucket } = fixture;
  const files = [await html('report')];
  const failPut = vi.fn(async () => {
    throw new Error('write failed');
  });
  const op = crypto.randomUUID();
  await expect(
    createSite(
      db,
      { put: failPut, delete: bucket.delete.bind(bucket) },
      actor,
      domain,
      op,
      files,
      'rest',
      'recover',
    ),
  ).rejects.toThrow('write failed');
  expect(
    await db.prepare('SELECT 1 FROM publications WHERE creation_op=?').bind(op).first(),
  ).toBeNull();
  let n = 0;
  const disconnect: CatalogDatabase = {
    prepare: db.prepare.bind(db),
    async batch(writes) {
      const result = await db.batch(writes);
      if (++n === 2) throw new Error('timeout after commit');
      return result;
    },
  };
  const site = await createSite(
    disconnect,
    bucket,
    actor,
    domain,
    crypto.randomUUID(),
    files,
    'rest',
    'recover',
  );
  expect(site.customUrl).toBe('https://recover.mote.pub');
  expect((await current(site.siteId))?.deploymentId).toBe(site.deploymentId);
  expect(
    await bucket.get(deploymentRoot(site.siteId, site.deploymentId) + 'manifest.json'),
  ).toBeTruthy();
});
