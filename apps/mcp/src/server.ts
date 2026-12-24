import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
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
      'Return the URL to the user and keep it private.',
  });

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
          content: [{ type: 'text', text: result.url }],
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
          content: [{ type: 'text', text: result.url }],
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
  return server;
}
