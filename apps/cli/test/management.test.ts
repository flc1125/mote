import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CredentialStore } from '../src/auth/store.js';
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
  store = new CredentialStore({ directory: join(dir, 'auth') });
  vi.spyOn(store, 'load').mockResolvedValue({
    version: 1,
    apiUrl: api,
    resource: api + '/api/mcp',
    issuer: 'https://test.cloudflareaccess.com',
    clientId: 'dummy',
    accessToken: 'fixture-only',
    expiresAt: Date.now() + 3600000,
    identity: { kind: 'user' },
    server: {
      issuer: 'https://test.cloudflareaccess.com',
      authorization_endpoint: api + '/authorize',
      token_endpoint: api + '/token',
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    },
  });
});
afterEach(async () => {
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
      fetchImpl: async (url, options) => {
        expect(url).toBe(api + '/api/v1/management');
        expect(options?.redirect).toBe('error');
        expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fixture-only');
        requests.push(JSON.parse(String(options?.body)));
        const next = replies.shift();
        if (next instanceof Error) throw next;
        return next instanceof Response ? next : Response.json(next);
      },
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
