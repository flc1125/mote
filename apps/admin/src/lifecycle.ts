import { changeAccess, resumeCleanup, type Target } from '@mote/storage';
import type { AdminBindings } from './auth.js';
import { InvalidRequest, type Input } from './catalog.js';

export async function manageAccess(env: AdminBindings, target: Target, input: Input) {
  const { action, jobId } = input;
  if (action === 'retry') {
    if (typeof jobId !== 'number' || !Number.isSafeInteger(jobId) || jobId < 1)
      throw new InvalidRequest();
    return resumeCleanup(env.CATALOG, env.DOCUMENTS, jobId, target);
  }
  if (action !== 'disable' && action !== 'restore' && action !== 'delete')
    throw new InvalidRequest();
  if (action === 'delete' && input.confirmId !== target.id) throw new InvalidRequest();
  const result = await changeAccess(env.CATALOG, target, action);
  if (!result?.jobId) return result;
  return resumeCleanup(env.CATALOG, env.DOCUMENTS, result.jobId, {
    ...target,
    revision: result.revision,
  });
}
