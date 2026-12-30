import { randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { run, type RunDeps } from '../src/run.js';
import { ownerStore } from './owner-store.js';

const api = 'https://mote.example.com';
const operations = api + '/api/v1/operations';
const operationId = 'e22a7830-463b-4907-84a3-688966042044';
const target = 'a'.repeat(20);
const receipt = {
  siteId: target,
  deploymentId: 'b'.repeat(20),
  version: 5,
  url: 'https://' + target + '.mote.example.com',
};
const doc = { id: '7Vk3mQ9x2NFaP4Ls', url: api + '/7Vk3mQ9x2NFaP4Ls' };
const capabilities = {
  mode: 'write',
  actions: ['create-document', 'create-site', 'deploy-site', 'save-draft', 'promote-draft'],
  retentionDays: 30,
};
const legacy = { mode: 'off', actions: [], retentionDays: 30 };
const pending = ['operation', 'pending'];
const status = ['operation', 'status', operationId];
const explicit = ['--operation-id', operationId];
let dir: string, project: string, markdown: string, configPath: string, ledger: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mote-recovery-'));
  project = join(dir, 'project');
  markdown = join(project, 'secret.md');
  configPath = join(dir, 'config.json');
  ledger = join(dir, '.operations');
  await mkdir(project);
  await writeFile(markdown, 'private document');
  await writeFile(join(project, 'index.html'), 'private html');
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});
async function execute(args: string[], fetchImpl: typeof fetch = vi.fn(), overrides: RunDeps = {}) {
  const out: string[] = [],
    err: string[] = [];
  const code = await run(
    [...args, '--json'],
    { stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
    {
      configPath,
      env: { MOTE_API_URL: api + '/', MOTE_TOKEN: 'fixture-secret' },
      fetchImpl,
      ...overrides,
    },
  );
  expect(out.length).toBeLessThanOrEqual(1);
  return { code, result: out[0] && JSON.parse(out[0]), err: err.join('\n') };
}
const enabled = () => Response.json(capabilities);
const disconnected = () =>
  vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(enabled())
    .mockRejectedValueOnce(new Error('private error'));
it('records a private pending target before the first upload and resolves only a matching historical result', async () => {
  const fetchImpl = disconnected();
  const args = [project, '--project', project, '--site', target, ...explicit];
  const result = await execute(args, fetchImpl);
  expect(result.code).toBe(1);
  expect(result.err).not.toContain(operationId);
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
    operations,
    operations + '/sites/' + target + '/deployments',
  ]);
  const [probe, upload] = fetchImpl.mock.calls;
  expect(JSON.parse(String(probe![1]?.body))).toEqual({ action: 'capabilities' });
  expect(upload![1]).toMatchObject({ method: 'POST', redirect: 'error' });
  expect(new Headers(upload![1]?.headers).get('Mote-Operation-Id')).toBe(operationId);
  expect(upload![1]?.body).toBeInstanceOf(FormData);
  const offline = vi.fn();
  const read = await execute([...pending, '--project', project], offline, {
    env: { MOTE_API_URL: api },
  });
  expect(read.code).toBe(0);
  expect(read.result.operations).toEqual([
    { action: 'deploy-site', operationId, createdAt: expect.any(String) },
  ]);
  for (const filter of [
    ['--api', 'https://other.example.com'],
    ['--project', dir],
  ]) {
    expect((await execute([...pending, ...filter], offline)).result.operations).toEqual([]);
  }
  expect(offline).not.toHaveBeenCalled();
  const [name] = await readdir(ledger);
  const file = join(ledger, name!);
  if (process.platform !== 'win32') {
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(ledger)).mode & 0o777).toBe(0o700);
  }
  const raw = await readFile(file, 'utf8');
  for (const secret of [target, dir, 'private', 'secret', 'fixture', 'index.html'])
    expect(raw).not.toContain(secret);
  expect(await readdir(project)).toEqual(['index.html', 'secret.md']);
  const repeated = disconnected();
  expect((await execute(args, repeated)).code).toBe(1);
  expect(repeated.mock.calls.every(([url]) => url === operations)).toBe(true);
  await rm(project, { recursive: true });
  const success = {
    operationId,
    status: 'committed',
    action: 'deploy-site',
    receipt,
    current: { liveVersion: 6, isCurrent: false },
  };
  for (const [response, code] of [
    [Response.json({ operationId, status: 'unknown' }), 3],
    [
      Response.json({
        operationId,
        status: 'pending',
        action: 'deploy-site',
        retryAfterSeconds: 3,
      }),
      3,
    ],
    [Response.json({ ...success, operationId: randomUUID() }), 2],
    [Response.json({ ...success, action: 'save-draft' }), 2],
    [
      Response.json({
        ...success,
        receipt: {
          ...receipt,
          siteId: 'c'.repeat(20),
          url: 'https://' + 'c'.repeat(20) + '.mote.example.com',
        },
      }),
      2,
    ],
    [Response.json({ ...success, receipt: { ...receipt, generatedPassword: 'private' } }), 2],
    [Response.json({ ...success, receipt: { ...receipt, url: 'https://wrong.example' } }), 2],
    [Response.json({ ...success, current: { customUrl: 'https://wrong.example' } }), 2],
    [new Response('private', { status: 401 }), 2],
    [new Response('private', { status: 503 }), 2],
    [Response.json(success), 0],
  ] as const) {
    expect((await execute(pending)).result.operations).toHaveLength(1);
    const query = vi.fn<typeof fetch>().mockResolvedValue(response);
    const checked = await execute(status, query);
    expect(checked.code, checked.err).toBe(code);
    expect(checked.err).not.toContain('private');
    expect(query).toHaveBeenCalledExactlyOnceWith(
      operations,
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        body: JSON.stringify({ action: 'status', operationId }),
      }),
    );
    if (!code) expect(checked.result).toEqual(success);
  }
  expect((await execute(pending)).result.operations).toEqual([]);
});
it('keeps a document without its URL pending until the server confirms a withdrawn receipt', async () => {
  await execute([markdown, ...explicit], disconnected());
  const committed = { operationId, action: 'create-document', status: 'committed' };
  const partial = await execute(status, async () =>
    Response.json({ ...committed, receipt: { id: doc.id } }),
  );
  expect(partial.code).toBe(2);
  expect((await execute(pending)).result.operations).toMatchObject([{ operationId }]);
  const withdrawn = { ...committed, receiptAvailable: false };
  const checked = await execute(status, async () => Response.json(withdrawn));
  expect(checked.code).toBe(0);
  expect(checked.result).toEqual(withdrawn);
  expect((await execute(pending)).result.operations).toEqual([]);
});
it('auto-allocates one UUID before uploading, verifies the echo and removes only confirmed operations', async () => {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(enabled())
    .mockImplementationOnce(async (_, init) => {
      const id = new Headers(init?.headers).get('Mote-Operation-Id');
      expect((await execute(pending)).result.operations).toMatchObject([{ operationId: id }]);
      return Response.json({ ...doc, operationId: id }, { status: 201 });
    });
  const published = await execute([markdown], fetchImpl);
  expect(published.result).toEqual({
    ...doc,
    operationId: expect.stringMatching(/^[0-9a-f-]{14}4[0-9a-f-]{21}$/),
  });
  expect((await execute(pending)).result.operations).toEqual([]);
  for (const invalid of [
    { ...doc, operationId: randomUUID() },
    { ...doc, operationId, url: 'https://other.example/' + doc.id },
    { ...doc, operationId, action: 'create-site' },
    { ...doc, operationId, id: [doc.id] },
    { ...doc, operationId, access: null },
  ]) {
    const bad = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(enabled())
      .mockResolvedValueOnce(Response.json(invalid, { status: 201 }));
    expect((await execute([markdown, ...explicit], bad)).code).toBe(1);
    expect((await execute(pending)).result.operations).toHaveLength(1);
    const failed = {
      operationId,
      status: 'failed',
      action: 'create-document',
      error: { code: 'INVALID_DOCUMENT' },
    };
    expect(await execute(status, async () => Response.json(failed))).toMatchObject({
      code: 1,
      result: failed,
    });
    expect((await execute(pending)).result.operations).toEqual([]);
  }
});
it('allows only an implicit request to use a known legacy server', async () => {
  for (const capability of [
    Response.json(legacy),
    Response.json({ error: { code: 'MALFORMED_REQUEST', message: 'not found' } }, { status: 400 }),
    Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 }),
  ]) {
    const blocked = vi.fn<typeof fetch>().mockResolvedValueOnce(capability.clone());
    expect((await execute([markdown, ...explicit], blocked)).code).toBe(1);
    expect(blocked).toHaveBeenCalledTimes(1);
    const allowed = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(capability)
      .mockResolvedValueOnce(Response.json(doc, { status: 201 }));
    expect(await execute([markdown], allowed)).toMatchObject({ code: 0, result: doc });
    expect(allowed.mock.calls.map(([url]) => url)).toEqual([operations, api + '/api/v1/publish']);
  }
  for (const response of [
    Response.json({ ...legacy, mode: 'read' }),
    Response.json({ ...capabilities, actions: ['create-site'] }),
    new Response('Access denied', { status: 404 }),
    new Response('private', { status: 401 }),
    Response.json({}),
  ]) {
    const blocked = vi.fn<typeof fetch>().mockResolvedValueOnce(response);
    expect((await execute([markdown], blocked)).code).toBe(1);
    expect(blocked).toHaveBeenCalledTimes(1);
  }
});
it('fails closed on unsafe local storage and refuses unsupported or malformed tracking options', async () => {
  const offline = vi.fn();
  for (const args of [
    [markdown, ...explicit, ...explicit],
    [markdown, ...explicit, '--api', api, '--api', 'https://other.example.com'],
    [markdown, '--operation-id', operationId.toUpperCase()],
    ['auth', 'logout', ...explicit],
    ['site', 'drafts', target, ...explicit],
    ['site', 'discard', target, ...explicit],
    [...status, ...explicit],
    [...pending, '--site', target],
    [...status, '--api', api + '/?id=' + operationId],
  ]) {
    const r = await execute(args, offline);
    expect(r.code).not.toBe(0);
    expect(r.err).not.toContain(operationId);
  }
  expect(offline).not.toHaveBeenCalled();
  await symlink(project, ledger, 'dir');
  const calls = disconnected();
  expect((await execute([markdown, ...explicit], calls)).code).toBe(1);
  expect(calls.mock.calls.every(([url]) => url === operations)).toBe(true);
  expect(await readdir(project)).toEqual(['index.html', 'secret.md']);
});
it('keeps unresolved records after retention and allows explicit local removal without authentication', async () => {
  await execute([markdown, ...explicit], disconnected());
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 31 * 86400000);
  const offline = vi.fn();
  expect((await execute(pending, offline)).result.operations[0]).toMatchObject({
    operationId,
    mayHaveExpired: true,
  });
  if (process.platform !== 'win32') {
    await chmod(ledger, 0o755);
    expect((await execute(pending, offline)).code).toBe(2);
    await chmod(ledger, 0o700);
  }
  const forget = ['operation', 'forget', operationId];
  expect((await execute(forget, offline)).code).toBe(2);
  expect((await execute([...forget, '--yes'], offline, { env: { MOTE_API_URL: api } })).code).toBe(
    0,
  );
  expect((await execute(pending, offline)).result.operations).toEqual([]);
  expect(offline).not.toHaveBeenCalled();
});
it('promotes only the approved version and retains a mismatched recovery receipt', async () => {
  const config = {
    env: { MOTE_API_URL: api, MOTE_AUTH_MODE: 'oauth' },
    store: ownerStore(dir, api),
  };
  const list = {
    status: 'drafts',
    siteId: target,
    url: receipt.url,
    access: { mode: 'link', expiresAt: null },
    state: 'active',
    expired: false,
    revision: 12,
    liveVersion: 4,
    nextBefore: null,
    items: [
      {
        version: 5,
        deploymentId: receipt.deploymentId,
        savedAt: '2026-01-01T00:00:00.000Z',
        baseVersion: 4,
        fileCount: 1,
        bytes: 1,
        stale: false,
        cleanupPending: false,
        actions: ['promote'],
      },
    ],
  };
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(list))
    .mockResolvedValueOnce(enabled())
    .mockRejectedValueOnce(new Error());
  await execute(
    ['site', 'promote', target, '--version', '5', '--if-revision', '12', '--yes', ...explicit],
    fetchImpl,
    config,
  );
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
    api + '/api/v1/management',
    operations,
    operations + '/promote',
  ]);
  expect(JSON.parse(String(fetchImpl.mock.calls[2]![1]?.body))).toEqual({
    action: 'promote-draft',
    kind: 'site',
    id: target,
    version: 5,
    deploymentId: receipt.deploymentId,
    revision: 12,
  });
  for (const version of [6, 5]) {
    const reply = {
      operationId,
      action: 'promote-draft',
      status: 'committed',
      receipt: { ...receipt, version, revision: 13 },
    };
    expect((await execute(status, async () => Response.json(reply), config)).code).toBe(
      version === 5 ? 0 : 2,
    );
  }
});

