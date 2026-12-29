import { legacyApi } from './legacy-api.js';
import { mkdir, mkdtemp, readdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MAX_SITE_FILE_BYTES } from '@mote/core';
import type { CredentialStore } from '../src/auth/store.js';
import { ownerStore } from './owner-store.js';
import { run, type RunDeps } from '../src/run.js';

const id = 'a'.repeat(20);
const api = 'https://mote.example.com';
const current = {
  kind: 'site',
  id,
  revision: 8,
  version: 4,
  url: 'https://' + id + '.mote.example.com',
  state: 'active',
  subdomain: null,
  access: { mode: 'link', expiresAt: null },
  expired: false,
  actions: ['set-subdomain', 'generate', 'password', 'lock', 'expiry', 'remove-password'],
};
const named = {
  ...current,
  changed: true,
  revision: 9,
  subdomain: 'weekly',
  customUrl: 'https://weekly.mote.example.com',
};
let dir: string;
let store: CredentialStore;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mote-settings-test-'));
  store = ownerStore(dir, api);
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});
const batch = ['--if-revision', '8', '--yes', '--json'];
const bind = ['site', 'subdomain', 'set', id, 'weekly'];
async function execute(args: string[], replies: unknown[] = [], overrides: RunDeps = {}) {
  const out: string[] = [],
    err: string[] = [],
    requests: unknown[] = [];
  const code = await run(
    args,
    {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      stdoutIsTTY: true,
      stderrIsTTY: true,
    },
    {
      env: { MOTE_API_URL: api, MOTE_AUTH_MODE: 'oauth' },
      store,
      interactive: false,
      configPath: join(dir, 'config.json'),
      fetchImpl: legacyApi(async (url, options) => {
        expect(url).toBe(api + '/api/v1/management');
        expect(options?.redirect).toBe('error');
        expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fixture-only');
        requests.push(JSON.parse(String(options?.body)));
        const next = replies.shift();
        if (next instanceof Error) throw next;
        return next instanceof Response ? next : Response.json(next);
      }),
      ...overrides,
    },
  );
  return { code, out, err, requests };
}
it('displays settings without changing them and accepts an explicit target and revision', async () => {
  const show = await execute(['access', 'show', 'site', id, '--json'], [current]);
  expect(show.code).toBe(0);
  expect(JSON.parse(show.out[0]!)).toEqual(current);
  expect(show.requests).toEqual([{ action: 'settings', kind: 'site', id }]);
  const set = await execute([...bind, ...batch], [named]);
  expect(set.code).toBe(0);
  expect(set.requests).toEqual([
    { action: 'set-subdomain', kind: 'site', id, revision: 8, subdomain: 'weekly' },
  ]);
  const check = await execute(
    ['site', 'subdomain', 'check', id, 'Weekly'],
    [{ subdomain: 'weekly', available: true, current: false, revision: 8 }],
  );
  expect(check.out.join()).toContain('available');
});
it('confirms the observed revision, cancels cleanly and refuses to overwrite changes', async () => {
  const confirmManagement = vi.fn(async () => true);
  const opts = { interactive: true, confirmManagement };
  const set = await execute(bind, [current, named], opts);
  expect(set.code).toBe(0);
  expect(confirmManagement).toHaveBeenCalledWith(
    expect.stringContaining('revision 8'),
    expect.anything(),
  );
  expect(set.requests[1]).toMatchObject({ revision: 8 });
  const oldName = {
    ...current,
    subdomain: 'old-week',
    customUrl: 'https://old-week.mote.example.com',
  };
  const moved = await execute(bind, [oldName, named], opts);
  expect(confirmManagement).toHaveBeenLastCalledWith(
    expect.stringContaining(oldName.customUrl + ' will stop working'),
    expect.anything(),
  );
  expect(moved.out.join()).toContain('Detached: ' + oldName.customUrl);
  const cancelled = await execute(bind, [current], {
    interactive: true,
    confirmManagement: async () => false,
  });
  expect(cancelled.code).toBe(1);
  expect(cancelled.requests).toHaveLength(1);
  const conflict = await execute([...bind, '--if-revision', '7'], [current], opts);
  expect(conflict.requests).toHaveLength(1);
  expect(conflict.err.join()).toContain('REVISION_CONFLICT');
});
it('does not scan or send requests when management commands are ambiguous', async () => {
  for (const args of [
    bind,
    [...bind, '--yes'],
    [...bind, '--if-revision', '8'],
    [...bind, ...batch, '--password'],
    [...bind, ...batch, '--site', id],
    ['access', 'show', 'site', id, '--yes'],
    ['access', 'expiry', 'set', 'site', id, '--expires-in', '0h', ...batch],
    ['access', 'password', 'set', 'site', id, '--generate-password', ...batch],
    ['site', 'subdomain', 'remove', id, 'weekly', ...batch],
    ['site', 'subdomain', 'set', id, 'admin', ...batch],
    ['access', 'password', 'remove', 'document', id, ...batch],
    ['access', 'expiry', 'clear', 'site', id, ...batch, '--if-revision', '9'],
    ['site', 'subdomain', 'oops'],
  ]) {
    const result = await execute(args);
    expect(result.code, args.join(' ')).toBe(1);
    expect(result.requests).toHaveLength(0);
  }
  expect((await execute(['site', '--help'])).out.join()).toContain('subdomain');
  expect((await execute(['access', '--help'])).out.join()).toContain('--if-revision');
});
it('keeps private input out of CLI output and displays generated values only once', async () => {
  const secret = 'test-secret';
  const args = ['access', 'password', 'set', 'site', id];
  const result = {
    ...current,
    changed: true,
    revision: 9,
    access: { mode: 'password', expiresAt: null },
  };
  const rejected = await execute([...args, '--password=' + secret, ...batch]);
  expect(JSON.parse(rejected.err[0]!).error.code).toBe('INVALID_ARGUMENT');
  expect(rejected.err.join()).not.toContain(secret);
  expect(rejected.requests).toHaveLength(0);
  const manual = await execute([...args, '--password-stdin', ...batch], [result], {
    passwordInput: Readable.from([Buffer.from(secret + '\n')]),
  });
  expect(manual.code).toBe(0);
  expect(manual.requests[0]).toMatchObject({ action: 'password', password: secret });
  expect([...manual.out, ...manual.err].join()).not.toContain(secret);
  const generatedPassword = 'c'.repeat(32);
  const generated = await execute(
    [...args, '--generate-password'],
    [current, { ...result, generatedPassword }],
    { interactive: true, confirmManagement: async () => true },
  );
  expect(generated.out.join().split(generatedPassword)).toHaveLength(2);
  expect(generated.err.join()).not.toContain(generatedPassword);
  const lost = await execute([...args, '--password-stdin', ...batch], [new Error(secret)], {
    passwordInput: Readable.from([Buffer.from(secret)]),
  });
  expect(lost.err.join()).not.toContain(secret);
  expect(lost.err.join()).toContain('RESULT_UNKNOWN');
  expect(lost.requests).toHaveLength(1);
});
it('normalizes expiry receipts and sends only the requested operation', async () => {
  const expiresAt = '2099-02-15T16:00:00+08:00';
  const reply = { ...current, changed: true, revision: 9 };
  for (const [args, action, extra, fields] of [
    [
      ['access', 'expiry', 'set', 'site', id, '--expires-at', expiresAt],
      'expiry',
      { expiresAt },
      { access: { mode: 'link', expiresAt: '2099-02-15T08:00:00.000Z' } },
    ],
    [
      ['access', 'expiry', 'set', 'site', id, '--expires-in', '7d'],
      'expiry',
      { expiresIn: '7d' },
      { access: { mode: 'link', expiresAt: new Date(Date.now() + 7 * 86400000).toISOString() } },
    ],
    [['access', 'expiry', 'clear', 'site', id], 'clear-expiry', {}, {}],
    [
      ['access', 'password', 'set', 'site', id, '--lock-until-set'],
      'lock',
      {},
      { access: { mode: 'pending', expiresAt: null } },
    ],
    [['access', 'password', 'remove', 'site', id], 'remove-password', {}, {}],
    [
      ['access', 'sessions', 'revoke', 'site', id],
      'revoke',
      {},
      { access: { mode: 'password', expiresAt: null } },
    ],
    [['site', 'subdomain', 'remove', id], 'remove-subdomain', {}, { changed: false, revision: 8 }],
  ] as const) {
    const result = await execute([...args, ...batch], [{ ...reply, ...fields }]);
    expect(result.code, args.join(' ')).toBe(0);
    expect(result.requests).toEqual([{ kind: 'site', id, action, revision: 8, ...extra }]);
  }
  const wrong = await execute(
    ['access', 'expiry', 'set', 'site', id, '--expires-in', '7d', ...batch],
    [reply],
  );
  expect(wrong.err.join()).toContain('RESULT_UNKNOWN');
  expect(wrong.requests).toHaveLength(1);
});
it('distinguishes an old API from a missing publication', async () => {
  for (const [status, code, expected] of [
    [400, 'MALFORMED_REQUEST', 'MANAGEMENT_UNAVAILABLE'],
    [404, 'NOT_FOUND', 'MANAGEMENT_UNAVAILABLE'],
    [404, 'TARGET_UNAVAILABLE', 'TARGET_UNAVAILABLE'],
  ] as const) {
    const result = await execute(
      ['access', 'show', 'site', id, '--json'],
      [Response.json({ error: { code } }, { status })],
    );
    expect(JSON.parse(result.err[0]!).error.code).toBe(expected);
    expect(result.requests).toHaveLength(1);
  }
});
it.each([
  [408, 'TARGET_UNAVAILABLE'],
  [409, 'TARGET_UNAVAILABLE'],
  [404, 'REVISION_CONFLICT'],
  [400, 'DRAFT_STALE'],
  [401, 'FORBIDDEN'],
  [403, 'UNAUTHORIZED'],
])(
  'does not confirm a management write from contradictory HTTP %i and %s',
  async (status, code) => {
    const result = await execute(
      ['access', 'expiry', 'clear', 'site', id, ...batch],
      [Response.json({ error: { code } }, { status })],
    );
    expect(JSON.parse(result.err[0]!).error.code).toBe('RESULT_UNKNOWN');
    expect(result.requests).toHaveLength(1);
  },
);
it('rejects incorrect receipts and never retries after unknown results or conflicts', async () => {
  for (const response of [
    { ...named, revision: 10 },
    { ...named, customUrl: 'https://weekly.other.example' },
    { ...named, generatedPassword: 'a'.repeat(32) },
    new Error('private test data'),
    Response.json({ error: { message: 'private test data' } }, { status: 500 }),
  ]) {
    const result = await execute([...bind, ...batch], [response]);
    expect(result.code).toBe(1);
    expect(result.requests).toHaveLength(1);
    expect(JSON.parse(result.err[0]!).error.code).toBe('RESULT_UNKNOWN');
    expect(result.err.join()).not.toContain('private test data');
  }
  const conflict = await execute(
    [...bind, ...batch],
    [Response.json({ error: { code: 'REVISION_CONFLICT' } }, { status: 409 })],
  );
  expect(conflict.err.join()).toContain('REVISION_CONFLICT');
  expect(conflict.requests).toHaveLength(1);
});

