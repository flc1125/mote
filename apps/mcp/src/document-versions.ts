import { isAbsolute } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  documentIdSchema,
  listDocumentTool,
  rollbackDocumentTool,
  describeDocumentReceipt,
} from '@mote/protocol';
import {
  CliError,
  documentProject,
  DocumentLinkError,
  documentVersions,
  historySummary,
  writeDocumentVersion,
  type DocumentLinkRequest,
} from '@mote/cli';
import { localOperation } from './operations.js';
import { publishOptions, type McpDeps } from './tools.js';

const projectRoot = z
  .string()
  .refine(isAbsolute)
  .describe('Absolute project root. No parent search.');
const file = z
  .string()
  .min(1)
  .describe('Markdown path relative to projectRoot, using / separators.');
const link = z.strictObject({
  status: z.enum(['linked', 'unlinked', 'unverified']),
  file: z.string(),
  fileExists: z.boolean(),
  api: z.string().optional(),
  documentId: documentIdSchema.optional(),
  changed: z.boolean().optional(),
});
const localRead = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
function failure(error: unknown) {
  return {
    isError: true as const,
    content: [
      {
        type: 'text' as const,
        text:
          error instanceof DocumentLinkError || error instanceof CliError
            ? error.message
            : 'Cannot verify document operation. Check the target, login and pending operations.',
      },
    ],
  };
}
export function registerDocumentTools(server: McpServer, deps: McpDeps) {
  async function local(request: DocumentLinkRequest) {
    try {
      const result = await documentProject(request, {
        ...(await deps.resolveConfig()),
        configPath: deps.projectConfigPath,
      });
      return {
        structuredContent: { ...result },
        content: [{ type: 'text' as const, text: JSON.stringify(result) }],
      };
    } catch (error) {
      return failure(error);
    }
  }
  server.registerTool(
    'list_document_links',
    {
      description: 'List local Markdown links only. Never infer an update target.',
      annotations: localRead,
      inputSchema: z.strictObject({ projectRoot }),
      outputSchema: z.strictObject({ items: z.array(link) }),
    },
    (args) => local({ action: 'list', ...args }),
  );
  server.registerTool(
    'get_document_link',
    {
      description:
        'Check one local Markdown link. Only a linked result identifies a verified target.',
      annotations: localRead,
      inputSchema: z.strictObject({ projectRoot, file }),
      outputSchema: link,
    },
    (args) => local({ action: 'status', ...args }),
  );
  server.registerTool(
    'link_document',
    {
      description:
        'Associate one local Markdown path with an independently verified document ID. Does not publish.',
      annotations: { ...localRead, readOnlyHint: false },
      inputSchema: z.strictObject({ projectRoot, file, documentId: documentIdSchema }),
      outputSchema: link,
    },
    (args) => local({ action: 'link', ...args }),
  );
  server.registerTool(
    'unlink_document',
    {
      description: 'Remove only the matching local Markdown association. No remote changes.',
      annotations: { ...localRead, readOnlyHint: false, destructiveHint: true },
      inputSchema: z.strictObject({ projectRoot, file, ifDocumentId: documentIdSchema }),
      outputSchema: link,
    },
    (args) => local({ action: 'unlink', ...args }),
  );
  server.registerTool(listDocumentTool.name, listDocumentTool, async ({ documentId, before }) => {
    try {
      const history = await documentVersions(await publishOptions(deps), documentId, before);
      return {
        structuredContent: history,
        content: [{ type: 'text', text: historySummary(history) }],
      };
    } catch (error) {
      return failure(error);
    }
  });
  server.registerTool(
    rollbackDocumentTool.name,
    {
      ...rollbackDocumentTool,
      inputSchema: rollbackDocumentTool.inputSchema.extend({
        projectRoot: localOperation.projectRoot,
      }),
    },
    async ({ documentId, revision, version, operationId, projectRoot }) => {
      try {
        const options = await publishOptions(deps, { operationId, projectRoot });
        const history = await documentVersions(options, documentId);
        const result = await writeDocumentVersion(options, history, revision, version);
        return {
          structuredContent: result,
          content: [{ type: 'text', text: describeDocumentReceipt(result) }],
        };
      } catch (error) {
        return failure(error);
      }
    },
  );
}
