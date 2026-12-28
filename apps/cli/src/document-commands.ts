import { isDocumentId } from '@mote/core';
import { ManagementError, type DocumentHistory } from '@mote/protocol';
import { buildBundle } from './bundle.js';
import { defaultConfigPath, resolveConfig } from './config.js';
import { documentVersions, writeDocumentVersion } from './document-client.js';
import {
  documentProject,
  DocumentLinkError,
  projectFile,
  type DocumentLinkRequest,
} from './document-project.js';
import { CliError } from './errors.js';
import { confirm, managementOptions } from './manage.js';
import { recoveryOptions } from './operation-commands.js';
import type { CliIO, RunDeps } from './run.js';
import { terminalText } from './terminal.js';

export const DOCUMENT_HELP = `Markdown documents
  mote <file.md>                          Create a new link even for a linked file
  mote <file.md> --link                   Create and link in .mote/documents.json
  mote <file.md> --update                 Update the verified local target
  mote <file.md> --document <id>          Update once without changing local links
  mote doc list | status <file.md>
  mote doc link <file.md> <id>
  mote doc unlink <file.md> [--if-document <id>]
  mote doc versions <file.md> [--before <n>]
  mote doc rollback <file.md> --version <n>

Use --project <root> for local links. Versions and rollback also accept
--document <id> instead of a file. Updates replace the whole document and
its images for existing readers. Scripts must use --if-revision <n> --yes.
All commands support --json. Use --if-document for scripted unlink.`;
type Options = {
  api?: string;
  project?: string;
  json?: boolean;
  yes?: boolean;
  document?: string;
  update?: boolean;
  before?: string;
  'auth-mode'?: string;
  'if-document'?: string;
  'if-revision'?: string;
  version?: boolean | string;
  'operation-id'?: string;
};

