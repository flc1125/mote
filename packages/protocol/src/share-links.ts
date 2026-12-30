import { isDocumentId, isSiteId } from '@mote/core';
import { z } from 'zod';
import { deadline, validShareUrl } from './access.js';
import { MANAGEMENT_BYTES, ManagementError } from './management.js';
import { postManagement, type ManagementOptions } from './management-client.js';

const kind = z.enum(['document', 'site']);
const target = { kind, id: z.string().max(20) };
const revision = z.number().int().positive();
const change = { ...target, revision };
const timed = { ...change, expiresIn: z.string().optional(), expiresAt: z.string().optional() };
const issue = z.enum(['create-share-link', 'rotate-share-link']);
const mutation = z.enum([...issue.options, 'revoke-share-link']);
export const shareLinkCapabilityRequest = z.strictObject({
  action: z.literal('share-link-capabilities'),
});
export const shareLinkCapabilitiesSchema = z
  .strictObject({
    mode: z.enum(['off', 'read', 'write']),
    create: z.array(kind).max(2),
    actions: z.array(z.enum(['share-link-status', ...mutation.options])).max(4),
  })
  .refine(
    (v) =>
      ((v.mode === 'write' && v.actions.includes('create-share-link')) || !v.create.length) &&
      new Set(v.create).size === v.create.length &&
      new Set(v.actions).size === v.actions.length,
  );
export type ShareLinkCapabilities = z.infer<typeof shareLinkCapabilitiesSchema>;
export const shareLinkRequest = z
  .discriminatedUnion('action', [
    z.strictObject({ ...target, action: z.literal('share-link-status') }),
    z.strictObject({ ...change, action: z.literal('revoke-share-link') }),
    z.strictObject({ ...timed, action: issue }),
  ])
  .refine((v) => {
    if (!(v.kind === 'site' ? isSiteId(v.id) : isDocumentId(v.id))) return false;
    try {
      if ('expiresAt' in v || 'expiresIn' in v) deadline(v);
      return true;
    } catch {
      return false;
    }
  });
export type ShareLinkRequest = z.infer<typeof shareLinkRequest>;
export const shareLinkResultSchema = z.strictObject({
  ...change,
  status: z.enum(['none', 'active', 'expired', 'revoked']),
  followsPublication: z.boolean(),
  expiresAt: z.iso.datetime().nullable(),
  independentExpiresAt: z.iso.datetime().nullable().optional(),
  issuedAt: z.iso.datetime().nullable(),
  actions: z.array(mutation).max(3),
  changed: z.boolean().optional(),
  shareUrl: z.string().optional(),
});
export type ShareLinkResult = z.infer<typeof shareLinkResultSchema>;

export function verifyShareLinkResult(
  v: ShareLinkResult,
  input: ShareLinkRequest,
  apiOrigin: string,
  started = Date.now(),
) {
  if (v.kind !== input.kind || v.id !== input.id || new Set(v.actions).size !== v.actions.length)
    return false;
  if (v.status === 'none' ? v.issuedAt !== null || v.expiresAt !== null : v.issuedAt === null)
    return false;
  if (
    v.independentExpiresAt !== undefined &&
    v.followsPublication !== (v.independentExpiresAt === null)
  )
    return false;
  if (input.action === 'share-link-status')
    return v.shareUrl === undefined && v.changed === undefined;
  if (v.revision !== input.revision + 1 || v.changed !== true) return false;
  if (input.action === 'revoke-share-link')
    return v.status === 'revoked' && v.shareUrl === undefined;
  if (!validShareUrl(v.shareUrl, apiOrigin) || v.status !== 'active' || !v.issuedAt) return false;
  const at = Date.parse(v.issuedAt);
  if (
    at < started - 30000 ||
    at > Date.now() + 30000 ||
    (v.expiresAt && Date.parse(v.expiresAt) <= at)
  )
    return false;
  if (input.expiresIn !== undefined || input.expiresAt !== undefined) {
    return (
      !v.followsPublication &&
      v.expiresAt !== null &&
      v.independentExpiresAt === v.expiresAt &&
      Date.parse(v.expiresAt) === deadline(input, at)
    );
  }
  return input.action === 'rotate-share-link' || v.followsPublication;
}

