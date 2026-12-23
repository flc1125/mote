import { isSiteId } from '@mote/core';
import { rollbackSite } from '@mote/storage';
import type { AdminBindings, Owner } from './auth.js';
import { InvalidRequest, type Input } from './catalog.js';

export async function rollbackVersion(env: AdminBindings, owner: Owner, input: Input) {
  const { siteId, deploymentId, revision } = input;
  if (
    !isSiteId(siteId) ||
    !isSiteId(deploymentId) ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  )
    throw new InvalidRequest();
  return rollbackSite(env.CATALOG, env.DOCUMENTS, {
    siteId,
    deploymentId,
    revision,
    domain: 'mote.pub',
    spaceId: owner.spaceId,
    actorId: owner.actorId,
  });
}
