import { legacyApi } from './legacy-api.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cp,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { run } from '../src/run.js';
import { buildSiteBundle } from '../src/site-bundle.js';
import { siteProject } from '../src/site-project.js';

const siteId = 'a'.repeat(20),
  other = 'b'.repeat(20),
  api = 'https://publish.example';
let root: string, projectRoot: string, configPath: string, filename: string;
const instance = () => ({ apiUrl: api, configPath });
const status = () => siteProject({ action: 'status', projectRoot }, instance());
const link = (id = siteId, directory = 'dist') =>
  siteProject({ action: 'link', projectRoot, siteId: id, directory }, instance());
const unlink = (ifSiteId = siteId) =>
  siteProject({ action: 'unlink', projectRoot, ifSiteId }, instance());
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: projectRoot, encoding: 'utf8' });
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mote-project-'));
  projectRoot = join(root, 'project');
  configPath = join(root, 'local', 'config.json');
  filename = join(projectRoot, '.mote', 'site.json');
  await mkdir(join(projectRoot, 'dist'), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('persists only the local association, ignores it in Git and packaging, and guards removal', async () => {
  git('init', '-q');
  await writeFile(join(projectRoot, 'index.html'), 'Ok');
  expect(await status()).toEqual({ status: 'unlinked' });
  expect(await unlink()).toEqual({ status: 'unlinked', changed: false });
  await expect(lstat(join(projectRoot, '.mote'))).rejects.toMatchObject({ code: 'ENOENT' });
  const record = { schemaVersion: 1, api, siteId, directory: 'dist' };
  expect(await link()).toEqual({
    status: 'linked',
    link: record,
    changed: true,
    directoryExists: true,
  });
  expect(JSON.parse(await readFile(filename, 'utf8'))).toEqual(record);
  if (process.platform !== 'win32') expect((await lstat(filename)).mode & 0o777).toBe(0o600);
  expect(await link()).toMatchObject({ changed: false });
  expect(git('status', '--porcelain', '--untracked-files=all')).toBe('?? index.html\n');
  expect((await buildSiteBundle(projectRoot)).files.map((f) => f.path)).toEqual(['index.html']);
  await rm(join(projectRoot, 'dist'), { recursive: true });
  expect(await status()).toEqual({ status: 'linked', link: record, directoryExists: false });
  await expect(link(other)).rejects.toMatchObject({ code: 'LINK_CONFLICT' });
  await expect(link(siteId, '.')).rejects.toMatchObject({ code: 'LINK_CONFLICT' });
  await expect(unlink(other)).rejects.toMatchObject({ code: 'LINK_CONFLICT' });
  expect(await unlink()).toEqual({ status: 'unlinked', changed: true });
  expect(await status()).toEqual({ status: 'unlinked' });
  expect(await readFile(join(projectRoot, 'index.html'), 'utf8')).toBe('Ok');
});

it('rejects a tracked file or an effective re-inclusion without editing the ignore rules', async () => {
  git('init', '-q');
  await mkdir(join(projectRoot, '.mote'));
  const ignore = join(projectRoot, '.mote', '.gitignore');
  await writeFile(join(projectRoot, '.mote', 'existing'), 'keep');
  await expect(link()).rejects.toMatchObject({ code: 'GIT_CONFLICT' });
  await expect(lstat(ignore)).rejects.toMatchObject({ code: 'ENOENT' });
  await writeFile(ignore, '!site.json\n');
  await expect(link()).rejects.toMatchObject({ code: 'GIT_CONFLICT' });
  expect(await readFile(ignore, 'utf8')).toBe('!site.json\n');
  await writeFile(ignore, '*\n');
  await link();
  git('add', '-f', '.mote/site.json');
  await expect(link()).rejects.toMatchObject({ code: 'GIT_CONFLICT' });
  await expect(unlink()).rejects.toMatchObject({ code: 'GIT_CONFLICT' });
  expect(git('ls-files')).toContain('.mote/site.json');
});

it('requires explicit confirmation when a copy replaces the project at the same path', async () => {
  await link();
  const original = join(root, 'original');
  await rename(projectRoot, original);
  await cp(original, projectRoot, { recursive: true });
  expect(await status()).toEqual({ status: 'unverified' });
  await expect(link(other)).rejects.toMatchObject({ code: 'LINK_CONFLICT' });
  expect(await link()).toMatchObject({ changed: true, status: 'linked' });
  expect(await status()).toMatchObject({ status: 'linked' });
  expect(await link()).toMatchObject({ changed: false });
});

it('does not upgrade a legacy path-only confirmation during a status check', async () => {
  await link();
  const record = JSON.parse(await readFile(filename, 'utf8'));
  const registry = join(root, 'local', '.site-links');
  const proof = join(registry, (await readdir(registry))[0]!);
  const old = createHash('sha256')
    .update(JSON.stringify([await realpath(projectRoot), record]))
    .digest('hex');
  await writeFile(proof, old);
  expect(await status()).toEqual({ status: 'unverified' });
  expect(await readFile(proof, 'utf8')).toBe(old);
  expect(await link()).toMatchObject({ status: 'linked', changed: true });
  expect(await readFile(proof, 'utf8')).not.toBe(old);
});

it('does not inherit parent targets and requires fresh confirmation after losing local state', async () => {
  await link(siteId, './dist/');
  expect(
    await siteProject({ action: 'status', projectRoot: join(projectRoot, 'dist') }, instance()),
  ).toEqual({ status: 'unlinked' });
  const registry = join(root, 'local', '.site-links');
  const entries = await readdir(registry);
  expect(entries).toHaveLength(1);
  const confirmation = join(registry, entries[0]!);
  await rm(confirmation);
  expect(await status()).toEqual({ status: 'unverified' });
  await symlink(filename, confirmation);
  await expect(link()).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
  await rm(confirmation);
  expect(await link()).toMatchObject({
    status: 'linked',
    changed: true,
    link: { directory: 'dist' },
  });
  expect(await link()).toMatchObject({ changed: false });
});

it('does not trust copies, changed fields or another local profile', async () => {
  await link();
  const copy = join(root, 'copy');
  await mkdir(join(copy, '.mote'), { recursive: true });
  await copyFile(filename, join(copy, '.mote', 'site.json'));
  expect(await siteProject({ action: 'status', projectRoot: copy }, instance())).toEqual({
    status: 'unverified',
  });
  expect(
    await siteProject(
      { action: 'status', projectRoot },
      { apiUrl: api, configPath: join(root, 'new', 'config.json') },
    ),
  ).toEqual({ status: 'unverified' });
  await writeFile(
    filename,
    JSON.stringify({ api, schemaVersion: 1, directory: 'dist', siteId: other }),
  );
  expect(await status()).toEqual({ status: 'unverified' });
  await expect(link()).rejects.toMatchObject({ code: 'LINK_CONFLICT' });
  expect(await link(other)).toMatchObject({ status: 'linked', changed: true });
  await expect(
    siteProject(
      { action: 'status', projectRoot },
      { ...instance(), apiUrl: 'https://other.example' },
    ),
  ).rejects.toMatchObject({ code: 'INSTANCE_MISMATCH' });
  expect(await status()).toMatchObject({ link: { siteId: other } });
});

it('refuses invalid files, symbolic links and escaping paths', async () => {
  for (const directory of ['../outside', '/system', 'a/../b', 'D:\\dist', ''])
    await expect(link(siteId, directory)).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
  await symlink(root, join(projectRoot, 'link'));
  await expect(link(siteId, 'link/output')).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
  await link();
  for (const contents of [
    'bad',
    JSON.stringify({ schemaVersion: 2, api, siteId, directory: 'dist' }),
    JSON.stringify({ schemaVersion: 1, api, siteId, directory: 'dist', token: 'fake' }),
  ]) {
    await writeFile(filename, contents);
    await expect(status()).rejects.toMatchObject({ code: 'INVALID_LINK' });
    await expect(link()).rejects.toMatchObject({ code: 'INVALID_LINK' });
    expect(await readFile(filename, 'utf8')).toBe(contents);
  }
  await rm(filename);
  await symlink(join(projectRoot, 'dist'), filename);
  await expect(status()).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
  await rm(join(projectRoot, '.mote'), { recursive: true });
  await symlink(root, join(projectRoot, '.mote'));
  await expect(link()).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
});

it('does not overwrite concurrent associations', async () => {
  const results = await Promise.allSettled([link(), link(other)]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(await status()).toMatchObject({ status: 'linked' });
});

it('keeps publication explicit in a linked project and rejects unrelated flags', async () => {
  const dist = join(projectRoot, 'dist');
  await writeFile(join(dist, 'index.html'), 'Hi');
  const out = vi.fn(),
    err = vi.fn();
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    const create = String(url).endsWith('/sites');
    const id = create ? other : siteId;
    return Response.json(
      {
        siteId: id,
        url: 'https://' + id + '.publish.example',
        deploymentId: 'd'.repeat(20),
        version: create ? 1 : 2,
      },
      { status: 201 },
    );
  });
  const exec = (...args: string[]) =>
    run(
      [...args, '--json'],
      { stdout: out, stderr: err },
      {
        env: { MOTE_API_URL: api, MOTE_AUTH_MODE: 'token', MOTE_TOKEN: 'test-only' },
        configPath,
        fetchImpl: legacyApi(fetchImpl),
      },
    );
  expect(await exec('site', 'link', siteId, '--project', projectRoot, '--directory', 'dist')).toBe(
    0,
  );
  expect(await exec('site', 'status', '--project', projectRoot)).toBe(0);
  expect(JSON.parse(out.mock.calls.at(-1)![0])).toMatchObject({
    status: 'linked',
    link: { siteId, api },
  });
  expect(
    await exec('site', 'status', '--project', projectRoot, '--api', 'https://other.example'),
  ).toBe(1);
  expect(JSON.parse(err.mock.calls.at(-1)![0]).error.code).toBe('INSTANCE_MISMATCH');
  for (const args of [
    ['site', 'link', siteId, '--project', projectRoot],
    ['site', 'unlink', '--project', projectRoot],
    ['site', 'status', '--password'],
    ['site', 'status', '--project', projectRoot, '--project', root],
    [dist, '--directory', 'dist'],
  ])
    expect(await exec(...args)).not.toBe(0);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(await exec(dist)).toBe(0);
  expect(await exec(dist, '--site', siteId)).toBe(0);
  expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([
    api + '/api/v1/sites',
    api + '/api/v1/sites/' + siteId + '/deployments',
  ]);
  expect(await status()).toMatchObject({ link: { siteId } });
  expect(await exec('site', 'unlink', '--project', projectRoot, '--if-site', siteId)).toBe(0);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it('keeps project mappings private, independent and bound to each verified path and instance', async () => {
  git('init', '-q');
  const a = 'A'.repeat(16),
    b = 'B'.repeat(16);
  await link();
  const file = join(projectRoot, 'README.md'),
    second = join(projectRoot, 'dist', 'README.md');
  for (const path of [file, second]) await writeFile(path, 'Hello');
  const cli = async (args: string[], origin = api) => {
    const out: string[] = [];
    const code = await run(
      ['doc', ...args, '--project', projectRoot, '--json', '--api', origin],
      { stdout: (s) => out.push(s), stderr: (s) => out.push(s) },
      {
        configPath,
        env: {},
        fetchImpl: () => {
          throw Error('unexpected fetch');
        },
      },
    );
    return { code, ...JSON.parse(out[0]!) };
  };
  expect(await cli(['link', file, a])).toMatchObject({ code: 0, status: 'linked', changed: true });
  expect(await cli(['link', second, b])).toMatchObject({ code: 0, status: 'linked' });
  expect((await cli(['list'])).items).toHaveLength(2);
  expect(await cli(['status', file])).toMatchObject({ documentId: a, status: 'linked' });
  expect(await cli(['link', file, b])).toMatchObject({ error: { code: 'LINK_CONFLICT' } });
  expect(await cli(['status', file], 'https://other.example')).toMatchObject({
    error: { code: 'INSTANCE_MISMATCH' },
  });
  expect((await status()).status).toBe('linked');
  const index = join(projectRoot, '.mote', 'documents.json');
  expect(git('check-ignore', '.mote/documents.json')).toContain('documents.json');
  const original = await readFile(index, 'utf8');
  expect(JSON.parse(original)).toEqual({
    schemaVersion: 1,
    api,
    documents: { 'README.md': { documentId: a }, 'dist/README.md': { documentId: b } },
  });
  await writeFile(index, original.replace(a, b));
  expect(await cli(['status', file])).toMatchObject({ status: 'unverified' });
  expect(await cli(['status', second])).toMatchObject({ status: 'linked' });
  await writeFile(index, original.replace('"documents":', '"documents": {}, "documents":'));
  expect(await cli(['list'])).toMatchObject({ error: { code: 'INVALID_LINK' } });
  await writeFile(index, original);
  await rename(file, join(projectRoot, 'new.md'));
  expect(await cli(['unlink', file, '--if-document', b])).toMatchObject({ code: 1 });
  expect(await cli(['unlink', file, '--if-document', a])).toMatchObject({ code: 0, changed: true });
  expect(await cli(['status', second])).toMatchObject({ status: 'linked' });
  await symlink(second, file);
  expect(await cli(['link', file, a])).toMatchObject({ error: { code: 'UNSAFE_PATH' } });
  git('add', '-f', '.mote/documents.json');
  expect(await cli(['list'])).toMatchObject({ error: { code: 'GIT_CONFLICT' } });
});
