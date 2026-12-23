import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { run } from '../src/run.js';
import { buildSiteBundle } from '../src/site-bundle.js';
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mote-site-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const write = (path: string, data: string | Uint8Array = 'x') => writeFile(join(root, path), data);
it('requires an explicit path even when the working directory is a valid site', async () => {
  await write('index.html', 'local contents');
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
  try {
    expect((await buildSiteBundle('.')).files).toHaveLength(1);
    await expect(buildSiteBundle('')).rejects.toThrow(/path/i);
  } finally {
    cwd.mockRestore();
  }
});

it.each([[''], ['publish', '']])(
  'never uploads the working directory for an empty CLI argument (%j)',
  async (...argv: string[]) => {
    await write('index.html', 'local contents');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    const fetchImpl = vi.fn(async () => new Response(null, { status: 403 }));
    const stderr = vi.fn();
    try {
      const code = await run(
        argv,
        { stdout: vi.fn(), stderr },
        {
          env: { MOTE_TOKEN: 'fixture' },
          configPath: join(root, 'no-config.json'),
          fetchImpl,
        },
      );
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(code).toBe(1);
      expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/usage/));
    } finally {
      cwd.mockRestore();
    }
  },
);

it('packages only the chosen HTML as index.html and counts UTF-8 bytes', async () => {
  await write('报告.html', '你好!');
  await write('private.txt');
  const result = await buildSiteBundle(join(root, '报告.html'));
  expect(result.totalBytes).toBe(7);
  expect(result.files.map((f) => f.path)).toEqual(['index.html']);
  await expect(buildSiteBundle(join(root, 'private.txt'))).rejects.toThrow();
});
it('retains nested paths, excludes private files and reports each exclusion', async () => {
  await mkdir(join(root, 'assets'));
  await write('index.html');
  await write('assets/一.js');
  for (const dir of ['.git', 'node_modules']) await mkdir(join(root, dir));
  const names = [
    '.env',
    'dev.key',
    'credentials.json',
    'service-account.json',
    'assets/secret.pem',
    'assets/a.js.map',
  ];
  for (const path of names) await write(path);
  const bundle = await buildSiteBundle(root);
  expect(bundle.files.map((f) => f.path).sort()).toEqual(['assets/一.js', 'index.html']);
  expect(bundle.excluded.sort()).toEqual([...names, '.git', 'node_modules'].sort());
});
it('rejects a missing entry, unsupported files and symlinks at every level', async () => {
  await write('app.js');
  await expect(buildSiteBundle(root)).rejects.toThrow(/index.html/);
  await write('index.html');
  await write('x.svg');
  await expect(buildSiteBundle(root)).rejects.toThrow(/x.svg/);
  await rm(join(root, 'x.svg'));
  await symlink('index.html', join(root, 'link.html'));
  await expect(buildSiteBundle(root)).rejects.toThrow(/symbolic link/i);
  await expect(buildSiteBundle(join(root, 'link.html'))).rejects.toThrow(/symbolic link/i);
  await symlink('.', join(root, 'loop'));
  await expect(buildSiteBundle(join(root, 'loop'))).rejects.toThrow(/symbolic link/i);
});
it('counts identical content once for every published path', async () => {
  await write('index.html');
  await Promise.all(Array.from({ length: 199 }, (_, i) => write(i + '.js')));
  expect((await buildSiteBundle(root)).files).toHaveLength(200);
  await write('more.js');
  await expect(buildSiteBundle(root)).rejects.toThrow(/200/);
});
it('checks actual bytes including exact single file and total limits', async () => {
  const bytes = new Uint8Array(10485760).fill(65);
  await write('index.html', bytes);
  await write('large.css', bytes);
  expect((await buildSiteBundle(root)).totalBytes).toBe(20971520);
  await write('more.js');
  await expect(buildSiteBundle(root)).rejects.toThrow(/20971520/);
  await write('index.html', new Uint8Array(10485761));
  await expect(buildSiteBundle(join(root, 'index.html'))).rejects.toThrow(/10485760/);
});

it('does not follow symlinks in nested folders', async () => {
  await write('index.html');
  await mkdir(join(root, 'assets'));
  await symlink('..', join(root, 'assets', 'nested'));
  await expect(buildSiteBundle(root)).rejects.toThrow(/symbolic link/i);
});