function invalid(): never {
  throw new DocumentLinkError('INVALID_ARGUMENT');
}
function positive(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^[1-9][0-9]*$/.test(value) ||
    !Number.isSafeInteger(Number(value))
  )
    invalid();
  return Number(value);
}
/** @internal */
export function historySummary(history: DocumentHistory) {
  const { id, currentVersion, revision, state, expired, access, items, nextBefore } = history;
  return [
    id + ' · current v' + currentVersion + ' · revision ' + revision,
    state + ' · ' + access.mode + ' · ' + (expired ? 'expired' : (access.expiresAt ?? 'no expiry')),
    ...items.map(
      (v) =>
        'v' +
        v.version +
        ' · ' +
        v.committedAt +
        ' · ' +
        v.bytes +
        ' bytes · ' +
        v.state +
        ' · ' +
        (v.title ?? v.filename ?? ''),
    ),
    ...(nextBefore ? ['More versions with --before ' + nextBefore] : []),
  ]
    .map(terminalText)
    .join('\n');
}
export async function runDocument(
  parts: string[],
  values: Options,
  flags: string[],
  io: CliIO,
  deps: RunDeps,
) {
  try {
    const doc = parts[0] === 'doc';
    const action = doc ? parts[1] : 'update';
    if (
      !action ||
      !(doc ? ['list', 'status', 'link', 'unlink', 'versions', 'rollback'] : ['update']).includes(
        action,
      )
    )
      invalid();
    const online = action === 'versions' || action === 'rollback' || action === 'update';
    const write = online && action !== 'versions';
    const allowed = ['api', 'json', 'project'];
    if (online) allowed.push('auth-mode', 'document');
    if (write) allowed.push('yes', 'if-revision', 'operation-id');
    if (action === 'update') allowed.push('update');
    if (action === 'unlink') allowed.push('if-document');
    if (action === 'versions') allowed.push('before');
    if (action === 'rollback') allowed.push('version');
    if (
      flags.some((f) => !allowed.includes(f)) ||
      flags.length !== new Set(flags).size ||
      (values.document !== undefined && !isDocumentId(values.document)) ||
      (values.document !== undefined && values.update)
    )
      invalid();
    const input = doc ? parts[2] : parts[0] === 'publish' ? parts[1] : parts[0];
    if (
      doc
        ? parts.length !== (action === 'list' || values.document ? 2 : action === 'link' ? 4 : 3)
        : parts.length !== (parts[0] === 'publish' ? 2 : 1) ||
          !input ||
          ['login', 'mcp', 'site', 'auth', 'access', 'operation'].includes(input)
    )
      invalid();
    if (action === 'update' && (!input || !/[.](md|markdown)$/i.test(input))) invalid();
    const projectRoot = values.project ?? process.cwd();
    const interactive =
      !!(deps.interactive ?? (process.stdin.isTTY && io.stderrIsTTY)) && !values.json;
    if (!projectRoot) invalid();
    const file = input && !values.document ? projectFile(projectRoot, input) : '';
    const configPath = deps.configPath ?? defaultConfigPath(deps.env ?? process.env);
    const config = await resolveConfig({
      api: values.api,
      authMode: values['auth-mode'],
      env: deps.env,
      configPath,
      store: deps.store,
    });
    const local = (request: DocumentLinkRequest) =>
      documentProject(request, { ...config, configPath });
    const output = (value: object, text?: string) =>
      io.stdout(values.json ? JSON.stringify(value) : (text ?? JSON.stringify(value, null, 2)));
    if (action === 'list') {
      output(await local({ action, projectRoot }));
      return 0;
    }
    if (action === 'link') {
      output(await local({ action, projectRoot, file, documentId: parts[3]! }));
      return 0;
    }
    let id = values.document;
    if (!id) {
      const status = await local({ action: 'status', projectRoot, file });
      if (action === 'status') {
        output(status);
        return 0;
      }
      if (action === 'unlink') {
        const expected =
          values['if-document'] ??
          (interactive && 'status' in status && status.status === 'linked'
            ? status.documentId
            : undefined);
        if (!expected) throw new CliError('Verify the document ID and use --if-document <id>.');
        output(await local({ action, projectRoot, file, ifDocumentId: expected }));
        return 0;
      }
      if (
        !('status' in status) ||
        status.status !== 'linked' ||
        (action === 'update' && !status.fileExists)
      )
        throw new CliError(
          'A verified local document link is required. Check mote doc status and link the verified ID.',
        );
      id = status.documentId;
    }
    const revision =
      values['if-revision'] === undefined ? undefined : positive(values['if-revision']);
    const version = action === 'rollback' ? positive(values.version) : undefined;
    const before = values.before === undefined ? undefined : positive(values.before);
    if (write && (!interactive || values.yes) && !(revision && values.yes))
      throw new CliError('Review mote doc versions, then provide --if-revision <n> --yes.');
    const options = {
      ...(await managementOptions({ ...values, api: config.apiUrl }, deps)),
      recovery: recoveryOptions(values, io, deps),
    };
    const history = await documentVersions(options, id, before);
    if (!write) {
      output(history, historySummary(history));
      return 0;
    }
    if (revision !== undefined && revision !== history.revision)
      throw new CliError('Document changed. Review its current revision first.');
    if (version === history.currentVersion) throw new CliError('This version is already current.');
    if (!values.yes) {
      const message = [
        options.apiUrl + ' · ' + id + ' · ' + (history.currentTitle ?? ''),
        'Current v' +
          history.currentVersion +
          ' · revision ' +
          history.revision +
          ' · ' +
          history.access.mode +
          ' · ' +
          (history.expired ? 'expired ' : '') +
          (history.access.expiresAt ?? 'no expiry'),
        version
          ? 'Restore v' + version + ' including its images?'
          : 'Replace the entire document and images at this URL for existing readers?',
        'Continue [y/N]',
      ]
        .map(terminalText)
        .join('\n');
      if (!(await (deps.confirmManagement ?? confirm)(message, io)))
        throw new CliError('Document change cancelled.');
    }
    const result = await writeDocumentVersion(
      options,
      history,
      history.revision,
      version ?? (await buildBundle(input!)),
    );
    output(
      result,
      result.url +
        ' · v' +
        result.previousVersion +
        ' → v' +
        result.version +
        ' · revision ' +
        result.revision +
        '\nAccess ' +
        result.access.mode +
        ' · ' +
        (result.access.expiresAt ?? 'no expiry') +
        '\nOperation ' +
        result.operationId,
    );
    return 0;
  } catch (error) {
    const failure =
      error instanceof DocumentLinkError ||
      error instanceof CliError ||
      error instanceof ManagementError
        ? error
        : new CliError(
            'Cannot verify document command or result. Check pending operations before retrying.',
          );
    const code = 'code' in failure ? failure.code : 'DOCUMENT_ERROR';
    io.stderr(
      values.json
        ? JSON.stringify({ error: { code, message: failure.message } })
        : terminalText(failure.message),
    );
    return 1;
  }
}
