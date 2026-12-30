import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { OPERATION_HEADER, OPERATIONS_PATH } from '@mote/protocol';
import { openTestDatabase } from '../../../packages/storage/src/test-db.js';
import { createApiWorker } from '../../api/src/index.js';
import { run } from '../src/run.js';
import { ownerStore } from './owner-store.js';

const api = 'https://mote.example';
const subject = 'recovery-fixture';
const worker = createApiWorker(async () => ({ kind: 'user', subject }));
let fixture: Awaited<ReturnType<typeof openTestDatabase>>;
let root: string;
beforeAll(async () => {
  fixture = await openTestDatabase();
  root = await mkdtemp(join(tmpdir(), 'mote-recovery-session-'));
});
afterAll(async () => {
  await fixture.close();
  await rm(root, { recursive: true, force: true });
});

function scenario(afterWrite?: () => Promise<void>) {
  const env = {
    DOCUMENTS: fixture.bucket as unknown as R2Bucket,
    CATALOG: fixture.db,
    MOTE_STORAGE_MODE: 'managed',
    MOTE_SITE_DOMAIN: 'mote.example',
    MOTE_SITE_ALIASES: 'write',
    MOTE_ACCESS_WRITES: 'enabled',
    VIEWER_BASE_URL: api,
    MOTE_AUTH_MODE: 'cloudflare-access',
    MOTE_MANAGEMENT_MODE: 'write',
    MOTE_MANAGEMENT_SUBJECT: subject,
    MOTE_SITE_DRAFTS: 'write',
    MOTE_DOCUMENT_VERSIONS: 'write',
    MOTE_PUBLICATION_RECOVERY: 'write',
    MOTE_SHARE_LINKS: 'off',
    MOTE_PUBLISHERS: JSON.stringify({
      spaceId: 'personal',
      actors: { ['user:' + subject]: 'owner' },
    }),
  };
  const dir = join(root, randomUUID());
  const writes: string[] = [];
  const profile = join(root, 'config.json');
  const store = ownerStore(root, api);
  async function execute(args: string[], disconnect = false) {
    const out: string[] = [],
      err: string[] = [];
    const terminal = args.includes('--generate-password');
    const code = await run(
      terminal ? args : [...args, '--json'],
      {
        stdoutIsTTY: terminal,
        stderrIsTTY: terminal,
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
      },
      {
        interactive: terminal,
        store,
        configPath: profile,
        env: { MOTE_API_URL: api, MOTE_AUTH_MODE: 'oauth' },
        fetchImpl: async (url, init) => {
          const request = new Request(url, init);
          const response = await worker.fetch(request, env);
          const operationId = request.headers.get(OPERATION_HEADER);
          if (operationId) {
            writes.push(operationId);
            if (response.ok) await afterWrite?.();
            // Lose the entire HTTP response after the Worker has finished.
            if (disconnect && response.ok) throw new TypeError('simulated connection loss');
          }
          return response;
        },
      },
    );
    if (terminal) expect(out).toHaveLength(0);
    expect(out.length).toBeLessThanOrEqual(1);
    return { code, data: out.length ? JSON.parse(out[0]!) : null, error: err.join('') };
  }
  async function recover(args: string[], action: string) {
    const operationId = randomUUID();
    const start = writes.length;
    const result = await execute([...args, '--operation-id', operationId], true);
    expect(result.code, result.error).not.toBe(0);
    expect(result.error).not.toContain(operationId);
    const pending = await execute(['operation', 'pending']);
    expect(pending.data.operations, result.error).toContainEqual(
      expect.objectContaining({ action, operationId }),
    );
    const checked = await execute(['operation', 'status', operationId]);
    expect(checked.code, checked.error).toBe(0);
    expect(checked.data).toMatchObject({ operationId, action, status: 'committed' });
    expect(writes.slice(start)).toEqual([operationId]);
    expect((await execute(['operation', 'pending'])).data.operations).toHaveLength(0);
    return checked.data;
  }
  return { dir, execute, recover, writes, env };
}

