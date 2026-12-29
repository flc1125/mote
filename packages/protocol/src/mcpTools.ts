import { MAX_MARKDOWN_BYTES, MAX_SITE_FILE_BYTES, SITE_ID_PATTERN, siteAlias } from '@mote/core';
import type { AccessReceipt } from './access.js';
import { z } from 'zod';

/**
 * Single source of truth for MCP tool definitions (plan 002): both the
 * stdio server (apps/mcp) and the remote endpoint (apps/api, POST /api/mcp)
 * import from here so schemas and descriptions never drift apart.
 */

/** MCP protocol revision this server speaks. */
export const MCP_PROTOCOL_VERSION = '2025-06-18';

export const MCP_SERVER_INFO = { name: 'mote', version: '0.11.0' } as const;

// A Unicode escape can occupy six bytes for a single ASCII character.
// Reserve additional space for the RPC envelope on both transports.
export function mcpMessageLimit(sites: boolean): number {
  return 6 * (sites ? MAX_SITE_FILE_BYTES : MAX_MARKDOWN_BYTES) + 64 * 1024;
}

// Inspect extension fields before an SDK can silently drop a misplaced ID.
// Only decoded JSON is passed here. Avoid recursion on deeply nested metadata.
function hasField(value: unknown, field: string) {
  const remaining = [value];
  while (remaining.length) {
    const item = remaining.pop();
    if (!item || typeof item !== 'object') continue;
    if (Object.hasOwn(item, field)) return true;
    for (const child of Object.values(item)) {
      if (child && typeof child === 'object') remaining.push(child);
    }
  }
  return false;
}

export function hasOperationId(value: unknown) {
  return hasField(value, 'operationId');
}

export function hasDocumentTarget(value: unknown) {
  return hasField(value, 'documentId') || hasField(value, 'revision');
}

export function hasShareLinkFields(value: unknown) {
  return (
    !!value &&
    typeof value === 'object' &&
    [
      'shareLink',
      'shareUrl',
      'shareLinkExpiresIn',
      'shareLinkExpiresAt',
      'allowShareLinkInChat',
    ].some((k) => hasField(value, k))
  );
}
export function misplacedSiteArgument(params: Record<string, unknown>) {
  if (
    Object.hasOwn(params, 'operationId') ||
    Object.keys(params).some((field) => field !== 'arguments' && hasOperationId(params[field]))
  )
    return 'operationId belongs in arguments';
  if (
    Object.keys(params).some((field) => field !== 'arguments' && hasDocumentTarget(params[field]))
  )
    return 'Management fields belong in arguments';
  if (
    [
      'draft',
      'drafts',
      'deploymentId',
      'confirmDeploymentId',
      'version',
      'before',
      'path',
      'html',
    ].some((k) => k in params)
  )
    return 'Site fields belong in arguments';
  if (
    ['revision', 'kind', 'id', 'documentId', 'action', 'allowPasswordInChat'].some(
      (k) => k in params,
    )
  )
    return 'Management fields belong in arguments';
  if (
    Object.entries(params).some(([k, v]) => k !== 'arguments' && hasShareLinkFields({ [k]: v })) ||
    ['access', 'password', 'expiresAt', 'expiresIn', 'passwordMode'].some((k) => k in params)
  )
    return 'Use arguments.access on a protected creation tool';
  if ('subdomain' in params) return 'subdomain belongs in arguments';
  if ('siteId' in params || 'siteID' in params) return 'siteId belongs in arguments';
}

export const PUBLISH_MARKDOWN_TOOL_NAME = 'publish_markdown';

export const PUBLISH_MARKDOWN_TOOL_DESCRIPTION =
  'Publish a new Markdown snapshot with an independent, unguessable URL. ' +
  'Use this when you have Markdown in memory (e.g. a report you just wrote).';

const MARKDOWN_DESCRIPTION = 'Markdown content to publish (max 2 MB; remote images only)';
const NAME_DESCRIPTION = 'Logical file name, e.g. "report.md" (default: "document.md")';
const ID_DESCRIPTION = 'Document ID';
const URL_DESCRIPTION = 'Public URL of the published page';

/** Zod shape — used by the stdio server (SDK registerTool) and for
 * argument validation in the remote endpoint. */
export const publishMarkdownInputShape = {
  markdown: z.string().min(1).describe(MARKDOWN_DESCRIPTION),
  name: z.string().optional().describe(NAME_DESCRIPTION),
};

export const publishMarkdownInputSchema = z.strictObject(publishMarkdownInputShape);

/** JSON Schema — returned by tools/list on the remote endpoint. */
export const publishMarkdownInputJsonSchema = {
  type: 'object',
  properties: {
    markdown: { type: 'string', minLength: 1, description: MARKDOWN_DESCRIPTION },
    name: { type: 'string', description: NAME_DESCRIPTION },
  },
  required: ['markdown'],
  additionalProperties: false,
} as const;

export const publishMarkdownOutputShape = {
  id: z.string().describe(ID_DESCRIPTION),
  url: z.string().describe(URL_DESCRIPTION),
};

export const publishMarkdownOutputJsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: ID_DESCRIPTION },
    url: { type: 'string', description: URL_DESCRIPTION },
  },
  required: ['id', 'url'],
  additionalProperties: false,
} as const;

