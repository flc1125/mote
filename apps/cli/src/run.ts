import { operationIdSchema, shareDeadline } from '@mote/protocol';
import { randomUUID } from 'node:crypto';
import { DOCUMENT_HELP, runDocument } from './document-commands.js';
import { documentProject, projectFile, DocumentLinkError } from './document-project.js';
import { requireDocumentUpdates } from './document-client.js';
import {
  isOperationCommand,
  OPERATION_HELP,
  operationFailure,
  recoveryOptions,
  runOperation,
} from './operation-commands.js';
import {
  isLocalSiteCommand,
  localSiteFailure,
  LOCAL_SITE_HELP,
  runLocalSite,
} from './site-commands.js';
import { SiteProjectError } from './site-project.js';
import { MANAGEMENT_HELP, runManagement, shareLinkDelivery } from './manage.js';
import { DRAFT_HELP, runDraft, selectsDraftVersion } from './draft-commands.js';
import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import packageJson from '../package.json' with { type: 'json' };

import { isSiteId, siteAlias } from '@mote/core';
import { buildBundle } from './bundle.js';
import { buildSiteBundle } from './site-bundle.js';
import { promptPassword, readPasswordLine } from './password.js';
import type { PublicationAccess, PublishResponse, SitePublishResult } from './client.js';
import { publishBundle, publishSite } from './client.js';
import { DEFAULT_API_URL, resolveConfig } from './config.js';
import { CliError } from './errors.js';
import { authStatus, defaultCredentialStore, prepareAuth } from './auth/manager.js';
import { login } from './auth/oauth.js';
import type { copyLink, openBrowser } from './terminal-actions.js';
import {
  loginInteraction,
  terminalColorEnabled,
  terminalFields,
  terminalText,
  terminalTitle,
} from './terminal.js';
import type { LoginInput } from './terminal.js';
import type { CredentialStore } from './auth/store.js';
import { apiOrigin } from './auth/urls.js';

export const CLI_VERSION = packageJson.version;

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  stdoutIsTTY?: boolean;
  stderrIsTTY?: boolean;
}

export interface RunDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  configPath?: string;
  store?: CredentialStore;
  interactive?: boolean;
  confirmManagement?: (message: string, io: CliIO) => Promise<boolean>;
  openBrowser?: typeof openBrowser;
  copyLink?: typeof copyLink;
  input?: LoginInput;
  passwordInput?: AsyncIterable<Uint8Array>;
  loginImpl?: typeof login;
  startMcp?: () => Promise<void>;
}

