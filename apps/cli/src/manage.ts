import { createInterface } from 'node:readline/promises';
import { siteAlias } from '@mote/core';
import {
  managementRequest,
  ManagementError,
  managementSummary,
  requestManagement,
  requestShareLink,
  shareLinkRequest,
  type ShareLinkResult,
  type ManagementRequest,
  type PublicationSettings,
} from '@mote/protocol';
import { authMode, defaultCredentialStore, prepareAuth } from './auth/manager.js';
import { resolveConfig } from './config.js';
import { readPasswordLine, promptPassword } from './password.js';
import type { CliIO, RunDeps } from './run.js';
import { terminalText } from './terminal.js';

export const MANAGEMENT_HELP = `Manage existing publications by ID (owner OAuth):
  mote access show <document|site> <id>
  mote access share-link show|revoke <document|site> <id>
  mote access share-link create|rotate <document|site> <id> [--expires-in 24h | --expires-at <timestamp>]
  mote site subdomain check|set <siteId> <name>
  mote site subdomain remove <siteId>
  mote access password set <document|site> <id> [--password-stdin | --generate-password | --lock-until-set]
  mote access password remove <document|site> <id>
  mote access sessions revoke <document|site> <id>
  mote access expiry set <document|site> <id> (--expires-in 7d | --expires-at <timestamp>)
  mote access expiry clear <document|site> <id>

Use --api <origin> to select the instance. Use --json for structured results.
Writes prompt for confirmation. For automation supply --if-revision <n> --yes.
Set a password privately at the prompt or pipe a single line via --password-stdin.
Generated passwords require an interactive terminal and cannot be used with --json.
Creating or rotating a share link requires an interactive terminal and confirmation.
Rotation invalidates the old link and preserves its deadline unless you specify a new one.
Removing a password or renewing a link may restore reader access.`;

interface Options {
  api?: string;
  'auth-mode'?: string;
  json?: boolean;
  yes?: boolean;
  'if-revision'?: string;
  password?: boolean[];
  'password-stdin'?: boolean[];
  'generate-password'?: boolean[];
  'lock-until-set'?: boolean[];
  'expires-in'?: string[];
  'expires-at'?: string[];
}
const passwordFlags = ['password', 'password-stdin', 'generate-password', 'lock-until-set'];
const expiryFlags = ['expires-in', 'expires-at'];
export class ManagementPromptError extends Error {
  constructor(
    readonly code: 'CONFIRMATION_REQUIRED' | 'CANCELLED',
    hint?: string,
  ) {
    super(
      code === 'CANCELLED'
        ? 'Change cancelled.'
        : (hint ??
            'Read the revision with access show, then supply --if-revision <n> --yes for non-interactive writes.'),
    );
  }
}
function invalid(): never {
  throw new ManagementError('INVALID_ARGUMENT');
}

function checkFlags(values: Options, flags: string[], allowed: string[]) {
  if (flags.some((f) => !allowed.includes(f)) || new Set(flags).size !== flags.length) invalid();
  const expected = values['if-revision'];
  if (expected === undefined) return;
  if (!/^[1-9]\d*$/.test(expected) || !Number.isSafeInteger(Number(expected))) invalid();
  return Number(expected);
}

