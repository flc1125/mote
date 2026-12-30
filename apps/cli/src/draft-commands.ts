import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { isSiteId } from '@mote/core';
import { draftSummary, ManagementError, type DraftList } from '@mote/protocol';
import { recoveryOptions } from './operation-commands.js';
import { OperationError } from './operation-client.js';
import { requestDraft } from './draft-client.js';
import { confirm, managementFailure, managementOptions, ManagementPromptError } from './manage.js';
import type { CliIO, RunDeps } from './run.js';
import { buildSiteBundle, SiteBundleError } from './site-bundle.js';
import { terminalText } from './terminal.js';

export const DRAFT_HELP = `Private Site drafts (owner OAuth):
  mote <html-file | directory> --site <site-id> --draft [--json]
  mote site drafts <site-id> [--before <version>] [--json]
  mote site promote <site-id> --version <n>
  mote site discard <site-id> --version <n>

Saving leaves the live site unchanged. Promotion replaces the entire site.
Review the selected draft and revision before confirming. For non-interactive
promotion or discard, also supply --if-revision <r> --yes --json.`;

interface Options {
  project?: string;
  'operation-id'?: string;
  api?: string;
  'auth-mode'?: string;
  json?: boolean;
  yes?: boolean;
  'if-revision'?: string;
  before?: string;
  version?: string | boolean;
  draft?: boolean;
  site?: string[];
  verbose?: boolean;
}

// Locate the command before the strict parse. Only version selectors
// consume a value after --version. The short -v always prints the CLI version.
export function selectsDraftVersion(argv: string[], options: ParseArgsOptionsConfig) {
  if ((!argv.includes('site') && !argv.includes('doc')) || argv.includes('-v')) return false;
  const {
    positionals: [group, action],
  } = parseArgs({
    args: argv,
    strict: false,
    allowPositionals: true,
    options: { ...options, version: { type: 'string' } },
  });
  return (
    (group === 'site' && (action === 'promote' || action === 'discard')) ||
    (group === 'doc' && action === 'rollback')
  );
}

function invalid(): never {
  throw new ManagementError('INVALID_ARGUMENT');
}

function positive(input: unknown): number {
  if (
    typeof input !== 'string' ||
    !/^[1-9]\d*$/.test(input) ||
    !Number.isSafeInteger(Number(input))
  )
    invalid();
  return Number(input);
}

function describeItem(item: DraftList['items'][number]) {
  return [
    'v' + item.version + ' (' + item.deploymentId + ')',
    item.savedAt,
    'based on v' + item.baseVersion,
    item.fileCount + ' files, ' + item.bytes + ' bytes',
    item.stale ? 'stale' : null,
    item.cleanupPending ? 'cleanup pending' : null,
    'actions: ' + (item.actions.join(', ') || 'none'),
  ]
    .filter(Boolean)
    .join(' · ');
}

function readerAccessExpired(page: DraftList) {
  return (
    page.expired ||
    (page.access.expiresAt !== null && Date.parse(page.access.expiresAt) <= Date.now())
  );
}

function describeSite(page: DraftList, expired = readerAccessExpired(page)) {
  return [
    'Site ' + page.siteId + ' (revision ' + page.revision + ')',
    'Live v' + page.liveVersion + ' · ' + page.url,
    page.customUrl,
    'Access: ' +
      page.state +
      ', ' +
      page.access.mode +
      ', expires ' +
      (page.access.expiresAt ?? 'never'),
    expired ? 'Warning: expired. Readers cannot access the Site.' : null,
    page.access.mode === 'pending' ? 'Warning: readers are blocked until a password is set.' : null,
  ]
    .filter(Boolean)
    .join('\n');
}

