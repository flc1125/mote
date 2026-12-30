import { readMessage } from './read-message.js';
import { writeDocument } from './document-versions.js';
import { listDocumentVersions, DocumentConflict, MissingDocument } from '@mote/storage';
import {
  documentDescriptor,
  listDocumentTool,
  rollbackDocumentTool,
  documentWriteInput,
  updateFieldsJson,
  updateResultJson,
  describeDocumentReceipt,
} from '@mote/protocol';
import { draftScope, ownerTools, managementFailure, type OwnerScope } from './management.js';
import { manageDraft, managePublication, manageShareLink, latestSiteChange } from '@mote/storage';
import {
  draftCall,
  draftDescriptor,
  draftSummary,
  draftTools,
  getPublicationOperationDescriptor,
  getPublicationOperationTool,
  hasOperationId,
  hasDocumentTarget,
  hasShareLinkFields,
  newPublicationOperationIdDescriptor,
  newPublicationOperationIdTool,
  operationIdSchema,
  operationSummary,
  trackedDescriptor,
  MANAGEMENT_BYTES,
  saveHtmlDraftDescriptor,
  saveHtmlDraftTool,
  managementDescriptor,
  managementCall,
  managementTools,
  managementToolResult,
  managementErrorResult,
  ManagementError,
  ErrorCode,
  shareText,
  shareLinkDescriptor,
  shareLinkTools,
  parseShareLinkTool,
  shareLinkToolResult,
  protectedDescriptors,
  protectedMarkdown,
  protectedHtml,
  type AccessOptions,
  mcpMessageLimit,
  misplacedSiteArgument,
  PUBLISH_HTML_TOOL_DESCRIPTOR,
  PUBLISH_HTML_WITH_SUBDOMAIN,
  PUBLISH_HTML_TOOL_NAME,
  publishHtmlInputSchema,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_INFO,
  PUBLISH_MARKDOWN_TOOL_DESCRIPTOR,
  PUBLISH_MARKDOWN_TOOL_NAME,
  publishMarkdownInputSchema,
} from '@mote/protocol';

import { publishSiteRequest, saveDraftRequest, type SitePublisher } from './sites.js';
import { documentReceipt, publishDocument, type PublishTarget, PublishError } from './publish.js';
import {
  getOperation,
  publication,
  requireTracking,
  type Recovery,
  type Tracking,
} from './recovery.js';

interface McpEnv {
  DOCUMENTS: R2Bucket;
  VIEWER_BASE_URL: string;
}

/**
 * Stateless Streamable HTTP MCP endpoint (plan 002):
 * POST-only JSON-RPC, no sessions, no SSE. Methods: initialize,
 * notifications/initialized (202), tools/list, tools/call.
 *
 * Hand-rolled minimal dispatch: the official SDK's StreamableHTTP transport
 * is bound to Node's req/res, and a stateless four-method dispatch is
 * smaller and safer than a fetch adapter.
 */

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const publicationTools = new Set([
  rollbackDocumentTool.name,
  PUBLISH_MARKDOWN_TOOL_NAME,
  PUBLISH_HTML_TOOL_NAME,
  'publish_markdown_with_access',
  'publish_html_with_access',
  saveHtmlDraftTool.name,
  ...draftTools.filter((t) => t.action === 'promote-draft').map((t) => t.name),
]);

