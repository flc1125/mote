import { localOperation, registerOperationTools } from './operations.js';
import { registerDocumentTools } from './document-versions.js';
import { registerLocalSiteTools } from './site-project.js';
import { registerDraftTools } from './drafts.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
  documentTargetFields,
  documentResultFields,
  documentReceiptSchema,
  describeDocumentReceipt,
  optionalOperation,
  managementCall,
  managementTools,
  managementToolConfig,
  managementToolResult,
  managementErrorResult,
  requestManagement,
  parseShareLinkTool,
  requestShareLink,
  shareLinkToolConfig,
  shareLinkToolResult,
  shareLinkTools,
  ManagementError,
  shareText,
  mcpAccess,
  protectedMarkdown,
  protectedHtml,
  receiptShape,
  protectedDescription,
  validateAccess,
  MCP_SERVER_INFO,
  PUBLISH_HTML_TOOL_NAME,
  PUBLISH_HTML_TOOL_DESCRIPTION,
  publishHtmlInputSchema,
  publishSiteOutputSchema,
  siteIdArgument,
  subdomainArgument,
  PUBLISH_MARKDOWN_TOOL_DESCRIPTION,
  PUBLISH_MARKDOWN_TOOL_NAME,
  publishMarkdownInputSchema,
  publishMarkdownOutputShape,
} from '@mote/protocol';

import {
  publishOptions,
  publishSiteInput,
  publishMarkdown,
  publishMarkdownFile,
  realDeps,
  type McpDeps,
  type PublishMarkdownResult,
} from './tools.js';

function markdownText(result: PublishMarkdownResult) {
  // The local file tool adds bundle statistics to the signed-in API result.
  const receipt = z.object(documentReceiptSchema.shape).safeParse(result);
  return receipt.success ? describeDocumentReceipt(receipt.data) : shareText(result);
}

function errorResult(error: unknown): {
  isError: true;
  content: { type: 'text'; text: string }[];
} {
  return {
    isError: true,
    content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
  };
}

