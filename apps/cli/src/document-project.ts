import { lstat, mkdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isDocumentId } from '@mote/core';
import { apiOrigin } from './auth/urls.js';
import { defaultConfigPath } from './config.js';
import { targetDigest } from './operation-store.js';
import {
  checkDirectory,
  gitGuard,
  normalizeDirectory,
  projectIdentity,
  readRecord,
  safeDirectory,
  save,
  SiteProjectError,
} from './site-project.js';

type Index = { schemaVersion: 1; api: string; documents: Record<string, { documentId: string }> };
type Instance = { apiUrl: string; configPath?: string; authMode?: string };
export type DocumentLinkRequest = { projectRoot: string } & (
  | { action: 'list' }
  | { action: 'status' | 'prepare'; file: string }
  | { action: 'link'; file: string; documentId: string; createOnly?: boolean }
  | { action: 'unlink'; file: string; ifDocumentId: string }
);
export type DocumentLink = { file: string; fileExists: boolean; changed?: boolean } & (
  { status: 'linked'; api: string; documentId: string } | { status: 'unverified' | 'unlinked' }
);
const limit = 1024 * 1024;

export class DocumentLinkError extends Error {
  constructor(readonly code: SiteProjectError['code']) {
    super(
      {
        INVALID_LINK: 'Check the format and version of .mote/documents.json.',
        GIT_CONFLICT: 'Keep .mote/documents.json ignored and untracked.',
        INVALID_ARGUMENT: 'Check the Markdown file, document ID and command options.',
        LINK_CONFLICT: 'Check the existing association before linking or unlinking this document.',
        INSTANCE_MISMATCH: 'The document index belongs to a different API instance.',
        LOCAL_IO: 'Could not safely update local document records.',
        CONFIG_ERROR: 'Check the configured API origin.',
        UNSAFE_PATH: 'Use a regular Markdown file inside the project without symbolic links.',
      }[code],
    );
  }
}
function fail(code: SiteProjectError['code']): never {
  throw new DocumentLinkError(code);
}
function key(file: string) {
  const name = normalizeDirectory(file);
  if (name !== file || name.normalize('NFC') !== name || !/[.](md|markdown)$/i.test(name))
    fail('UNSAFE_PATH');
  return name;
}
export function projectFile(project: string, file: string) {
  if (!file || file.split(sep).includes('..')) fail('UNSAFE_PATH');
  return key(relative(resolve(project), resolve(file)).split(sep).join('/'));
}
async function exists(root: string, file: string) {
  if (!(await checkDirectory(root, dirname(file)))) return false;
  const path = join(root, file);
  const info = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
  });
  if (!info) return false;
  if (!info.isFile() || info.nlink !== 1 || (await realpath(path)) !== path) fail('UNSAFE_PATH');
  return true;
}
function parse(raw: string): Index {
  try {
    const data: Index = JSON.parse(raw);
    if (
      Object.keys(data).length !== 3 ||
      data.schemaVersion !== 1 ||
      typeof data.api !== 'string' ||
      data.api !== apiOrigin(data.api) ||
      !data.documents ||
      typeof data.documents !== 'object' ||
      Array.isArray(data.documents)
    )
      fail('INVALID_LINK');
    const entries = Object.entries(data.documents);
    // Count JSON member names before duplicate (including escaped) keys disappear.
    const fields = Array.from(raw.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?/gu)).filter((m) => m[1]);
    if (fields.length !== 3 + 2 * entries.length) fail('INVALID_LINK');
    for (const [name, item] of entries) {
      key(name);
      if (Object.keys(item).length !== 1 || !isDocumentId(item.documentId)) fail('INVALID_LINK');
    }
    return data;
  } catch {
    fail('INVALID_LINK');
  }
}

