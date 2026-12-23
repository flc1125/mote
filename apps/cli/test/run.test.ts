import { describe, expect, it } from 'vitest';

import packageJson from '../package.json' with { type: 'json' };
import { formatBytes, run, type CliIO } from '../src/run.js';

function capture(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
    out,
    err,
  };
}

describe('run — argument handling', () => {
  it('prints help and version', async () => {
    const help = capture();
    expect(await run(['--help'], help.io, { env: {} })).toBe(0);
    expect(help.out.join()).toContain('mote <markdown-file>');

    const version = capture();
    expect(await run(['--version'], version.io, { env: {} })).toBe(0);
    expect(version.out).toEqual([packageJson.version]);
  });

  it('fails without a file argument', async () => {
    const { io, err } = capture();
    expect(await run([], io, { env: {} })).toBe(1);
    expect(err.join()).toMatch(/usage/);
  });

  it('rejects a site target for Markdown, invalid IDs, repeated targets and auth commands', async () => {
    const id = 'b'.repeat(20);
    for (const argv of [
      ['README.md', '--site', id],
      ['report.html', '--site='],
      ['publish', 'dir', '--site', '../a'],
      ['report.html', '--site', id, '--site', id],
      ['auth', 'status', '--site', id],
    ]) {
      const { io, err } = capture();
      let called = false;
      const code = await run(argv, io, {
        env: { MOTE_TOKEN: 'test-only' },
        configPath: '/nonexistent/config.json',
        fetchImpl: async () => {
          called = true;
          throw new Error();
        },
      });
      expect(code).toBe(1);
      expect(err.join()).toMatch(/--site/);
      expect(err.join()).not.toMatch(/unknown option/i);
      expect(called).toBe(false);
    }
  });

  it('fails when no token is configured', async () => {
    const { io, err } = capture();
    const code = await run(['README.md'], io, { env: {}, configPath: '/nonexistent/config.json' });
    expect(code).toBe(1);
    expect(err.join()).toMatch(/no publish token/);
  });

  it('accepts the "publish" subcommand form', async () => {
    const { io, err } = capture();
    // Fails later (missing token), proving the positional parsing accepted it.
    const code = await run(['publish', 'README.md'], io, {
      env: {},
      configPath: '/nonexistent/config.json',
    });
    expect(code).toBe(1);
    expect(err.join()).toMatch(/no publish token/);
    expect(err.join()).not.toMatch(/usage/);
  });
});

describe('formatBytes', () => {
  it('formats byte counts', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(47.1 * 1024)).toBe('47.1 KB');
    expect(formatBytes(1.84 * 1024 * 1024)).toBe('1.8 MB');
  });
});
