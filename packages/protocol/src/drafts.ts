import { isSiteId, MAX_SITE_FILE_BYTES, SITE_ID_PATTERN } from '@mote/core';
import { z } from 'zod';
import { SITE_PUBLISH_PATH } from './site.js';
import { MANAGEMENT_BYTES } from './management.js';

export const DRAFT_EXCHANGE = '/_mote/draft';
export function siteDraftPath(id: string) {
  if (!isSiteId(id)) throw new Error('Invalid site ID');
  return SITE_PUBLISH_PATH + '/' + id + '/drafts';
}
export function draftSiteId(path: string) {
  const id = path.split('/')[4];
  return isSiteId(id) && path === siteDraftPath(id) ? id : undefined;
}

const id = z.string().regex(SITE_ID_PATTERN);
const positive = z.number().int().positive();
const site = { kind: z.literal('site'), id };
const version = { deploymentId: id, version: positive, revision: positive };
const page = { before: positive.optional() };
const discard = { ...version, confirmDeploymentId: id };
export const draftRequest = z
  .discriminatedUnion('action', [
    z.strictObject({ ...site, action: z.literal('list-drafts'), ...page }),
    z.strictObject({ ...site, action: z.literal('promote-draft'), ...version }),
    z.strictObject({ ...site, action: z.literal('discard-draft'), ...discard }),
  ])
  .refine(
    (input) => input.action !== 'discard-draft' || input.deploymentId === input.confirmDeploymentId,
  );
export type DraftRequest = z.infer<typeof draftRequest>;

const current = {
  siteId: id,
  url: z.string(),
  customUrl: z.string().optional(),
  access: z.strictObject({
    mode: z.enum(['link', 'password', 'pending']),
    expiresAt: z.iso.datetime().nullable(),
  }),
  expired: z.boolean(),
};
export const draftSavedSchema = z.strictObject({
  status: z.literal('draft'),
  siteId: id,
  ...version,
  baseVersion: positive,
  liveVersion: positive,
  previewUrl: z.string(),
});
export const draftListSchema = z.strictObject({
  status: z.literal('drafts'),
  ...current,
  state: z.enum(['active', 'disabled']),
  liveVersion: positive,
  revision: positive,
  items: z
    .array(
      z.strictObject({
        deploymentId: id,
        version: positive,
        baseVersion: positive,
        fileCount: positive,
        bytes: z.number().int().nonnegative(),
        savedAt: z.iso.datetime(),
        stale: z.boolean(),
        previewUrl: z.string().optional(),
        actions: z.array(z.enum(['promote', 'discard'])),
        cleanupPending: z.boolean(),
      }),
    )
    .max(20),
  nextBefore: positive.nullable(),
});
export const draftLiveSchema = z.strictObject({
  status: z.literal('live'),
  ...current,
  ...version,
});
export const draftDiscardedSchema = z.strictObject({
  status: z.literal('discarded'),
  siteId: id,
  ...version,
  cleanupPending: z.boolean(),
});
export type DraftSaved = z.infer<typeof draftSavedSchema>;
export type DraftList = z.infer<typeof draftListSchema>;
export type DraftLive = z.infer<typeof draftLiveSchema>;
export type DraftDiscarded = z.infer<typeof draftDiscardedSchema>;
export type DraftResult = DraftList | DraftLive | DraftDiscarded;

export interface DraftTool {
  name: string;
  action: DraftRequest['action'];
  description: string;
  inputSchema: z.ZodObject;
}
export const draftTools: DraftTool[] = [
  {
    name: 'list_site_drafts',
    action: 'list-drafts',
    description:
      'List private drafts for a known Site. Use the returned deployment ID, version and revision for an explicitly confirmed change.',
    inputSchema: z.strictObject({ siteId: id, ...page }),
  },
  {
    name: 'promote_site_draft',
    action: 'promote-draft',
    description:
      'Make an explicitly approved draft live at the existing Site URL, replacing all live files. Check the current revision and access settings first.',
    inputSchema: z.strictObject({ siteId: id, ...version }),
  },
  {
    name: 'discard_site_draft',
    action: 'discard-draft',
    description:
      'Permanently discard the specified unpublished draft after explicit approval. Confirm the same deployment ID twice.',
    inputSchema: z.strictObject({ siteId: id, ...discard }),
  },
];
export function draftCall(tool: DraftTool, input: unknown): DraftRequest | null {
  const args = tool.inputSchema.safeParse(input);
  if (
    !args.success ||
    new TextEncoder().encode(JSON.stringify(args.data)).length > MANAGEMENT_BYTES
  )
    return null;
  const { siteId, ...fields } = args.data;
  const request = draftRequest.safeParse({
    ...fields,
    kind: 'site',
    id: siteId,
    action: tool.action,
  });
  return request.success ? request.data : null;
}
export function draftToolConfig(tool: DraftTool) {
  const readOnlyHint = tool.action === 'list-drafts';
  return {
    description: tool.description,
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint },
    inputSchema: tool.inputSchema,
    outputSchema: readOnlyHint
      ? draftListSchema
      : tool.action === 'promote-draft'
        ? draftLiveSchema
        : draftDiscardedSchema,
  };
}
export function draftDescriptor(tool: DraftTool) {
  const { inputSchema, outputSchema, ...rest } = draftToolConfig(tool);
  return {
    name: tool.name,
    ...rest,
    inputSchema: z.toJSONSchema(inputSchema),
    outputSchema: z.toJSONSchema(outputSchema),
  };
}
export const saveHtmlDraftTool = {
  name: 'save_html_draft',
  description:
    'Save one standalone HTML page as a private draft for an existing Site. Requires explicit upload permission. The live Site stays unchanged. Promotion replaces the entire Site.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  inputSchema: z.strictObject({ siteId: id, html: z.string().min(1).max(MAX_SITE_FILE_BYTES) }),
  outputSchema: draftSavedSchema,
};
export const saveHtmlDraftDescriptor = {
  ...saveHtmlDraftTool,
  inputSchema: z.toJSONSchema(saveHtmlDraftTool.inputSchema),
  outputSchema: z.toJSONSchema(draftSavedSchema),
};
export function draftSummary(value: DraftSaved | DraftResult) {
  switch (value.status) {
    case 'draft':
      return `Saved private draft v${value.version}. Live version remains v${value.liveVersion}. Owner preview: ${value.previewUrl}`;
    case 'live':
      return `Published v${value.version} at ${value.customUrl ?? value.url}. Reader access: ${value.access.mode}.${value.expired ? ' Expired. Readers cannot open this Site.' : value.access.mode === 'pending' ? ' Locked until the owner sets a password.' : ''}`;
    case 'drafts':
      return `Live version v${value.liveVersion}. ${value.items.length} drafts on this page. Revision ${value.revision}.`;
    case 'discarded':
      return `Draft v${value.version} withdrawn. ${value.cleanupPending ? 'File cleanup pending.' : 'Files removed.'}`;
  }
}