function command(parts: string[], values: Options, flags: string[]) {
  const [group, subject, verb] = parts;
  const allowed = ['api', 'auth-mode', 'json'];
  let input: Record<string, unknown>;
  if (group === 'site' && subject === 'subdomain') {
    const [, , , id, subdomain] = parts;
    if (verb === 'remove' && parts.length === 4)
      input = { kind: 'site', id, action: 'remove-subdomain' };
    else if ((verb === 'set' || verb === 'check') && parts.length === 5)
      input = { kind: 'site', id, action: verb + '-subdomain', subdomain };
    else return invalid();
  } else if (group === 'access' && subject === 'show' && parts.length === 4) {
    input = { action: 'settings', kind: parts[2], id: parts[3] };
  } else if (group === 'access' && parts.length === 5) {
    const target = { kind: parts[3], id: parts[4] };
    if (subject === 'password' && verb === 'set') {
      allowed.push(...passwordFlags);
      if (flags.filter((f) => passwordFlags.includes(f)).length > 1) invalid();
      const action = values['generate-password']
        ? 'generate'
        : values['lock-until-set']
          ? 'lock'
          : 'password';
      input = { ...target, action };
    } else if (subject === 'password' && verb === 'remove')
      input = { ...target, action: 'remove-password' };
    else if (subject === 'sessions' && verb === 'revoke') input = { ...target, action: 'revoke' };
    else if (subject === 'expiry' && verb === 'clear')
      input = { ...target, action: 'clear-expiry' };
    else if (subject === 'expiry' && verb === 'set') {
      allowed.push(...expiryFlags);
      input = {
        ...target,
        action: 'expiry',
        expiresAt: values['expires-at']?.[0],
        expiresIn: values['expires-in']?.[0],
      };
    } else return invalid();
  } else return invalid();
  const write = input.action !== 'settings' && input.action !== 'check-subdomain';
  if (write) allowed.push('yes', 'if-revision');
  const revision = checkFlags(values, flags, allowed);
  // Validate the target and options before opening a terminal or loading credentials.
  // Until private input is available, a password command only has a target.
  const probe = managementRequest.safeParse(
    input.action === 'password'
      ? { kind: input.kind, id: input.id, action: 'settings' }
      : { ...input, ...(write ? { revision: revision ?? 1 } : {}) },
  );
  if (!probe.success) invalid();
  return {
    input,
    write,
    revision,
    kind: probe.data.kind,
    id: probe.data.id,
    action: input.action === 'password' ? ('password' as const) : probe.data.action,
  };
}

function confirmationText(current: PublicationSettings, cmd: ReturnType<typeof command>) {
  const { action, input } = cmd;
  const nextLabel = siteAlias(input.subdomain);
  const detach = current.customUrl
    ? current.customUrl + ' will stop working. The original address remains.'
    : 'No custom URL is bound.';
  const consequences: Record<ManagementRequest['action'], string> = {
    settings: '',
    'check-subdomain': '',
    'set-subdomain':
      nextLabel === current.subdomain
        ? 'Already bound. No change.'
        : 'Bind ' + nextLabel + '.' + (current.customUrl ? ' ' + detach : ''),
    'remove-subdomain': detach,
    password: 'Set a new password and invalidate reader sessions and any one-click link.',
    generate:
      'Replace the password, invalidate sessions and any one-click link, and display the new password once.',
    lock: 'Block all readers until you set a password or explicitly allow link access.',
    'remove-password':
      'Invalidate any one-click link and allow anyone with the normal URL when active and unexpired.',
    revoke:
      'Require readers to verify again. The password stays the same. An active one-click link stays valid.',
    expiry:
      'Set expiry ' +
      (input.expiresAt ?? 'in ' + input.expiresIn) +
      '. This may reopen access or extend an active one-click link.',
    'clear-expiry':
      'Remove the deadline. This may reopen access or extend an active one-click link.',
  };
  return managementSummary(current) + '\n' + consequences[action] + '\nConfirm this change? [y/N]';
}

export async function confirm(message: string, io: CliIO) {
  const lines = createInterface({ input: process.stdin, terminal: false });
  try {
    io.stderr(message);
    for await (const answer of lines) return /^y(es)?$/i.test(answer.trim());
    return false;
  } finally {
    lines.close();
  }
}

export async function managementOptions(values: Options, deps: RunDeps) {
  const store = deps.store ?? defaultCredentialStore(deps.env, deps.configPath);
  const config = await resolveConfig({
    api: values.api,
    authMode: values['auth-mode'],
    env: deps.env,
    configPath: deps.configPath,
    store,
  });
  if ((await authMode(config, store)) !== 'oauth')
    throw new ManagementError(!config.authMode && !config.token ? 'UNAUTHORIZED' : 'FORBIDDEN');
  const auth = await prepareAuth(config, store, deps.fetchImpl).catch(() => {
    throw new ManagementError('UNAUTHORIZED');
  });
  return {
    apiUrl: config.apiUrl,
    authMode: auth.mode,
    headers: auth.headers,
    fetchImpl: deps.fetchImpl,
  };
}