async function execute(
  parts: string[],
  values: Options,
  flags: string[],
  io: CliIO,
  deps: RunDeps,
) {
  const [group, action, id] = parts;
  const allowed = ['json', 'api', 'auth-mode'];
  if (values.draft || action === 'promote') allowed.push('operation-id', 'project');
  if (values.draft) allowed.push('draft', 'site', 'verbose');
  else if (action === 'drafts') allowed.push('before');
  else allowed.push('version', 'if-revision', 'yes');
  if (flags.some((name) => !allowed.includes(name)) || new Set(flags).size !== flags.length)
    invalid();

  if (values.draft) {
    const siteId = values.site?.[0];
    const path =
      group === 'publish' && parts.length === 2
        ? action
        : parts.length === 1 && !['mcp', 'auth', 'login', 'publish'].includes(group ?? '')
          ? group
          : undefined;
    if (!isSiteId(siteId) || !path) invalid();
    const options = await managementOptions(values, deps);
    const bundle = await buildSiteBundle(path);
    if (!values.json && (values.verbose || io.stderrIsTTY)) {
      io.stderr(
        'Saving a private draft: ' +
          bundle.files.length +
          ' files, ' +
          bundle.totalBytes +
          ' bytes',
      );
      for (const path of bundle.excluded) io.stderr('Excluded: ' + terminalText(path));
    }
    return requestDraft(
      { ...options, recovery: recoveryOptions(values, io, deps) },
      { action: 'save-draft', id: siteId, bundle },
    );
  }

  if (group !== 'site' || parts.length !== 3 || !isSiteId(id)) invalid();
  const list = { kind: 'site', id, action: 'list-drafts' } as const;
  if (action === 'drafts') {
    const before = values.before === undefined ? undefined : positive(values.before);
    return requestDraft(await managementOptions(values, deps), { ...list, before });
  }

  if (action !== 'promote' && action !== 'discard') invalid();
  const version = positive(values.version);
  let revision = values['if-revision'] === undefined ? undefined : positive(values['if-revision']);
  const interactive = deps.interactive ?? !!(process.stdin.isTTY && io.stderrIsTTY);
  if ((!interactive || values.json || values.yes) && !(values.json && values.yes && revision))
    throw new ManagementPromptError(
      'CONFIRMATION_REQUIRED',
      'Review site drafts, then supply --if-revision <r> --yes --json.',
    );

  const options = await managementOptions(values, deps);
  let before: number | undefined;
  while (true) {
    const page = await requestDraft(options, { ...list, before });
    if (page.status !== 'drafts') throw new ManagementError('RESULT_UNKNOWN');
    revision ??= page.revision;
    if (revision !== page.revision) throw new ManagementError('REVISION_CONFLICT');
    const item = page.items.find((candidate) => candidate.version === version);
    if (!item) {
      if (!page.nextBefore || version >= page.nextBefore)
        throw new ManagementError('TARGET_UNAVAILABLE');
      before = page.nextBefore;
      continue;
    }
    if (item.cleanupPending) throw new ManagementError('STATE_CONFLICT');
    if (action === 'promote') {
      if (item.stale || item.baseVersion !== page.liveVersion)
        throw new ManagementError('DRAFT_STALE');
      if (page.state !== 'active') throw new ManagementError('STATE_CONFLICT');
    }
    if (!item.actions.includes(action)) throw new ManagementError('FORBIDDEN');
    if (!values.yes) {
      const ask = async (expired: boolean) => {
        const message = [
          terminalText(options.apiUrl),
          describeSite(page, expired),
          'Selected draft ' + describeItem(item),
          action === 'promote'
            ? 'Replace the entire live site with this draft, keeping reader settings? [y/N]'
            : 'Permanently discard this unpublished draft? [y/N]',
        ].join('\n');
        if (!(await (deps.confirmManagement ?? confirm)(message, io)))
          throw new ManagementPromptError('CANCELLED');
      };
      const expired = readerAccessExpired(page);
      await ask(expired);
      if (action === 'promote' && !expired && readerAccessExpired(page)) await ask(true);
    }
    const target = {
      kind: 'site',
      id,
      version,
      revision,
      deploymentId: item.deploymentId,
    } as const;
    return requestDraft(
      action === 'promote' ? { ...options, recovery: recoveryOptions(values, io, deps) } : options,
      action === 'promote'
        ? { ...target, action: 'promote-draft' }
        : { ...target, action: 'discard-draft', confirmDeploymentId: item.deploymentId },
    );
  }
}

export async function runDraft(
  parts: string[],
  values: Options,
  flags: string[],
  io: CliIO,
  deps: RunDeps,
) {
  try {
    const result = await execute(parts, values, flags, io, deps);
    if (values.json) io.stdout(JSON.stringify(result));
    else if (result.status === 'drafts') {
      const lines = [describeSite(result)];
      if (!result.items.length) lines.push('No drafts on this page.');
      for (const item of result.items) {
        lines.push(describeItem(item));
        if (item.previewUrl) lines.push('Owner preview: ' + item.previewUrl);
      }
      if (result.nextBefore) lines.push('Next page: --before ' + result.nextBefore);
      io.stdout(lines.join('\n'));
    } else
      io.stdout(
        draftSummary(result) + (result.operationId ? '\nOperation: ' + result.operationId : ''),
      );
    return 0;
  } catch (error) {
    if (
      error instanceof SiteBundleError ||
      (values.draft && error instanceof ManagementError && error.code === 'INVALID_ARGUMENT')
    ) {
      const code = error instanceof SiteBundleError ? error.reason : error.code;
      const message =
        error instanceof SiteBundleError
          ? terminalText(error.message)
          : 'Use mote <html-file | directory> --site <site-id> --draft. Omit subdomain, password and expiration options.';
      io.stderr(values.json ? JSON.stringify({ error: { code, message } }) : 'error: ' + message);
      return 1;
    }
    if (error instanceof OperationError) {
      const { code, message } = error;
      io.stderr(values.json ? JSON.stringify({ error: { code, message } }) : 'error: ' + message);
      return 1;
    }
    return managementFailure(io, !!values.json, error);
  }
}
