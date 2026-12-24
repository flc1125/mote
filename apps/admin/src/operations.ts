import {
  draftRequest,
  ManagementError,
  operationIdSchema,
  operationRequestSchema,
  operationStatusSchema,
} from '@mote/protocol';
import {
  failOperation,
  manageDraft,
  OperationLimited,
  OperationReused,
  operationStatus,
  reserveOperation,
  type DraftScope,
  type RecoveryScope,
} from '@mote/storage';
import type { Owner } from './auth.js';
import { InvalidRequest, type Input } from './catalog.js';
import { json } from './headers.js';

// The authenticated Admin session uses its own subject namespace. A shared
// catalog or matching actor label never grants access to API operations.
export async function adminOperation(
  owner: Owner,
  drafts: DraftScope,
  mode: 'off' | 'read' | 'write',
  path: string,
  input: Input,
) {
  const scope: RecoveryScope = {
    db: drafts.db,
    domain: owner.siteDomain,
    spaceId: owner.spaceId,
    subject: owner.recoverySubject,
    canManageDrafts: true,
    aliases: owner.aliases,
  };
  try {
    if (path === '/api/operations') {
      const parsed = operationRequestSchema.safeParse(input);
      if (!parsed.success || parsed.data.action !== 'status') throw new InvalidRequest();
      return json(
        200,
        operationStatusSchema.parse(await operationStatus(scope, parsed.data.operationId)),
      );
    }
    if (mode !== 'write' || !drafts.writable) return json(403);
    const { operationId, ...fields } = input;
    const id = operationIdSchema.safeParse(operationId);
    const parsed = draftRequest.safeParse(fields);
    if (!id.success || !parsed.success || parsed.data.action !== 'promote-draft')
      throw new InvalidRequest();
    const operation = await reserveOperation(scope, id.data, parsed.data.action);
    try {
      const result = await manageDraft({ ...drafts, operation }, parsed.data);
      return json(200, { ...result, operationId: id.data });
    } catch (error) {
      if (error instanceof ManagementError && error.code !== 'RESULT_UNKNOWN') {
        const rejected = await failOperation(scope, operation, error.code);
        if (!rejected) throw new ManagementError('RESULT_UNKNOWN');
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof OperationReused) return json(409, { error: 'OPERATION_ID_REUSED' });
    if (error instanceof OperationLimited) return json(429, { error: 'OPERATION_LIMITED' });
    throw error;
  }
}