it('confirms the original protection and Site receipt before a separate offline link, leaving unrelated bindings intact', async () => {
  const dist = join(project, 'dist');
  await mkdir(dist);
  await writeFile(join(dist, 'index.html'), 'v1');
  const fetchImpl = disconnected();
  const expiresAt = '2099-01-01T00:00:00.000Z';
  await execute(
    [dist, '--lock-until-set', '--expires-at', expiresAt, '--project', project, ...explicit],
    fetchImpl,
  );
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([operations, operations + '/sites']);
  const initial = { ...receipt, version: 1 };
  const response = (access?: { mode: string; expiresAt: string | null }) =>
    Response.json({
      operationId,
      action: 'create-site',
      status: 'committed',
      receipt: { ...initial, access },
      current: { state: 'active', access: { mode: 'password', expiresAt: null } },
    });
  for (const invalid of [
    undefined,
    { mode: 'link', expiresAt },
    { mode: 'pending', expiresAt: null },
    { mode: 'pending', expiresAt: '2099-02-01T00:00:00.000Z' },
  ]) {
    expect((await execute(status, async () => response(invalid))).code).toBe(2);
    expect((await execute(pending)).result.operations).toHaveLength(1);
  }
  const checked = await execute(status, async () => response({ mode: 'pending', expiresAt }));
  expect(checked.code).toBe(0);
  expect(checked.result.receipt).toMatchObject({
    ...initial,
    access: { mode: 'pending', expiresAt },
  });
  expect(await readdir(project)).not.toContain('.mote');
  const offline = vi.fn();
  const link = (siteId: string) =>
    execute(['site', 'link', siteId, '--directory', 'dist', '--project', project], offline);
  expect((await link(checked.result.receipt.siteId)).code).toBe(0);
  expect((await link('c'.repeat(20))).code).not.toBe(0);
  const data = await readFile(join(project, '.mote', 'site.json'), 'utf8');
  expect(JSON.parse(data)).toEqual({ schemaVersion: 1, api, siteId: target, directory: 'dist' });
  expect(offline).not.toHaveBeenCalled();
});

