import { isAbsolute } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { localOperation } from './operations.js';
import { requestDraft, OperationError } from '@mote/cli';
import {
  draftCall,
  optionalOperation,
  trackedTool,
  draftSummary,
  draftToolConfig,
  draftTools,
  managementErrorResult,
  ManagementError,
  saveHtmlDraftTool,
  type DraftRequest,
} from '@mote/protocol';
import { htmlBundle, publishOptions, type McpDeps, type Tracking } from './tools.js';

type Save = Tracking & { siteId: string } & ({ html: string } | { path: string });

export function registerDraftTools(server: McpServer, deps: McpDeps) {
  async function execute(input: Save | DraftRequest | null, tracking?: Tracking) {
    try {
      if (!input) throw new ManagementError('INVALID_ARGUMENT');
      const options = await publishOptions(deps, 'action' in input ? tracking : input).catch(() => {
        throw new ManagementError('UNAUTHORIZED');
      });
      if (options.authMode !== 'oauth') throw new ManagementError('FORBIDDEN');
      const result = await requestDraft(
        options,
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
      if (error instanceof OperationError)
        return {
          isError: true as const,
          content: [{ type: 'text' as const, text: error.code + ' ' + error.message }],
        };
      // Never return local paths, source HTML or reflected server bodies to the tool caller.
      return managementErrorResult(
        error instanceof ManagementError ? error : new ManagementError('INVALID_ARGUMENT'),
      );
    }
  }

  server.registerTool(
    saveHtmlDraftTool.name,
    {
      ...saveHtmlDraftTool,
      inputSchema: saveHtmlDraftTool.inputSchema.extend(localOperation),
      outputSchema: saveHtmlDraftTool.outputSchema.extend(optionalOperation),
    },
    (args) => execute(args),
  );
  server.registerTool(
    'save_site_draft',
    {
      description:
        'Upload one absolute HTML file or build directory as a private draft for a known Site, only on explicit request. A single file excludes siblings. Promotion replaces the whole Site.',
      annotations: saveHtmlDraftTool.annotations,
      inputSchema: z.strictObject({
        ...localOperation,
        siteId: saveHtmlDraftTool.inputSchema.shape.siteId,
        path: z.string().min(1).refine(isAbsolute, 'Supply an absolute local path'),
      }),
      outputSchema: saveHtmlDraftTool.outputSchema.extend(optionalOperation),
    },
    (args) => execute(args),
  );
  for (const tool of draftTools) {
    const config = draftToolConfig(tool);
    if (tool.action === 'promote-draft') {
      const tracked = trackedTool(config);
      server.registerTool(
        tool.name,
        {
          ...tracked,
          inputSchema: tracked.inputSchema.extend({ projectRoot: localOperation.projectRoot }),
        },
        ({ operationId, projectRoot, ...args }) =>
          execute(draftCall(tool, args), { operationId, projectRoot } as Tracking),
      );
    } else server.registerTool(tool.name, config, (args) => execute(draftCall(tool, args)));
  }
}