function listTools(
  recovery: Recovery,
  target: PublishTarget,
  sites?: SitePublisher,
  owner?: OwnerScope,
) {
  const tools = [
    ...ownerTools(owner).map(managementDescriptor),
    ...shareLinkTools
      .filter((tool) => owner?.shareCapabilities.actions.includes(tool.action))
      .map(shareLinkDescriptor),
    ...draftTools.filter((tool) => draftScope(owner, tool.action)).map(draftDescriptor),
    ...(draftScope(owner, 'save-draft') ? [saveHtmlDraftDescriptor] : []),
    ...(owner?.documents ? [documentDescriptor(listDocumentTool)] : []),
    ...(owner?.documents?.writable ? [documentDescriptor(rollbackDocumentTool)] : []),
    owner?.documents?.writable
      ? {
          ...PUBLISH_MARKDOWN_TOOL_DESCRIPTOR,
          description:
            PUBLISH_MARKDOWN_TOOL_DESCRIPTOR.description +
            ' Only for an explicitly requested replacement, supply documentId, revision and a fresh operationId. This replaces all images too.',
          inputSchema: {
            ...PUBLISH_MARKDOWN_TOOL_DESCRIPTOR.inputSchema,
            properties: {
              ...PUBLISH_MARKDOWN_TOOL_DESCRIPTOR.inputSchema.properties,
              ...updateFieldsJson,
            },
          },
          outputSchema: {
            ...PUBLISH_MARKDOWN_TOOL_DESCRIPTOR.outputSchema,
            properties: {
              ...PUBLISH_MARKDOWN_TOOL_DESCRIPTOR.outputSchema.properties,
              ...updateResultJson,
            },
          },
        }
      : PUBLISH_MARKDOWN_TOOL_DESCRIPTOR,
    ...(sites
      ? [sites.aliases.writable ? PUBLISH_HTML_WITH_SUBDOMAIN : PUBLISH_HTML_TOOL_DESCRIPTOR]
      : []),
    ...(target.mode === 'managed' && target.accessEnabled
      ? protectedDescriptors(!!sites, !!sites?.aliases.writable, target.shareEnabled)
      : []),
  ];
  if (!recovery.scope) return tools;
  if (recovery.capabilities.mode === 'read') return [...tools, getPublicationOperationDescriptor];
  return [
    ...tools.map((tool) => (publicationTools.has(tool.name) ? trackedDescriptor(tool) : tool)),
    getPublicationOperationDescriptor,
    newPublicationOperationIdDescriptor,
  ];
}

function rpcResult(id: unknown, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, result }), {
    status: 200,
    headers: JSON_HEADERS,
  });
}

function rpcError(id: unknown, code: number, message: string, httpStatus = 200): Response {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }),
    { status: httpStatus, headers: JSON_HEADERS },
  );
}

async function handleOwnerCall(
  id: unknown,
  params: Record<string, unknown>,
  request: Request,
  owner: OwnerScope | undefined,
  beforeRead: number | null,
  tracking?: Tracking,
): Promise<Response | undefined> {
  const tool = managementTools.find((t) => t.name === params.name);
  const share = shareLinkTools.find((t) => t.name === params.name);
  const draft = draftTools.find((t) => t.name === params.name);
  const save = params.name === saveHtmlDraftTool.name;
  if (!tool && !share && !draft && !save) return;
  try {
    if (!owner || (tool && !ownerTools(owner).includes(tool)))
      throw new ManagementError('FORBIDDEN');
    if (
      new URL(request.url).search ||
      Object.keys(params).some((k) => !['name', 'arguments', '_meta'].includes(k))
    )
      return rpcError(id, INVALID_PARAMS, 'invalid management parameters');
    if (tool) {
      const input = managementCall(tool, params.arguments);
      if (!input) return rpcError(id, INVALID_PARAMS, 'invalid management arguments');
      return rpcResult(id, managementToolResult(await managePublication(owner, input)));
    }
    if (share) {
      if (!owner.shareCapabilities.actions.includes(share.action))
        throw new ManagementError('FORBIDDEN');
      const input = parseShareLinkTool(share.name, params.arguments);
      if (!input) return rpcError(id, INVALID_PARAMS, 'invalid share link arguments');
      return rpcResult(id, shareLinkToolResult(await manageShareLink(owner, input)));
    }
    const scope = draftScope(owner, draft?.action ?? 'save-draft');
    if (!scope) throw new ManagementError('FORBIDDEN');
    let result;
    if (draft) {
      const input = draftCall(draft, params.arguments);
      if (!input) return rpcError(id, INVALID_PARAMS, 'invalid draft arguments');
      result =
        input.action === 'promote-draft'
          ? await publication(tracking, input.action, (operation) =>
              manageDraft({ ...scope, operation }, input),
            )
          : await manageDraft(scope, input);
    } else {
      const input = saveHtmlDraftTool.inputSchema.safeParse(params.arguments);
      if (!input.success) return rpcError(id, INVALID_PARAMS, 'invalid HTML draft arguments');
      if (beforeRead === null) throw new ManagementError('RESULT_UNKNOWN');
      result = await publication(tracking, 'save-draft', (operation) =>
        saveDraftRequest(
          { html: input.data.html, beforeRead },
          { ...scope, operation },
          input.data.siteId,
        ),
      );
    }
    return rpcResult(id, {
      structuredContent: result,
      content: [{ type: 'text', text: draftSummary(result) }],
    });
  } catch (error) {
    if (error instanceof PublishError) throw error;
    return rpcResult(id, managementErrorResult(managementFailure(error)));
  }
}

