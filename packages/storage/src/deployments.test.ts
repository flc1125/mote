import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { sha256Hex } from '@mote/core';
import {
  createSite,
  resolveSiteDeployment,
  rollbackSite,
  deploymentRoot,
  siteUpdateTarget,
  updateSite,
  type PreparedSiteFile,
} from './deployments.js';
import { openTestDatabase } from './test-db.js';
import type { CatalogDatabase } from './catalog.js';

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