export function managementFailure(io: CliIO, json: boolean, error: unknown) {
  const { code, message } =
    error instanceof ManagementError || error instanceof ManagementPromptError
      ? error
      : new ManagementError('INVALID_ARGUMENT');
  io.stderr(json ? JSON.stringify({ error: { code, message } }) : 'error: ' + code + ' ' + message);
  return 1;
}

export function shareLinkDelivery(url: string, expiresAt: string | null | undefined) {
  return [
    'One-click link (shown once): ' + url,
    'Anyone with the full link can open and forward it.',
    expiresAt
      ? 'Link expires: ' + expiresAt
      : 'Valid until revoked or publication protection changes.',
  ].join('\n');
}

function shareLinkSummary(result: ShareLinkResult) {
  return [
    result.kind + ' ' + result.id + ' (revision ' + result.revision + ')',
    'One-click link: ' + result.status,
    ...(result.issuedAt
      ? [
          'Issued: ' + result.issuedAt,
          result.followsPublication
            ? 'Follows publication expiry'
            : 'Independent deadline: ' + (result.independentExpiresAt ?? result.expiresAt),
          ...(result.shareUrl ? [] : ['Link expires: ' + (result.expiresAt ?? 'never')]),
        ]
      : []),
    ...(result.actions.length ? ['Actions: ' + result.actions.join(', ')] : []),
  ].join('\n');
}

async function runShareLink(
  parts: string[],
  values: Options,
  flags: string[],
  io: CliIO,
  deps: RunDeps,
) {
  const [, , verb, kind, id] = parts;
  if (parts.length !== 5) invalid();
  const show = verb === 'show';
  const issue = verb === 'create' || verb === 'rotate';
  const allowed = ['api', 'auth-mode'];
  if (!show) allowed.push('if-revision');
  if (issue) allowed.push(...expiryFlags);
  else allowed.push('json');
  if (verb === 'revoke') allowed.push('yes');
  const revision = checkFlags(values, flags, allowed);
  const interactive = (deps.interactive ?? process.stdin.isTTY) && io.stderrIsTTY;
  if (issue && (!interactive || !io.stdoutIsTTY))
    throw new ManagementPromptError(
      'CONFIRMATION_REQUIRED',
      'Share link creation and rotation require an interactive terminal.',
    );
  if (
    verb === 'revoke' &&
    (!interactive || values.json || values.yes) &&
    (!values.yes || !revision)
  )
    throw new ManagementPromptError(
      'CONFIRMATION_REQUIRED',
      'Review access share-link show, then supply --if-revision <n> --yes to revoke.',
    );
  const expiresAt = values['expires-at']?.[0];
  const expiresIn = values['expires-in']?.[0];
  const parsed = shareLinkRequest.safeParse({
    kind,
    id,
    action: show ? 'share-link-status' : verb + '-share-link',
    ...(!show ? { revision: revision ?? 1 } : {}),
    ...(issue ? { expiresIn, expiresAt } : {}),
  });
  if (!parsed.success) invalid();
  const input = parsed.data;
  const options = await managementOptions(values, deps);
  let current: ShareLinkResult | undefined;
  if (input.action !== 'share-link-status' && !values.yes) {
    current = await requestShareLink(options, {
      action: 'share-link-status',
      kind: input.kind,
      id: input.id,
    });
    if (revision !== undefined && current.revision !== revision)
      throw new ManagementError('REVISION_CONFLICT');
    if (!current.actions.includes(input.action)) throw new ManagementError('STATE_CONFLICT');
    const message = [
      terminalText(options.apiUrl),
      shareLinkSummary(current),
      ...(issue
        ? [
            ...(verb === 'rotate' ? ['This will invalidate the old link and its sessions.'] : []),
            'Anyone with the new link can open and forward it.',
            'New link expiry: ' +
              (expiresAt ??
                (expiresIn
                  ? 'in ' + expiresIn
                  : verb === 'rotate'
                    ? 'unchanged'
                    : 'follows the publication')),
          ]
        : ['Revoke the link and its sessions. The password stays valid.']),
      'Confirm this change? [y/N]',
    ].join('\n');
    if (!(await (deps.confirmManagement ?? confirm)(message, io)))
      throw new ManagementPromptError('CANCELLED');
    input.revision = current.revision;
  }
  const result = await requestShareLink(options, input);
  if (
    current &&
    verb === 'rotate' &&
    !expiresAt &&
    !expiresIn &&
    (result.followsPublication !== current.followsPublication ||
      result.expiresAt !== current.expiresAt ||
      result.independentExpiresAt !== current.independentExpiresAt)
  )
    throw new ManagementError('RESULT_UNKNOWN');
  if (values.json) io.stdout(JSON.stringify(result));
  else
    io.stdout(
      shareLinkSummary(result) +
        (result.shareUrl ? '\n' + shareLinkDelivery(result.shareUrl, result.expiresAt) : ''),
    );
  return 0;
}

