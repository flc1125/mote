import { expect, it } from 'vitest';
import { managementRequest, managementCall, managementTools } from './management.js';
const target = { kind: 'site', id: 'a'.repeat(20), revision: 2 };
it('strictly separates operations, targets, and revisions', () => {
  for (const input of [
    { action: 'lock', ...target, revision: 0 },
    { action: 'set-subdomain', ...target, kind: 'document' },
    { action: 'check-subdomain', kind: 'site', id: target.id, subdomain: 'admin' },
    { action: 'remove-password', ...target, expiresIn: '1m' },
    { action: 'settings', ...target },
    { action: 'settings', kind: 'document', id: target.id },
    { action: 'password', ...target, password: ' ' },
    { action: 'expiry', ...target },
    { action: 'expiry', ...target, expiresIn: '1h', expiresAt: '2035-01-01T00:00:00Z' },
    { action: 'expiry', ...target, expiresIn: '0h' },
  ])
    expect(managementRequest.safeParse(input).success).toBe(false);
});
it('maps the nine tools without accepting secrets or implicit consent', () => {
  expect(managementTools).toHaveLength(9);
  const password = managementTools.find((t) => t.name === 'set_publication_password')!;
  for (const extra of [
    { password: 'fake' },
    { passwordMode: 'generate' },
    { passwordMode: 'provided' },
    { passwordMode: 'pending', allowPasswordInChat: true },
  ])
    expect(managementCall(password, { ...target, ...extra })).toBeNull();
  expect(
    managementCall(password, { ...target, passwordMode: 'generate', allowPasswordInChat: true }),
  ).toEqual({ ...target, action: 'generate' });
  expect(managementCall(password, { ...target, passwordMode: 'pending' })).toEqual({
    ...target,
    action: 'lock',
  });
});
