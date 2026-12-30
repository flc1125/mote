import {
  buildBundle,
  buildSiteBundle,
  publishSite,
  CliError,
  publishBundle,
  documentVersions,
  writeDocumentVersion,
  resolveConfig,
  prepareAuth,
  defaultCredentialStore,
} from '@mote/cli';
import { shareText, type AccessReceipt } from '@mote/protocol';
import {
  extractLocalImageReferences,
  MAX_MARKDOWN_BYTES,
  SITE_ENTRY,
  validSiteContent,
  validateSiteSize,
} from '@mote/core';
import type { SiteBundle, Bundle, CliConfig, AuthHeaders, PublishClientOptions } from '@mote/cli';

/**
 * Thin adapter over the CLI's publish pipeline (baseline §43): the MCP
 * server never implements its own upload logic — it reuses the exact same
 * buildBundle / publishBundle / resolveConfig the CLI uses.
 */
export interface McpDeps {
  /** Use the same isolated profile as resolveConfig in embedded clients. */
  projectConfigPath?: string;
  buildBundle: typeof buildBundle;
  buildSiteBundle: typeof buildSiteBundle;
  publishSite: typeof publishSite;
  publishBundle: typeof publishBundle;
  resolveConfig: typeof resolveConfig;
  prepareAuth: (config: CliConfig) => Promise<AuthHeaders>;
  fetchImpl?: typeof fetch;
}

export const realDeps: McpDeps = {
  buildSiteBundle,
  publishSite,
  buildBundle,
  publishBundle,
  resolveConfig,
  prepareAuth: (config) => prepareAuth(config, defaultCredentialStore()),
};

// Type aliases (not interfaces) so results get implicit index signatures and
// stay assignable to the MCP SDK's structuredContent: { [x: string]: unknown }.
export type PublishMarkdownResult = {
  access?: AccessReceipt['access'];
  generatedPassword?: string;
  shareUrl?: string;
  shareLinkExpiresAt?: string | null;
  operationId?: string;
  id: string;
  url: string;
};

export type PublishFileResult = PublishMarkdownResult & {
  markdownBytes: number;
  assetCount: number;
  totalBytes: number;
};

export type Tracking = {
  operationId?: string;
  projectRoot?: string;
  documentId?: string;
  revision?: number;
};

async function sendMarkdown(
  deps: McpDeps,
  options: PublishClientOptions,
  bundle: Bundle,
  tracking?: Tracking,
) {
  if (tracking?.documentId === undefined && tracking?.revision === undefined)
    return deps.publishBundle(options, bundle);
  const { documentId, revision, operationId } = tracking;
  if (!documentId || !revision || !operationId || options.access)
    throw new CliError(
      'Updates require documentId, revision and operationId without access changes.',
    );
  const history = await documentVersions(options, documentId);
  return writeDocumentVersion(options, history, revision, bundle);
}

export async function publishOptions(
  deps: McpDeps,
  tracking: Tracking = {},
): Promise<PublishClientOptions> {
  const config = await deps.resolveConfig();
  // This is the same noninteractive path as CLI publish: never opens a browser.
  const auth = await deps.prepareAuth(config);
  return {
    apiUrl: config.apiUrl,
    authMode: auth.mode,
    headers: auth.headers,
    fetchImpl: deps.fetchImpl,
    recovery: {
      configPath: deps.projectConfigPath,
      projectRoot: tracking.projectRoot,
      operationId: tracking.operationId,
    },
  };
}

/**
 * Publishes raw Markdown content (no local files; remote images only).
 * `name` becomes the entry name in the manifest and the page-title fallback.
 */
export async function publishMarkdown(
  markdown: string,
  name: string,
  deps: McpDeps,
  access?: PublishClientOptions['access'],
  tracking?: Tracking,
): Promise<PublishMarkdownResult> {
  const markdownBytes = new TextEncoder().encode(markdown);
  if (markdownBytes.length > MAX_MARKDOWN_BYTES) {
    throw new CliError(
      `markdown is ${markdownBytes.length} bytes, limit is ${MAX_MARKDOWN_BYTES} (2 MB)`,
    );
  }

  if (tracking?.documentId !== undefined && extractLocalImageReferences(markdown).length)
    throw new CliError('Use publish_markdown_file to include all local images in the replacement.');
  const options = await publishOptions(deps, tracking);
  if (access) options.access = access;
  const bundle: Bundle = {
    entryName: name,
    markdownBytes,
    manifest: { version: 1, entry: name, assets: [] },
    assets: [],
    totalBytes: markdownBytes.length,
  };
  return sendMarkdown(deps, options, bundle, tracking);
}

/**
 * Publishes a local Markdown file through the CLI's AST asset scanning
 * chain: local images are collected, validated, deduped and uploaded.
 */
export async function publishMarkdownFile(
  path: string,
  noAssets: boolean,
  deps: McpDeps,
  access?: PublishClientOptions['access'],
  tracking?: Tracking,
): Promise<PublishFileResult> {
  const options = await publishOptions(deps, tracking);
  if (access) options.access = access;
  const bundle = await deps.buildBundle(path, { noAssets });
  if (noAssets && tracking?.documentId)
    throw new CliError('Document updates require all referenced local images.');
  const result = await sendMarkdown(deps, options, bundle, tracking);
  return {
    ...result,
    markdownBytes: bundle.markdownBytes.length,
    assetCount: bundle.assets.length,
    totalBytes: bundle.totalBytes,
  };
}

type SiteInput = { html: string } | { path: string; kind: 'file' | 'directory' };

export function htmlBundle(html: string): SiteBundle {
  const bytes = new TextEncoder().encode(html);
  const size = validateSiteSize([bytes.length]);
  if (!size.ok) throw new CliError('BUNDLE_TOO_LARGE: ' + size.issues.join(', '));
  if (!validSiteContent(SITE_ENTRY, bytes)) throw new CliError('Invalid HTML content');
  const entry = { path: SITE_ENTRY, field: 'file_0' };
  return {
    manifest: { version: 1, entry: SITE_ENTRY, files: [entry] },
    files: [{ ...entry, contentType: 'text/html', bytes }],
    totalBytes: bytes.length,
    excluded: [],
  };
}

export async function publishSiteInput(
  input: SiteInput & Tracking & { subdomain?: string; access?: PublishClientOptions['access'] },
  siteId: string | undefined,
  deps: McpDeps,
  report?: (message: string) => Promise<void>,
) {
  if (input.subdomain !== undefined && siteId !== undefined)
    throw new Error('subdomain and siteId are mutually exclusive');
  const options = await publishOptions(deps, input);
  if (input.access) options.access = input.access;
  const bundle =
    'html' in input ? htmlBundle(input.html) : await deps.buildSiteBundle(input.path, input.kind);
  const exclusions = 'Excluded paths: ' + JSON.stringify(bundle.excluded);
  await report?.(`${bundle.files.length} files, ${bundle.totalBytes} bytes. ${exclusions}`);
  const result =
    input.subdomain === undefined
      ? await deps.publishSite(options, bundle, siteId)
      : await deps.publishSite(options, bundle, undefined, input.subdomain);
  const content = [{ type: 'text' as const, text: shareText(result) }];
  if (bundle.excluded.length) content.push({ type: 'text', text: exclusions });
  return {
    content,
    structuredContent: { ...result },
  };
}