export async function runManagement(
  parts: string[],
  values: Options,
  flags: string[],
  io: CliIO,
  deps: RunDeps,
) {
  try {
    if (parts[0] === 'access' && parts[1] === 'share-link')
      return await runShareLink(parts, values, flags, io, deps);
    const cmd = command(parts, values, flags);
    const interactive = deps.interactive ?? !!(process.stdin.isTTY && io.stderrIsTTY);
    if (
      cmd.write &&
      (!interactive || values.json || values['password-stdin'] || values.yes) &&
      (!values.yes || cmd.revision === undefined)
    ) {
      throw new ManagementPromptError('CONFIRMATION_REQUIRED');
    }
    if (cmd.action === 'generate' && (!interactive || !io.stdoutIsTTY || values.json)) invalid();
    if (cmd.action === 'password' && !values['password-stdin'] && (!interactive || !io.stderrIsTTY))
      invalid();
    if (values['password-stdin'] && !deps.passwordInput && process.stdin.isTTY) invalid();

    const options = await managementOptions(values, deps);
    let revision = cmd.revision;
    let previousUrl: string | undefined;
    if (cmd.write && !values.yes) {
      const current = await requestManagement(options, {
        action: 'settings',
        kind: cmd.kind,
        id: cmd.id,
      });
      if (!('actions' in current)) throw new ManagementError('RESULT_UNKNOWN');
      if (revision !== undefined && revision !== current.revision)
        throw new ManagementError('REVISION_CONFLICT');
      if (!current.actions.length) throw new ManagementError('FORBIDDEN');
      if (cmd.action === 'settings' || !current.actions.includes(cmd.action))
        throw new ManagementError('STATE_CONFLICT');
      if (cmd.action === 'set-subdomain' || cmd.action === 'remove-subdomain')
        previousUrl = current.customUrl;
      const message = terminalText(options.apiUrl) + '\n' + confirmationText(current, cmd);
      if (!(await (deps.confirmManagement ?? confirm)(message, io)))
        throw new ManagementPromptError('CANCELLED');
      revision = current.revision;
    }
    const input = { ...cmd.input, ...(cmd.write ? { revision } : {}) };
    if (cmd.action === 'password') {
      const secret = values['password-stdin']
        ? await readPasswordLine(deps.passwordInput ?? process.stdin)
        : await promptPassword(deps.input ?? process.stdin, io.stderr);
      Object.assign(input, { password: secret });
    }
    const parsed = managementRequest.safeParse(input);
    if (!parsed.success) invalid();
    const result = await requestManagement(options, parsed.data);
    if (values.json) io.stdout(JSON.stringify(result));
    else {
      const lines = [managementSummary(result)];
      if ('access' in result) {
        if (result.customUrl) lines.push('Original: ' + result.url);
        if (previousUrl && result.changed && previousUrl !== result.customUrl)
          lines.push('Detached: ' + previousUrl);
        if (result.version) lines.push('Version: ' + result.version);
        if (result.generatedPassword) lines.push('Password: ' + result.generatedPassword);
      }
      io.stdout(lines.join('\n'));
    }
    return 0;
  } catch (error) {
    return managementFailure(io, !!values.json, error);
  }
}
