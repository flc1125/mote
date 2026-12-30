import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { run, type RunDeps } from '../src/run.js';
import { ownerStore } from './owner-store.js';

const api = 'https://mote.example';
const management = api + '/api/v1/management';
const operations = api + '/api/v1/operations';
const siteId = 'a'.repeat(20);
const doc = { id: '7Vk3mQ9x2NFaP4Ls', url: api + '/7Vk3mQ9x2NFaP4Ls' };
const site = {
  siteId,
  version: 1,
  deploymentId: 'b'.repeat(20),
  url: 'https://' + siteId + '.mote.example',
};
const generatedPassword = 'c'.repeat(32);
const shareUrl = api + '/s#' + 'd'.repeat(64);
const access = { mode: 'password', expiresAt: null };
const shared = { access, generatedPassword, shareUrl, shareLinkExpiresAt: null };
const flags = ['--generate-password', '--share-link'];
const capability = {
  mode: 'write',
  create: ['document', 'site'],
  actions: ['share-link-status', 'create-share-link', 'rotate-share-link', 'revoke-share-link'],
};
const recovery = { mode: 'write', actions: ['create-document', 'create-site'], retentionDays: 30 };

let dir: string, project: string, file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mote-share-'));
  project = join(dir, 'project');
  await mkdir(project);
  file = join(project, 'report.md');
  await writeFile(file, '# Report');
  await mkdir(join(project, 'dist'));
  await writeFile(join(project, 'dist', 'index.html'), '<h1>Report</h1>');
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function execute(args: string[], fetchImpl: typeof fetch, deps: RunDeps = {}, tty = true) {
  const out: string[] = [],
    err: string[] = [];
  const code = await run(
    args,
    {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      stdoutIsTTY: tty,
      stderrIsTTY: true,
    },
    {
      env: { MOTE_API_URL: api, MOTE_AUTH_MODE: 'oauth' },
      configPath: join(dir, 'config.json'),
      store: ownerStore(dir, api),
      interactive: true,
      fetchImpl,
      ...deps,
    },
  );
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function responses(receipt: object, capabilities = capability, tracking = recovery) {
  return vi.fn<typeof fetch>(async (url, init) => {
    if (url === management) return Response.json(capabilities);
    if (url === operations) return Response.json(tracking);
    if (url === api + '/api/v1/document-versions')
      return Response.json({ mode: 'write', actions: ['update-document'], retentionDays: 30 });
    const operationId = new Headers(init?.headers).get('Mote-Operation-Id');
    return Response.json({ ...receipt, operationId }, { status: 201 });
  });
}

it('publishes a tracked Markdown link, delivers both secrets once and remembers only the local ID', async () => {
  const shareLinkExpiresAt = new Date(Date.now() + 86400000).toISOString();
  const fetchImpl = responses({ ...doc, ...shared, shareLinkExpiresAt });
  const args = [file, '--project', project, '--link', ...flags, '--share-link-expires-in', '24h'];
  const result = await execute(args, fetchImpl);
  expect(result.code, result.err).toBe(0);
  for (const value of [doc.url, generatedPassword, shareUrl, shareLinkExpiresAt]) {
    expect(result.out.split(value)).toHaveLength(2);
    expect(result.err).not.toContain(value);
  }
  const calls = fetchImpl.mock.calls;
  const probe = calls.find(([url]) => url === management)![1]!;
  expect(JSON.parse(String(probe.body))).toEqual({ action: 'share-link-capabilities' });
  expect(probe.redirect).toBe('error');
  const [url, init] = calls.at(-1)!;
  expect(url).toBe(operations + '/publish');
  expect(new Headers(init!.headers).get('Mote-Operation-Id')).toBeTruthy();
  expect(JSON.parse(String((init!.body as FormData).get('manifest'))).access).toEqual({
    passwordMode: 'generate',
    shareLink: true,
    shareLinkExpiresIn: '24h',
  });
  const local = await readFile(join(project, '.mote', 'documents.json'), 'utf8');
  expect(local).toContain(doc.id);
  expect(local).not.toContain(shareUrl);
  expect(local).not.toContain(generatedPassword);
});

it('publishes a Site with private input and a share link following its publication deadline', async () => {
  const expiresAt = '2099-02-15T08:00:00.000Z';
  const fetchImpl = responses({
    ...site,
    access: { ...access, expiresAt },
    shareUrl,
    shareLinkExpiresAt: expiresAt,
  });
  const password = 'example-password';
  const input = Object.assign(new PassThrough(), {
    isTTY: true as const,
    isRaw: false,
    setRawMode: vi.fn().mockReturnThis(),
  });
  input.end(password + '\r' + password + '\r');
  const result = await execute(
    [join(project, 'dist'), '--password', '--share-link', '--expires-at', expiresAt],
    fetchImpl,
    { input: input as unknown as RunDeps['input'] },
  );
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain(site.url);
  expect(result.out.split(shareUrl)).toHaveLength(2);
  expect(result.out.split(expiresAt)).toHaveLength(3);
  expect(result.out + result.err).not.toContain(password);
  const [url, init] = fetchImpl.mock.lastCall!;
  expect(url).toBe(operations + '/sites');
  const form = init!.body as FormData;
  expect(form.get('password')).toBe(password);
  expect(JSON.parse(String(form.get('manifest'))).access).toEqual({
    passwordMode: 'provided',
    shareLink: true,
    expiresAt,
  });
});

it('rejects unprotected, ambiguous, redirected and non-creation requests before networking', async () => {
  const offline = vi.fn<typeof fetch>();
  for (const args of [
    [file, '--share-link'],
    [file, '--password-stdin', '--share-link'],
    [file, '--lock-until-set', '--share-link'],
    [file, '--generate-password', '--share-link-expires-in', '1h'],
    [
      file,
      ...flags,
      '--share-link-expires-in',
      '1h',
      '--share-link-expires-at',
      '2099-01-01T00:00:00Z',
    ],
    [file, ...flags, '--expires-in', '1h', '--share-link-expires-in', '2h'],
    [file, ...flags, '--share-link-expires-at', 'invalid'],
    [file, '--link', '--project', project, ...flags, '--share-link-expires-at', 'invalid'],
    [file, ...flags, '--share-link'],
    [file, ...flags, '--json'],
    [file, ...flags, '--update'],
    [project, ...flags, '--site', siteId],
    [project, ...flags, '--site', siteId, '--draft'],
    ['doc', 'rollback', file, '--version', '1', ...flags],
    ['access', 'share-link', 'rotate', 'site', siteId, '--json'],
    ['access', 'share-link', 'create', 'site', siteId, '--expires-in', '0h'],
  ]) {
    expect((await execute(args, offline)).code, args.join(' ')).toBe(1);
  }
  for (const args of [
    [file, ...flags],
    ['access', 'share-link', 'create', 'site', siteId],
  ]) {
    expect((await execute(args, offline, {}, false)).code).toBe(1);
    expect((await execute(args, offline, { interactive: false })).code).toBe(1);
  }
  expect((await execute([file, ...flags], offline, { env: { MOTE_TOKEN: 'fake' } })).code).toBe(1);
  expect(offline).not.toHaveBeenCalled();
});

it('never uploads to an old instance or when owner capabilities or tracking are insufficient', async () => {
  for (const fetchImpl of [
    responses(
      {},
      { mode: 'read', create: [], actions: ['share-link-status', 'revoke-share-link'] },
    ),
    responses({}, { ...capability, create: ['site'] }),
    responses({}, capability, { mode: 'off', actions: [], retentionDays: 30 }),
    vi.fn<typeof fetch>(async () => new Response(null, { status: 404 })),
  ]) {
    const result = await execute([file, ...flags], fetchImpl);
    expect(result.code).toBe(1);
    expect(fetchImpl).toHaveBeenCalled();
    expect(fetchImpl.mock.calls.some(([, init]) => init?.body instanceof FormData)).toBe(false);
  }
});

it('keeps unconfirmed share receipts private and pending without retrying the upload', async () => {
  for (const bad of [
    { shareUrl: undefined },
    { shareLinkExpiresAt: undefined },
    { shareLinkExpiresAt: '2099-01-01T00:00:00.000Z' },
    { shareUrl: shareUrl.replace(api, 'https://other.example') },
    { shareUrl: shareUrl.replace('/s#', '/?q=') },
    { shareUrl: shareUrl.slice(0, -1) },
  ]) {
    const fetchImpl = responses({ ...doc, ...shared, ...bad });
    const result = await execute([file, ...flags], fetchImpl);
    expect(result.code).toBe(1);
    expect(result.out + result.err).not.toContain(generatedPassword);
    expect(result.out + result.err).not.toContain('d'.repeat(32));
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.body instanceof FormData)).toHaveLength(
      1,
    );
  }
  const pending = await execute(['operation', 'pending', '--json'], vi.fn());
  expect(JSON.parse(pending.out).operations).toHaveLength(6);
  expect(pending.out).not.toContain(shareUrl);
  expect(pending.out).not.toContain(generatedPassword);
});

