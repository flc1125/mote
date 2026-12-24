import { registerLocalSiteTools } from './site-project.js';
import { registerDraftTools } from './drafts.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
  managementCall,
  managementTools,
  managementToolConfig,
  managementToolResult,
  managementErrorResult,
  requestManagement,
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
} from './tools.js';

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
      'Mote publishes Markdown as immutable, unguessable web pages. ' +
      'Use publish_markdown for content you have in memory and ' +
      'publish_markdown_file for local Markdown files (local images are ' +
      'uploaded automatically). Use publish_html for HTML text, publish_html_file for a single file, ' +
      'or publish_site for a complete static directory. Supply siteId only for an explicit whole-site update. ' +
      'For an explicitly requested private upload, use save_html_draft or save_site_draft. Keep owner previews private. ' +
      'Only promote or discard an explicitly approved draft from list_site_drafts. Never fall back to publishing. ' +
      'Use check_site_files before publishing local sites. A local association never authorizes an update. For management of a known ID, read get_publication_settings first and use the confirmed revision. Never republish to change settings. Return the URL to the user and keep it private.',
  });

  registerLocalSiteTools(server, deps);
  registerDraftTools(server, deps);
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
      description: PUBLISH_MARKDOWN_TOOL_DESCRIPTION,
      inputSchema: publishMarkdownInputSchema,
      outputSchema: publishMarkdownOutputShape,
    },
    async ({ markdown, name }) => {
      try {
        const result = await publishMarkdown(markdown, name ?? 'document.md', deps);
        return {
          content: [{ type: 'text', text: shareText(result) }],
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
        'Publish a local Markdown file as an immutable, unguessable web page and return its shareable URL. ' +
        'Local images referenced by the Markdown are uploaded automatically (deduplicated by content).',
      inputSchema: z.strictObject({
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
        id: z.string().describe('Document ID'),
        url: z.string().describe('Public URL of the published page'),
        markdownBytes: z.number().describe('Size of the Markdown in bytes'),
        assetCount: z.number().describe('Number of local images uploaded'),
        totalBytes: z.number().describe('Total bundle size in bytes'),
      },
    },
    async ({ path, noAssets }) => {
      try {
        const result = await publishMarkdownFile(path, noAssets === true, deps);
        return {
          content: [{ type: 'text', text: shareText(result) }],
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
      inputSchema: publishHtmlInputSchema,
      outputSchema: publishSiteOutputSchema,
    },
    async ({ html, siteId, subdomain }) => {
      try {
        return await publishSiteInput({ html, subdomain }, siteId, deps);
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
          path: z
            .string()
            .min(1)
            .describe('Local ' + kind + ' path'),
          siteId: siteIdArgument,
          subdomain: subdomainArgument,
        }),
        outputSchema: publishSiteOutputSchema,
      },
      async ({ path, siteId, subdomain }, extra) => {
        try {
          const progressToken = extra._meta?.progressToken;
          return await publishSiteInput(
            { path, kind, subdomain },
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
      inputSchema: protectedMarkdown,
      outputSchema: { ...publishMarkdownOutputShape, ...receiptShape },
    },
    async ({ markdown, name, access }) => {
      try {
        validateAccess(access);
        const result = await publishMarkdown(markdown, name ?? 'document.md', deps, access);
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
        path: z.string().min(1),
        noAssets: z.boolean().optional(),
        access: mcpAccess,
      }),
      outputSchema: {
        ...publishMarkdownOutputShape,
        ...receiptShape,
        markdownBytes: z.number(),
        assetCount: z.number(),
        totalBytes: z.number(),
      },
    },
    async ({ path, noAssets, access }) => {
      try {
        validateAccess(access);
        const result = await publishMarkdownFile(path, !!noAssets, deps, access);
        return { content: [{ type: 'text', text: shareText(result) }], structuredContent: result };
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  const siteOutput = publishSiteOutputSchema.extend(receiptShape);
  server.registerTool(
    'publish_html_with_access',
    {
      description: 'Publish HTML text. ' + protectedDescription,
      inputSchema: protectedHtml,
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