export async function documentProject(
  request: DocumentLinkRequest,
  instance: Instance,
): Promise<DocumentLink | { items: DocumentLink[] }> {
  try {
    const { root, digest } = await projectIdentity(request.projectRoot);
    const api = apiOrigin(
      instance.apiUrl,
      instance.authMode === 'oauth' || instance.authMode === 'service',
    );
    const file = request.action === 'list' ? undefined : key(request.file);
    const creating = request.action === 'link' || request.action === 'prepare';
    if (
      (request.action === 'link' && !isDocumentId(request.documentId)) ||
      (request.action === 'unlink' && !isDocumentId(request.ifDocumentId))
    )
      fail('INVALID_ARGUMENT');
    const metadata = join(root, '.mote');
    const path = join(metadata, 'documents.json');
    const lock = join(metadata, '.documents.lock');
    const registry = join(
      dirname(instance.configPath ?? defaultConfigPath(process.env)),
      '.document-links',
    );
    const state = await safeDirectory(metadata, creating);
    const writing = state && request.action !== 'status' && request.action !== 'list';
    if (writing) await mkdir(lock, { mode: 0o700 });
    try {
      const raw = state ? await readRecord(path, limit) : undefined;
      const index: Index =
        raw === undefined ? { api, schemaVersion: 1, documents: {} } : parse(raw);
      if (index.api !== api) fail('INSTANCE_MISMATCH');
      if (raw !== undefined || creating)
        await gitGuard(root, metadata, state === 'created', 'documents.json');
      const ready = await safeDirectory(registry, creating, true);
      const proofPath = (name: string) => join(registry, targetDigest(root, name));
      const proof = (name: string, id: string) => targetDigest(digest, api, name, id);
      async function status(name: string): Promise<DocumentLink> {
        const fileExists = await exists(root, name);
        const item = index.documents[name];
        if (!item) return { file: name, fileExists, status: 'unlinked' };
        if (!ready || (await readRecord(proofPath(name))) !== proof(name, item.documentId))
          return { file: name, fileExists, status: 'unverified' };
        return { file: name, fileExists, status: 'linked', documentId: item.documentId, api };
      }
      if (request.action === 'list') {
        const items: DocumentLink[] = [];
        for (const name of Object.keys(index.documents).sort()) items.push(await status(name));
        return { items };
      }
      if (!file) fail('INVALID_ARGUMENT');
      const current = await status(file);
      if (request.action === 'status') return current;
      if (creating && !current.fileExists) fail('UNSAFE_PATH');
      const saved = index.documents[file];
      if (request.action === 'prepare') {
        if (saved) fail('LINK_CONFLICT');
        return current;
      }
      const proofFile = proofPath(file);
      if (request.action === 'unlink') {
        if (!saved) return { ...current, changed: false };
        if (saved.documentId !== request.ifDocumentId) fail('LINK_CONFLICT');
        if (ready && (await readRecord(proofFile)) !== undefined) await unlink(proofFile);
        delete index.documents[file];
      } else if (request.action === 'link') {
        if (saved && (saved.documentId !== request.documentId || request.createOnly))
          fail('LINK_CONFLICT');
        if (current.status === 'linked') return { ...current, changed: false };
        index.documents[file] = { documentId: request.documentId };
      }
      const serialized = JSON.stringify(index, null, 2) + '\n';
      if (Buffer.byteLength(serialized) > limit) fail('INVALID_LINK');
      if ((await readRecord(path, limit)) !== raw) fail('LINK_CONFLICT');
      if (!Object.keys(index.documents).length) await unlink(path);
      else await save(path, serialized, raw !== undefined);
      if (request.action === 'link') await save(proofFile, proof(file, request.documentId), true);
      return { ...(await status(file)), changed: true };
    } finally {
      if (writing) await rmdir(lock);
    }
  } catch (error) {
    if (error instanceof DocumentLinkError) throw error;
    if (error instanceof SiteProjectError) fail(error.code);
    fail((error as NodeJS.ErrnoException).code === 'EEXIST' ? 'LINK_CONFLICT' : 'LOCAL_IO');
  }
}