it.each([120_000, 16 * 60_000 + 30_000, -30_000])(
  'matches a relative expiry after a %i ms admission, processing and clock offset',
  async (offset) => {
    await execute([markdown, '--expires-in', '1h', ...explicit], disconnected());
    const [record] = (await execute(pending)).result.operations;
    const created = Date.parse(record.createdAt);
    const check = (elapsed: number) =>
      execute(status, async () =>
        Response.json({
          operationId,
          action: 'create-document',
          status: 'committed',
          receipt: {
            ...doc,
            access: { mode: 'link', expiresAt: new Date(created + elapsed).toISOString() },
          },
        }),
      );
    for (const mismatch of [86_400_000, 3_600_000 + 16 * 60_000 + 30_001, 3_600_000 - 30_001]) {
      expect((await check(mismatch)).code).toBe(2);
      expect((await execute(pending)).result.operations).toHaveLength(1);
    }
    expect((await check(3_600_000 + offset)).code).toBe(0);
    expect((await execute(pending)).result.operations).toEqual([]);
  },
);

it.each([
  [429, 'OPERATION_LIMITED'],
  [413, 'BUNDLE_TOO_LARGE'],
  [415, 'UNSUPPORTED_MEDIA_TYPE'],
  [422, 'INVALID_DOCUMENT'],
  [409, 'STATE_CONFLICT'],
  [409, 'DRAFT_STALE'],
] as const)(
  'reports a confirmed tracked draft refusal (%i %s) without reflecting the response',
  async (http, code) => {
    const upload = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(enabled())
      .mockResolvedValueOnce(
        Response.json({ error: { code, message: 'private diagnostic' } }, { status: http }),
      );
    const result = await execute([project, '--site', target, '--draft', ...explicit], upload, {
      env: { MOTE_API_URL: api, MOTE_AUTH_MODE: 'oauth' },
      store: ownerStore(dir, api),
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.err).error.code).toBe(code);
    expect(result.err).not.toMatch(/unconfirmed|private diagnostic/);
    expect((await execute(pending)).result.operations).toEqual([]);
  },
);