const USAGE = `mote — Publish Markdown documents and static sites.

Usage:
  mote <markdown-file> [options]
  mote publish <markdown-file> [options]
  mote doc list|status|link|unlink|versions|rollback  Manage Markdown links (see mote doc --help)
  mote <html-file> [options]        Publish one file as index.html
  mote <directory> [options]        Publish a directory with a root index.html
  mote operation pending|status|forget  Check or forget a private operation (see mote operation --help)
  mote site check <path>           Check HTML and CSS references offline
  mote site status|link|unlink     Manage a local association (see mote site --help)
  mote site drafts|promote|discard Manage private drafts (see mote site --help)
  mote site subdomain <action>      Check, bind or detach a site name
  mote access <action>              Manage passwords, share links, sessions and expiry
  mote mcp                          Start the local MCP server over stdio
  mote login [--api <url>] [login options]
  mote auth login [--no-browser] [--client-id <id>] [--credential-store keyring|file]
  mote auth status [--offline] [--json]
  mote auth logout [--json]

Options:
  --api <url>                 API origin (overrides environment and configuration)
  --token <token>             Publish token (env: MOTE_TOKEN)
  --auth-mode <mode>          token | oauth | service (env: MOTE_AUTH_MODE)
  --json                      Machine-readable output (document or site)
  --operation-id <uuid-v4>    Require recovery for this publication, save or promotion
  --project <root>            Identify this project in pending records (default: working directory)
  --site <site-id>            Replace an existing site with this HTML file or directory
  --link                      Create and remember a new Markdown document
  --update                    Update the verified Markdown link
  --document <id>             Update one known document without changing local links
  --draft                     With --site, save a private draft and leave the live site unchanged
  --subdomain <name>          Request a subdomain for a new site (exclusive with --site)
  --password                  Prompt privately twice for a new publication
  --password-stdin            Read one password line from redirected stdin
  --generate-password         Generate and show a password once (interactive terminal only)
  --share-link                Issue a one-click link with --password or --generate-password
  --share-link-expires-in <duration>  Limit the link separately, e.g. 24h
  --share-link-expires-at <timestamp> Limit the link to an RFC 3339 time with offset or Z
  --lock-until-set            Block access until a password is set in Admin
  --expires-in <duration>     Expire after e.g. 30m, 24h or 7d
  --expires-at <timestamp>    Expire at an RFC 3339 time with offset or Z
  --no-assets                 Do not upload local images (Markdown only)
  --verbose                   Show progress even when stderr is redirected
  -h, --help                  Show this help
  -v, --version               Show version

Login options (interactive terminal required):
  --no-browser                Manual link mode without keyboard actions
  --client-id <id>            Existing public OAuth client; otherwise register one
  --callback-port <port>      Registered loopback port (default: temporary port)
  --credential-store <store>  keyring (default) or explicit private file

Status options:
  --offline                   Cached state only, not online verification

Machine mode requires MOTE_SERVICE_API_URL, MOTE_SERVICE_CLIENT_ID,
and MOTE_SERVICE_CLIENT_SECRET. Credentials are never sent across redirects.

Login displays an authorization link. Press o to open it or c to copy it.
The instance is remembered after credentials are saved.
Login API: --api > ${DEFAULT_API_URL}; ignores environment, config apiUrl and remembered instance.
Other commands API priority: --api > MOTE_API_URL > config apiUrl > remembered instance > ${DEFAULT_API_URL}.
Explicit auth-mode settings still apply. Use --auth-mode oauth for OAuth login.
`;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 'B';
  for (const next of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = next;
  }
  return `${value.toFixed(1)} ${unit}`;
}

function accessSummary({
  access,
  generatedPassword,
  shareUrl,
  shareLinkExpiresAt,
}: PublishResponse | SitePublishResult) {
  if (!access) return '';
  return (
    '\nAccess: ' +
    (access.mode === 'pending' ? 'locked until set in Admin' : access.mode) +
    '\nExpires: ' +
    (access.expiresAt ?? 'never') +
    (generatedPassword ? '\nPassword (shown once): ' + terminalText(generatedPassword) : '') +
    (shareUrl ? '\n' + shareLinkDelivery(shareUrl, shareLinkExpiresAt) : '')
  );
}
function extractPublishInput(positionals: string[]): string {
  const [first, second, ...rest] = positionals;
  if (first === 'publish') {
    if (second && rest.length === 0) return second;
    throw new CliError('usage: mote publish <markdown-file | html-file | directory>');
  }
  if (first && second === undefined) return first;
  throw new CliError('usage: mote <markdown-file | html-file | directory> (try --help)');
}

