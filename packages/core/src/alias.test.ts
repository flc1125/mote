import { expect, it } from 'vitest';
import { siteAlias, aliasHostname } from './index.js';

it('validates the original ASCII spelling before folding case and excludes system hosts', () => {
  for (const label of ['a1b', 'A23', 'Weekly', 'tech-share', 'x'.repeat(63)])
    expect(siteAlias(label)).toBe(label.toLowerCase());
  for (const label of [
    undefined,
    null,
    0,
    '',
    'aa',
    'a'.repeat(64),
    ' x1',
    'a.a',
    '中文测试',
    'a/b',
    'name_',
    '-xx',
    'xx-',
    'weeKly',
    'test\n',
    'xn--test',
    'V-demo',
    'a'.repeat(20),
    'admin',
    'API',
    'www',
    'auth',
    'assets',
    'static',
    'test',
    'dev',
    'staging',
    'status',
    'docs',
  ])
    expect(siteAlias(label)).toBeNull();
  expect(aliasHostname('weekLY', 'mote.pub')).toBe('weekly.mote.pub');
  expect(aliasHostname('weekly', 'mote.pub', 'extra,weekly')).toBeNull();
  expect(
    aliasHostname('x'.repeat(63), ['a', 'b', 'c', 'd'].map((c) => c.repeat(49)).join('.')),
  ).toBeNull();
});