async function handleToolCall(
  id: unknown,
  params: Record<string, unknown>,
  env: McpEnv,
  target: PublishTarget,
  sites?: SitePublisher & { beforeRead: number | null },
  tracking?: Tracking,
): Promise<Response> {
  let access: AccessOptions | undefined;
  let nameOfTool = params.name;
  let args = params.arguments;
  if (nameOfTool === 'publish_html_with_access' || nameOfTool === 'publish_markdown_with_access') {
    if (target.mode !== 'managed' || !target.accessEnabled)
      return rpcError(id, INVALID_PARAMS, 'protected publishing disabled');
    const parsed = (
      nameOfTool === 'publish_html_with_access' ? protectedHtml : protectedMarkdown
    ).safeParse(args);
    if (!parsed.success) return rpcError(id, INVALID_PARAMS, 'invalid access arguments');
    const { access: requested, ...rest } = parsed.data;
    access = requested;
    args = rest;
    nameOfTool = nameOfTool.replace('_with_access', '');
  }
  if (nameOfTool === PUBLISH_HTML_TOOL_NAME && sites) {
    const parsed = publishHtmlInputSchema.safeParse(args);
    if (
      !parsed.success ||
      (parsed.data.subdomain !== undefined &&
        (!sites.aliases.writable || parsed.data.siteId !== undefined))
    )
      return rpcError(id, INVALID_PARAMS, 'invalid HTML or site arguments');
    const { html, siteId, subdomain } = parsed.data;
    const { beforeRead } = sites;
    if (beforeRead === null)
      throw new PublishError(ErrorCode.InternalError, 'site state unavailable');
    const result = await publication(
      tracking,
      siteId ? 'deploy-site' : 'create-site',
      (operation) =>
        publishSiteRequest({ html, subdomain, access, beforeRead }, sites, siteId, operation),
    );
    return rpcResult(id, {
      content: [{ type: 'text', text: shareText(result) }],
      structuredContent: result,
    });
  }
  if (nameOfTool !== PUBLISH_MARKDOWN_TOOL_NAME)
    return rpcError(id, INVALID_PARAMS, 'unknown tool');
  const parsed = publishMarkdownInputSchema.safeParse(args);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    return rpcError(id, INVALID_PARAMS, issues.join('; '));
  }

  const name = parsed.data.name ?? 'document.md';
  const markdownBytes = new TextEncoder().encode(parsed.data.markdown);

  // Wrap the raw markdown into the same multipart shape the publish API
  // accepts, so the existing prepareBundle/commitBundle pipeline is reused
  // verbatim — no parallel publish logic (baseline §43/§45).
  const form = new FormData();
  form.append('document', new File([markdownBytes], name, { type: 'text/markdown' }));
  form.append(
    'manifest',
    JSON.stringify({ version: access ? 2 : 1, access, entry: name, assets: [] }),
  );

  const result = await publication(tracking, 'create-document', async (operation) => {
    const bundle = await publishDocument(form, env.DOCUMENTS, target, 'mcp-http', operation);
    return documentReceipt(bundle, env.VIEWER_BASE_URL);
  });
  return rpcResult(id, {
    content: [{ type: 'text', text: shareText(result) }],
    structuredContent: result,
  });
}

