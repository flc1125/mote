import { siteRequestPath } from '@mote/core';
import { CliError } from './errors.js';
import { buildSiteBundle, type SiteBundle, SiteBundleError } from './site-bundle.js';
import { cssReferences, htmlReferences } from './site-references.js';

const messages = {
  BUNDLE_INVALID: 'Check the entry, file types, contents, links and upload limits.',
  MISSING_RESOURCE: 'Include the referenced file and check the complete build directory.',
  MISSING_PAGE: 'Include the page or use a trailing slash for a directory index.',
  CASE_MISMATCH: 'Match the exact case of the uploaded path.',
  INVALID_PATH: 'Use a path supported by the Site router.',
  LOCAL_DEPENDENCY: 'Replace this local dependency before sharing.',
  EXTERNAL_RESOURCE: 'External resource not fetched.',
  EXTERNAL_BASE: 'The document base points outside the site.',
  EXCLUDED_FILES: 'Some files will be excluded from the upload.',
  UNRESOLVED_REFERENCE: 'Review this reference manually.',
  CHECK_LIMIT: 'Too many references or issues to report a complete check.',
};
export type SiteIssue = {
  severity: 'error' | 'warning';
  code: keyof typeof messages;
  source?: string;
  target?: string;
  candidate?: string;
  reason?: SiteBundleError['reason'] | 'NOT_FOUND';
};
export type SiteCheck = {
  ok: boolean;
  fileCount: number | null;
  totalBytes: number | null;
  excludedCount: number | null;
  externalLinks: number;
  externalResources: number;
  coverage: { bundle: boolean; html: boolean; css: boolean; runtime: false };
  issues: SiteIssue[];
};

const origin = 'https://site.invalid';
const limit = Symbol('check limit');

function local(url: URL) {
  const host = url.hostname.replace(/\.$/, '');
  return (
    url.protocol === 'file:' ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    (host.startsWith('127.') && /^\d+(\.\d+){3}$/.test(host)) ||
    ['[::1]', '[::]', '0.0.0.0'].includes(host)
  );
}

// No file lookups after packaging. Even sibling files on disk are unavailable
// when the upload is a single HTML file.
export async function checkSiteFiles(path: string): Promise<SiteCheck> {
  const issues: SiteIssue[] = [];
  const coverage: SiteCheck['coverage'] = {
    bundle: false,
    html: false,
    css: false,
    runtime: false,
  };
  const result: SiteCheck = {
    ok: false,
    fileCount: null,
    totalBytes: null,
    excludedCount: null,
    externalLinks: 0,
    externalResources: 0,
    coverage,
    issues,
  };
  let bundle: SiteBundle;
  try {
    bundle = await buildSiteBundle(path);
  } catch (error) {
    if (
      !(error instanceof CliError) &&
      !['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')
    )
      throw error;
    const reason =
      error instanceof SiteBundleError
        ? error.reason
        : error instanceof CliError
          ? undefined
          : 'NOT_FOUND';
    issues.push({ severity: 'error', code: 'BUNDLE_INVALID', ...(reason && { reason }) });
    return result;
  }

  coverage.bundle = true;
  result.fileCount = bundle.files.length;
  result.totalBytes = bundle.totalBytes;
  result.excludedCount = bundle.excluded.length;
  if (bundle.excluded.length) issues.push({ severity: 'warning', code: 'EXCLUDED_FILES' });

  const paths = new Set(bundle.files.map((file) => file.path));
  const lower = new Map([...paths].map((p) => [p.toLowerCase(), p]));
  const seen = new Set<string>();
  let references = 0;
  try {
    for (const { path: source, contentType, bytes } of bundle.files) {
      if (contentType !== 'text/html' && contentType !== 'text/css') continue;
      let base = new URL('/' + source.split('/').map(encodeURIComponent).join('/'), origin);
      let externalBase = false;
      function issue(
        code: SiteIssue['code'],
        severity: SiteIssue['severity'],
        target?: string,
        candidate?: string,
      ) {
        const key = JSON.stringify([source, code, target]);
        if (seen.has(key)) return;
        if (seen.size >= 200) throw limit;
        seen.add(key);
        issues.push({
          severity,
          code,
          source,
          ...(target && { target }),
          ...(candidate && { candidate }),
        });
      }
      const scan = contentType === 'text/html' ? htmlReferences : cssReferences;
      scan(new TextDecoder().decode(bytes), (raw, kind) => {
        if (++references > 50000) throw limit;
        const value = raw.trim();
        if (kind === 'unresolved') return issue('UNRESOLVED_REFERENCE', 'warning');
        if (kind !== 'base' && /^(?:#|data:|mailto:|tel:)/i.test(value)) return;
        if (!value && kind === undefined) return issue('UNRESOLVED_REFERENCE', 'warning');
        if (value.length > 8192 || /\{\{|\$\{|<%/.test(value))
          return issue('UNRESOLVED_REFERENCE', 'warning');
        let url: URL;
        try {
          url = new URL(value, base);
        } catch {
          return issue('UNRESOLVED_REFERENCE', 'warning');
        }
        if (local(url) || /^[a-z]:[\\/]/i.test(value)) return issue('LOCAL_DEPENDENCY', 'error');
        if (url.protocol !== 'https:' && url.protocol !== 'http:')
          return issue('UNRESOLVED_REFERENCE', 'warning');
        // Even an absolute URL naming the synthetic origin is external.
        const external = url.origin !== origin || /^(?:https?:|\/\/)/i.test(value);
        if (kind === 'base') {
          base = url;
          externalBase = external;
          if (external) issue('EXTERNAL_BASE', 'warning');
          return;
        }
        if (externalBase || external) {
          if (kind === 'link') result.externalLinks++;
          else {
            result.externalResources++;
            issue('EXTERNAL_RESOURCE', 'warning');
          }
          return;
        }
        const target = siteRequestPath(url.pathname);
        if (!target || value.includes('\\')) return issue('INVALID_PATH', 'error');
        if (paths.has(target)) return;
        const candidate = lower.get(target.toLowerCase());
        if (candidate) issue('CASE_MISMATCH', 'error', target, candidate);
        else issue(kind === 'link' ? 'MISSING_PAGE' : 'MISSING_RESOURCE', 'error', target);
      });
    }
    coverage.html = coverage.css = true;
  } catch (error) {
    if (error !== limit) throw error;
    issues.push({ severity: 'error', code: 'CHECK_LIMIT' });
  }
  result.ok = !issues.some((i) => i.severity === 'error');
  return result;
}

export function describeSiteCheck(check: SiteCheck) {
  return [
    (check.ok ? 'Passed' : 'Blocked') + ' (static files only, JavaScript not run)',
    ...(check.fileCount !== null
      ? [`${check.fileCount} files, ${check.totalBytes} bytes, ${check.excludedCount} excluded`]
      : []),
    ...check.issues.map((i) =>
      [
        i.severity,
        i.code,
        i.reason,
        i.source,
        i.target,
        i.candidate && '→ ' + i.candidate,
        messages[i.code],
      ]
        .filter(Boolean)
        .join(' '),
    ),
  ].join('\n');
}