it.each([
  [409, { error: { code: 'DRAFT_STALE' } }, 'RESULT_UNKNOWN'],
  [404, {}, 'RESULT_UNKNOWN'],
  [
    429,
    { error: { code: 'OPERATION_LIMITED', message: 'private diagnostic' }, operationId },
    'RESULT_UNKNOWN',
  ],
  [401, {}, 'UNAUTHORIZED'],
  [403, {}, 'FORBIDDEN'],
] as const)('retains unresolved tracked drafts for HTTP %i', async (http, body, code) => {
  const upload = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(enabled())
    .mockResolvedValueOnce(Response.json(body, { status: http }));
  const result = await execute([project, '--site', target, '--draft', ...explicit], upload, {
    env: { MOTE_API_URL: api, MOTE_AUTH_MODE: 'oauth' },
    store: ownerStore(dir, api),
  });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.err).error.code).toBe(code);
  expect(result.err).not.toContain('private diagnostic');
  expect((await execute(pending)).result.operations).toMatchObject([{ operationId }]);
});

it('keeps the same private record across interrupted, rejected and unavailable status calls', async () => {
  for (const response of [
    new Response('unauthorized', { status: 401 }),
    Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 }),
    Response.json({ error: { code: 'INTERNAL_ERROR' } }, { status: 500 }),
    Response.json({ error: { code: 'INVALID_DOCUMENT' } }, { status: 422 }),
    Response.json(
      { operationId, error: { code: 'INVALID_DOCUMENT', message: 'invalid' } },
      { status: 422 },
    ),
    new Response('damaged', { status: 201 }),
    new Response('timeout', { status: 408 }),
  ]) {
    const upload = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(enabled())
      .mockResolvedValueOnce(response);
    expect((await execute([markdown, ...explicit], upload)).code).toBe(1);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(
      (
        await execute(status, async () => {
          throw new Error('secret');
        })
      ).code,
    ).toBe(2);
    expect((await execute(pending)).result.operations).toMatchObject([{ operationId }]);
    const unavailable = {
      operationId,
      status: 'committed',
      action: 'create-document',
      receiptAvailable: false,
    };
    expect(await execute(status, async () => Response.json(unavailable))).toMatchObject({
      code: 0,
      result: unavailable,
    });
    expect((await execute(pending)).result.operations).toEqual([]);
  }
  for (const [status, code] of [
    [409, 'OPERATION_ID_REUSED'],
    [422, 'INVALID_DOCUMENT'],
  ] as const) {
    const upload = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(enabled())
      .mockResolvedValueOnce(Response.json({ error: { code, message: 'secret' } }, { status }));
    const outcome = await execute([markdown, ...explicit], upload);
    expect(outcome.code).toBe(1);
    expect(outcome.err).not.toContain('secret');
    expect(upload).toHaveBeenCalledTimes(2);
    expect((await execute(pending)).result.operations).toEqual([]);
  }
});