const deploymentId = 'b'.repeat(20);
const previewUrl = 'https://admin.mote.example.com/#draft=' + 'c'.repeat(20);
const target = { siteId: id, deploymentId, version: 5 };
const saved = {
  ...target,
  status: 'draft',
  baseVersion: 4,
  liveVersion: 4,
  revision: 8,
  previewUrl,
};
const reader = {
  url: current.url,
  customUrl: named.customUrl,
  access: { mode: 'pending', expiresAt: '2026-01-01T00:00:00.000Z' },
  expired: true,
};
const item = {
  deploymentId,
  version: 5,
  baseVersion: 4,
  fileCount: 1,
  bytes: 23,
  savedAt: '2026-01-02T12:00:00.000Z',
  stale: false,
  previewUrl,
  actions: ['promote', 'discard'],
  cleanupPending: false,
};
const page = {
  ...reader,
  status: 'drafts',
  siteId: id,
  liveVersion: 4,
  revision: 8,
  state: 'active',
  items: [item],
  nextBefore: null,
};
const newerPage = {
  ...page,
  items: [{ ...item, version: 6, deploymentId: 'd'.repeat(20) }],
  nextBefore: 6,
};
const live = { ...target, ...reader, revision: 9, status: 'live' };
const promoted = ['site', 'promote', id, '--version', '5'];
const discarded = ['site', 'discard', id, '--version', '5'];
const list = { kind: 'site', id, action: 'list-drafts' };

