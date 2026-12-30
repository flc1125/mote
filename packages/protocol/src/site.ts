import type { AccessReceipt } from './access.js';
import {
  isSha256Hex,
  isSiteId,
  siteAlias,
  aliasHostname,
  isSitePath,
  MAX_SITE_FILES,
  SITE_ENTRY,
  siteContentType,
  validateSiteSize,
  type SiteContentType,
} from '@mote/core';

export const SITE_PUBLISH_PATH = '/api/v1/sites';
export function siteDeploymentPath(id: string) {
  if (!isSiteId(id)) throw new Error('Invalid site ID');
  return SITE_PUBLISH_PATH + '/' + id + '/deployments';
}

export function deploymentSiteId(path: string) {
  const id = path.split('/')[4];
  return isSiteId(id) && path === siteDeploymentPath(id) ? id : undefined;
}

export interface SiteUpload {
  subdomain?: string;
  version: 1;
  entry: typeof SITE_ENTRY;
  files: { path: string; field: string }[];
}
export interface SiteManifest {
  version: 1;
  entry: typeof SITE_ENTRY;
  siteId: string;
  deploymentId: string;
  files: { path: string; size: number; contentType: SiteContentType; sha256: string }[];
}
export interface SitePublishResult extends AccessReceipt {
  siteId: string;
  url: string;
  customUrl?: string;
  deploymentId: string;
  version: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function validPaths(files: unknown): files is (Record<string, unknown> & { path: string })[] {
  if (!Array.isArray(files) || files.length > MAX_SITE_FILES) return false;
  const paths = new Set<string>();
  for (const file of files) {
    if (!record(file) || !isSitePath(file.path) || paths.has(file.path)) return false;
    paths.add(file.path);
  }
  return paths.has(SITE_ENTRY);
}

export function isSiteUpload(value: unknown): value is SiteUpload {
  return (
    record(value) &&
    value.version === 1 &&
    value.entry === SITE_ENTRY &&
    (Object.hasOwn(value, 'subdomain')
      ? Object.keys(value).length === 4 && siteAlias(value.subdomain) !== null
      : Object.keys(value).length === 3) &&
    validPaths(value.files) &&
    value.files.every((file, i) => Object.keys(file).length === 2 && file.field === 'file_' + i)
  );
}

export function isSiteManifest(value: unknown): value is SiteManifest {
  if (
    !record(value) ||
    value.version !== 1 ||
    value.entry !== SITE_ENTRY ||
    !isSiteId(value.siteId) ||
    !isSiteId(value.deploymentId) ||
    !validPaths(value.files)
  )
    return false;
  const sizes: number[] = [];
  for (const file of value.files) {
    if (
      typeof file.size !== 'number' ||
      (file.path === SITE_ENTRY && !file.size) ||
      !isSha256Hex(file.sha256) ||
      typeof file.contentType !== 'string' ||
      file.contentType !== siteContentType(file.path)
    )
      return false;
    sizes.push(file.size);
  }
  return validateSiteSize(sizes).ok;
}

export function isSitePublishResult(value: unknown): value is SitePublishResult {
  if (
    !record(value) ||
    !isSiteId(value.siteId) ||
    !isSiteId(value.deploymentId) ||
    typeof value.url !== 'string' ||
    typeof value.version !== 'number' ||
    !Number.isSafeInteger(value.version) ||
    value.version < 1
  )
    return false;
  try {
    const url = new URL(value.url);
    if (value.customUrl !== undefined) {
      if (typeof value.customUrl !== 'string') return false;
      const custom = new URL(value.customUrl);
      const host = aliasHostname(
        custom.hostname.split('.')[0],
        url.hostname.slice(value.siteId.length + 1),
      );
      if (!host || value.customUrl !== 'https://' + host) return false;
    }
    return (
      url.protocol === 'https:' &&
      url.hostname.startsWith(value.siteId + '.') &&
      url.hostname.split('.').length >= 3 &&
      !url.port &&
      (value.url === url.origin || value.url === url.origin + '/')
    );
  } catch {
    return false;
  }
}
