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

function scenario() {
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
    MOTE_PUBLICATION_RECOVERY: 'write',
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
      { stdoutIsTTY: terminal, stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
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
