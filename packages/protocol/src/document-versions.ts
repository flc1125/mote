import { isDocumentId } from '@mote/core';
import { z } from 'zod';
import { documentActionSchema, operationIdSchema } from './operations.js';

export const documentIdSchema = z.string().refine(isDocumentId);
const positive = z.number().int().positive();
const access = z.strictObject({
  mode: z.enum(['link', 'password', 'pending']),
  expiresAt: z.iso.datetime().nullable(),
});
export const documentCapabilitiesSchema = z
  .strictObject({
    mode: z.enum(['read', 'write']),
    actions: z.array(documentActionSchema).max(2),
    retentionDays: z.literal(30),
  })
  .refine(
    (v) =>
      (v.mode === 'write' || !v.actions.length) && new Set(v.actions).size === v.actions.length,
  );
export const documentListInput = z.strictObject({
  documentId: documentIdSchema,
  before: positive.optional(),
});
export const documentWriteInput = z.strictObject({
  documentId: documentIdSchema,
  revision: positive,
  operationId: operationIdSchema,
});
export const documentRollbackInput = documentWriteInput.extend({ version: positive });
export const documentQuerySchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('capabilities') }),
  z.strictObject({ action: z.literal('status'), operationId: operationIdSchema }),
  documentListInput.extend({ action: z.literal('list') }),
]);
export const documentHistorySchema = z.strictObject({
  id: documentIdSchema,
  revision: positive,
  currentVersion: positive,
  currentTitle: z.string().nullable(),
  access,
  expired: z.boolean(),
  state: z.enum(['active', 'disabled']),
  actions: z.array(documentActionSchema),
  items: z.array(
    z.strictObject({
      version: positive,
      title: z.string().nullable(),
      filename: z.string().nullable(),
      source: z.string(),
      bytes: z.number().int().nonnegative(),
      assetCount: z.number().int().nonnegative().nullable(),
      committedAt: z.string(),
      state: z.enum(['committed', 'deleting']),
    }),
  ),
  nextBefore: positive.nullable(),
});
export const documentReceiptSchema = z.strictObject({
  id: documentIdSchema,
  url: z.url({ protocol: /^https$/ }),
  operationId: operationIdSchema,
  previousVersion: positive,
  version: positive,
  revision: positive,
  access,
});
export type DocumentAction = z.infer<typeof documentActionSchema>;
export type DocumentHistory = z.infer<typeof documentHistorySchema>;
export type DocumentReceipt = z.infer<typeof documentReceiptSchema>;

export const documentTargetFields = {
  documentId: documentIdSchema
    .optional()
    .describe(
      'Only to replace a known document in full. Also supply its reviewed revision and a fresh operationId.',
    ),
  revision: positive
    .optional()
    .describe('Revision from list_document_versions. Required with documentId.'),
};
export const documentResultFields = {
  version: positive.optional(),
  previousVersion: positive.optional(),
  revision: positive.optional(),
  access: access.optional(),
};
export const listDocumentTool = {
  name: 'list_document_versions',
  description:
    'Read the owner-only revision, current access and paginated versions of one known Markdown document. No upload.',
  annotations: { readOnlyHint: true, destructiveHint: false },
  inputSchema: documentListInput,
  outputSchema: documentHistorySchema,
};
export const rollbackDocumentTool = {
  name: 'rollback_document',
  description:
    'After explicit confirmation restore a reviewed version and its images at the same URL with current access settings. Save a fresh operationId before submitting.',
  annotations: { readOnlyHint: false, destructiveHint: true },
  inputSchema: documentRollbackInput,
  outputSchema: documentReceiptSchema,
};
export function documentDescriptor(tool: typeof listDocumentTool | typeof rollbackDocumentTool) {
  return {
    ...tool,
    inputSchema: z.toJSONSchema(tool.inputSchema),
    outputSchema: z.toJSONSchema(tool.outputSchema),
  };
}
export const updateFieldsJson = z.toJSONSchema(z.strictObject(documentTargetFields)).properties;
export const updateResultJson = z.toJSONSchema(z.strictObject(documentResultFields)).properties;
export function describeDocumentReceipt(r: DocumentReceipt) {
  return (
    r.url +
    ' · v' +
    r.previousVersion +
    ' → v' +
    r.version +
    ' · revision ' +
    r.revision +
    '\nAccess ' +
    r.access.mode +
    ' · ' +
    (r.access.expiresAt ?? 'no expiry')
  );
}
