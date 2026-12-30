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
    expect(help.out.join()).toContain('mote mcp');

    const version = capture();
    expect(await run(['--version'], version.io, { env: {} })).toBe(0);
    expect(version.out).toEqual([packageJson.version]);
  });

  it('starts stdio before resolving publishing credentials and leaves stdout to MCP', async () => {
    const { io, out, err } = capture();
    let started = 0;
    const code = await run(['mcp'], io, {
      env: { MOTE_AUTH_MODE: 'invalid' },
      startMcp: async () => {
        started++;
      },
    });
    expect({ code, started, out, err }).toEqual({ code: 0, started: 1, out: [], err: [] });
  });

  it('scopes --version to draft changes and keeps help and short version lookups offline', async () => {
    for (const argv of [
      ['site', '--version'],
      ['site', 'drafts', '--version'],
      ['site', 'promote', '-v'],
      ['site', 'discard', '-v'],
      ['publish', 'promote', '--version'],
      ['--token', 'site', 'promote', '--version'],
      ['--project', 'site', 'discard', '--version'],
      ['discard', '--version'],
      ['--api', 'https://example.com', 'site', 'promote', '--help'],
      ['site', 'discard', '--help'],
    ]) {
      const { io, out, err } = capture();
      expect(await run(argv, io, { env: { MOTE_AUTH_MODE: 'invalid' } })).toBe(0);
      expect(err).toEqual([]);
      expect(out.join()).toContain(argv.includes('--help') ? 'site promote' : packageJson.version);
    }
  });

  it('rejects extra mcp arguments without starting stdio or publishing a directory', async () => {
    for (const args of [
      ['mcp', 'README.md'],
      ['mcp', '--json'],
      ['--api', 'https://example.org', 'mcp'],
      ['mcp', '--site', 'b'.repeat(20)],
    ]) {
      const { io, err, out } = capture();
      const code = await run(args, io, {
        env: { MOTE_AUTH_MODE: 'invalid' },
        startMcp: async () => {
          throw new Error('unexpected stdio start');
        },
      });
      expect(code).toBe(1);
      expect(err.join()).toContain('usage: mote mcp');
      expect(out).toEqual([]);
    }
  });

  it('shows MCP help and version without connecting a transport', async () => {
    for (const [flag, text] of [
      ['--help', 'stdio'],
      ['--version', packageJson.version],
    ] as const) {
      const { io, out, err } = capture();
      expect(await run(['mcp', flag], io, { env: {} })).toBe(0);
      expect(out.join()).toContain(text);
      expect(err).toEqual([]);
    }
  });

  it('preserves directory publication for names shared with commands', async () => {
    for (const args of [
      ['publish', 'mcp'],
      ['./mcp'],
      ['access'],
      ['site'],
      ['publish', 'access'],
      ['./site'],
      ['promote'],
      ['discard'],
      ['drafts'],
      ['publish', 'site'],
      ['operation'],
      ['./operation'],
      ['publish', 'operation'],
    ]) {
      const { io, err } = capture();
      const code = await run(args, io, {
        env: {},
        configPath: '/nonexistent/config.json',
        startMcp: async () => {
          throw new Error('unexpected stdio start');
        },
      });
      expect(code).toBe(1);
      expect(err.join()).toMatch(/no publish token/);
    }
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

  it('rejects invalid or misplaced --subdomain before upload', async () => {
    for (const argv of [
      ['README.md', '--subdomain', 'abc'],
      ['auth', 'status', '--subdomain', 'abc'],
      ['demo.html', '--subdomain', 'admin'],
      ['demo.html', '--subdomain', ''],
      ['demo.html', '--subdomain', 'abc', '--subdomain', 'def'],
      ['demo.html', '--site', 'a'.repeat(20), '--subdomain', 'abc'],
    ]) {
      const { io, err } = capture();
      expect(await run(argv, io, { env: {}, configPath: '/nonexistent/config.json' })).toBe(1);
      expect(err.join()).toContain('--subdomain');
      expect(err.join()).not.toMatch(/unknown option/i);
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