// Reject misplaced IDs before entering any handler, including owner commands.
// Only the supported write tools strip this field before their strict validation.
async function prepareCall(
  message: JsonRpcMessage,
  request: Request,
  recovery: Recovery,
  size: number,
): Promise<Response | { input: Record<string, unknown>; tracking?: Tracking }> {
  const { params, ...envelope } = message;
  const { id } = message;
  if (!isRecord(params)) return rpcError(id, INVALID_PARAMS, 'invalid tool call');
  if (hasOperationId(envelope))
    return rpcError(id, INVALID_PARAMS, 'operationId belongs in arguments');
  if (hasDocumentTarget(envelope))
    return rpcError(id, INVALID_PARAMS, 'Management fields belong in arguments');
  if (hasShareLinkFields(envelope))
    return rpcError(id, INVALID_PARAMS, 'Share link fields belong in arguments');
  if (size > MANAGEMENT_BYTES && shareLinkTools.some((tool) => tool.name === params.name))
    return rpcError(id, INVALID_PARAMS, 'share link request exceeds size limit');
  const misplaced = misplacedSiteArgument(params);
  if (misplaced) return rpcError(id, INVALID_PARAMS, misplaced);
  const { arguments: args, ...fields } = params;
  const query = params.name === getPublicationOperationTool.name;
  const generate = params.name === newPublicationOperationIdTool.name;
  const marked = isRecord(args) && Object.hasOwn(args, 'operationId');
  if (!query && !generate && !marked) return { input: params };
  if (new URL(request.url).search || Object.keys(fields).some((k) => k !== 'name' && k !== '_meta'))
    return rpcError(id, INVALID_PARAMS, 'invalid operation parameters');
  if ((query || generate) && size > MANAGEMENT_BYTES)
    return rpcError(id, INVALID_PARAMS, 'operation query exceeds size limit');
  if (generate) {
    const input = newPublicationOperationIdTool.inputSchema.safeParse(
      args === undefined ? {} : args,
    );
    if (!input.success) return rpcError(id, INVALID_PARAMS, 'invalid operation arguments');
    if (recovery.capabilities.mode !== 'write')
      throw new PublishError(ErrorCode.Forbidden, 'publication recovery unavailable');
    const operationId = crypto.randomUUID();
    return rpcResult(id, {
      structuredContent: { operationId },
      content: [{ type: 'text', text: operationId }],
    });
  }
  if (query) {
    const input = getPublicationOperationTool.inputSchema.safeParse(args);
    if (!input.success) return rpcError(id, INVALID_PARAMS, 'invalid operation query');
    const status = await getOperation(recovery, input.data.operationId);
    return rpcResult(id, {
      structuredContent: status,
      content: [{ type: 'text', text: operationSummary(status) }],
    });
  }
  if (!marked || typeof params.name !== 'string' || !publicationTools.has(params.name))
    return rpcError(id, INVALID_PARAMS, 'unsupported publication operation');
  const { operationId, ...rest } = args;
  if (!operationIdSchema.safeParse(operationId).success)
    return rpcError(id, INVALID_PARAMS, 'invalid publication operation');
  return {
    input: { ...fields, arguments: rest },
    tracking: requireTracking(recovery, operationId),
  };
}

