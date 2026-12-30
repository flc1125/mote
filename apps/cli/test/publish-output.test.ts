import { legacyApi } from './legacy-api.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatBytes, run, type CliIO } from '../src/run.js';

const api = 'https://mote.example.com';
const published = { id: '7Vk3mQ9x2NFaP4Ls', url: `${api}/7Vk3mQ9x2NFaP4Ls` };
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mote-output-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function capture(stderrIsTTY = true, stdoutIsTTY = true) {
  const out: string[] = [],
    err: string[] = [],
    events: string[] = [];
  const io: CliIO = {
    stdoutIsTTY,
    stderrIsTTY,
    stdout: (text) => {
      out.push(text);
      events.push(`out:${text}`);
    },
    stderr: (text) => {
      err.push(text);
      events.push(`err:${text}`);
    },
  };
  return { out, err, events, io };
}
async function document(markdown: string) {
  const path = join(dir, 'README.md');
  await writeFile(path, markdown);
  return path;
}
const config = () => ({
  env: { MOTE_TOKEN: 'fake-publish-token', MOTE_API_URL: api },
  configPath: join(dir, 'none'),
});
const success = () =>
  new Response(JSON.stringify(published), {
    status: 201,
    headers: { 'Content-Type': 'application/json' },
  });

describe('publishing terminal progress', () => {
  it('reports actual UTF-8 bytes and deduplicated images before making the upload request', async () => {
    const markdown =
      '# 示例\n![a](a.png)\n![copy](copy.png)\n![remote](https://example.com/remote.png)';
    const path = await document(markdown);
    await writeFile(join(dir, 'a.png'), png);
    await writeFile(join(dir, 'copy.png'), png);
    const output = capture(true, false); // stdout can be captured independently.
    const bytes = Buffer.byteLength(markdown);
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(output.out).toEqual([]);
      expect(output.err[0]).toBe(`Scanning ${path}…`);
      expect(output.err.join('\n')).toContain(`Markdown  ${formatBytes(bytes)}`);
      expect(output.err.join('\n')).toContain('Assets    1');
      expect(output.err.join('\n')).toContain(`Total     ${formatBytes(bytes + png.length)}`);
      expect(output.err.at(-2)).toBe('Publishing…');
      expect(output.err.at(-1)).toContain('untracked');
      const manifest = JSON.parse((init?.body as FormData).get('manifest') as string);
      expect(manifest.assets).toHaveLength(1);
      output.events.push('upload');
      return success();
    });
    expect(await run([path], output.io, { ...config(), fetchImpl: legacyApi(fetchImpl) })).toBe(0);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(output.out).toEqual([`Published:\n${published.url}`]);
    expect(output.events.at(-2)).toBe('upload');
    expect(output.events.at(-1)).toBe(`out:Published:\n${published.url}`);
    expect(output.err.join()).not.toContain('fake-publish-token');
    expect(output.err.join()).not.toContain('\x1b');
  });

  it.each([false, true])('reports a Markdown-only total with noAssets=%s', async (noAssets) => {
    const markdown = noAssets ? '# Text\n![missing](not-present.png)' : '# Just text';
    const path = await document(markdown),
      output = capture();
    const fetchImpl = vi.fn(async () => success());
    expect(
      await run([path, ...(noAssets ? ['--no-assets'] : [])], output.io, {
        ...config(),
        fetchImpl: legacyApi(fetchImpl),
      }),
    ).toBe(0);
    expect(output.err.join('\n')).toContain(`Assets    ${noAssets ? '0 (skipped)' : '0'}`);
    expect(output.err.join('\n')).toContain(
      `Total     ${formatBytes(Buffer.byteLength(markdown))}`,
    );
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([
    { tty: false, args: [], progress: false },
    { tty: false, args: ['--verbose'], progress: true },
    { tty: true, args: ['--verbose'], progress: true },
    { tty: true, args: ['--json'], progress: false },
    { tty: true, args: ['--json', '--verbose'], progress: false },
    { tty: false, args: ['--json', '--verbose'], progress: false },
  ])('preserves output routing for $args with stderr TTY=$tty', async ({ tty, args, progress }) => {
    const path = await document('# Hello'),
      output = capture(tty);
    expect(
      await run([path, ...args], output.io, {
        ...config(),
        fetchImpl: legacyApi(async () => success()),
      }),
    ).toBe(0);
    if (progress) expect(output.err.filter((s) => s.startsWith('Scanning'))).toHaveLength(1);
    else if (args.includes('--json')) expect(output.err).toEqual([]);
    else expect(output.err).toEqual([expect.stringContaining('untracked')]);
    expect(output.out).toEqual([
      args.includes('--json') ? JSON.stringify(published) : `Published:\n${published.url}`,
    ]);
  });

  it('keeps authentication before scanning and reports missing credentials without reading a file', async () => {
    const output = capture(),
      fetchImpl = vi.fn();
    expect(
      await run([join(dir, 'missing.md')], output.io, { ...config(), env: {}, fetchImpl }),
    ).toBe(1);
    expect(output.out).toEqual([]);
    expect(output.err).toHaveLength(1);
    expect(output.err[0]).toContain('no publish token');
    expect(output.err.join()).not.toContain('Scanning');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('prints scan failure without a summary or upload attempt', async () => {
    const path = await document('# Broken\n![missing](absent.png)'),
      output = capture();
    const fetchImpl = vi.fn();
    expect(await run([path], output.io, { ...config(), fetchImpl })).toBe(1);
    expect(output.err[0]).toBe(`Scanning ${path}…`);
    expect(output.err.at(-1)).toContain('asset not found');
    expect(output.err.join()).not.toContain('Markdown  ');
    expect(output.err.join()).not.toContain('Publishing…');
    expect(output.out).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'reports upload failure without success or a retry (json=%s)',
    async (json) => {
      const path = await document('# Failure'),
        output = capture();
      const fetchImpl = vi.fn(async () => {
        throw new Error('simulated network failure');
      });
      expect(
        await run([path, ...(json ? ['--json', '--verbose'] : [])], output.io, {
          ...config(),
          fetchImpl: legacyApi(fetchImpl),
        }),
      ).toBe(1);
      expect(output.out).toEqual([]);
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(output.err.at(-1)).toContain('error:');
      if (json) expect(output.err).toHaveLength(1);
      else expect(output.err.join()).toContain('Publishing…');
    },
  );
});

it('keeps stdin passwords out of the manifest and JSON, requiring an exact access receipt', async () => {
  const path = await document('# Protected');
  const secret = '  fake pass  ';
  const access = { mode: 'password', expiresAt: '2099-01-01T00:00:00.000Z' };
  for (const receipt of [
    { access },
    {},
    { access: { ...access, mode: 'link' } },
    { access, generatedPassword: secret },
  ]) {
    const output = capture();
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init!.body as FormData;
      expect(form.get('password')).toBe(secret);
      const manifest = String(form.get('manifest'));
      expect(manifest).not.toContain(secret);
      expect(JSON.parse(manifest)).toMatchObject({
        version: 2,
        access: { passwordMode: 'provided', expiresAt: access.expiresAt },
      });
      return Response.json({ ...published, ...receipt }, { status: 201 });
    });
    const code = await run(
      [path, '--json', '--password-stdin', '--expires-at', access.expiresAt],
      output.io,
      {
        ...config(),
        fetchImpl: legacyApi(fetchImpl),
        passwordInput: (async function* () {
          yield Buffer.from(secret + '\n');
        })(),
      },
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(output.events.join()).not.toContain(secret);
    if (receipt.access === access && !receipt.generatedPassword) {
      expect(code, output.err.join()).toBe(0);
      expect(JSON.parse(output.out[0]!)).toEqual({ ...published, access });
    } else {
      expect(code).toBe(1);
      expect(output.out).toEqual([]);
    }
  }
});
it('rejects conflicting or unavailable access options before uploading', async () => {
  const path = await document('# Protected');
  for (const flags of [
    ['--generate-password', '--json'],
    ['--lock-until-set', '--password'],
    ['--password-stdin'],
    ['--expires-in', '0d'],
    ['--expires-at', '2026-07-01'],
    ['--password=plaintext'],
    ['--expires-in', '7d', '--site', 'b'.repeat(20)],
  ]) {
    const fetchImpl = vi.fn();
    const out = capture();
    expect(
      await run([path, ...flags], out.io, {
        ...config(),
        fetchImpl,
        passwordInput: (async function* () {
          yield Buffer.from('first\nsecond\n');
        })(),
      }),
    ).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(out.events.join()).not.toContain('plaintext');
  }
});
