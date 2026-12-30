import { isSiteDomain } from '@mote/core';
export interface AccessOptions {
  shareLink?: true;
  shareLinkExpiresAt?: string;
  shareLinkExpiresIn?: string;
  passwordMode: 'none' | 'provided' | 'generate' | 'pending';
  expiresIn?: string;
  expiresAt?: string;
}

export interface AccessReceipt {
  shareUrl?: string;
  shareLinkExpiresAt?: string | null;
  access?: { mode: 'link' | 'password' | 'pending'; expiresAt: string | null };
  generatedPassword?: string;
}

export class InvalidAccess extends Error {
  constructor() {
    super('Invalid password or expiration settings');
  }
}

export function validPassword(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !!value.trim() &&
    !/[\r\n\0]/.test(value) &&
    new TextEncoder().encode(value).length <= 256 &&
    new TextDecoder().decode(new TextEncoder().encode(value)) === value
  );
}

export function deadline(
  options: Pick<AccessOptions, 'expiresAt' | 'expiresIn'>,
  now = Date.now(),
) {
  const { expiresIn, expiresAt } = options;
  if (expiresIn === undefined && expiresAt === undefined) return null;
  let end: number;
  if (expiresIn !== undefined) {
    if (
      expiresAt !== undefined ||
      typeof expiresIn !== 'string' ||
      !/^[1-9]\d{0,11}[mhd]$/.test(expiresIn)
    )
      throw new InvalidAccess();
    const units = expiresIn.endsWith('m') ? 60000 : expiresIn.endsWith('h') ? 3600000 : 86400000;
    end = now + Number(expiresIn.slice(0, -1)) * units;
  } else {
    if (
      typeof expiresAt !== 'string' ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
        expiresAt,
      )
    )
      throw new InvalidAccess();
    const date = expiresAt.slice(0, 10);
    if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)
      throw new InvalidAccess();
    end = Date.parse(expiresAt);
  }
  if (!Number.isSafeInteger(end) || end <= now || end > 253402300799999) throw new InvalidAccess();
  return end;
}

export function shareDeadline(o: AccessOptions, now = Date.now()) {
  const end = deadline(o, now);
  const custom = deadline(
    { expiresIn: o.shareLinkExpiresIn, expiresAt: o.shareLinkExpiresAt },
    now,
  );
  if (
    o.shareLink !== true ||
    !['provided', 'generate'].includes(o.passwordMode) ||
    (custom !== null && end !== null && custom > end)
  )
    throw new InvalidAccess();
  return custom;
}

export function validateAccess(value: unknown, password?: unknown): asserts value is AccessOptions {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some(
      (k) =>
        ![
          'passwordMode',
          'expiresIn',
          'expiresAt',
          'shareLink',
          'shareLinkExpiresIn',
          'shareLinkExpiresAt',
        ].includes(k),
    )
  )
    throw new InvalidAccess();
  const o = value as AccessOptions;
  if (Object.keys(o).some((key) => key.startsWith('shareLink'))) shareDeadline(o);
  if (
    !['none', 'provided', 'generate', 'pending'].includes(o.passwordMode) ||
    (o.passwordMode === 'provided' ? !validPassword(password) : password !== undefined) ||
    (deadline(o) === null && o.passwordMode === 'none')
  )
    throw new InvalidAccess();
}
export function accessMode(o: AccessOptions) {
  return o.passwordMode === 'none' ? 'link' : o.passwordMode === 'pending' ? 'pending' : 'password';
}
export function validShareUrl(value: unknown, apiOrigin?: string): value is string {
  if (!apiOrigin || typeof value !== 'string') return false;
  try {
    const u = new URL(apiOrigin);
    const prefix = u.origin + '/s#';
    return (
      u.protocol === 'https:' &&
      !u.port &&
      isSiteDomain(u.hostname) &&
      [u.origin, u.origin + '/'].includes(apiOrigin) &&
      value.startsWith(prefix) &&
      /^[a-f0-9]{64}$/.test(value.slice(prefix.length))
    );
  } catch {
    return false;
  }
}
export function verifyReceipt(
  result: AccessReceipt,
  options?: AccessOptions,
  started = Date.now(),
  apiOrigin?: string,
) {
  if (options?.shareLink) {
    if (
      !validShareUrl(result.shareUrl, apiOrigin) ||
      !result.access ||
      result.access.mode !== 'password'
    )
      return false;
    const end = result.shareLinkExpiresAt;
    const custom = shareDeadline(options, started);
    if (custom === null) {
      if (end !== result.access.expiresAt) return false;
    } else {
      if (
        typeof end !== 'string' ||
        !Number.isFinite(Date.parse(end)) ||
        new Date(end).toISOString() !== end
      )
        return false;
      const n = Date.parse(end);
      if (
        (result.access.expiresAt !== null && n > Date.parse(result.access.expiresAt)) ||
        (options.shareLinkExpiresAt !== undefined
          ? n !== custom
          : n < custom - 30000 || n > deadline({ expiresIn: options.shareLinkExpiresIn })! + 30000)
      )
        return false;
    }
  } else if (result.shareUrl !== undefined || result.shareLinkExpiresAt !== undefined) return false;
  if (!options) return !result.access && result.generatedPassword === undefined;
  const a = result.access;
  if (
    !a ||
    a.mode !== accessMode(options) ||
    (options.passwordMode === 'generate'
      ? typeof result.generatedPassword !== 'string' ||
        !/^[0-9a-f]{32}$/.test(result.generatedPassword)
      : result.generatedPassword !== undefined)
  )
    return false;
  const expected = deadline(options, started);
  if (expected === null) return a.expiresAt === null;
  if (typeof a.expiresAt !== 'string') return false;
  const end = Date.parse(a.expiresAt);
  if (!Number.isFinite(end) || new Date(end).toISOString() !== a.expiresAt) return false;
  return options.expiresAt !== undefined
    ? end === expected
    : end >= expected - 30000 && end <= deadline(options, Date.now())! + 30000;
}