it('saves an owner-only snapshot once and never updates the site or local association', async () => {
  const file = join(dir, 'index.html');
  await writeFile(file, '<h1>test</h1>');
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(saved, { status: 201 }));
  const result = await execute([file, '--site', id, '--draft', '--json'], [], {
    fetchImpl: legacyApi(fetchImpl),
  });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out[0]!)).toEqual(saved);
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
    api + '/api/v1/sites/' + id + '/drafts',
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: 'Bearer fixture-only' },
    }),
  );
  const body = fetchImpl.mock.calls[0]![1]!.body as FormData;
  expect(JSON.parse(String(body.get('manifest')))).toEqual({
    version: 1,
    entry: 'index.html',
    files: [{ path: 'index.html', field: 'file_0' }],
  });
  expect(await (body.get('file_0') as File).text()).toBe('<h1>test</h1>');
  expect(await readdir(dir)).not.toContain('.mote');
  const association = join(dir, '.mote', 'site.json');
  await mkdir(join(dir, '.mote'));
  const original = JSON.stringify({ schemaVersion: 1, api, siteId: id, directory: '.' });
  await writeFile(association, original);
  expect(
    (
      await execute(['publish', dir, '--site', id, '--draft'], [], {
        fetchImpl: legacyApi(fetchImpl),
      })
    ).out.join(),
  ).toContain(previewUrl);
  expect(await readFile(association, 'utf8')).toBe(original);
  const directoryBody = fetchImpl.mock.lastCall![1]!.body as FormData;
  expect(directoryBody.get('manifest')).toBe(body.get('manifest'));
});