export function createMoteMcpServer(deps: McpDeps = realDeps): McpServer {
  const server = new McpServer(MCP_SERVER_INFO, {
    instructions:
      'Mote creates a new Markdown URL by default. To explicitly replace content at an existing address, use list_document_versions first and supply documentId, revision and operationId. ' +
      'Use publish_markdown for content you have in memory and ' +
      'publish_markdown_file for local Markdown files (local images are ' +
      'uploaded automatically). Use publish_html for HTML text, publish_html_file for a single file, ' +
      'or publish_site for a complete static directory. On publish tools, supply siteId only for an explicit whole-site update. ' +
      'For a new share with a password or expiry, use the matching _with_access tool. For local review alone, do not upload. ' +
      'Only with explicit permission for both secrets in chat and tool history, use access.shareLink=true with passwordMode=generate and a fresh operationId. ' +
      'For a known publication, read get_share_link_status first. Rotation invalidates the previous link and its sessions. Never open a one-click link automatically. ' +
      'For an explicitly requested online draft of an existing Site, supply siteId to save_html_draft or save_site_draft. Keep owner previews private. ' +
      'Only promote or discard an explicitly approved draft from list_site_drafts. Never fall back to publishing. ' +
      'Document updates and rollbacks require tracking. Other publications track automatically when supported. ' +
      'To require tracking, save and pass a fresh private operationId. Instances with recovery disabled reject explicit IDs. ' +
      'For project filtering, pass the same absolute projectRoot on submission and to list_pending_publication_operations. If missing, list with {} to include untagged records. ' +
      'After an interruption, check get_publication_operation with the original ID. Never retry an uncertain write. ' +
      'Use check_site_files before publishing local sites. A local association never authorizes an update. For management of a known ID, read get_publication_settings first and use the confirmed revision. Never republish to change settings. Return the URL to the user and keep it private.',
  });

  registerOperationTools(server, deps);
  registerDocumentTools(server, deps);
  registerLocalSiteTools(server, deps);
  registerDraftTools(server, deps);
  for (const tool of shareLinkTools) {
    server.registerTool(tool.name, shareLinkToolConfig(tool), async (args) => {
      const input = parseShareLinkTool(tool.name, args);
      if (!input) return managementErrorResult(new ManagementError('INVALID_ARGUMENT'));
      try {
        const options = await publishOptions(deps).catch(() => {
          throw new ManagementError('UNAUTHORIZED');
        });
        return shareLinkToolResult(await requestShareLink(options, input));
      } catch (error) {
        return managementErrorResult(error);
      }
    });
  }
  for (const tool of managementTools) {
    server.registerTool(tool.name, managementToolConfig(tool), async (args) => {
      const input = managementCall(tool, args);
      if (!input) return managementErrorResult(new ManagementError('INVALID_ARGUMENT'));
      try {
        const options = await publishOptions(deps).catch(() => {
          throw new ManagementError('UNAUTHORIZED');
        });
        const result = await requestManagement({ ...options, fetchImpl: deps.fetchImpl }, input);
        return managementToolResult(result);
      } catch (error) {
        return managementErrorResult(error);
      }
    });
  }

  // Tool definition shared with the remote endpoint (@mote/protocol), see plan 002.
  server.registerTool(
    PUBLISH_MARKDOWN_TOOL_NAME,
    {
      description:
        PUBLISH_MARKDOWN_TOOL_DESCRIPTION +
        ' Supply documentId, revision and operationId only to explicitly replace all content and images.',
      inputSchema: publishMarkdownInputSchema.extend({
        ...localOperation,
        ...documentTargetFields,
      }),
      outputSchema: {
        ...publishMarkdownOutputShape,
        ...optionalOperation,
        ...documentResultFields,
      },
    },
    async ({ markdown, name, ...tracking }) => {
      try {
        const result = await publishMarkdown(
          markdown,
          name ?? 'document.md',
          deps,
          undefined,
          tracking,
        );
        return {
          content: [{ type: 'text', text: markdownText(result) }],
          structuredContent: result,
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'publish_markdown_file',
    {
      description:
        'Publish a local Markdown file. Only an explicit documentId, revision and operationId replace existing content. ' +
        'Local images referenced by the Markdown are uploaded automatically (deduplicated by content).',
      inputSchema: z.strictObject({
        ...localOperation,
        ...documentTargetFields,
        path: z
          .string()
          .min(1)
          .describe(
            'Path to the Markdown file (absolute, or relative to the server working directory)',
          ),
        noAssets: z
          .boolean()
          .optional()
          .describe('Publish without uploading local images (default: false)'),
      }),
      outputSchema: {
        ...optionalOperation,
        ...documentResultFields,
        id: z.string().describe('Document ID'),
        url: z.string().describe('Public URL of the published page'),
        markdownBytes: z.number().describe('Size of the Markdown in bytes'),
        assetCount: z.number().describe('Number of local images uploaded'),
        totalBytes: z.number().describe('Total bundle size in bytes'),
      },
    },
    async ({ path, noAssets, ...tracking }) => {
      try {
        const result = await publishMarkdownFile(
          path,
          noAssets === true,
          deps,
          undefined,
          tracking,
        );
        return {
          content: [{ type: 'text', text: markdownText(result) }],
          structuredContent: result,
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    PUBLISH_HTML_TOOL_NAME,
    {
      description: PUBLISH_HTML_TOOL_DESCRIPTION,
      inputSchema: publishHtmlInputSchema.extend(localOperation),
      outputSchema: publishSiteOutputSchema.extend(optionalOperation),
    },
    async ({ siteId, ...input }) => {
      try {
        return await publishSiteInput(input, siteId, deps);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  for (const [name, kind, description] of [
    [
      'publish_html_file',
      'file',
      'Publish one local HTML file as index.html. Sibling assets are excluded.',
    ],
    [
      'publish_site',
      'directory',
      'Publish an explicit local build directory with index.html and its static files.',
    ],
  ] as const) {
    server.registerTool(
      name,
      {
        description:
          description + ' Scripts run as supplied. An explicit siteId replaces the whole site.',
        inputSchema: z.strictObject({
          ...localOperation,
          path: z
            .string()
            .min(1)
            .describe('Local ' + kind + ' path'),
          siteId: siteIdArgument,
          subdomain: subdomainArgument,
        }),
        outputSchema: publishSiteOutputSchema.extend(optionalOperation),
      },
      async ({ path, siteId, subdomain, ...tracking }, extra) => {
        try {
          const progressToken = extra._meta?.progressToken;
          return await publishSiteInput(
            { path, kind, subdomain, ...tracking },
            siteId,
            deps,
            async (message) => {
              if (progressToken !== undefined) {
                await extra.sendNotification({
                  method: 'notifications/progress',
                  params: { progressToken, progress: 0, total: 1, message },
                });
              }
            },
          );
        } catch (error) {
          return errorResult(error);
        }
      },
    );
  }
  // Protected publications have distinct tool names. Even an older server
  // that strips unknown arguments must never create a public fallback.
  server.registerTool(
    'publish_markdown_with_access',
    {
      description: 'Publish Markdown text. ' + protectedDescription,
      inputSchema: protectedMarkdown.extend(localOperation),
      outputSchema: { ...publishMarkdownOutputShape, ...receiptShape, ...optionalOperation },
    },
    async ({ markdown, name, access, ...tracking }) => {
      try {
        validateAccess(access);
        const result = await publishMarkdown(
          markdown,
          name ?? 'document.md',
          deps,
          access,
          tracking,
        );
        return { content: [{ type: 'text', text: shareText(result) }], structuredContent: result };
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  server.registerTool(
    'publish_markdown_file_with_access',
    {
      description: 'Publish a local Markdown file. ' + protectedDescription,
      inputSchema: z.strictObject({
        ...localOperation,
        path: z.string().min(1),
        noAssets: z.boolean().optional(),
        access: mcpAccess,
      }),
      outputSchema: {
        ...optionalOperation,
        ...publishMarkdownOutputShape,
        ...receiptShape,
        markdownBytes: z.number(),
        assetCount: z.number(),
        totalBytes: z.number(),
      },
    },
    async ({ path, noAssets, access, ...tracking }) => {
      try {
        validateAccess(access);
        const result = await publishMarkdownFile(path, !!noAssets, deps, access, tracking);
        return { content: [{ type: 'text', text: shareText(result) }], structuredContent: result };
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  const siteOutput = publishSiteOutputSchema.extend({ ...receiptShape, ...optionalOperation });
  server.registerTool(
    'publish_html_with_access',
    {
      description: 'Publish HTML text. ' + protectedDescription,
      inputSchema: protectedHtml.extend(localOperation),
      outputSchema: siteOutput,
    },
    async (input) => {
      try {
        validateAccess(input.access);
        return await publishSiteInput(input, undefined, deps);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  for (const [name, kind] of [
    ['publish_html_file_with_access', 'file'],
    ['publish_site_with_access', 'directory'],
  ] as const) {
    server.registerTool(
      name,
      {
        description: 'Publish a static ' + kind + '. ' + protectedDescription,
        inputSchema: z.strictObject({
          ...localOperation,
          path: z.string().min(1),
          subdomain: subdomainArgument,
          access: mcpAccess,
        }),
        outputSchema: siteOutput,
      },
      async (input) => {
        try {
          validateAccess(input.access);
          return await publishSiteInput({ ...input, kind }, undefined, deps);
        } catch (error) {
          return errorResult(error);
        }
      },
    );
  }
  return server;
}
