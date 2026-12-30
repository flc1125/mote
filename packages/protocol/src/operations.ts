import { isDocumentId, isSiteId, SITE_ID_PATTERN } from '@mote/core';
import { z } from 'zod';

export const OPERATIONS_PATH = '/api/v1/operations';
export const OPERATION_HEADER = 'Mote-Operation-Id';
export const operationIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  .describe(
    'Private UUID v4 saved before this write. Query it after an interruption. Never reuse it.',
  );
export const DOCUMENT_VERSIONS_PATH = '/api/v1/document-versions';
export const DOCUMENT_HEADER = 'Mote-Document-Id';
export const REVISION_HEADER = 'Mote-If-Revision';
const legacyActions = z.enum([
  'create-document',
  'create-site',
  'deploy-site',
  'save-draft',
  'promote-draft',
]);
export const documentActionSchema = z.enum(['update-document', 'rollback-document']);
export const operationActionSchema = z.enum([
  ...legacyActions.options,
  ...documentActionSchema.options,
]);
export type OperationAction = z.infer<typeof operationActionSchema>;

export function operationPath(action: OperationAction, siteId?: string) {
  switch (action) {
    case 'update-document':
      return DOCUMENT_VERSIONS_PATH + '/update';
    case 'rollback-document':
      return DOCUMENT_VERSIONS_PATH + '/rollback';
    case 'create-document':
      return OPERATIONS_PATH + '/publish';
    case 'create-site':
      return OPERATIONS_PATH + '/sites';
    case 'promote-draft':
      return OPERATIONS_PATH + '/promote';
    case 'save-draft':
    case 'deploy-site':
      if (!isSiteId(siteId)) throw new Error('Invalid site ID');
      return (
        OPERATIONS_PATH +
        '/sites/' +
        siteId +
        (action === 'save-draft' ? '/drafts' : '/deployments')
      );
  }
}

export function operationMode(value: unknown) {
  return value === 'write' || value === 'read' ? value : ('off' as const);
}
export const operationCapabilitiesSchema = z
  .strictObject({
    mode: z.enum(['off', 'read', 'write']),
    actions: z.array(legacyActions).max(5),
    retentionDays: z.literal(30),
  })
  .refine(
    ({ mode, actions }) =>
      (mode === 'write' || actions.length === 0) && new Set(actions).size === actions.length,
  );
export type OperationCapabilities = z.infer<typeof operationCapabilitiesSchema>;
const identity = { operationId: operationIdSchema };
export const operationRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('capabilities') }),
  z.strictObject({ action: z.literal('status'), ...identity }),
]);

const site = z.string().regex(SITE_ID_PATTERN);
const positive = z.number().int().positive();
const access = z.strictObject({
  mode: z.enum(['link', 'password', 'pending']),
  expiresAt: z.iso.datetime().nullable(),
});
const address = z.url({ protocol: /^https$/ });
const receiptSchema = z.strictObject({
  id: z.string().refine(isDocumentId).optional(),
  siteId: site.optional(),
  deploymentId: site.optional(),
  version: positive.optional(),
  previousVersion: positive.optional(),
  url: address.optional(),
  access: access.optional(),
  revision: positive.optional(),
  baseVersion: positive.optional(),
  liveVersion: positive.optional(),
  generatedPasswordLost: z.literal(true).optional(),
});
export type OperationReceipt = z.infer<typeof receiptSchema>;
const currentSchema = z.strictObject({
  state: z.enum(['active', 'disabled']).optional(),
  expired: z.boolean().optional(),
  access: access.optional(),
  liveVersion: positive.optional(),
  isCurrent: z.boolean().optional(),
  customUrl: address.optional(),
  previewUrl: address.optional(),
  draft: z.enum(['saved', 'promoted']).optional(),
});
export type OperationCurrent = z.infer<typeof currentSchema>;
const known = { ...identity, action: operationActionSchema };
const pending = { retryAfterSeconds: positive.optional() };
const failure = { error: z.strictObject({ code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/) }) };
const confirmation = {
  receipt: receiptSchema.optional(),
  receiptAvailable: z.literal(false).optional(),
  current: currentSchema.optional(),
};

