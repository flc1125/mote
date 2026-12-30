import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isSiteId } from '@mote/core';

import { apiOrigin } from './auth/urls.js';
import { verifyWindowsAcl } from './auth/windows-acl.js';
import { defaultConfigPath } from './config.js';

export type SiteLink = { schemaVersion: 1; api: string; siteId: string; directory: string };
export type ProjectRequest = { projectRoot: string } & (
  | { action: 'status' }
  | { action: 'link'; siteId: string; directory: string }
  | { action: 'unlink'; ifSiteId: string }
);
export type ProjectStatus = { changed?: boolean } & (
  | { status: 'unlinked' | 'unverified' }
  | { status: 'linked'; link: SiteLink; directoryExists: boolean }
);

const messages = {
  INVALID_ARGUMENT: 'Check the project, Site ID and command options.',
  UNSAFE_PATH: 'Use a real project directory and safe relative paths without symbolic links.',
  INVALID_LINK: 'Check the format and version of .mote/site.json manually.',
  GIT_CONFLICT: 'Ensure .mote/site.json is untracked and ignored by Git before continuing.',
  LINK_CONFLICT: 'Check the existing association or concurrent operation before trying again.',
  INSTANCE_MISMATCH:
    'The configured API and the project instance differ. Verify the intended instance.',
  CONFIG_ERROR: 'Check the local Mote configuration and API origin.',
  LOCAL_IO: 'Could not complete the local operation. Check permissions and local state.',
};
export class SiteProjectError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
  }
}
function fail(code: keyof typeof messages): never {
  throw new SiteProjectError(code);
}
function errno(error: unknown) {
  return (error as NodeJS.ErrnoException).code;
}
function hash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

/** @internal Bind both confirmations and pending operations to this directory, even if its path is reused. */
export async function projectIdentity(projectRoot: string) {
  const path = resolve(projectRoot);
  const info = await stat(path);
  if (!projectRoot || !info?.isDirectory()) fail('UNSAFE_PATH');
  const root = await realpath(path);
  return { root, digest: hash(JSON.stringify([root, info.dev, info.ino])) };
}

async function stat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (errno(error) === 'ENOENT') return;
    throw error;
  }
}

export function normalizeDirectory(input: string) {
  if (
    !input ||
    /[\\:\p{Cc}\p{Bidi_Control}]/u.test(input) ||
    input.startsWith('/') ||
    input.split('/').includes('..') ||
    Buffer.byteLength(input) > 1024
  )
    fail('UNSAFE_PATH');
  const parts = input.split('/').filter((part) => part && part !== '.');
  if (parts.some((part) => part.toLowerCase() === '.mote' || part.toLowerCase() === '.git'))
    fail('UNSAFE_PATH');
  return parts.join('/') || '.';
}

export async function checkDirectory(root: string, directory: string) {
  let path = root;
  for (const part of directory.split('/')) {
    path = join(path, part);
    const info = await stat(path);
    if (!info) return false;
    if (!info.isDirectory() || (await realpath(path)) !== path) fail('UNSAFE_PATH');
  }
  return true;
}

/** @internal Shared private storage for project confirmations and pending publications. */
export async function safeDirectory(path: string, create: boolean, privateDir = false) {
  const made = create && (await mkdir(path, { recursive: true, mode: 0o700 }));
  const info = await stat(path);
  if (!info) {
    if (create) fail('LOCAL_IO');
    return;
  }
  if (!info.isDirectory()) fail('UNSAFE_PATH');
  if (process.platform === 'win32') await verifyWindowsAcl(path, !!made);
  else if (info.uid !== process.getuid?.() || info.mode & (privateDir ? 0o077 : 0o022))
    fail('UNSAFE_PATH');
  return made ? 'created' : 'existing';
}

// Do not follow a symlink or block on a special file. Bound the data even if
// another process replaces or grows the file between checks.
/** @internal Shared private storage for project confirmations and pending publications. */
export async function readRecord(path: string, limit = 8192) {
  const info = await stat(path);
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1) fail('UNSAFE_PATH');
  if (process.platform === 'win32') await verifyWindowsAcl(path);
  else if (info.uid !== process.getuid?.() || info.mode & 0o077) fail('UNSAFE_PATH');
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.ino !== info.ino || current.dev !== info.dev)
      fail('UNSAFE_PATH');
    if (current.size > limit) fail('INVALID_LINK');
    const bytes = Buffer.alloc(current.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== current.size) fail('INVALID_LINK');
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead));
    } catch {
      fail('INVALID_LINK');
    }
  } finally {
    await handle.close();
  }
}

function parseLink(raw: string): SiteLink {
  try {
    const data = JSON.parse(raw);
    if (
      Object.keys(data).length === 4 &&
      data.schemaVersion === 1 &&
      isSiteId(data.siteId) &&
      typeof data.api === 'string' &&
      data.api === apiOrigin(data.api) &&
      typeof data.directory === 'string' &&
      data.directory === normalizeDirectory(data.directory)
    ) {
      return { schemaVersion: 1, api: data.api, siteId: data.siteId, directory: data.directory };
    }
  } catch {
    /* Treat invalid fields and malformed JSON identically. */
  }
  fail('INVALID_LINK');
}