it('rejects ambiguous draft saves, unsupported inputs and publishing-only identities before upload', async () => {
  const file = join(dir, 'index.html');
  await writeFile(file, '<h1>test</h1>');
  const fetchImpl = vi.fn<typeof fetch>();
  const args = [file, '--site', id, '--draft'];
  const missing = await execute([file, '--draft', '--json'], [], { fetchImpl });
  expect(JSON.parse(missing.err[0]!).error.message).toContain('--site');
  for (const command of [
    [file, '--draft'],
    ['README.md', '--site', id, '--draft'],
    ['auth', 'logout', '--draft'],
    [...args, '--site', id],
    [...args, '--draft'],
    [...args, '--subdomain', 'weekly'],
    [...args, '--password'],
    [...args, '--password-stdin'],
    [...args, '--generate-password'],
    [...args, '--lock-until-set'],
    [...args, '--expires-in', '1d'],
    [...args, '--expires-at', 'bad'],
    [...args, '--no-assets'],
    [...args, '--before', '5'],
    [...args, '--token', 'fake'],
    [...args, '--json', '--json'],
    [...args, '--unknown'],
  ]) {
    expect((await execute(command, [], { fetchImpl })).code, command.join(' ')).toBe(1);
  }
  for (const command of [args, ['site', 'drafts', id], [...promoted, ...batch]]) {
    const result = await execute(command, [], {
      env: { MOTE_AUTH_MODE: 'token', MOTE_TOKEN: 'fake' },
      fetchImpl,
    });
    expect(result.code).toBe(1);
    expect(result.err.join()).toContain('FORBIDDEN');
  }
  await truncate(file, MAX_SITE_FILE_BYTES + 1);
  const oversized = await execute([...args, '--json'], [], { fetchImpl });
  expect(JSON.parse(oversized.err[0]!).error.code).toBe('SIZE_LIMIT');
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('rejects old APIs and mismatched draft receipts without falling back or reflecting data', async () => {
  const file = join(dir, 'index.html');
  await writeFile(file, '<h1>test</h1>');
  for (const [response, expected] of [
    [new Response('private', { status: 404 }), 'MANAGEMENT_UNAVAILABLE'],
    [
      Response.json({ error: { code: 'REVISION_CONFLICT', message: 'private' } }, { status: 409 }),
      'REVISION_CONFLICT',
    ],
    [new Error('private'), 'RESULT_UNKNOWN'],
    [Response.json(saved), 'RESULT_UNKNOWN'],
    ...[
      { url: current.url },
      { customUrl: named.customUrl },
      { siteId: 'e'.repeat(20) },
      { liveVersion: 3 },
      { version: 4 },
      { previewUrl: previewUrl + '?private' },
      { previewUrl: previewUrl.replace('admin.', 'admin.other.') },
      { previewUrl: 'private' },
    ].map(
      (fields) =>
        [Response.json({ ...saved, ...fields }, { status: 201 }), 'RESULT_UNKNOWN'] as const,
    ),
  ] as const) {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      if (response instanceof Error) throw response;
      return response;
    });
    const result = await execute([file, '--site', id, '--draft', '--json'], [], {
      fetchImpl: legacyApi(fetchImpl),
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.err[0]!).error.code).toBe(expected);
    expect(result.err.join()).not.toContain('private');
    expect(result.out).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  }
});

