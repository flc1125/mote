import { readMessage } from './read-message.js';
import { draftScope, ownerTools, managementFailure, type OwnerScope } from './management.js';
import { manageDraft, managePublication, latestSiteChange } from '@mote/storage';
import {
  draftCall,
  draftDescriptor,
  draftSummary,
  draftTools,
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
import { publishDocument, type PublishTarget, PublishError } from './publish.js';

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
): Promise<Response | undefined> {
  const tool = managementTools.find((t) => t.name === params.name);
  const draft = draftTools.find((t) => t.name === params.name);
  const save = params.name === saveHtmlDraftTool.name;
  if (!tool && !draft && !save) return;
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
    const scope = draftScope(owner, draft?.action ?? 'save-draft');
    if (!scope) throw new ManagementError('FORBIDDEN');
    let result;
    if (draft) {
      const input = draftCall(draft, params.arguments);
      if (!input) return rpcError(id, INVALID_PARAMS, 'invalid draft arguments');
      result = await manageDraft(scope, input);
    } else {
      const input = saveHtmlDraftTool.inputSchema.safeParse(params.arguments);
      if (!input.success) return rpcError(id, INVALID_PARAMS, 'invalid HTML draft arguments');
      if (beforeRead === null) throw new ManagementError('RESULT_UNKNOWN');
      result = await saveDraftRequest(
        { html: input.data.html, beforeRead },
        scope,
        input.data.siteId,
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
  params: unknown,
  env: McpEnv,
  target: PublishTarget,
  sites?: SitePublisher & { beforeRead: number | null },
): Promise<Response> {
  if (!isRecord(params)) return rpcError(id, INVALID_PARAMS, 'invalid tool call');
  const misplaced = misplacedSiteArgument(params);
  if (misplaced) return rpcError(id, INVALID_PARAMS, misplaced);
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
    if (sites.beforeRead === null)
      throw new PublishError(ErrorCode.InternalError, 'site state unavailable');
    const result = await publishSiteRequest(
      { html, subdomain, access, beforeRead: sites.beforeRead },
      sites,
      siteId,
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

  const bundle = await publishDocument(form, env.DOCUMENTS, target, 'mcp-http');
  const result = {
    id: bundle.id,
    ...(bundle.access
      ? { access: bundle.access, generatedPassword: bundle.generatedPassword }
      : {}),
    url: `${env.VIEWER_BASE_URL}/${bundle.id}`,
  };
  return rpcResult(id, {
    content: [{ type: 'text', text: shareText(result) }],
    structuredContent: result,
  });
}

/** Internal dispatch only: index.ts authenticates every request before calling. */
export async function handleMcp(
  request: Request,
  env: McpEnv,
  target: PublishTarget,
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
  try {
    const parsed = await readMessage(request, mcpMessageLimit(!!sites));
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
      return rpcResult(message.id, {
        tools: [
          ...ownerTools(owner).map(managementDescriptor),
          ...draftTools.filter((tool) => draftScope(owner, tool.action)).map(draftDescriptor),
          ...(draftScope(owner, 'save-draft') ? [saveHtmlDraftDescriptor] : []),
          PUBLISH_MARKDOWN_TOOL_DESCRIPTOR,
          ...(sites
            ? [sites.aliases.writable ? PUBLISH_HTML_WITH_SUBDOMAIN : PUBLISH_HTML_TOOL_DESCRIPTOR]
            : []),
          ...(target.mode === 'managed' && target.accessEnabled
            ? protectedDescriptors(!!sites, !!sites?.aliases.writable)
            : []),
        ],
      });

    case 'tools/call':
      try {
        const params = message.params;
        if (isRecord(params)) {
          const response = await handleOwnerCall(
            message.id,
            params,
            request,
            owner,
            siteCall?.beforeRead ?? null,
          );
          if (response) return response;
        }
        return await handleToolCall(message.id, message.params, env, target, siteCall);
      } catch (error) {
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
