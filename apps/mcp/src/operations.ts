import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { OperationError, pendingOperations, queryOperation } from '@mote/cli';
import {
  getPublicationOperationTool,
  newPublicationOperationIdTool,
  operationActionSchema,
  operationIdSchema,
  operationSummary,
  optionalOperation,
} from '@mote/protocol';
import { publishOptions, type McpDeps } from './tools.js';

const projectRoot = z
  .string()
  .min(1)
  .refine(isAbsolute, 'Supply an absolute local project root')
  .optional()
  .describe(
    'Optional absolute project root for matching pending operations locally. Never selects a Site.',
  );
export const localOperation = { ...optionalOperation, projectRoot };

function failure(error: unknown) {
  const text =
    error instanceof OperationError
      ? error.message
      : 'Check the local Mote configuration, login and operation ID. Do not resubmit.';
  return { isError: true as const, content: [{ type: 'text' as const, text }] };
}

export function registerOperationTools(server: McpServer, deps: McpDeps) {
  server.registerTool(newPublicationOperationIdTool.name, newPublicationOperationIdTool, () => {
    const operationId = randomUUID();
    return { structuredContent: { operationId }, content: [{ type: 'text', text: operationId }] };
  });
  server.registerTool(
    getPublicationOperationTool.name,
    getPublicationOperationTool,
    async ({ operationId }) => {
      try {
        const result = await queryOperation(await publishOptions(deps), operationId);
        return {
          structuredContent: result,
          content: [{ type: 'text', text: operationSummary(result) }],
        };
      } catch (error) {
        return failure(error);
      }
    },
  );
  server.registerTool(
    'list_pending_publication_operations',
    {
      description:
        'List unconfirmed operations in the selected local Mote profile and instance, optionally filtered by exact project root. No login or network. Query each ID to learn its server status.',
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: z.strictObject({ projectRoot }),
      outputSchema: z.strictObject({
        operations: z.array(
          z.strictObject({
            operationId: operationIdSchema,
            action: operationActionSchema,
            createdAt: z.iso.datetime(),
            mayHaveExpired: z.literal(true).optional(),
          }),
        ),
      }),
    },
    async ({ projectRoot }) => {
      try {
        const { apiUrl } = await deps.resolveConfig();
        const result = await pendingOperations(
          { apiUrl, configPath: deps.projectConfigPath },
          projectRoot,
        );
        return {
          structuredContent: result,
          content: [
            {
              type: 'text',
              text: result.operations.length + ' unconfirmed operations in this local profile.',
            },
          ],
        };
      } catch (error) {
        return failure(error);
      }
    },
  );
}