it('recovers the original protected document after losing the reply, without reissuing its password or uploading again', async () => {
  const { dir, recover, execute, writes, env } = scenario();
  await mkdir(dir);
  const md = join(dir, 'report.md');
  await writeFile(md, '# Recovery test\n\n![dot](dot.png)');
  await writeFile(join(dir, 'dot.png'), new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]));
  const { operationId, receipt } = await recover(
    [md, '--generate-password', '--expires-in', '7d'],
    'create-document',
  );
  expect(receipt).toMatchObject({
    id: expect.any(String),
    access: { mode: 'password', expiresAt: expect.any(String) },
    generatedPasswordLost: true,
  });
  expect(receipt.url).toBe(api + '/' + receipt.id);
  expect(receipt).not.toHaveProperty('generatedPassword');
  await rm(dir, { recursive: true });
  env.MOTE_PUBLICATION_RECOVERY = 'read';
  const again = await execute(['operation', 'status', operationId]);
  expect(again.data.receipt).toEqual(receipt);
  expect(writes).toHaveLength(1);
  expect(
    await fixture.db.prepare("SELECT count(*) n FROM publications WHERE kind='document'").first(),
  ).toEqual({ n: 1 });
});

it('recovers a Site, same-address update, draft and promotion across separate CLI invocations, even after a later switch', async () => {
  const { dir, recover, execute, writes, env } = scenario();
  await mkdir(dir);
  const page = join(dir, 'index.html');
  await writeFile(page, '<p>first</p>');
  const first = await recover([dir, '--subdomain', 'demo-report'], 'create-site');
  const site = first.receipt.siteId;
  expect(first.current.customUrl).toBe('https://demo-report.mote.example');
  await writeFile(page, '<p>second</p>');
  const update = await recover([dir, '--site', site], 'deploy-site');
  expect(update.receipt).toMatchObject({ siteId: site, version: 2 });
  await writeFile(page, '<p>third</p>');
  // The share deadline is a reader restriction. Owner preview still works.
  await fixture.db
    .prepare('UPDATE publications SET expires_at=1 WHERE public_id=?')
    .bind(site)
    .run();
  const draft = await recover([dir, '--site', site, '--draft'], 'save-draft');
  expect(draft.current).toMatchObject({
    draft: 'saved',
    liveVersion: 2,
    previewUrl: expect.any(String),
  });
  expect(draft.current.expired).toBe(true);
  expect(
    (await execute(['operation', 'status', update.operationId])).data.current,
  ).not.toHaveProperty('customUrl');
  const promotion = await recover(
    [
      'site',
      'promote',
      site,
      '--version',
      '3',
      '--if-revision',
      String(draft.receipt.revision),
      '--yes',
    ],
    'promote-draft',
  );
  expect(promotion.receipt).toMatchObject({
    siteId: site,
    deploymentId: draft.receipt.deploymentId,
    version: 3,
  });
  const checked = await execute(['operation', 'status', update.operationId]);
  expect(checked.data).toMatchObject({
    receipt: update.receipt,
    current: { isCurrent: false, liveVersion: 3 },
  });
  const promoted = await execute(['operation', 'status', draft.operationId]);
  expect(promoted.data.current.draft).toBe('promoted');
  expect(promoted.data.current).not.toHaveProperty('previewUrl');
  const response = await worker.fetch(
    new Request(api + OPERATIONS_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'status', operationId: promotion.operationId }),
    }),
    { ...env, MOTE_MANAGEMENT_MODE: 'off' },
  );
  expect(await response.json()).toEqual({ operationId: promotion.operationId, status: 'unknown' });
  expect(writes).toHaveLength(4);
  expect(
    await fixture.db
      .prepare('SELECT count(*) n FROM deployments WHERE site_id=?')
      .bind(site)
      .first(),
  ).toEqual({ n: 3 });
});

