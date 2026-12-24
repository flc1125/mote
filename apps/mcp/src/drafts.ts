import { isAbsolute } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { requestDraft } from '@mote/cli';
import {
  draftCall,
  draftSummary,
  draftToolConfig,
  draftTools,
  managementErrorResult,
  ManagementError,
  saveHtmlDraftTool,
  type DraftRequest,
} from '@mote/protocol';
import { htmlBundle, publishOptions, type McpDeps } from './tools.js';

type Save = { siteId: string } & ({ html: string } | { path: string });

export function registerDraftTools(server: McpServer, deps: McpDeps) {
  async function execute(input: Save | DraftRequest | null) {
    try {
      if (!input) throw new ManagementError('INVALID_ARGUMENT');
      const options = await publishOptions(deps).catch(() => {
        throw new ManagementError('UNAUTHORIZED');
      });
      if (options.authMode !== 'oauth') throw new ManagementError('FORBIDDEN');
      const result = await requestDraft(
        { ...options, fetchImpl: deps.fetchImpl },
        'action' in input
          ? input
          : {
              action: 'save-draft',
              id: input.siteId,
              bundle:
                'html' in input ? htmlBundle(input.html) : await deps.buildSiteBundle(input.path),
            },
      );
      return {
        content: [{ type: 'text' as const, text: draftSummary(result) }],
        structuredContent: result,
      };
    } catch (error) {
      // Never return local paths, source HTML or reflected server bodies to the tool caller.
      return managementErrorResult(
        error instanceof ManagementError ? error : new ManagementError('INVALID_ARGUMENT'),
      );
    }
  }

  server.registerTool(saveHtmlDraftTool.name, saveHtmlDraftTool, execute);
  server.registerTool(
    'save_site_draft',
    {
      description:
        'Upload one absolute HTML file or build directory as a private draft for a known Site, only on explicit request. A single file excludes siblings. Promotion replaces the whole Site.',
      annotations: saveHtmlDraftTool.annotations,
      inputSchema: z.strictObject({
        siteId: saveHtmlDraftTool.inputSchema.shape.siteId,
        path: z.string().min(1).refine(isAbsolute, 'Supply an absolute local path'),
      }),
      outputSchema: saveHtmlDraftTool.outputSchema,
    },
    execute,
  );
  for (const tool of draftTools) {
    server.registerTool(tool.name, draftToolConfig(tool), (args) => execute(draftCall(tool, args)));
  }
}
