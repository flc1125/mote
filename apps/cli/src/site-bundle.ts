import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import {
  excludedSiteName,
  isSitePath,
  MAX_SITE_FILES,
  siteContentType,
  SITE_ENTRY,
  validSiteContent,
  validateSiteSize,
} from '@mote/core';
import type { SiteUpload } from '@mote/protocol';
import { CliError } from './errors.js';

// Keep the CLI's public declarations independent of unpublished workspaces.
export interface SiteBundle {
  manifest: { version: 1; entry: 'index.html'; files: { path: string; field: string }[] };
  files: { path: string; field: string; contentType: string; bytes: Uint8Array }[];
  totalBytes: number;
  excluded: string[];
}

// The offline checker can report this category without reflecting file names.
export class SiteBundleError extends CliError {
  constructor(
    readonly reason:
      | 'MISSING_ENTRY'
      | 'SIZE_LIMIT'
      | 'SYMLINK'
      | 'UNSUPPORTED_FILE'
      | 'INVALID_CONTENT'
      | 'INVALID_PATH',
    message: string,
  ) {
    super(message);
  }
}

function checkSizes(sizes: number[]) {
  const result = validateSiteSize(sizes);
  if (!result.ok)
    throw new SiteBundleError('SIZE_LIMIT', 'BUNDLE_TOO_LARGE: ' + result.issues.join(', '));
}

// Recheck the inode at open and cap the read even if a build is still writing.
async function readStableFile(filename: string, stat: Awaited<ReturnType<typeof lstat>>) {
  const handle = await open(
    filename,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const current = await handle.stat();
    if (
      !current.isFile() ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      current.size !== stat.size
    )
      throw new CliError('Site file changed while scanning');
    const bytes = new Uint8Array(current.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== current.size) throw new CliError('Site file changed while reading');
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export async function buildSiteBundle(
  input: string,
  expected?: 'file' | 'directory',
): Promise<SiteBundle> {
  if (!input) throw new CliError('An explicit site path is required');
  const root = resolve(input);
  const source = await lstat(root);
  if (source.isSymbolicLink())
    throw new SiteBundleError('SYMLINK', 'Site input cannot be a symbolic link');
  const directory = source.isDirectory();
  if (expected === 'file' && directory) throw new CliError('Expected a single HTML file');
  if (expected === 'directory' && !directory) throw new CliError('Expected a site directory');
  if (
    !directory &&
    (!source.isFile() ||
      siteContentType(basename(root)) !== 'text/html' ||
      excludedSiteName(basename(root)))
  )
    throw new CliError('Expected a regular HTML file or a site directory');
  const base = await realpath(root);
  const excluded: string[] = [];
  const paths = new Set<string>();
  const files: SiteBundle['files'] = [];
  const sizes: number[] = [];

  async function visit(filename: string, relative: string) {
    const stat = await lstat(filename);
    if (filename === base && (stat.dev !== source.dev || stat.ino !== source.ino))
      throw new CliError('Site input changed while scanning');
    if (stat.isSymbolicLink())
      throw new SiteBundleError('SYMLINK', 'Site contains a symbolic link: ' + relative);
    if (relative && directory && excludedSiteName(basename(filename))) {
      excluded.push(relative);
      return;
    }
    if ((await realpath(filename)) !== filename)
      throw new CliError('Site path changed while scanning: ' + relative);
    const path = relative.normalize('NFC');
    if (path && (!isSitePath(path) || paths.has(path)))
      throw new SiteBundleError('INVALID_PATH', 'Invalid or duplicate site path: ' + relative);
    if (path) paths.add(path);
    if (stat.isDirectory()) {
      const names = await readdir(filename);
      for (const name of names.sort())
        await visit(join(filename, name), relative ? relative + '/' + name : name);
      return;
    }
    if (!stat.isFile()) throw new CliError('Not a regular site file: ' + relative);
    if (files.length >= MAX_SITE_FILES)
      throw new SiteBundleError(
        'SIZE_LIMIT',
        'BUNDLE_TOO_LARGE: Site exceeds ' + MAX_SITE_FILES + ' files',
      );
    const contentType = siteContentType(path);
    if (!contentType)
      throw new SiteBundleError('UNSUPPORTED_FILE', 'Unsupported site file: ' + relative);
    sizes.push(stat.size);
    checkSizes(sizes);
    const bytes = await readStableFile(filename, stat);
    if (!validSiteContent(path, bytes))
      throw new SiteBundleError('INVALID_CONTENT', 'Invalid site file contents: ' + relative);
    files.push({ path, field: 'file_' + files.length, contentType, bytes });
  }
  await visit(base, directory ? '' : SITE_ENTRY);
  const entries = files.map(({ field, path }) => ({ field, path }));
  if (!entries.some((file) => file.path === SITE_ENTRY))
    throw new SiteBundleError('MISSING_ENTRY', 'A site requires index.html in its root');
  const manifest: SiteUpload = { version: 1, entry: SITE_ENTRY, files: entries };
  return { manifest, files, totalBytes: sizes.reduce((a, b) => a + b, 0), excluded };
}