/** The tool descriptor served by tools/list (remote endpoint). */
export const PUBLISH_MARKDOWN_TOOL_DESCRIPTOR = {
  name: PUBLISH_MARKDOWN_TOOL_NAME,
  description: PUBLISH_MARKDOWN_TOOL_DESCRIPTION,
  inputSchema: publishMarkdownInputJsonSchema,
  outputSchema: publishMarkdownOutputJsonSchema,
} as const;

export const PUBLISH_HTML_TOOL_NAME = 'publish_html';
export const PUBLISH_HTML_TOOL_DESCRIPTION =
  'Publish HTML text as index.html on an isolated static site. Scripts run as supplied. ' +
  'Omit siteId to create a site. An explicit siteId replaces the entire site at its fixed URL.';
const siteIdentifier = z.string().regex(SITE_ID_PATTERN);
export const siteIdArgument = siteIdentifier
  .optional()
  .describe('Existing site ID for an explicit full replacement. Omit to create.');
export const subdomainArgument = z
  .string()
  .min(3)
  .max(63)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]$/)
  .refine((s) => siteAlias(s) !== null)
  .optional()
  .describe(
    'Optional subdomain for a new site only. Supply only when explicitly requested. Never combine with siteId.',
  );
export const publishHtmlInputSchema = z.strictObject({
  html: z.string().min(1).describe('HTML content, up to 10 MiB of UTF-8. No local files are read.'),
  siteId: siteIdArgument,
  subdomain: subdomainArgument,
});
export const publishSiteOutputSchema = z.strictObject({
  siteId: siteIdentifier,
  url: z.string().describe('Fixed site URL'),
  customUrl: z.string().optional().describe('Preferred public URL when a subdomain is bound'),
  deploymentId: siteIdentifier,
  version: z.number().int().positive(),
});
export const PUBLISH_HTML_TOOL_DESCRIPTOR = {
  name: PUBLISH_HTML_TOOL_NAME,
  description: PUBLISH_HTML_TOOL_DESCRIPTION,
  inputSchema: z.toJSONSchema(publishHtmlInputSchema.omit({ subdomain: true })),
  outputSchema: z.toJSONSchema(publishSiteOutputSchema),
} as const;

export function shareText(result: AccessReceipt & { url: string; customUrl?: string }) {
  const url = result.customUrl ?? result.url;
  if (!result.access) return url;
  const { mode, expiresAt } = result.access;
  return (
    url +
    '\nAccess: ' +
    (mode === 'pending' ? 'locked until set in Admin' : mode) +
    '\nExpires: ' +
    (expiresAt ?? 'never')
  );
}

const basicAccess = z.strictObject({
  passwordMode: z
    .enum(['pending', 'generate', 'none'])
    .describe(
      'Use pending to set the password privately in Admin. Generate only with explicit consent to return the password in chat. Use none only with expiry.',
    ),
  expiresIn: z
    .string()
    .regex(/^[1-9]\d{0,11}[mhd]$/)
    .optional(),
  expiresAt: z
    .string()
    .optional()
    .describe('RFC 3339 timestamp including timezone, exclusive with expiresIn'),
});
export const mcpAccess = basicAccess.extend({
  shareLink: z
    .literal(true)
    .optional()
    .describe(
      'Only with generate, explicit consent to disclose a bearer link in chat, and a tracked operationId. Anyone with the link can read the live content.',
    ),
  shareLinkExpiresIn: z.string().optional(),
  shareLinkExpiresAt: z.string().optional(),
});
const basicReceipt = {
  access: z.strictObject({
    mode: z.enum(['link', 'password', 'pending']),
    expiresAt: z.string().nullable(),
  }),
  generatedPassword: z.string().optional(),
};
export const receiptShape = {
  ...basicReceipt,
  shareUrl: z.string().optional(),
  shareLinkExpiresAt: z.string().nullable().optional(),
};
export const protectedMarkdown = publishMarkdownInputSchema.extend({ access: mcpAccess });
export const protectedHtml = publishHtmlInputSchema
  .omit({ siteId: true })
  .extend({ access: mcpAccess });
export const protectedDescription =
  'Create only, with required access settings. Never retry as a public upload. Generated passwords are returned to this conversation.';
export function protectedDescriptors(html: boolean, aliases: boolean, shareEnabled = false) {
  const access = shareEnabled ? mcpAccess : basicAccess;
  const fields = shareEnabled ? receiptShape : basicReceipt;
  return [
    {
      name: 'publish_markdown_with_access',
      description: protectedDescription,
      inputSchema: z.toJSONSchema(protectedMarkdown.extend({ access })),
      outputSchema: z.toJSONSchema(z.strictObject({ ...publishMarkdownOutputShape, ...fields })),
    },
    ...(html
      ? [
          {
            name: 'publish_html_with_access',
            description: protectedDescription,
            inputSchema: z.toJSONSchema(
              (aliases ? protectedHtml : protectedHtml.omit({ subdomain: true })).extend({
                access,
              }),
            ),
            outputSchema: z.toJSONSchema(publishSiteOutputSchema.extend(fields)),
          },
        ]
      : []),
  ];
}
export const PUBLISH_HTML_WITH_SUBDOMAIN = {
  ...PUBLISH_HTML_TOOL_DESCRIPTOR,
  inputSchema: z.toJSONSchema(publishHtmlInputSchema),
} as const;
