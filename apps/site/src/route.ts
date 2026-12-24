import { aliasHostname, type AliasPolicy, isSiteId, siteRequestPath } from '@mote/core';

export function filePath(request: Request, pathname: string) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  // Reject browser service-worker script fetches while allowing ordinary
  // workers used by interactive pages. Both browser signals are checked.
  if (
    request.headers.has('Service-Worker') ||
    request.headers.get('Sec-Fetch-Dest')?.toLowerCase() === 'serviceworker'
  )
    return null;
  return siteRequestPath(pathname);
}

export function siteRoute(request: Request, domain: string, aliases?: AliasPolicy) {
  const url = new URL(request.url);
  const suffix = '.' + domain;
  if (url.protocol !== 'https:' || url.port || !url.hostname.endsWith(suffix)) return null;
  const label = url.hostname.slice(0, -suffix.length);
  const preview = label.startsWith('v-');
  const id = preview ? label.slice(2) : label;
  if (
    !isSiteId(id) &&
    (preview || !aliases?.readable || !aliasHostname(label, domain, aliases.reserved))
  )
    return null;
  const path = filePath(request, url.pathname);
  return path ? { id, preview, path } : null;
}