it('keeps password-only uploads unchanged and rejects unexpected share credentials', async () => {
  const fetchImpl = responses({ ...doc, generatedPassword, access });
  const result = await execute([file, '--generate-password'], fetchImpl);
  expect(result.code).toBe(0);
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([operations, operations + '/publish']);
  expect(result.out).not.toContain('/s#');
  const invalid = await execute([file, '--generate-password'], responses({ ...doc, ...shared }));
  expect(invalid.code).toBe(1);
  expect(invalid.out + invalid.err).not.toContain(shareUrl);
});

const target = { kind: 'site', id: siteId };
const command = (verb: string) => ['access', 'share-link', verb, 'site', siteId];
const status = { ...target, action: 'share-link-status' };
const none = {
  ...target,
  revision: 9,
  status: 'none',
  followsPublication: true,
  expiresAt: null,
  issuedAt: null,
  actions: ['create-share-link'],
};
const active = {
  ...none,
  status: 'active',
  revision: 10,
  issuedAt: new Date().toISOString(),
  actions: ['rotate-share-link', 'revoke-share-link'],
};

it('confirms the target and deadline, issuing only once and preserving a rotation deadline by default', async () => {
  const expiresAt = '2099-02-15T08:00:00.000Z';
  const timed = {
    ...active,
    followsPublication: false,
    independentExpiresAt: expiresAt,
    expiresAt,
  };
  for (const [verb, args, before, fields, after] of [
    ['create', ['--expires-at', expiresAt], none, { expiresAt }, timed],
    ['rotate', [], timed, {}, { ...timed, revision: 11 }],
    ['create', [], none, {}, active],
  ] as const) {
    const confirmManagement = vi.fn<(prompt: string) => Promise<boolean>>().mockResolvedValue(true);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(before))
      .mockResolvedValueOnce(Response.json({ ...after, changed: true, shareUrl }));
    const result = await execute([...command(verb), ...args], fetchImpl, { confirmManagement });
    expect(result.code, result.err).toBe(0);
    const prompt = confirmManagement.mock.calls[0]![0];
    expect(prompt).toContain(siteId);
    expect(prompt).toContain('revision ' + before.revision);
    if (after.expiresAt) expect(prompt).toContain(expiresAt);
    else expect(result.out).toMatch(/until revoked/i);
    if (verb === 'rotate') expect(prompt).toMatch(/invalidate.*link/i);
    expect(fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      status,
      { ...target, action: verb + '-share-link', revision: before.revision, ...fields },
    ]);
    expect(result.out.split(shareUrl)).toHaveLength(2);
    expect(result.err).not.toContain(shareUrl);
  }
});

