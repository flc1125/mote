import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { MAX_SITE_FILE_BYTES } from '@mote/core';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { checkSiteFiles } from '../src/site-check.js';
import { run } from '../src/run.js';

let dir: string;
async function file(path: string, content: string) {
  const name = join(dir, path);
  await mkdir(dirname(name), { recursive: true });
  await writeFile(name, content);
  return name;
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mote-check-'));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

it('checks the exact upload, including missing pages, without executing scripts or contacting services', async () => {
  const network = vi.fn();
  vi.stubGlobal('fetch', network);
  const html = await file(
    'index.html',
    '<link rel="stylesheet" href="site.css"><script src="app.js"></script><a href="/help/?tab=a#top">Help</a>',
  );
  await file('site.css', 'body { color: blue }');
  const single = await checkSiteFiles(html);
  expect(single.issues.map((i) => i.target)).toEqual(['site.css', 'app.js', 'help/index.html']);
  expect(await checkSiteFiles(dir)).toMatchObject({
    ok: false,
    fileCount: 2,
    coverage: { bundle: true, html: true, css: true, runtime: false },
    issues: [
      { code: 'MISSING_RESOURCE', source: 'index.html', target: 'app.js' },
      { code: 'MISSING_PAGE', target: 'help/index.html' },
    ],
  });
  await file('app.js', 'fetch("https://private.example")');
  expect((await checkSiteFiles(dir)).issues).toEqual([
    { severity: 'error', code: 'MISSING_PAGE', source: 'index.html', target: 'help/index.html' },
  ]);
  await file('help/index.html', '<a href="/">Home</a><a href="/help">No slash</a>');
  expect((await checkSiteFiles(dir)).issues).toEqual([
    { severity: 'error', code: 'MISSING_PAGE', source: 'help/index.html', target: 'help' },
  ]);
  await file('help/index.html', '<a href="/">Home</a>');
  expect(await checkSiteFiles(dir)).toMatchObject({ ok: true, fileCount: 4, issues: [] });
  expect(network).not.toHaveBeenCalled();
});

it.each([
  ['<template><base href="https://assets.example/"></template>', 'missing.js'],
  [
    '<template><template></template><base href="/ignored/"></template><base href="/real/">',
    'real/missing.js',
  ],
  ['<base href="/first/"><template><base href="/ignored/"></template>', 'first/missing.js'],
])('ignores inert template bases when resolving scripts with %s', async (html, target) => {
  await file('index.html', html + '<script src="missing.js"></script>');
  expect(await checkSiteFiles(dir)).toMatchObject({
    ok: false,
    externalResources: 0,
    issues: [{ code: 'MISSING_RESOURCE', target }],
  });
});

it('uses the first base, srcset candidates, inline CSS and each nested stylesheet URL', async () => {
  await file(
    'index.html',
    `<base href="/static/"><base href="/wrong/">
    <source srcset="data:image/png;base64,AAAA 1x, miss.png 2x, /ok%20file.js 3x">
    <link rel=stylesheet href="css/site.css">
    <style>i { background: url('x.png') }</style>
    <i style="background:url(/ok%20file.js)"></i>`,
  );
  await file('ok file.js', '');
  await file(
    'static/css/site.css',
    String.raw`/* url(secret.gif) */ @import "more/colors.css";
    a{src:url(../font.woff2?v=4)} b{background:url(/ok\20 file.js)} i{content:"url(fake)"}`,
  );
  await file(
    'static/css/more/colors.css',
    `@import url('../site.css'); @import /* skip */ 'absent.css';`,
  );
  await file(
    'unlinked.htm',
    '<iframe src="embed.html"></iframe><video poster="poster.jpg"></video>',
  );
  expect((await checkSiteFiles(dir)).issues.map((i) => i.target)).toEqual([
    'static/miss.png',
    'static/x.png',
    'static/css/more/absent.css',
    'static/font.woff2',
    'embed.html',
    'poster.jpg',
  ]);
});

it('uses NFC, rejects encoded separators and matches case independently of the local filesystem', async () => {
  await file(
    'index.html',
    `<script src="cafe%CC%81.js"></script>
    <script src="Main.js?secret=hide"></script><img src="bad%2Fname.jpg"><img src="%xx">
    <a href="help/">A</a><a href="help/#x">B</a>`,
  );
  await file('café.js', '');
  await file('main.js', '');
  const report = await checkSiteFiles(dir);
  expect(report.issues).toMatchObject([
    { code: 'CASE_MISMATCH', target: 'Main.js', candidate: 'main.js' },
    { code: 'INVALID_PATH' },
    { code: 'MISSING_PAGE', target: 'help/index.html' },
  ]);
  expect(JSON.stringify(report)).not.toContain('hide');
});

it('reports external resources without disclosing addresses, private paths or inline data', async () => {
  await file(
    'index.html',
    `<base href="https://private.example/hide/">
   <a href="//private.example/hide">External</a><a href="#top">Top</a>
   <a href="mailto:hide@example.com">Mail</a><img src="data:image/png,hide"><img src="other.png">
   <script src="//private.example/app.js?hide"></script>`,
  );
  await file('.env', 'hide');
  const result = await checkSiteFiles(dir);
  expect(result).toMatchObject({
    ok: true,
    externalLinks: 1,
    externalResources: 2,
    excludedCount: 1,
  });
  expect(result.issues.map((i) => i.code)).toEqual(
    expect.arrayContaining(['EXTERNAL_RESOURCE', 'EXTERNAL_BASE', 'EXCLUDED_FILES']),
  );
  expect(JSON.stringify(result)).not.toMatch(/private|hide|\.env|example\.com/);
});

it.each([
  'http://localhost:3000/app.js',
  '//127.0.0.1/foo',
  'http://[::1]/app.js',
  'file:///Users/private/secret.js',
])('blocks development URLs %s', async (src) => {
  await file('index.html', `<script src="${src}"></script>`);
  expect(await checkSiteFiles(dir)).toMatchObject({
    ok: false,
    issues: [{ code: 'LOCAL_DEPENDENCY' }],
  });
});

it('keeps failing bundle diagnostics private and reports incomplete coverage', async () => {
  await file('index.html', 'Hello');
  await symlink(join(dir, 'index.html'), join(dir, 'private.html'));
  const report = await checkSiteFiles(dir);
  expect(report).toMatchObject({
    ok: false,
    fileCount: null,
    coverage: { bundle: false, html: false, css: false },
    issues: [{ code: 'BUNDLE_INVALID', reason: 'SYMLINK' }],
  });
  expect(JSON.stringify(report)).not.toContain('private');
});

it('distinguishes bundle problems from incomplete reference scans', async () => {
  const checkFailure = async (reason: string) => {
    const result = await checkSiteFiles(dir);
    expect(result).toMatchObject({
      ok: false,
      fileCount: null,
      coverage: { bundle: false },
      issues: [{ code: 'BUNDLE_INVALID', reason }],
    });
    expect(JSON.stringify(result)).not.toContain(dir);
  };
  await checkFailure('MISSING_ENTRY');
  const unknown = await file('other.txt', '');
  await checkFailure('UNSUPPORTED_FILE');
  await rm(unknown);
  const page = await file(
    'index.html',
    Array.from({ length: 201 }, (_, i) => '<img src="' + i + '.png">').join(''),
  );
  const report = await checkSiteFiles(dir);
  expect(report).toMatchObject({ ok: false, coverage: { bundle: true, html: false, css: false } });
  expect(report.issues.at(-1)).toEqual({ code: 'CHECK_LIMIT', severity: 'error' });
  await truncate(page, MAX_SITE_FILE_BYTES + 1);
  await checkFailure('SIZE_LIMIT');
});

it('classifies explicit bases separately from the virtual host and flags malformed CSS', async () => {
  await file(
    'index.html',
    '<img src="img.jpg"><base href="//site.invalid/"><style>p{background:url(var(--image))}</style>',
  );
  const report = await checkSiteFiles(dir);
  expect(report).toMatchObject({ ok: true, externalResources: 1 });
  expect(report.issues.map((i) => i.code)).toEqual([
    'EXTERNAL_BASE',
    'EXTERNAL_RESOURCE',
    'UNRESOLVED_REFERENCE',
  ]);
});

it('reports unsupported operation IDs as JSON argument errors before checking files', async () => {
  const id = 'e22a7830-463b-4907-84a3-688966042044';
  const fetchImpl = vi.fn();
  for (const args of [
    ['site', 'check', dir, '--json', '--operation-id', 'private-invalid-value'],
    ['site', 'check', dir, '--operation-id', '--json'],
    ['--json', 'site', 'check', dir, '--operation-id'],
    ['--operation-id=' + id, 'site', 'check', dir, '--operation-id', id, '--json'],
    ['site', 'check', dir, '--json', '--operation-id', id],
  ]) {
    const stdout = vi.fn();
    const stderr = vi.fn();
    expect(await run(args, { stdout, stderr }, { fetchImpl }), args.join(' ')).toBe(2);
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).toHaveBeenCalledTimes(1);
    const json = stdout.mock.calls[0]![0];
    expect(JSON.parse(json)).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(json).not.toContain(id);
    expect(json).not.toContain('private-invalid-value');
  }
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('keeps JSON checks independent from authentication and distinguishes bad input and bad commands', async () => {
  const configPath = await file('.config', 'bad json');
  const stdout = vi.fn(),
    stderr = vi.fn(),
    fetchImpl = vi.fn();
  const check = (args: string[]) =>
    run(['site', 'check', ...args, '--json'], { stdout, stderr }, { configPath, fetchImpl });
  expect(await check([dir])).toBe(1);
  expect(JSON.parse(stdout.mock.calls[0]![0])).toMatchObject({ ok: false });
  await file('index.html', '<a href="#x">X</a>');
  expect(await check([dir])).toBe(0);
  expect(stdout).toHaveBeenCalledTimes(2);
  expect(stderr).not.toHaveBeenCalled();
  expect(await check([])).toBe(2);
  expect(await check([dir, '--site', 'a'.repeat(20)])).toBe(2);
  expect(await check([dir, '--unknown'])).toBe(2);
  expect(await run(['--json', 'site', 'check', dir, '--unknown'], { stdout, stderr })).toBe(2);
  expect(JSON.parse(stdout.mock.calls.at(-1)![0])).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGUMENT' },
  });
  expect(stderr).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
});
