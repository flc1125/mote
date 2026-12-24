import { isSiteDomain, isSiteId } from './site.js';

const reserved = new Set([
  'admin',
  'api',
  'www',
  'auth',
  'assets',
  'static',
  'test',
  'dev',
  'staging',
  'status',
  'docs',
]);

// Validate the original spelling, before case folding or URL/IDNA conversion.
export function siteAlias(input: unknown): string | null {
  if (typeof input !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{1,61}[A-Za-z0-9]$/.test(input))
    return null;
  const label = input.toLowerCase();
  if (reserved.has(label) || label.startsWith('v-') || label.startsWith('xn--') || isSiteId(label))
    return null;
  return label;
}

export function aliasHostname(input: unknown, domain: string, extraReserved = ''): string | null {
  const label = siteAlias(input);
  if (
    !label ||
    !isSiteDomain(domain) ||
    label.length + 1 + domain.length > 253 ||
    extraReserved.split(',').some((name) => name.trim().toLowerCase() === label)
  )
    return null;
  return label + '.' + domain;
}

export interface AliasBindings {
  MOTE_SITE_ALIASES?: string;
  MOTE_RESERVED_SUBDOMAINS?: string;
}

export function aliasPolicy(env: AliasBindings) {
  const mode = env.MOTE_SITE_ALIASES;
  return {
    readable: mode === 'read' || mode === 'write',
    writable: mode === 'write',
    reserved: env.MOTE_RESERVED_SUBDOMAINS ?? '',
  };
}
export type AliasPolicy = ReturnType<typeof aliasPolicy>;
