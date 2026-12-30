import { it, expect } from 'vitest';
import {
  validateAccess,
  verifyReceipt,
  parseShareLinkTool,
  protectedDescriptors,
  shareLinkRequest,
  shareLinkToolResult,
  requestShareLink,
} from './index.js';
const base = 'https://mote.pub';
const shareUrl = base + '/s#' + 'a'.repeat(64);
const opts = {
  passwordMode: 'generate',
  expiresIn: '7d',
  shareLink: true,
  shareLinkExpiresIn: '1d',
} as const;
const end = (days: number) => new Date(Date.now() + days * 86400000).toISOString();
const target = { kind: 'site', id: 'a'.repeat(20) } as const;
it('requires distinct permission, target and a bounded share deadline', () => {
  expect(() => validateAccess(opts)).not.toThrow();
  for (const o of [
    { ...opts, shareLink: false },
    { ...opts, passwordMode: 'pending' },
    { ...opts, shareLinkExpiresIn: '8d' },
    { ...opts, shareLinkExpiresAt: end(2) },
    { passwordMode: 'generate', shareLinkExpiresAt: end(1) },
  ])
    expect(() => validateAccess(o)).toThrow();
  expect(JSON.stringify(protectedDescriptors(true, true))).not.toContain('shareLink');
  expect(JSON.stringify(protectedDescriptors(true, true, true))).toContain('shareLink');
  const good = {
    access: { mode: 'password', expiresAt: end(7) },
    generatedPassword: 'a'.repeat(32),
    shareUrl,
    shareLinkExpiresAt: end(1),
  } as const;
  expect(verifyReceipt(good, opts, Date.now(), base)).toBe(true);
  for (const bad of [
    shareUrl + '?',
    shareUrl.replace('mote.pub', 'bad.mote.pub'),
    shareUrl.replace('/s', '/s/'),
    undefined,
  ])
    expect(verifyReceipt({ ...good, shareUrl: bad }, opts, Date.now(), base)).toBe(false);
  expect(verifyReceipt(good, { passwordMode: 'generate', expiresIn: '7d' })).toBe(false);
});
it('requires consent to display a generated secret and keeps it out of text', async () => {
  const input = { ...target, revision: 3 };
  expect(parseShareLinkTool('create_share_link', input)).toBeNull();
  const action = 'create-share-link';
  expect(parseShareLinkTool('create_share_link', { ...input, allowShareLinkInChat: true })).toEqual(
    { ...input, action },
  );
  expect(
    shareLinkRequest.safeParse({ ...target, action: 'share-link-status', revision: 3 }).success,
  ).toBe(false);
  const data = {
    ...target,
    revision: 4,
    status: 'active' as const,
    changed: true,
    expiresAt: null,
    followsPublication: true,
    issuedAt: new Date().toISOString(),
    actions: [],
    shareUrl,
  };
  expect(JSON.stringify(shareLinkToolResult(data).content)).not.toContain(shareUrl);
  const client = {
    apiUrl: base,
    authMode: 'oauth',
    headers: {},
    fetchImpl: async () => Response.json(data),
  };
  await expect(requestShareLink(client, { ...input, action })).resolves.toEqual(data);
  await expect(
    requestShareLink(client, { ...target, action: 'share-link-status' }),
  ).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
  await expect(
    requestShareLink({ ...client, apiUrl: 'https://other.example' }, { ...input, action }),
  ).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
});

it('checks the issued deadline even if a valid fixed publication deadline is close on receipt', () => {
  const started = Date.now() - 20000;
  const expiresAt = new Date(started + 65000).toISOString();
  const shareLinkExpiresAt = new Date(started + 60000).toISOString();
  expect(
    verifyReceipt(
      {
        access: { mode: 'password', expiresAt },
        generatedPassword: 'b'.repeat(32),
        shareUrl,
        shareLinkExpiresAt,
      },
      { passwordMode: 'generate', shareLink: true, shareLinkExpiresIn: '1m', expiresAt },
      started,
      base,
    ),
  ).toBe(true);
});
it('rejects a management receipt with a hidden longer independent deadline', async () => {
  const expiresAt = end(1);
  const data = {
    ...target,
    revision: 4,
    status: 'active',
    changed: true,
    expiresAt,
    independentExpiresAt: end(2),
    followsPublication: false,
    issuedAt: new Date().toISOString(),
    actions: [],
    shareUrl,
  };
  const client = {
    apiUrl: base,
    authMode: 'oauth',
    headers: {},
    fetchImpl: async () => Response.json(data),
  };
  await expect(
    requestShareLink(client, { ...target, action: 'create-share-link', revision: 3, expiresAt }),
  ).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
});