/** Internal dispatch only: index.ts authenticates every request before calling. */
export async function handleMcp(
  request: Request,
  env: McpEnv,
  target: PublishTarget,
  recovery: Recovery,
  sites?: SitePublisher,
  owner?: OwnerScope,
): Promise<Response> {
  if (request.method !== 'POST') {
    // Stateless mode: no SSE stream (baseline plan 002 §Phase 1).
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'POST', ...JSON_HEADERS },
    });
  }

  const contentType = request.headers.get('Content-Type') ?? '';
  if (contentType.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    return rpcError(null, INVALID_REQUEST, 'Content-Type must be application/json', 400);
  }

  // Unlike REST, the target is inside the body. Only HTML uploads depend on
  // this read, so discovery and other calls remain independent of its outcome.
  const siteCall = sites
    ? { ...sites, beforeRead: await latestSiteChange(sites.db).catch(() => null) }
    : undefined;
  let message: JsonRpcMessage;
  let size = 0;
  try {
    const parsed = await readMessage(request, mcpMessageLimit(!!sites), (bytes) => {
      size = bytes;
    });
    if (parsed === undefined)
      return rpcError(null, INVALID_REQUEST, 'request body exceeds the transport limit', 413);
    if (Array.isArray(parsed) || !isRecord(parsed)) {
      return rpcError(null, INVALID_REQUEST, 'expected a single JSON-RPC request object', 400);
    }
    message = parsed;
  } catch {
    return rpcError(null, PARSE_ERROR, 'invalid JSON', 400);
  }

  const method = typeof message.method === 'string' ? message.method : null;
  const isNotification = message.id === undefined;

  // Notifications never receive a response body (JSON-RPC semantics).
  if (isNotification) {
    return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store' } });
  }

  switch (method) {
    case 'initialize':
      return rpcResult(message.id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: MCP_SERVER_INFO,
      });

    case 'tools/list':
      return rpcResult(message.id, { tools: listTools(recovery, target, sites, owner) });

    case 'tools/call':
      try {
        const call = await prepareCall(message, request, recovery, size);
        if (call instanceof Response) return call;
        const { input, tracking } = call;
        const args = input.arguments;
        if (
          input.name === listDocumentTool.name ||
          input.name === rollbackDocumentTool.name ||
          (input.name === PUBLISH_MARKDOWN_TOOL_NAME &&
            isRecord(args) &&
            ('documentId' in args || 'revision' in args))
        ) {
          const documents = owner?.documents;
          const invalid = () =>
            rpcError(message.id, INVALID_PARAMS, 'invalid document version arguments');
          if (!documents || !isRecord(args) || new URL(request.url).search) return invalid();
          if (input.name === listDocumentTool.name) {
            const parsed = listDocumentTool.inputSchema.safeParse(args);
            if (!parsed.success || size > MANAGEMENT_BYTES) return invalid();
            const history = await listDocumentVersions(
              documents,
              parsed.data.documentId,
              parsed.data.before,
            );
            return rpcResult(message.id, {
              structuredContent: history,
              content: [
                {
                  type: 'text',
                  text:
                    'Current v' +
                    history.currentVersion +
                    ' · revision ' +
                    history.revision +
                    ' · ' +
                    history.state,
                },
              ],
            });
          }
          if (!tracking || !documents.writable) return invalid();
          const fields = { ...args, operationId: tracking.operationId };
          if (input.name === rollbackDocumentTool.name) {
            const parsed = rollbackDocumentTool.inputSchema.safeParse(fields);
            if (!parsed.success || size > MANAGEMENT_BYTES) return invalid();
            const result = await writeDocument(
              env,
              documents,
              recovery,
              parsed.data,
              async () => parsed.data.version,
              'rollback-document',
              'mcp-http',
            );
            return rpcResult(message.id, {
              structuredContent: result,
              content: [{ type: 'text', text: describeDocumentReceipt(result) }],
            });
          }
          const parsed = publishMarkdownInputSchema
            .extend(documentWriteInput.shape)
            .safeParse(fields);
          if (!parsed.success) return invalid();
          const result = await writeDocument(
            env,
            documents,
            recovery,
            parsed.data,
            async () => {
              const form = new FormData();
              const entry = parsed.data.name ?? 'document.md';
              form.set(
                'document',
                new File([parsed.data.markdown], entry, { type: 'text/markdown' }),
              );
              form.set('manifest', JSON.stringify({ version: 1, entry, assets: [] }));
              return form;
            },
            'update-document',
            'mcp-http',
          );
          return rpcResult(message.id, {
            structuredContent: result,
            content: [{ type: 'text', text: describeDocumentReceipt(result) }],
          });
        }
        const response = await handleOwnerCall(
          message.id,
          input,
          request,
          owner,
          siteCall?.beforeRead ?? null,
          tracking,
        );
        if (response) return response;
        return await handleToolCall(message.id, input, env, target, siteCall, tracking);
      } catch (error) {
        if (error instanceof MissingDocument || error instanceof DocumentConflict)
          return rpcResult(message.id, {
            isError: true,
            content: [{ type: 'text', text: 'Document unavailable or changed.' }],
          });
        if (!(error instanceof PublishError)) throw error;
        return rpcResult(message.id, {
          isError: true,
          content: [{ type: 'text', text: error.code + ': ' + error.message }],
        });
      }

    default:
      return rpcError(message.id, METHOD_NOT_FOUND, `method not found: ${String(method)}`);
  }
}