it('lists one page or resolves only the exact approved version across a stable revision', async () => {
  const listed = await execute(['site', 'drafts', id, '--before', '6', '--json'], [page]);
  expect(JSON.parse(listed.out[0]!)).toEqual(page);
  expect(listed.requests).toEqual([{ ...list, before: 6 }]);
  const text = await execute(['--api', api, 'site', 'drafts', id], [newerPage]);
  expect(text.out.join()).toContain('--before 6');
  expect(text.out.join()).toContain(item.savedAt);
  expect(text.out.join()).toContain(previewUrl);
  const prefixed = await execute(
    ['--api', api, '--json', 'site', 'promote', id, '--version=5', '--if-revision=8', '--yes'],
    [page, live],
  );
  expect(prefixed.code).toBe(0);
  const result = await execute([...promoted, ...batch], [newerPage, page, live]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out[0]!)).toEqual(live);
  expect(result.requests).toEqual([
    list,
    { ...list, before: 6 },
    { kind: 'site', id, action: 'promote-draft', revision: 8, deploymentId, version: 5 },
  ]);
  const discard = { ...target, status: 'discarded', revision: 9, cleanupPending: true };
  const disabled = {
    ...page,
    state: 'disabled',
    items: [{ ...item, stale: true, actions: ['discard'], previewUrl: undefined }],
  };
  const removed = await execute([...discarded, ...batch], [disabled, discard]);
  expect(JSON.parse(removed.out[0]!)).toEqual(discard);
  expect(removed.requests[1]).toEqual({
    action: 'discard-draft',
    id,
    kind: 'site',
    revision: 8,
    deploymentId,
    version: 5,
    confirmDeploymentId: deploymentId,
  });
});

it('prompts with the exact target and reader restrictions and respects cancellation', async () => {
  for (const args of [promoted, discarded]) {
    const confirmManagement = vi
      .fn<(message: string) => Promise<boolean>>()
      .mockResolvedValue(false);
    const result = await execute(args, [page], { interactive: true, confirmManagement });
    expect(result.err.join()).toContain('CANCELLED');
    expect(result.requests).toEqual([list]);
    const message = confirmManagement.mock.calls[0]![0];
    for (const field of [
      id,
      deploymentId,
      current.url,
      named.customUrl,
      'v4',
      'v5',
      'expired',
      'pending',
      'revision 8',
    ]) {
      expect(message).toContain(field);
    }
  }
  const promotedResult = await execute(promoted, [page, live], {
    interactive: true,
    confirmManagement: async () => true,
  });
  expect(promotedResult.requests[1]).toMatchObject({
    action: 'promote-draft',
    revision: 8,
    deploymentId,
    version: 5,
  });
});

it('warns on the first prompt if reader access expired since the draft list was generated', async () => {
  const access = { mode: 'link', expiresAt: new Date(Date.now() - 1).toISOString() };
  const confirmManagement = vi.fn<(message: string) => Promise<boolean>>().mockResolvedValue(false);
  const result = await execute(promoted, [{ ...page, expired: false, access }], {
    interactive: true,
    confirmManagement,
  });
  expect(confirmManagement.mock.calls[0]![0]).toContain('expired. Readers cannot access the Site.');
  expect(result.requests).toEqual([list]);
});

it.each([false, true])(
  'requires renewed consent if access expires during promotion (accept: %s)',
  async (accept) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const expiry = Date.now() + 1000;
    const access = { mode: 'link', expiresAt: new Date(expiry).toISOString() };
    const confirmManagement = vi
      .fn<(message: string) => Promise<boolean>>()
      .mockImplementationOnce(async () => {
        vi.setSystemTime(expiry);
        return true;
      })
      .mockResolvedValue(accept);
    const result = await execute(
      promoted,
      [
        { ...page, expired: false, access },
        { ...live, access },
      ],
      {
        interactive: true,
        confirmManagement,
      },
    );
    expect(confirmManagement).toHaveBeenCalledTimes(2);
    expect(confirmManagement.mock.calls[0]![0]).not.toContain('expired');
    expect(confirmManagement.mock.calls[1]![0]).toContain(
      'expired. Readers cannot access the Site.',
    );
    if (accept) {
      expect(result.code).toBe(0);
      expect(result.requests).toEqual([
        list,
        { kind: 'site', id, action: 'promote-draft', revision: 8, deploymentId, version: 5 },
      ]);
    } else {
      expect(result.err.join()).toContain('CANCELLED');
      expect(result.requests).toEqual([list]);
    }
  },
);