it('keeps concurrent operations isolated across projects, IDs and instances', async () => {
  const second = randomUUID();
  const other = 'https://other.example.com';
  const calls = vi.fn<typeof fetch>(async (url) => {
    if (String(url).endsWith('/operations')) return enabled();
    throw new Error();
  });
  const args = [markdown, '--project', project, ...explicit];
  await Promise.all([
    execute(args, calls),
    execute(args, calls),
    execute([...args, '--api', other], calls),
    execute([markdown, '--project', dir, '--operation-id', second], calls),
  ]);
  expect(calls.mock.calls.filter(([url]) => String(url).endsWith('/publish'))).toHaveLength(3);
  expect((await execute(pending)).result.operations).toHaveLength(2);
  expect((await execute([...pending, '--project', project])).result.operations).toMatchObject([
    { operationId },
  ]);
  expect((await execute([...pending, '--project', dir])).result.operations).toMatchObject([
    { operationId: second },
  ]);
  expect((await execute([...pending, '--api', other])).result.operations).toMatchObject([
    { operationId },
  ]);
});

it('distinguishes a confirmed refusal from an unresolved write without reflecting a server message', async () => {
  for (const [code, http, reason] of [
    ['INVALID_DOCUMENT', 422, /INVALID_DOCUMENT/],
    ['CONFLICT', 409, /subdomain unavailable/i],
    ['OPERATION_LIMITED', 429, /OPERATION_LIMITED/],
  ] as const) {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(enabled())
      .mockResolvedValueOnce(
        Response.json({ error: { code, message: 'private diagnostic' } }, { status: http }),
      );
    const r = await execute([project, '--subdomain', 'test-reports', ...explicit], fetchImpl);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(reason);
    expect(r.err).not.toMatch(/pending|private diagnostic/i);
    expect((await execute(pending)).result.operations).toHaveLength(0);
  }
});
