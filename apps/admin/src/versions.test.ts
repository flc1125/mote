import { expect, it, vi } from 'vitest';
import type { AdminBindings, Owner } from './auth.js';
import { InvalidRequest } from './catalog.js';
import { deleteVersion } from './versions.js';

it('requires the exact site and historical deployment confirmation before storage access', async () => {
  const prepare = vi.fn();
  const env = { CATALOG: { prepare } } as unknown as AdminBindings;
  const owner = {
    writable: true,
    siteDomain: 'mote.pub',
    actorId: 'owner',
    spaceId: 'personal',
  } as Owner;
  const input = { siteId: 'a'.repeat(20), deploymentId: 'b'.repeat(20), revision: 4 };
  for (const invalid of [
    {},
    { confirmId: input.siteId },
    { confirmId: input.deploymentId },
    { confirmId: input.deploymentId, confirmSiteId: 'c'.repeat(20) },
  ]) {
    await expect(deleteVersion(env, owner, { ...input, ...invalid })).rejects.toThrow(
      InvalidRequest,
    );
  }
  expect(prepare).not.toHaveBeenCalled();
});