export function requestShareLinkCapabilities(
  options: ManagementOptions,
): Promise<ShareLinkCapabilities> {
  return postManagement(options, { action: 'share-link-capabilities' }, (raw) =>
    shareLinkCapabilitiesSchema.parse(raw),
  );
}
export async function requestShareLink(
  options: ManagementOptions,
  input: ShareLinkRequest,
): Promise<ShareLinkResult> {
  const parsed = shareLinkRequest.safeParse(input);
  if (!parsed.success) throw new ManagementError('INVALID_ARGUMENT');
  return postManagement(options, parsed.data, (raw, url, started) => {
    const result = shareLinkResultSchema.parse(raw);
    if (!verifyShareLinkResult(result, parsed.data, url.origin, started))
      throw new ManagementError('RESULT_UNKNOWN');
    return result;
  });
}

const generate = z.strictObject({ ...timed, allowShareLinkInChat: z.literal(true) });
export interface ShareLinkTool {
  name: string;
  action: ShareLinkRequest['action'];
  description: string;
  inputSchema: z.ZodObject;
}
export const shareLinkTools: ShareLinkTool[] = [
  {
    name: 'get_share_link_status',
    action: 'share-link-status',
    description:
      'Read the one-click link status and revision. The secret URL is never recoverable.',
    inputSchema: z.strictObject(target),
  },
  {
    name: 'create_share_link',
    action: 'create-share-link',
    description:
      'Issue a bearer link to a password-protected publication. Only with explicit permission to disclose it in chat and tool history. Optionally set expiresIn or expiresAt.',
    inputSchema: generate,
  },
  {
    name: 'rotate_share_link',
    action: 'rotate-share-link',
    description:
      'Invalidate the previous bearer link and its sessions. Only with explicit permission to return a new link in chat. Omit expiry to preserve the previous deadline.',
    inputSchema: generate,
  },
  {
    name: 'revoke_share_link',
    action: 'revoke-share-link',
    description:
      'Invalidate the one-click link and its reader sessions without changing the password.',
    inputSchema: z.strictObject(change),
  },
];
export function shareLinkToolConfig(tool: ShareLinkTool) {
  const readOnlyHint = tool.action === 'share-link-status';
  return {
    description: tool.description,
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint },
    inputSchema: tool.inputSchema,
    outputSchema: shareLinkResultSchema,
  };
}
export function shareLinkDescriptor(tool: ShareLinkTool) {
  const { inputSchema, outputSchema, ...rest } = shareLinkToolConfig(tool);
  return {
    name: tool.name,
    ...rest,
    inputSchema: z.toJSONSchema(inputSchema),
    outputSchema: z.toJSONSchema(outputSchema),
  };
}
export function parseShareLinkTool(name: string, args: unknown): ShareLinkRequest | null {
  const tool = shareLinkTools.find((t) => t.name === name);
  const data = tool?.inputSchema.safeParse(args);
  if (
    !tool ||
    !data?.success ||
    new TextEncoder().encode(JSON.stringify(data.data)).length > MANAGEMENT_BYTES
  )
    return null;
  const fields = { ...data.data };
  delete fields.allowShareLinkInChat;
  const parsed = shareLinkRequest.safeParse({ ...fields, action: tool.action });
  return parsed.success ? parsed.data : null;
}
export function shareLinkToolResult(result: ShareLinkResult) {
  return {
    structuredContent: result,
    content: [
      {
        type: 'text' as const,
        text: 'One-click link: ' + result.status + ' (revision ' + result.revision + ')',
      },
    ],
  };
}
