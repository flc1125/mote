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
    'Optional absolute project root. Use the same root at submission and lookup. Local only, never selects a Site.',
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
        'List unconfirmed operations in this local profile and instance without login or network. A projectRoot filter only finds operations recorded with that root. If missing, list with {} and match the original ID. Never infer failure from an empty list.',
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
