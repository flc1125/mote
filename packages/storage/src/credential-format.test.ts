import { pbkdf2Sync, scryptSync } from 'node:crypto';
import { expect, it } from 'vitest';
import { prepareAccess, verifyPassword } from './access.js';

it('round-trips salted credentials with the fixed scrypt profile', async () => {
  const text = '示例 password only';
  const first = await prepareAccess({ passwordMode: 'provided' }, text);
  const second = await prepareAccess({ passwordMode: 'provided' }, text);
  expect(first.hash).not.toEqual(second.hash);
  const [method, parameters, salt, hash] = first.hash!.split(':');
  expect([method, parameters]).toEqual(['scrypt', '16384-8-5']);
  expect(salt).toMatch(/^[a-f0-9]{32}$/);
  expect(scryptSync(text, salt!, 32, { N: 16384, r: 8, p: 5 }).toString('base64')).toBe(hash);
  await expect(verifyPassword(text, first.hash!)).resolves.toBe(true);
  await expect(verifyPassword(text + '!', first.hash!)).resolves.toBe(false);
  await expect(verifyPassword(text, first.hash!.slice(0, -1))).rejects.toThrow(
    'Invalid credential',
  );
  await expect(verifyPassword(text, first.hash!.replace('16384-8-5', 'unknown'))).rejects.toThrow(
    'Invalid credential',
  );
});

it('continues to read existing PBKDF2 credentials without changing them', async () => {
  const text = 'test only';
  const salt = '00112233445566778899aabbccddeeff';
  const hash = pbkdf2Sync(text, salt, 220000, 32, 'sha512').toString('base64');
  const stored = ['pbkdf2-sha512', 220000, salt, hash].join(':');
  await expect(verifyPassword(text, stored)).resolves.toBe(true);
  await expect(verifyPassword(text + '!', stored)).resolves.toBe(false);
});
