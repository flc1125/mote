import { resumeSiteCleanup, changeAccess, resumeCleanup, type Target } from '@mote/storage';
import type { AdminBindings } from './auth.js';
import { InvalidRequest, type Input } from './catalog.js';

export async function manageAccess(env: AdminBindings, target: Target, input: Input) {
  const { action, jobId } = input;
  const resume = (id: number, revision: number) =>
    target.kind === 'site'
      ? resumeSiteCleanup(env.CATALOG, env.DOCUMENTS, id, {
          ...target,
          siteId: target.id,
          revision,
        })
      : resumeCleanup(env.CATALOG, env.DOCUMENTS, id, { ...target, revision });
  if (action === 'retry') {
    if (typeof jobId !== 'number' || !Number.isSafeInteger(jobId) || jobId < 1)
      throw new InvalidRequest();
    return resume(jobId, target.revision);
  }
  if (action !== 'disable' && action !== 'restore' && action !== 'delete')
    throw new InvalidRequest();
  if (
    action === 'delete' &&
    (input.confirmId !== target.id || (target.kind === 'site' && input.scope !== 'site'))
  )
    throw new InvalidRequest();
  const result = await changeAccess(env.CATALOG, target, action);
  if (!result?.jobId) return result;
  return resume(result.jobId, result.revision);
}
