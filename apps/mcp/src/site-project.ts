import { isAbsolute } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
  checkSiteFiles,
  describeSiteCheck,
  describeProject,
  siteProject,
  SiteProjectError,
  type ProjectRequest,
} from '@mote/cli';
import type { McpDeps } from './tools.js';

const absolute = z.string().min(1).refine(isAbsolute, 'Supply an absolute local path');
const localRead = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const projectRoot = absolute.describe(
  'Absolute local project root. Parent directories are not searched.',
);
const linkOutput = z.strictObject({
  status: z.enum(['unlinked', 'unverified', 'linked']),
  link: z
    .strictObject({
      schemaVersion: z.literal(1),
      api: z.string(),
      siteId: z.string(),
      directory: z.string(),
    })
    .optional(),
  directoryExists: z.boolean().optional(),
  changed: z.boolean().optional(),
});
const checkOutput = z.strictObject({
  ok: z.boolean(),
  fileCount: z.number().nullable(),
  totalBytes: z.number().nullable(),
  excludedCount: z.number().nullable(),
  externalLinks: z.number(),
  externalResources: z.number(),
  coverage: z.strictObject({
    bundle: z.boolean(),
    html: z.boolean(),
    css: z.boolean(),
    runtime: z.literal(false),
  }),
  issues: z.array(
    z.strictObject({
      severity: z.enum(['error', 'warning']),
      code: z.string(),
      source: z.string().optional(),
      target: z.string().optional(),
      candidate: z.string().optional(),
      reason: z.string().optional(),
    }),
  ),
});

function failure(error: unknown) {
  const { code, message } =
    error instanceof SiteProjectError ? error : new SiteProjectError('LOCAL_IO');
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: code + ': ' + message }],
  };
}

export function registerLocalSiteTools(server: McpServer, deps: McpDeps) {
  server.registerTool(
    'check_site_files',
    {
      description:
        'Check an absolute HTML file or static build directory offline. Inspect ok and issues before uploading. Does not execute JavaScript.',
      inputSchema: z.strictObject({ path: absolute }),
      outputSchema: checkOutput,
      annotations: localRead,
    },
    async ({ path }) => {
      try {
        const report = await checkSiteFiles(path);
        return {
          content: [{ type: 'text' as const, text: describeSiteCheck(report) }],
          structuredContent: report,
        };
      } catch (error) {
        return failure(error);
      }
    },
  );

  async function project(request: ProjectRequest) {
    try {
      const { apiUrl, authMode } = await deps.resolveConfig().catch(() => {
        throw new SiteProjectError('CONFIG_ERROR');
      });
      const result = await siteProject(request, {
        apiUrl,
        authMode,
        configPath: deps.projectConfigPath,
      });
      return {
        content: [{ type: 'text' as const, text: describeProject(result) }],
        structuredContent: result,
      };
    } catch (error) {
      return failure(error);
    }
  }

  server.registerTool(
    'get_site_link',
    {
      description:
        'Read the local association only. Verify the linked ID and instance independently before an explicitly requested update.',
      inputSchema: z.strictObject({ projectRoot }),
      outputSchema: linkOutput,
      annotations: localRead,
    },
    (args) => project({ action: 'status', ...args }),
  );
  server.registerTool(
    'link_site',
    {
      description:
        'Remember a verified Site ID and relative build directory locally for future updates. Never publishes or overwrites another association.',
      inputSchema: z.strictObject({
        projectRoot,
        siteId: z.string(),
        directory: z.string().min(1),
      }),
      outputSchema: linkOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => project({ action: 'link', ...args }),
  );
  server.registerTool(
    'unlink_site',
    {
      description:
        'Remove only this local association if the expected Site ID matches. The live Site, names and access rules stay unchanged.',
      inputSchema: z.strictObject({ projectRoot, ifSiteId: z.string() }),
      outputSchema: linkOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => project({ action: 'unlink', ...args }),
  );
}
