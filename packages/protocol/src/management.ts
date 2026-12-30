import { isDocumentId, isSiteId, siteAlias } from '@mote/core';
import { z } from 'zod';
import { deadline, validPassword } from './access.js';

export const MANAGEMENT_PATH = '/api/v1/management';
export const MANAGEMENT_BYTES = 8192;
const revision = z.number().int().positive();
const kind = z.enum(['document', 'site']);
const target = { kind, id: z.string().max(20) };
const change = { ...target, revision };
const site = { kind: z.literal('site'), id: z.string().refine(isSiteId) };
const subdomain = z
  .string()
  .min(3)
  .max(63)
  .refine((v) => !!siteAlias(v));
const expiry = { expiresAt: z.string().optional(), expiresIn: z.string().optional() };
export const managementRequest = z
  .discriminatedUnion('action', [
    z.strictObject({ ...target, action: z.literal('settings') }),
    z.strictObject({ ...site, action: z.literal('check-subdomain'), subdomain }),
    z.strictObject({ ...site, action: z.literal('set-subdomain'), revision, subdomain }),
    z.strictObject({ ...site, action: z.literal('remove-subdomain'), revision }),
    z.strictObject({
      ...change,
      action: z.literal('password'),
      password: z.string().refine(validPassword),
    }),
    z.strictObject({
      ...change,
      action: z.enum(['generate', 'lock', 'remove-password', 'revoke', 'clear-expiry']),
    }),
    z.strictObject({ ...change, action: z.literal('expiry'), ...expiry }),
  ])
  .refine((input) => (input.kind === 'site' ? isSiteId(input.id) : isDocumentId(input.id)))
  .refine((input) => {
    if (input.action !== 'expiry') return true;
    try {
      return deadline(input) !== null;
    } catch {
      return false;
    }
  });
export type ManagementRequest = z.infer<typeof managementRequest>;
export type ManagementAction = ManagementRequest['action'];
export const aliasActions = ['check-subdomain', 'set-subdomain', 'remove-subdomain'] as const;
export const accessActions = [
  'password',
  'generate',
  'lock',
  'remove-password',
  'revoke',
  'expiry',
  'clear-expiry',
] as const;
export const managementActions = z.enum([...aliasActions, ...accessActions]);
export const settingsSchema = z.strictObject({
  ...target,
  revision,
  state: z.enum(['active', 'disabled']),
  url: z.string(),
  version: revision.optional(),
  subdomain: subdomain.nullable().optional(),
  customUrl: z.string().optional(),
  access: z.strictObject({
    mode: z.enum(['link', 'pending', 'password']),
    expiresAt: z.string().nullable(),
  }),
  expired: z.boolean(),
  actions: z.array(managementActions),
  changed: z.boolean().optional(),
  generatedPassword: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
});
export const checkSchema = z.strictObject({
  subdomain,
  available: z.boolean(),
  current: z.boolean(),
  revision,
});
export type PublicationSettings = z.infer<typeof settingsSchema>;
export type ManagementResult = PublicationSettings | z.infer<typeof checkSchema>;

export const managementErrors = {
  INVALID_ARGUMENT: 'Check the target, revision and management options.',
  UNAUTHORIZED: 'Sign in to the correct Mote instance.',
  FORBIDDEN: 'Owner management is unavailable for this identity or instance. Check Admin.',
  TARGET_UNAVAILABLE: 'The requested publication is unavailable.',
  MANAGEMENT_UNAVAILABLE: 'This instance does not support management. Check Admin.',
  DRAFT_STALE:
    'The live Site changed after this draft was saved. Review the current version and save a new draft.',
  REVISION_CONFLICT: 'Settings changed. Read the latest settings before confirming again.',
  SUBDOMAIN_UNAVAILABLE: 'That subdomain is unavailable. Choose another name.',
  STATE_CONFLICT: 'This action is unavailable in the current state. Check the settings.',
  RESULT_UNKNOWN:
    'The result is unconfirmed. Check settings in Admin. Do not repeat the operation automatically.',
} as const;
export type ManagementCode = keyof typeof managementErrors;
export const managementStatuses: Readonly<Record<ManagementCode, number>> = {
  INVALID_ARGUMENT: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  TARGET_UNAVAILABLE: 404,
  MANAGEMENT_UNAVAILABLE: 404,
  REVISION_CONFLICT: 409,
  DRAFT_STALE: 409,
  SUBDOMAIN_UNAVAILABLE: 409,
  STATE_CONFLICT: 409,
  RESULT_UNKNOWN: 500,
};
export class ManagementError extends Error {
  constructor(readonly code: ManagementCode) {
    super(managementErrors[code]);
  }
}
export function managementErrorResult(error: unknown) {
  const code = error instanceof ManagementError ? error.code : 'RESULT_UNKNOWN';
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: code + ': ' + managementErrors[code] }],
  };
}

