import { defaultConfigPath, resolveConfig } from './config.js';
import { checkSiteFiles, describeSiteCheck } from './site-check.js';
import {
  type ProjectRequest,
  type ProjectStatus,
  SiteProjectError,
  siteProject,
} from './site-project.js';
import type { CliIO, RunDeps } from './run.js';

export const LOCAL_SITE_HELP = `Local Site tools (no login or publication):
  mote site check <html-file | directory> [--json]
  mote site status [--project <root>] [--api <origin>] [--json]
  mote site link <site-id> --directory <relative-dir> [--project <root>] [--api <origin>] [--json]
  mote site unlink --if-site <site-id> [--project <root>] [--api <origin>] [--json]

The project root defaults to the current directory. A local link never changes
what a publish command does. Use --site <site-id> explicitly to update.
Check exit codes: 0 passed (possibly warnings), 1 blocked, 2 command failed.`;

interface Options {
  project?: string;
  directory?: string;
  'if-site'?: string;
  api?: string;
  json?: boolean;
}

export function isLocalSiteCommand(parts: string[]) {
  return parts[0] === 'site' && ['check', 'status', 'link', 'unlink'].includes(parts[1] ?? '');
}

export function describeProject(status: ProjectStatus) {
  if (status.status === 'unverified')
    return 'Unverified local association. Verify the Site independently and link again.';
  if (status.status !== 'linked')
    return status.changed ? 'Local association removed.' : 'No local association.';
  const { api, siteId, directory } = status.link;
  return [
    'Linked locally',
    api,
    siteId,
    directory + (status.directoryExists ? '' : ' (missing)'),
  ].join(' · ');
}

export function localSiteFailure(io: CliIO, json: boolean, check: boolean, error: unknown) {
  const { code, message } =
    error instanceof SiteProjectError ? error : new SiteProjectError('LOCAL_IO');
  if (json && check) io.stdout(JSON.stringify({ ok: false, error: { code, message } }));
  else io.stderr(json ? JSON.stringify({ error: { code, message } }) : code + ': ' + message);
  return check ? 2 : 1;
}

export async function runLocalSite(
  parts: string[],
  options: Options,
  flags: string[],
  io: CliIO,
  deps: RunDeps,
) {
  const [, action, input] = parts;
  const check = action === 'check';
  const invalid = () => {
    throw new SiteProjectError('INVALID_ARGUMENT');
  };
  try {
    const allowed = check ? ['json'] : ['project', 'api', 'json'];
    if (action === 'link') allowed.push('directory');
    if (action === 'unlink') allowed.push('if-site');
    if (
      flags.some((f) => !allowed.includes(f)) ||
      flags.length !== new Set(flags).size ||
      parts.length > 3
    )
      invalid();
    if (check) {
      if (!input) return invalid();
      const report = await checkSiteFiles(input);
      io.stdout(options.json ? JSON.stringify(report) : describeSiteCheck(report));
      return report.ok ? 0 : 1;
    }
    const projectRoot = options.project ?? process.cwd();
    let request: ProjectRequest;
    if (action === 'link' && input && options.directory)
      request = { action, projectRoot, siteId: input, directory: options.directory };
    else if (action === 'unlink' && input === undefined && options['if-site'])
      request = { action, projectRoot, ifSiteId: options['if-site'] };
    else if (action === 'status' && input === undefined) request = { action, projectRoot };
    else return invalid();

    const configPath = deps.configPath ?? defaultConfigPath(deps.env ?? process.env);
    const { apiUrl, authMode } = await resolveConfig({
      api: options.api,
      env: deps.env,
      configPath,
      store: deps.store,
    }).catch(() => {
      throw new SiteProjectError('CONFIG_ERROR');
    });
    const result = await siteProject(request, { apiUrl, authMode, configPath });
    io.stdout(options.json ? JSON.stringify(result) : describeProject(result));
    return 0;
  } catch (error) {
    return localSiteFailure(io, !!options.json, check, error);
  }
}