it('rejects ambiguous draft commands or incomplete automation confirmation before any request', async () => {
  for (const args of [
    promoted,
    discarded,
    [...promoted, '--yes', '--if-revision', '8'],
    [...promoted, '--json', '--yes'],
    [...promoted, '--json', '--if-revision', '8'],
    ['site', 'promote', id, ...batch],
    ['site', 'promote', id, '--version'],
    ['site', 'discard', '--version', '5', ...batch],
    ['site', 'drafts', id, '--before', '0'],
    ['site', 'drafts', id, '--before', '4', '--before', '3'],
    ['site', 'drafts', id, '--yes'],
    [...promoted, ...batch, '--before', '3'],
    [...promoted, ...batch, '--version', '6'],
    [...promoted, ...batch, '--yes'],
    [...discarded, ...batch, '--if-revision', '9'],
    [...discarded, ...batch, '--draft'],
    [...discarded, ...batch, '--site', id],
    [...discarded, ...batch, '--unknown'],
    ['site', 'promtoe', id],
    ['site', 'promote', 'bad', '--version', '5', ...batch],
    ...['', '0', '-2', '1.5', 'NaN', '1e3', '012', '9007199254740992'].map((n) => [
      'site',
      'promote',
      id,
      '--version',
      n,
      ...batch,
    ]),
  ]) {
    const result = await execute(args);
    expect(result.code, args.join(' ')).toBe(1);
    expect(result.requests).toEqual([]);
  }
});

it('blocks revision drift, stale drafts, malformed pages and misdirected promotion receipts', async () => {
  for (const [replies, code] of [
    [[{ ...page, revision: 9 }], 'REVISION_CONFLICT'],
    [[newerPage, { ...page, revision: 9 }], 'REVISION_CONFLICT'],
    [[newerPage, newerPage], 'RESULT_UNKNOWN'],
    [[{ ...page, siteId: 'd'.repeat(20) }], 'RESULT_UNKNOWN'],
    [[{ ...page, items: [{ ...item, stale: true, actions: ['discard'] }] }], 'DRAFT_STALE'],
    [[{ ...page, items: [] }], 'TARGET_UNAVAILABLE'],
    [[{ ...page, items: [{ ...item, actions: [] }] }], 'FORBIDDEN'],
    [[page, Response.json({ error: { code: 'DRAFT_STALE' } }, { status: 409 })], 'DRAFT_STALE'],
    [[page, new Error('private')], 'RESULT_UNKNOWN'],
    ...[
      { deploymentId: 'e'.repeat(20) },
      { version: 7 },
      { url: 'https://private.example' },
      { revision: 8 },
    ].map((fields) => [[page, { ...live, ...fields }], 'RESULT_UNKNOWN'] as const),
  ] as const) {
    const result = await execute([...promoted, ...batch], [...replies]);
    expect(JSON.parse(result.err[0]!).error.code).toBe(code);
    expect(result.requests).toHaveLength(replies.length);
    expect(result.out).toEqual([]);
    expect(result.err.join()).not.toContain('private');
  }
});

it('keeps JSON parsing errors when global options precede the draft command', async () => {
  for (const command of [
    ['promote', id, '--version'],
    ['drafts', id, '--before'],
    ['discard', id, '--unknown'],
  ]) {
    const result = await execute(['--api', api, '--json', 'site', ...command]);
    expect(result.code).toBe(1);
    expect(result.requests).toEqual([]);
    expect(JSON.parse(result.err[0]!)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  }
});

it('explains how access management affects a one-click link before confirmation', async () => {
  const protectedSite = {
    ...current,
    access: { mode: 'password', expiresAt: null },
    actions: ['generate', 'revoke', 'expiry', 'remove-password'],
  };
  for (const [args, consequence] of [
    [['sessions', 'revoke', 'site', id], /one-click link stays valid/i],
    [['password', 'set', 'site', id, '--generate-password'], /invalidate.*one-click link/i],
    [['password', 'remove', 'site', id], /invalidate.*one-click link/i],
    [['expiry', 'set', 'site', id, '--expires-in', '1d'], /extend.*one-click link/i],
  ] as const) {
    const confirmManagement = vi
      .fn<(message: string) => Promise<boolean>>()
      .mockResolvedValue(false);
    const result = await execute(['access', ...args], [protectedSite], {
      interactive: true,
      confirmManagement,
    });
    expect(result.requests).toHaveLength(1);
    expect(confirmManagement.mock.calls[0]![0]).toMatch(consequence);
  }
});
