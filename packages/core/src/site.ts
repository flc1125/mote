import { detectImageMimeType } from './mime.js';
import { validationFail, validationOk, type ValidationResult } from './validate.js';

export const MAX_SITE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_SITE_BYTES = 20 * 1024 * 1024;
export const MAX_SITE_FILES = 200;
export const SITE_ENTRY = 'index.html';

export function validateSiteSize(sizes: readonly number[]): ValidationResult {
  if (sizes.length > MAX_SITE_FILES)
    return validationFail(['Site exceeds ' + MAX_SITE_FILES + ' files']);
  let total = 0;
  for (const size of sizes) {
    if (!Number.isSafeInteger(size) || size < 0) return validationFail(['Invalid file size']);
    if (size > MAX_SITE_FILE_BYTES)
      return validationFail(['Site file exceeds ' + MAX_SITE_FILE_BYTES + ' bytes']);
    total += size;
  }
  if (total > MAX_SITE_BYTES) return validationFail(['Site exceeds ' + MAX_SITE_BYTES + ' bytes']);
  return validationOk();
}

const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
export function generateSiteId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) =>
    alphabet.charAt(b & 31),
  ).join('');
}
export function isSiteId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z2-7]{20}$/.test(value);
}

// Apply exclusions to every component, including directories with private data.
export function excludedSiteName(name: string): boolean {
  return (
    name.startsWith('.') ||
    /^(?:node_modules|bower_components|__MACOSX|CVS|_darcs|_svn|id_(?:rsa|dsa|ecdsa|ed25519))$/i.test(
      name,
    ) ||
    /\.(?:map|key|pem|p12|pfx|jks|keystore|crt|cer|der|env)$/i.test(name) ||
    /^(?:auth|tokens?|service[-_]?account|local\.settings)(?:[-_.].*)?\.json$/i.test(name) ||
    /(?:^|[-_.])(?:credentials?|secrets?|private[-_]?key|service[-_]?account|client[-_]?secret|env|environment)(?:[-_.]|$)/i.test(
      name,
    )
  );
}

const encoder = new TextEncoder();
// Leave space for the deployment prefix in R2's object key. Never decode an
// uploaded path. Percent escapes belong only to the incoming URL.
export function isSitePath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 900 ||
    encoder.encode(value).length > 900 ||
    value !== value.normalize('NFC') ||
    /[\\%?#:\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(value)
  )
    return false;
  return value.split('/').every((part) => part.length > 0 && !excludedSiteName(part));
}

export function siteRequestPath(pathname: string): string | null {
  if (!pathname.startsWith('/') || /%2f/i.test(pathname)) return null;
  try {
    let path = decodeURIComponent(pathname.slice(1)).normalize('NFC');
    if (pathname.endsWith('/')) path += SITE_ENTRY;
    return isSitePath(path) ? path : null;
  } catch {
    return null;
  }
}

const media = {
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  woff: 'font/woff',
  woff2: 'font/woff2',
} as const;
export type SiteContentType = (typeof media)[keyof typeof media];

export function siteContentType(path: string): SiteContentType | null {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return ext && Object.hasOwn(media, ext) ? media[ext as keyof typeof media] : null;
}

export function validSiteContent(path: string, bytes: Uint8Array): boolean {
  const type = siteContentType(path);
  if (!type || (!bytes.byteLength && path === SITE_ENTRY)) return false;
  if (type.startsWith('image/')) return detectImageMimeType(bytes) === type;
  if (type === 'font/woff' || type === 'font/woff2') {
    const woff2 = type === 'font/woff2';
    if (bytes.length < (woff2 ? 48 : 44)) return false;
    const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return (
      header.getUint32(0) === (woff2 ? 0x774f4632 : 0x774f4646) &&
      header.getUint32(8) === bytes.length &&
      header.getUint16(12) > 0 &&
      header.getUint16(14) === 0
    );
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    if (text.includes('\0')) return false;
    if (type === 'application/json') JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function isSiteDomain(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 230 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value) &&
    value !== 'workers.dev' &&
    !value.endsWith('.workers.dev')
  );
}
