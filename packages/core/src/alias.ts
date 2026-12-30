import { isSiteDomain, isSiteId } from './site.js';

export const SITE_ALIAS_PATTERN = /^(?!v-|xn--)[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/i;
export const RESERVED_SITE_ALIASES = Object.freeze([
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
  if (typeof input !== 'string' || !SITE_ALIAS_PATTERN.test(input)) return null;
  const label = input.toLowerCase();
  if (RESERVED_SITE_ALIASES.includes(label) || isSiteId(label)) return null;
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