it('shows only status, and requires a reviewed revision and confirmation for scripted revocation', async () => {
  const revoked = {
    ...active,
    revision: 11,
    changed: true,
    status: 'revoked',
    actions: ['create-share-link'],
  };
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(active))
    .mockResolvedValueOnce(Response.json(revoked));
  const batch = { interactive: false };
  const show = await execute([...command('show'), '--json'], fetchImpl, batch);
  expect(show.code, show.err).toBe(0);
  expect(JSON.parse(show.out)).toEqual(active);
  for (const args of [[], ['--yes'], ['--if-revision', '10']]) {
    expect((await execute([...command('revoke'), ...args], fetchImpl, batch)).code).toBe(1);
  }
  const revoke = await execute(
    [...command('revoke'), '--if-revision', '10', '--yes', '--json'],
    fetchImpl,
    batch,
  );
  expect(revoke.code, revoke.err).toBe(0);
  expect(JSON.parse(revoke.out)).toEqual(revoked);
  expect(fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    status,
    { ...target, action: 'revoke-share-link', revision: 10 },
  ]);
});

it('stops at cancellation or a revision conflict and never repeats a rotation on a lost response', async () => {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(active))
    .mockResolvedValueOnce(Response.json(active))
    .mockResolvedValueOnce(Response.json(active))
    .mockRejectedValueOnce(new Error(shareUrl));
  const args = command('rotate');
  const confirmManagement = vi.fn(async () => true).mockResolvedValueOnce(false);
  const opts = { confirmManagement };
  expect((await execute(args, fetchImpl, opts)).err).toContain('CANCELLED');
  expect((await execute([...args, '--if-revision', '8'], fetchImpl, opts)).err).toContain(
    'REVISION_CONFLICT',
  );
  const lost = await execute(args, fetchImpl, opts);
  expect(lost.err).toContain('RESULT_UNKNOWN');
  expect(lost.err).not.toContain(shareUrl);
  expect(fetchImpl).toHaveBeenCalledTimes(4);
  expect(confirmManagement).toHaveBeenCalledTimes(2);
});