export const operationStatusSchema = z
  .discriminatedUnion('status', [
    z.strictObject({ ...identity, status: z.literal('unknown') }),
    z.strictObject({ ...known, status: z.literal('pending'), ...pending }),
    z.strictObject({ ...known, status: z.literal('failed'), ...failure }),
    z.strictObject({ ...known, status: z.literal('committed'), ...confirmation }),
  ])
  .refine((result) => {
    if (result.status !== 'committed') return true;
    const { action, receipt: r, current: c } = result;
    if (!r) return result.receiptAvailable === false && !c;
    if (result.receiptAvailable === false) return false;
    if (action === 'update-document' || action === 'rollback-document')
      return Boolean(
        r.id &&
        r.url &&
        r.version &&
        r.previousVersion &&
        r.version !== r.previousVersion &&
        (action !== 'update-document' || r.version > r.previousVersion) &&
        r.revision &&
        r.access &&
        !r.siteId &&
        !r.deploymentId &&
        !r.baseVersion &&
        !r.liveVersion &&
        !r.generatedPasswordLost &&
        c?.liveVersion &&
        c.isCurrent === (r.version === c.liveVersion) &&
        !c.draft &&
        !c.previewUrl &&
        !c.customUrl,
      );
    if (r.previousVersion !== undefined) return false;
    if (
      r.generatedPasswordLost &&
      (r.access?.mode !== 'password' || (action !== 'create-document' && action !== 'create-site'))
    )
      return false;
    if (c?.customUrl && (c.expired || c.state === 'disabled')) return false;
    if (action !== 'save-draft' && (c?.previewUrl || c?.draft || r.baseVersion || r.liveVersion))
      return false;
    if (action !== 'save-draft' && action !== 'promote-draft' && r.revision) return false;
    if ((action === 'deploy-site' || action === 'save-draft') && r.access) return false;
    if (action === 'create-document')
      return Boolean(
        r.id &&
        r.url &&
        !r.siteId &&
        !r.deploymentId &&
        !r.version &&
        !c?.customUrl &&
        !c?.liveVersion &&
        c?.isCurrent === undefined,
      );
    if (r.id || !r.siteId || !r.deploymentId || !r.version) return false;
    if (
      c?.liveVersion &&
      c.isCurrent !== undefined &&
      c.isCurrent !== (c.liveVersion === r.version)
    )
      return false;
    switch (action) {
      case 'create-site':
        return r.version === 1;
      case 'deploy-site':
        return r.version > 1;
      case 'promote-draft':
        return r.version > 1 && !!r.revision;
      case 'save-draft':
        return Boolean(
          r.revision &&
          r.baseVersion &&
          r.baseVersion < r.version &&
          r.liveVersion === r.baseVersion &&
          !r.url &&
          !c?.customUrl &&
          !(c?.draft === 'saved' && (c.isCurrent || c.liveVersion === r.version)) &&
          (!c?.previewUrl || (c.draft === 'saved' && c.state !== 'disabled')),
        );
    }
  });
export type OperationStatus = z.infer<typeof operationStatusSchema>;

// MCP requires an object at the schema root. Keep discriminated, exact status validation
// at the transport boundary even for SDKs that flatten the output schema.
const statusOutput = z
  .strictObject({
    ...identity,
    action: operationActionSchema.optional(),
    status: z.enum(['unknown', 'pending', 'failed', 'committed']),
    ...pending,
    error: failure.error.optional(),
    ...confirmation,
  })
  .refine((result) => operationStatusSchema.safeParse(result).success);
const annotations = { readOnlyHint: true, destructiveHint: false };
export const newPublicationOperationIdTool = {
  name: 'new_publication_operation_id',
  description:
    'Generate a private ID before an approved publication. Save it before submitting. This does not reserve or publish anything.',
  annotations,
  inputSchema: z.strictObject({}),
  outputSchema: z.strictObject(identity),
};
export const getPublicationOperationTool = {
  name: 'get_publication_operation',
  description:
    'Check a publication by its private operation ID with the original account. Never resubmit pending or unknown operations. The original receipt may differ from the live state.',
  annotations,
  inputSchema: z.strictObject(identity),
  outputSchema: statusOutput,
};
function descriptor(
  tool: typeof getPublicationOperationTool | typeof newPublicationOperationIdTool,
) {
  return {
    ...tool,
    inputSchema: z.toJSONSchema(tool.inputSchema),
    outputSchema: z.toJSONSchema(tool.outputSchema),
  };
}
export const getPublicationOperationDescriptor = descriptor(getPublicationOperationTool);
export const newPublicationOperationIdDescriptor = descriptor(newPublicationOperationIdTool);

export const optionalOperation = { operationId: operationIdSchema.optional() };
export function trackedTool<T extends { inputSchema: z.ZodObject; outputSchema: z.ZodObject }>(
  tool: T,
) {
  const { inputSchema, outputSchema, ...rest } = tool;
  return {
    ...rest,
    inputSchema: inputSchema.extend(optionalOperation),
    outputSchema: outputSchema.extend(optionalOperation),
  };
}
function allowOperation(schema: Record<string, unknown>) {
  const properties = schema.properties as Record<string, unknown>;
  return {
    ...schema,
    properties: { ...properties, operationId: z.toJSONSchema(operationIdSchema) },
  };
}
export function trackedDescriptor<
  T extends { inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown> },
>(tool: T) {
  const { inputSchema, outputSchema, ...rest } = tool;
  return {
    ...rest,
    inputSchema: allowOperation(inputSchema),
    outputSchema: allowOperation(outputSchema),
  };
}

export function operationSummary(value: OperationStatus) {
  switch (value.status) {
    case 'unknown':
      return 'Outcome unknown. Keep the operation ID and verify with the owner. Do not resubmit.';
    case 'pending':
      return 'Still pending. Check this operation again without resubmitting.';
    case 'failed':
      return (
        'Not committed (' +
        value.error.code +
        '). Resolve the cause before considering a new operation.'
      );
    case 'committed': {
      const { receipt, current } = value;
      if (!receipt) return 'Committed. The receipt is no longer available.';
      const lines = [
        receipt.version
          ? 'Committed ' + value.action + ' v' + receipt.version + '.'
          : 'Document created.',
      ];
      if (current?.liveVersion) lines.push('Live version is v' + current.liveVersion + '.');
      if (current?.draft) lines.push('Draft ' + current.draft + '.');
      if (current?.state === 'disabled') lines.push('Currently disabled.');
      if (current?.expired) lines.push('Currently expired.');
      if (current?.access) lines.push('Current access: ' + current.access.mode + '.');
      else lines.push('Verify current access with the owner before sharing.');
      if (receipt.generatedPasswordLost)
        lines.push(
          'The original generated password cannot be retrieved. Ask the owner to reset it separately if lost.',
        );
      return lines.join(' ');
    }
  }
}
