import { expect, it } from 'vitest';
import {
  generateSiteId,
  isSiteId,
  isSitePath,
  siteRequestPath,
  validateSiteSize,
  validSiteContent,
} from './site.js';

it('limits each site file, total bytes and path count independently', () => {
  const max = 10 * 1024 * 1024;
  for (const sizes of [[max], [max, max], Array(200).fill(1)])
    expect(validateSiteSize(sizes).ok).toBe(true);
  for (const sizes of [[max + 1], [max, max, 1], Array(201).fill(0), [-1], [NaN], [1.1]])
    expect(validateSiteSize(sizes).ok).toBe(false);
});
it('uses independent lowercase DNS labels', () => {
  const ids = new Set(Array.from({ length: 20 }, () => generateSiteId()));
  expect(ids.size).toBe(20);
  for (const id of ids) {
    expect(id).toMatch(/^[a-z2-7]{20}$/);
    expect(isSiteId(id)).toBe(true);
  }
  expect(isSiteId('A'.repeat(20))).toBe(false);
});
it('uses the same safe paths for incoming files and requests', () => {
  for (const path of ['index.html', 'nested/中文 1.js', 'assets/a.v2.webp']) {
    expect(isSitePath(path)).toBe(true);
    expect(siteRequestPath('/' + encodeURI(path))).toBe(path);
  }
  expect(siteRequestPath('/')).toBe('index.html');
  expect(siteRequestPath('/docs/')).toBe('docs/index.html');
  for (const p of [
    '../a.js',
    '/root.js',
    'C:/src.js',
    'a\\b.css',
    './x.js',
    'a//b.js',
    'x#z.js',
    'a?.js',
    'a\n.js',
    'x%2Fy.js',
    'bad/.env',
    'assets/credentials.json',
    'node_modules/lib.js',
    'a.js.map',
    'e\u0301.js',
    'a'.repeat(1024),
  ]) {
    expect(isSitePath(p), p).toBe(false);
  }
  for (const path of [
    '//index.html',
    '/a%2fb.js',
    '/a%5Cb.js',
    '/a/%2e%2e/x.js',
    '/bad%',
    '/%252e/x.js',
    '/x%00.js',
    '/a//',
  ])
    expect(siteRequestPath(path), path).toBeNull();
});
it('checks actual bytes by supported type', () => {
  const text = (s: string) => new TextEncoder().encode(s);
  for (const path of ['index.html', 'file.css', 'app.js', 'app.mjs'])
    expect(validSiteContent(path, text('中文'))).toBe(true);
  expect(validSiteContent('x.json', text('{"a":true}'))).toBe(true);
  for (const path of ['file.svg', 'a.txt', 'x.json', 'x.png', 'x.woff', 'x.woff2'])
    expect(validSiteContent(path, text('<html>'))).toBe(false);
  expect(validSiteContent('index.html', new Uint8Array([255]))).toBe(false);
  expect(validSiteContent('index.html', new Uint8Array())).toBe(false);
  expect(validSiteContent('x.png', new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);
});

it('keeps public design tokens and skips credential files', () => {
  expect(isSitePath('theme/tokens.css')).toBe(true);
  for (const path of [
    'private/auth.json',
    'app/client_secret.json',
    'config/.env.production',
    'keys/my.key',
    'secrets.json',
  ])
    expect(isSitePath(path)).toBe(false);
});