/** @internal Shared private storage for project confirmations and pending publications. */
export async function save(path: string, value: string, replace: boolean) {
  const temp = join(dirname(path), '.' + randomUUID() + '.tmp');
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(value);
      await file.sync();
    } finally {
      await file.close();
    }
    if (replace) await rename(temp, path);
    else await link(temp, path); // Atomic create, never replace another project record.
  } finally {
    await unlink(temp).catch((error) => {
      if (errno(error) !== 'ENOENT') throw error;
    });
  }
}

export async function gitGuard(
  root: string,
  metadata: string,
  create: boolean,
  file = 'site.json',
) {
  // A missing Git executable must not turn a repository into a non-Git project.
  let repository = false;
  for (let dir = root; ; dir = dirname(dir)) {
    if (await stat(join(dir, '.git'))) {
      repository = true;
      break;
    }
    if (dir === dirname(dir)) break;
  }
  const git = async (args: string[]) => {
    const env = {
      ...process.env,
      GIT_ALLOW_PROTOCOL: '',
      GIT_NO_LAZY_FETCH: '1',
      GIT_OPTIONAL_LOCKS: '0',
    };
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'])
      delete (env as NodeJS.ProcessEnv)[name];
    try {
      const result = await promisify(execFile)(
        'git',
        ['-c', 'core.fsmonitor=false', ...args, '--', '.mote/' + file],
        { cwd: root, env, timeout: 5000, windowsHide: true },
      );
      return result.stdout;
    } catch {
      fail('GIT_CONFLICT');
    }
  };
  if (repository && (await git(['ls-files', '--cached', '-z']))) fail('GIT_CONFLICT');
  const ignore = join(metadata, '.gitignore');
  const existing = await stat(ignore);
  if (existing && !existing.isFile()) fail('UNSAFE_PATH');
  if (create && !existing) await writeFile(ignore, '*\n', { flag: 'wx', mode: 0o600 });
  if (repository) await git(['check-ignore', '--quiet']);
}

type Instance = { apiUrl: string; configPath?: string; authMode?: string };

export async function siteProject(
  request: ProjectRequest,
  instance: Instance,
): Promise<ProjectStatus> {
  try {
    return await projectOperation(request, instance);
  } catch (error) {
    if (error instanceof SiteProjectError) throw error;
    fail(errno(error) === 'EEXIST' ? 'LINK_CONFLICT' : 'LOCAL_IO');
  }
}

async function projectOperation(
  request: ProjectRequest,
  instance: Instance,
): Promise<ProjectStatus> {
  const creating = request.action === 'link';
  if (
    !request.projectRoot ||
    (creating && !isSiteId(request.siteId)) ||
    (request.action === 'unlink' && !isSiteId(request.ifSiteId))
  )
    fail('INVALID_ARGUMENT');
  let api: string;
  try {
    api = apiOrigin(
      instance.apiUrl,
      instance.authMode === 'service' || instance.authMode === 'oauth',
    );
  } catch {
    fail('CONFIG_ERROR');
  }
  const { root, digest } = await projectIdentity(request.projectRoot);
  const requested: SiteLink | undefined = creating
    ? {
        schemaVersion: 1,
        api,
        siteId: request.siteId,
        directory: normalizeDirectory(request.directory),
      }
    : undefined;
  if (requested) await checkDirectory(root, requested.directory);

  const metadata = join(root, '.mote');
  const path = join(metadata, 'site.json');
  const registry = join(
    dirname(instance.configPath ?? defaultConfigPath(process.env)),
    '.site-links',
  );
  const confirmation = join(registry, hash(root));
  const empty: ProjectStatus =
    request.action === 'unlink' ? { status: 'unlinked', changed: false } : { status: 'unlinked' };
  const metadataState = await safeDirectory(metadata, creating);
  if (!metadataState) return empty;
  const writing = request.action !== 'status';
  const lock = join(metadata, '.site.lock');
  if (writing) await mkdir(lock, { mode: 0o700 });
  try {
    const raw = await readRecord(path);
    if (raw === undefined && !creating) return empty;
    const current = raw === undefined ? undefined : parseLink(raw);
    if (current && current.api !== api) fail(creating ? 'LINK_CONFLICT' : 'INSTANCE_MISMATCH');
    if (
      current &&
      requested &&
      (requested.siteId !== current.siteId || current.directory !== requested.directory)
    )
      fail('LINK_CONFLICT');
    if (request.action === 'unlink' && current?.siteId !== request.ifSiteId) fail('LINK_CONFLICT');
    // Never hide unrelated files in an existing .mote directory.
    await gitGuard(root, metadata, metadataState === 'created');
    const ready = await safeDirectory(registry, creating, true);
    const saved = ready ? await readRecord(confirmation) : undefined;
    if (request.action === 'unlink') {
      if (saved !== undefined) await unlink(confirmation);
      await unlink(path);
      return { status: 'unlinked', changed: true };
    }
    const record = current ?? requested ?? fail('INVALID_LINK');
    const directoryExists = await checkDirectory(root, record.directory);
    const proof = hash(JSON.stringify([digest, record]));
    const trusted = current !== undefined && saved === proof;
    if (!creating) {
      return trusted
        ? { status: 'linked', link: record, directoryExists }
        : { status: 'unverified' };
    }
    if (!current) await save(path, JSON.stringify(record, null, 2) + '\n', false);
    if (!trusted) await save(confirmation, proof, true);
    return {
      status: 'linked',
      link: record,
      directoryExists,
      changed: !trusted,
    };
  } finally {
    if (writing) await rmdir(lock);
  }
}