const cliOptions = {
  link: { type: 'boolean' },
  update: { type: 'boolean' },
  document: { type: 'string' },
  'if-document': { type: 'string' },
  'operation-id': { type: 'string' },
  project: { type: 'string' },
  directory: { type: 'string' },
  'if-site': { type: 'string' },
  yes: { type: 'boolean' },
  'if-revision': { type: 'string' },
  api: { type: 'string' },
  token: { type: 'string' },
  'auth-mode': { type: 'string' },
  'client-id': { type: 'string' },
  'callback-port': { type: 'string' },
  'credential-store': { type: 'string' },
  'no-browser': { type: 'boolean', default: false },
  offline: { type: 'boolean', default: false },
  json: { type: 'boolean', default: false },
  verbose: { type: 'boolean', default: false },
  password: { type: 'boolean', multiple: true },
  'password-stdin': { type: 'boolean', multiple: true },
  'generate-password': { type: 'boolean', multiple: true },
  'share-link': { type: 'boolean' },
  'share-link-expires-in': { type: 'string' },
  'share-link-expires-at': { type: 'string' },
  'lock-until-set': { type: 'boolean', multiple: true },
  'expires-at': { type: 'string', multiple: true },
  'expires-in': { type: 'string', multiple: true },
  site: { type: 'string', multiple: true },
  draft: { type: 'boolean' },
  before: { type: 'string' },
  subdomain: { type: 'string', multiple: true },
  'no-assets': { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
} as const;

/**
 * Runs the CLI. Returns the exit code instead of calling process.exit so it
 * stays testable; the entry point maps it to process.exitCode.
 */
export async function run(argv: string[], io: CliIO, deps: RunDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  let parsing = true;
  try {
    if (
      argv.some((v) => /^--(?:password|password-stdin|generate-password|lock-until-set)=/.test(v))
    )
      throw new CliError('Never pass a password on the command line');
    const targetVersion = selectsDraftVersion(argv, cliOptions);
    const { values, positionals, tokens } = parseArgs({
      tokens: true,
      args: argv,
      allowPositionals: true,
      options: {
        ...cliOptions,
        version: targetVersion ? { type: 'string' } : { type: 'boolean', short: 'v' },
      },
    });

    parsing = false;
    const isMcp = positionals[0] === 'mcp';
    const management = positionals[0] === 'site' || positionals[0] === 'access';
    if (
      values.help ||
      (positionals[0] === 'doc' && positionals.length === 1 && argv.length === 1)
    ) {
      if (positionals[0] === 'operation') io.stdout(OPERATION_HELP);
      else if (positionals[0] === 'doc') io.stdout(DOCUMENT_HELP);
      else if (positionals[0] === 'site')
        io.stdout([LOCAL_SITE_HELP, DRAFT_HELP, MANAGEMENT_HELP].join('\n\n'));
      else if (management) io.stdout(MANAGEMENT_HELP);
      else if (isMcp)
        io.stdout(
          'Usage: mote mcp\nStart the local MCP server over stdio. Run mote login separately or configure the environment.',
        );
      else io.stdout(USAGE);
      return 0;
    }
    if (values.version === true) {
      io.stdout(CLI_VERSION);
      return 0;
    }
    const flags = tokens.filter((t) => t.kind === 'option').map((t) => t.name);
    if (
      positionals[0] === 'doc' ||
      values.update ||
      values.document !== undefined ||
      values['if-document'] !== undefined
    )
      return runDocument(positionals, values, flags, io, deps);
    if (
      values.link &&
      (flags.length !== new Set(flags).size ||
        flags.some(
          (f) =>
            ![
              'link',
              'json',
              'verbose',
              'api',
              'auth-mode',
              'operation-id',
              'project',
              'password',
              'password-stdin',
              'generate-password',
              'share-link',
              'share-link-expires-in',
              'share-link-expires-at',
              'lock-until-set',
              'expires-in',
              'expires-at',
            ].includes(f),
        ) ||
        ['auth', 'login', 'site', 'operation', 'mcp', 'access', 'doc'].includes(
          positionals[0] ?? '',
        ))
    )
      throw new CliError('Use --link only for a new Markdown document.');
    if (isOperationCommand(positionals)) return runOperation(positionals, values, flags, io, deps);
    if (isLocalSiteCommand(positionals)) return runLocalSite(positionals, values, flags, io, deps);
    if (
      values['operation-id'] !== undefined &&
      (!operationIdSchema.safeParse(values['operation-id']).success ||
        flags.length !== new Set(flags).size ||
        ['login', 'auth', 'mcp'].includes(positionals[0] ?? ''))
    )
      throw new CliError(
        'Use one fresh lowercase UUID v4 with --operation-id on publication, draft save or promotion.',
      );
    if (values.draft || targetVersion || (positionals[0] === 'site' && positionals[1] === 'drafts'))
      return runDraft(positionals, values, flags, io, deps);
    if (values.before !== undefined) throw new CliError('Use --before only with site drafts');
    if (management && positionals.length > 1)
      return runManagement(positionals, values, flags, io, deps);
    if (
      (values.project !== undefined &&
        (!values.project ||
          flags.filter((f) => f === 'project').length !== 1 ||
          ['auth', 'login', 'mcp'].includes(positionals[0] ?? ''))) ||
      values.directory !== undefined ||
      values['if-site'] !== undefined
    )
      throw new CliError('Use local Site options only with site status, link or unlink');
    if (values.yes || values['if-revision'] !== undefined)
      throw new CliError('Use management options with a management command');
    if (isMcp) {
      if (argv.length !== 1)
        throw new CliError(
          'usage: mote mcp (configure the instance and authentication via the environment or mote login)',
        );
      // The stdio server owns stdout and resolves credentials only when a tool runs.
      if (deps.startMcp) await deps.startMcp();
      else await import(new URL('./mcp.js', import.meta.url).href);
      return 0;
    }

    const siteId = values.site?.[0];
    const subdomain = values.subdomain?.[0];
    if (
      values.subdomain &&
      (values.subdomain.length !== 1 ||
        !siteAlias(subdomain) ||
        values.site ||
        positionals[0] === 'auth' ||
        positionals[0] === 'login')
    )
      throw new CliError(
        '--subdomain requires one available name for a new site and cannot be combined with --site',
      );
    if (
      values.site &&
      (values.site.length !== 1 ||
        !isSiteId(siteId) ||
        positionals[0] === 'auth' ||
        positionals[0] === 'login')
    )
      throw new CliError('--site requires one valid site ID and a publish command');
    const methods = [
      values.password,
      values['password-stdin'],
      values['generate-password'],
      values['lock-until-set'],
    ]
      .flat()
      .filter(Boolean);
    const times = [...(values['expires-at'] ?? []), ...(values['expires-in'] ?? [])];
    const share = values['share-link'];
    const shareLinkExpiresIn = values['share-link-expires-in'];
    const shareLinkExpiresAt = values['share-link-expires-at'];
    if (share || shareLinkExpiresIn !== undefined || shareLinkExpiresAt !== undefined) {
      if (
        !share ||
        (!values.password && !values['generate-password']) ||
        flags.length !== new Set(flags).size ||
        (shareLinkExpiresIn !== undefined && shareLinkExpiresAt !== undefined)
      )
        throw new CliError(
          'Use --share-link with --password or --generate-password and at most one share link deadline.',
        );
      if (
        values.json ||
        !io.stdoutIsTTY ||
        !io.stderrIsTTY ||
        !(deps.interactive ?? process.stdin.isTTY)
      )
        throw new CliError(
          'One-click share links require an interactive terminal without --json or redirection.',
        );
    }
    const protect = methods.length + times.length > 0;
    if (
      protect &&
      (methods.length > 1 ||
        times.length > 1 ||
        siteId !== undefined ||
        ['login', 'auth'].includes(positionals[0] ?? ''))
    )
      throw new CliError(
        'Choose one password mode and one expiration option on creation only. Use Admin or mote access for existing links.',
      );
    if (values['generate-password'] && (values.json || !io.stdoutIsTTY))
      throw new CliError(
        'Generated passwords require an interactive terminal. Use --lock-until-set instead.',
      );
    const access: PublicationAccess | undefined = protect
      ? {
          passwordMode:
            values.password || values['password-stdin']
              ? 'provided'
              : values['generate-password']
                ? 'generate'
                : values['lock-until-set']
                  ? 'pending'
                  : 'none',
          expiresIn: values['expires-in']?.[0],
          expiresAt: values['expires-at']?.[0],
          ...(share ? { shareLink: true, shareLinkExpiresIn, shareLinkExpiresAt } : {}),
        }
      : undefined;
    if (access?.shareLink) shareDeadline(access);
    const json = values.json;
    const verbose = values.verbose && !json;

    const store = deps.store ?? defaultCredentialStore(deps.env, deps.configPath);
    const loginAlias = positionals[0] === 'login';
    const isLogin = loginAlias || (positionals[0] === 'auth' && positionals[1] === 'login');
    const config = await resolveConfig({
      // A new login chooses its target independently of saved publishing settings.
      api: values.api ?? (isLogin ? DEFAULT_API_URL : undefined),
      token: values.token,
      authMode: values['auth-mode'],
      env: deps.env,
      configPath: deps.configPath,
      store,
    });
    if (loginAlias || positionals[0] === 'auth') {
      const command = loginAlias ? 'login' : positionals[1];
      if (
        positionals.length !== (loginAlias ? 1 : 2) ||
        !['login', 'status', 'logout'].includes(command ?? '')
      )
        throw new CliError('usage: mote auth login|status|logout');
      if (command === 'login') {
        if (json || !(deps.interactive ?? process.stdin.isTTY))
          throw new CliError(
            'mote auth login requires an interactive terminal and does not support --json',
          );
        if (config.authMode && config.authMode !== 'oauth')
          throw new CliError('login requires OAuth mode; use --auth-mode oauth');
        const callbackPort =
          values['callback-port'] === undefined ? undefined : Number(values['callback-port']);
        if (
          callbackPort !== undefined &&
          (!/^\d+$/.test(values['callback-port']!) ||
            !Number.isInteger(callbackPort) ||
            callbackPort < 1 ||
            callbackPort > 65535)
        )
          throw new CliError('callback port must be an integer from 1 to 65535');
        const backend = values['credential-store'] ?? 'keyring';
        if (backend !== 'file' && backend !== 'keyring')
          throw new CliError('credential store must be keyring or file');
        if (backend === 'file')
          io.stderr(
            'Warning: explicitly using private plaintext credential storage, not a system credential store.',
          );
        io.stderr(terminalTitle('Mote · Sign in', io.stderrIsTTY, env));
        io.stderr(`\n${terminalFields([['Instance', config.apiUrl]])}`);
        const abort = new AbortController();
        let stopInteraction = () => {};
        const cancel = () => {
          stopInteraction();
          abort.abort();
        };
        process.once('SIGINT', cancel);
        process.once('SIGTERM', cancel);
        try {
          await store.locked(apiOrigin(config.apiUrl, true), async () => {
            const credential = await (deps.loginImpl ?? login)(config.apiUrl, {
              fetchImpl: deps.fetchImpl,
              clientId: values['client-id'],
              callbackPort,
              signal: abort.signal,
              onUrl: async (url) => {
                abort.signal.throwIfAborted();
                stopInteraction = loginInteraction(url, {
                  input: deps.input ?? process.stdin,
                  enabled: Boolean(io.stderrIsTTY) && env.TERM !== 'dumb' && !values['no-browser'],
                  color: terminalColorEnabled(io.stderrIsTTY, env),
                  write: io.stderr,
                  cancel,
                  open: deps.openBrowser,
                  copy: deps.copyLink,
                });
              },
              onAuthorized: () => {
                stopInteraction();
                io.stderr('Authorization received. Verifying identity and saving credentials…');
              },
            });
            stopInteraction();
            abort.signal.throwIfAborted();
            if (credential.apiUrl !== apiOrigin(config.apiUrl, true))
              throw new CliError('login credential API does not match requested instance');
            await store.save(credential, backend);
            abort.signal.throwIfAborted();
            try {
              await store.rememberApi(credential.apiUrl);
            } catch {
              throw new CliError(
                `Credentials saved, but the default instance could not be saved. Use --api ${credential.apiUrl}; do not repeat login just to retry publishing.`,
              );
            }
            io.stdout(`\n${terminalTitle('Logged in', io.stdoutIsTTY, env)}\n`);
            io.stdout(
              terminalFields([
                ['Instance', credential.apiUrl],
                ['Identity', credential.identity.email ?? credential.identity.subject ?? 'Unknown'],
                ['Credentials', backend],
              ]),
            );
            io.stdout(`Default instance saved: ${credential.apiUrl}.`);
            const next = await resolveConfig({ env: deps.env, configPath: deps.configPath, store });
            if (apiOrigin(next.apiUrl) !== credential.apiUrl)
              io.stderr(
                `Notice: MOTE_API_URL or config apiUrl still selects ${apiOrigin(next.apiUrl)}. Remove that override or use --api ${credential.apiUrl} when publishing.`,
              );
            if (next.authMode && next.authMode !== 'oauth')
              io.stderr(
                `Notice: your configured auth mode is ${next.authMode}. Use --auth-mode oauth or update that setting to publish with this login.`,
              );
          });
        } catch (error) {
          if (abort.signal.aborted) throw new CliError('OAuth login cancelled');
          throw error;
        } finally {
          stopInteraction();
          process.removeListener('SIGINT', cancel);
          process.removeListener('SIGTERM', cancel);
        }
      } else if (command === 'status') {
        const result = await authStatus(config, store, !values.offline, deps.fetchImpl);
        if (json) io.stdout(JSON.stringify(result));
        else {
          io.stdout(`${terminalTitle('Mote · Authentication', io.stdoutIsTTY, env)}\n`);
          io.stdout(
            terminalFields([
              ['Instance', result.api],
              ['Mode', result.mode],
              ['Check', result.source === 'online' ? 'Online' : 'Offline (not verified)'],
              ['Status', result.state],
              ['Identity', result.identity?.email ?? result.identity?.subject ?? 'Unknown'],
              ['Storage', result.storage ?? 'Not applicable'],
              ['Token expires', result.accessTokenExpiresAt ?? 'Unknown'],
              ['Session expires', result.authorizationSessionExpiresAt ?? 'Unknown'],
            ]),
          );
        }
      } else {
        await store.locked(config.apiUrl, () => store.remove(config.apiUrl));
        const result = {
          api: apiOrigin(config.apiUrl),
          loggedOut: true,
          remoteRevoked: false,
          note: 'Local OAuth credentials removed. Remote authorization and token/service configuration are unchanged.',
        };
        io.stdout(json ? JSON.stringify(result) : result.note);
      }
      return 0;
    }
    const file = extractPublishInput(positionals);
    const input = await lstat(resolve(file)).catch(() => null);
    const isSite = input?.isDirectory() || /\.html?$/i.test(file);
    const projectRoot = values.project ?? process.cwd();
    const local = {
      apiUrl: config.apiUrl,
      authMode: config.authMode,
      configPath: recoveryOptions(values, io, deps).configPath,
    };
    const linkFile = values.link ? projectFile(projectRoot, file) : undefined;
    if (linkFile) await documentProject({ action: 'prepare', projectRoot, file: linkFile }, local);
    if (subdomain !== undefined && !isSite)
      throw new CliError('--subdomain requires an HTML file or site directory');
    if (siteId !== undefined && !isSite)
      throw new CliError('--site requires an HTML file or site directory');
    const auth = await prepareAuth(config, store, deps.fetchImpl);

    const showProgress = !json && (Boolean(io.stderrIsTTY) || verbose);
    const progress = (text: string): void => {
      if (showProgress) io.stderr(text);
    };

    progress(`Scanning ${terminalText(file)}…`);
    if (values['password-stdin'] && !deps.passwordInput && process.stdin.isTTY)
      throw new CliError('Redirect stdin or use --password');
    if (values.password && !io.stderrIsTTY)
      throw new CliError('Use --password-stdin with redirected input');
    const password = values.password
      ? await promptPassword(deps.input ?? process.stdin, io.stderr)
      : values['password-stdin']
        ? await readPasswordLine(deps.passwordInput ?? process.stdin)
        : undefined;
    const options = {
      ...(access ? { access, password } : {}),
      recovery: recoveryOptions(values, io, deps),
      apiUrl: config.apiUrl,
      headers: auth.headers,
      authMode: auth.mode,
      fetchImpl: deps.fetchImpl,
    };
    if (isSite) {
      if (values['no-assets']) throw new CliError('--no-assets is only available for Markdown');
      const site = await buildSiteBundle(file);
      if (showProgress) {
        progress(
          terminalFields([
            ['Files', String(site.files.length)],
            ['Total', formatBytes(site.totalBytes)],
            ['Excluded', String(site.excluded.length)],
          ]),
        );
        for (const path of site.excluded) progress('  ' + terminalText(path));
        progress('Publishing…');
      }
      const result = await publishSite(options, site, siteId, subdomain);
      if (json) io.stdout(JSON.stringify(result));
      else
        io.stdout(
          'Published:\n' +
            (result.customUrl ?? result.url) +
            '\nSite ID: ' +
            result.siteId +
            '\nVersion: ' +
            result.version +
            '\nDeployment: ' +
            result.deploymentId +
            accessSummary(result) +
            (result.operationId ? '\nOperation: ' + result.operationId : ''),
        );
      return 0;
    }
    const bundle = await buildBundle(file, { noAssets: values['no-assets'] });

    if (showProgress) {
      progress('');
      progress(
        terminalFields([
          ['Markdown', formatBytes(bundle.markdownBytes.length)],
          ['Assets', values['no-assets'] ? '0 (skipped)' : String(bundle.assets.length)],
          ['Total', formatBytes(bundle.totalBytes)],
        ]),
      );
      progress('');
      progress('Publishing…');
    }

    if (linkFile) {
      await requireDocumentUpdates(options);
      options.recovery.operationId ??= randomUUID();
    }
    const result = await publishBundle(options, bundle);
    if (linkFile) {
      try {
        await documentProject(
          { action: 'link', projectRoot, file: linkFile, documentId: result.id, createOnly: true },
          local,
        );
      } catch {
        const message =
          'Published successfully but the local link failed. Use mote doc link with this ID. Do not publish again.';
        io.stdout(
          json
            ? JSON.stringify({ ...result, linked: false, linkError: message })
            : result.url + accessSummary(result) + '\n' + result.id + '\n' + message,
        );
        return 1;
      }
    }

    if (json) {
      io.stdout(JSON.stringify(linkFile ? { ...result, linked: true } : result));
    } else {
      io.stdout(
        `Published:\n${result.url}${accessSummary(result)}` +
          (linkFile ? '\nLinked locally.' : '') +
          (result.operationId ? '\nOperation: ' + result.operationId : ''),
      );
    }
    return 0;
  } catch (error) {
    if (
      error instanceof DocumentLinkError ||
      (argv.includes('--link') && argv.includes('--json') && !parsing)
    ) {
      const failure =
        error instanceof DocumentLinkError || error instanceof CliError
          ? error
          : new DocumentLinkError('LOCAL_IO');
      io.stderr(
        argv.includes('--json')
          ? JSON.stringify({
              error: {
                code: 'code' in failure ? failure.code : 'DOCUMENT_ERROR',
                message: terminalText(failure.message),
              },
            })
          : failure.message,
      );
      return 1;
    }
    // A strict parse can fail before dispatch. Locate the command even when
    // global flags precede it, without treating option values as commands.
    const command = parsing
      ? parseArgs({ args: argv, options: cliOptions, allowPositionals: true, strict: false })
          .positionals
      : [];
    if (parsing && isOperationCommand(command))
      return operationFailure(io, argv.includes('--json'));
    if (parsing && isLocalSiteCommand(command))
      return localSiteFailure(
        io,
        argv.includes('--json'),
        command[1] === 'check',
        new SiteProjectError('INVALID_ARGUMENT'),
      );
    if (parsing && argv.some((a) => a.startsWith('--operation-id'))) {
      io.stderr('error: Check --operation-id and the publication command.');
      return 1;
    }
    // Parsing can fail before dispatch. Never reflect raw management arguments.
    if (
      parsing &&
      (command[0] === 'site' || command[0] === 'access' || argv.includes('--draft')) &&
      argv.length > 1
    ) {
      const message =
        'Check the management command and options. Never pass passwords as arguments.';
      io.stderr(
        argv.includes('--json')
          ? JSON.stringify({ error: { code: 'INVALID_ARGUMENT', message } })
          : 'error: ' + message,
      );
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`error: ${terminalText(message)}`);
    return 1;
  }
}