it('links explicitly, keeps ordinary publications independent, and tracks update and rollback across CLI sessions', async () => {
  const { dir, execute, recover, writes, env } = scenario();
  await mkdir(dir);
  const md = join(dir, 'guide.md');
  const project = ['--project', dir];
  await writeFile(md, '# First');
  const created = await execute([md, '--link', ...project, '--expires-in', '7d']);
  expect(created.code, created.error).toBe(0);
  const { id, url, access } = created.data;
  expect(created.data.linked).toBe(true);
  expect((await execute([md, '--link', ...project])).code).toBe(1);
  expect(writes).toHaveLength(1);
  const copy = await execute([md, ...project]);
  expect(copy.data.id).not.toBe(id);
  expect((await execute(['doc', 'status', md, ...project])).data).toMatchObject({
    status: 'linked',
    documentId: id,
  });
  await writeFile(md, '# Second');
  for (const bad of [
    ['--yes'],
    ['--if-revision', '1', '--yes'],
    ['--document', id],
    ['--expires-in', '7d'],
  ]) {
    expect((await execute([md, '--update', ...project, ...bad])).code).toBe(1);
  }
  expect(writes).toHaveLength(2);
  const update = await recover(
    [md, '--update', ...project, '--if-revision', '2', '--yes'],
    'update-document',
  );
  expect(update.receipt).toMatchObject({ id, url, access, version: 2, revision: 3 });
  const versions = await execute(['doc', 'versions', md, ...project]);
  expect(versions.data).toMatchObject({
    currentVersion: 2,
    revision: 3,
    items: [{ title: 'Second' }, { title: 'First' }],
  });
  const rollback = await recover(
    ['doc', 'rollback', '--document', id, '--version', '1', '--if-revision', '3', '--yes'],
    'rollback-document',
  );
  expect(rollback.receipt).toMatchObject({ id, url, access, version: 1, revision: 4 });
  const once = await execute([md, '--document', copy.data.id, '--if-revision', '2', '--yes']);
  expect(once.data).toMatchObject({ version: 2, id: copy.data.id });
  expect((await execute(['doc', 'status', md, ...project])).data.documentId).toBe(id);
  env.MOTE_DOCUMENT_VERSIONS = 'off';
  expect((await execute([md, '--update', ...project, '--if-revision', '4', '--yes'])).code).toBe(1);
  expect(writes).toHaveLength(5);
});

it('keeps the new URL if linking fails after the only upload, and repairs the link offline', async () => {
  const { dir, execute, writes } = scenario(async () => {
    await mkdir(join(dir, '.mote', '.documents.lock'));
  });
  await mkdir(dir);
  const file = join(dir, 'weekly.md');
  await writeFile(file, '# Report');
  const project = ['--project', dir];
  const created = await execute([file, '--link', ...project]);
  expect(created.code).toBe(1);
  expect(created.data).toMatchObject({
    linked: false,
    linkError: expect.stringContaining('Do not publish again'),
  });
  expect(created.data.url).toBe(api + '/' + created.data.id);
  await rm(join(dir, '.mote', '.documents.lock'), { recursive: true });
  expect((await execute(['doc', 'link', file, created.data.id, ...project])).data).toMatchObject({
    status: 'linked',
  });
  const html = join(dir, 'index.html');
  await writeFile(html, '<h1>Wrong file</h1>');
  expect(
    (await execute([html, '--document', created.data.id, '--if-revision', '2', '--yes'])).code,
  ).toBe(1);
  expect(writes).toHaveLength(1);
});

it('recovers a lost one-click publication by operation ID and revokes only the link after review', async () => {
  const { dir, execute, recover, writes, env } = scenario();
  env.MOTE_SHARE_LINKS = 'write';
  await mkdir(dir);
  await writeFile(join(dir, 'index.html'), '<h1>Report</h1>');
  const { receipt } = await recover(
    [
      dir,
      '--generate-password',
      '--share-link',
      '--expires-in',
      '7d',
      '--share-link-expires-in',
      '1h',
    ],
    'create-site',
  );
  expect(receipt).toMatchObject({ generatedPasswordLost: true, access: { mode: 'password' } });
  expect(receipt).not.toHaveProperty('shareUrl');
  const target = ['site', receipt.siteId];
  const show = await execute(['access', 'share-link', 'show', ...target]);
  expect(show.data).toMatchObject({ status: 'active', followsPublication: false });
  expect(show.data).not.toHaveProperty('shareUrl');
  expect(Date.parse(show.data.expiresAt)).toBeLessThan(Date.parse(receipt.access.expiresAt));
  env.MOTE_SHARE_LINKS = 'read';
  const revoke = await execute([
    'access',
    'share-link',
    'revoke',
    ...target,
    '--if-revision',
    String(show.data.revision),
    '--yes',
  ]);
  expect(revoke.data).toMatchObject({ status: 'revoked', revision: show.data.revision + 1 });
  expect(revoke.data).not.toHaveProperty('shareUrl');
  expect((await execute(['access', 'show', ...target])).data.access).toEqual(receipt.access);
  expect(writes).toHaveLength(1);
});