const siteTarget = { siteId: z.string().refine(isSiteId) };
const siteChange = { ...siteTarget, revision };
export interface ManagementTool {
  name: string;
  action: ManagementAction;
  description: string;
  inputSchema: z.ZodObject;
}
export const managementTools: ManagementTool[] = [
  {
    name: 'get_publication_settings',
    action: 'settings',
    inputSchema: z.strictObject(target),
    description:
      'Read owner settings for one known document ID or site ID. Use the returned revision for changes.',
  },
  {
    name: 'check_site_subdomain',
    action: 'check-subdomain',
    inputSchema: z.strictObject({ ...siteTarget, subdomain }),
    description: 'Check availability for this site only. This does not reserve the name.',
  },
  {
    name: 'set_site_subdomain',
    action: 'set-subdomain',
    inputSchema: z.strictObject({ ...siteChange, subdomain }),
    description:
      'Bind or rename the subdomain of an existing site. The old custom URL stops working.',
  },
  {
    name: 'remove_site_subdomain',
    action: 'remove-subdomain',
    inputSchema: z.strictObject(siteChange),
    description: 'Detach the custom name. Only the original site can reclaim it.',
  },
  {
    name: 'set_publication_password',
    action: 'generate',
    inputSchema: z.strictObject({
      ...change,
      passwordMode: z.enum(['pending', 'generate']),
      allowPasswordInChat: z.literal(true).optional(),
    }),
    description:
      'Lock a link with pending for private setup, or set/reset a generated password. Only use generate with explicit permission and allowPasswordInChat=true. Tool history may retain the password.',
  },
  {
    name: 'remove_publication_password',
    action: 'remove-password',
    inputSchema: z.strictObject(change),
    description: 'Allow link access without a password, subject to expiry and disabled state.',
  },
  {
    name: 'revoke_publication_sessions',
    action: 'revoke',
    inputSchema: z.strictObject(change),
    description:
      'Revoke all reader sessions for this password-protected publication. The password is unchanged.',
  },
  {
    name: 'set_publication_expiry',
    action: 'expiry',
    inputSchema: z.strictObject({ ...change, ...expiry }),
    description:
      'Set a deadline from now (expiresIn, e.g. 7d) or an absolute expiresAt with timezone. Choose exactly one. This may reopen an expired link.',
  },
  {
    name: 'clear_publication_expiry',
    action: 'clear-expiry',
    inputSchema: z.strictObject(change),
    description:
      'Remove the deadline. This may reopen an expired link. Password and disabled state are unchanged.',
  },
];
export function managementToolConfig(tool: ManagementTool) {
  const readOnlyHint = tool.action === 'settings' || tool.action === 'check-subdomain';
  return {
    description: tool.description,
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint },
    inputSchema: tool.inputSchema,
    outputSchema: tool.action === 'check-subdomain' ? checkSchema : settingsSchema,
  };
}
export function managementDescriptor(tool: ManagementTool) {
  const { inputSchema, outputSchema, ...rest } = managementToolConfig(tool);
  return {
    name: tool.name,
    ...rest,
    inputSchema: z.toJSONSchema(inputSchema),
    outputSchema: z.toJSONSchema(outputSchema),
  };
}
export function managementCall(tool: ManagementTool, input: unknown): ManagementRequest | null {
  const parsed = tool.inputSchema.safeParse(input);
  if (
    !parsed.success ||
    new TextEncoder().encode(JSON.stringify(parsed.data)).length > MANAGEMENT_BYTES
  )
    return null;
  const { siteId, passwordMode, allowPasswordInChat, ...fields } = parsed.data;
  let action = tool.action;
  if (action === 'generate') {
    if ((passwordMode === 'generate') !== (allowPasswordInChat === true)) return null;
    if (passwordMode === 'pending') action = 'lock';
  }
  const request = managementRequest.safeParse({
    ...fields,
    ...(siteId ? { kind: 'site', id: siteId } : {}),
    action,
  });
  return request.success ? request.data : null;
}

export function managementSummary(value: ManagementResult) {
  if ('available' in value)
    return (
      value.subdomain +
      ': ' +
      (value.current ? 'already bound' : value.available ? 'available' : 'unavailable') +
      ' (revision ' +
      value.revision +
      ')'
    );
  const state = [
    value.state,
    value.expired ? 'expired' : null,
    value.access.mode === 'pending' ? 'locked until password setup' : value.access.mode,
  ]
    .filter(Boolean)
    .join(', ');
  return [
    value.customUrl ?? value.url,
    value.kind + ' ' + value.id + ' (revision ' + value.revision + ')',
    state,
    'Expires: ' + (value.access.expiresAt ?? 'never'),
    value.changed === false ? 'No change' : null,
  ]
    .filter(Boolean)
    .join('\n');
}
export function managementToolResult(value: ManagementResult) {
  const structuredContent =
    'actions' in value
      ? { ...value, actions: value.actions.filter((a) => a !== 'password') }
      : value;
  return {
    content: [{ type: 'text' as const, text: managementSummary(value) }],
    structuredContent,
  };
}
