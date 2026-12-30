import { scryptSync, timingSafeEqual } from 'node:crypto';
import { assertShare, hasShareLinks, invalidateShare, shareUrl, utc } from './share-policy.js';
import { isSiteDomain, sha256Hex } from '@mote/core';
import {
  accessMode,
  shareDeadline,
  deadline,
  InvalidAccess,
  validPassword,
  validateAccess,
  type AccessReceipt,
} from '@mote/protocol';
import type { CatalogDatabase } from './catalog.js';
import { mutatePublication, type Target } from './management.js';

export const DAY = 86400000;
export const digest = (value: string) => sha256Hex(new TextEncoder().encode(value));
export function randomToken(bytes = 32) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('');
}
// Select a fixed profile in code. Never take work factors from a database row.
const SCRYPT = { N: 16384, r: 8, p: 5, maxmem: 32 * 1024 * 1024 };
const FORMAT = `scrypt:${SCRYPT.N}-${SCRYPT.r}-${SCRYPT.p}`;
const LEGACY_FORMAT = 'pbkdf2-sha512:220000';

function deriveScrypt(value: string, salt: string) {
  return scryptSync(value, salt, 32, SCRYPT).toString('base64');
}

// Existing installations may already have credentials created on runtimes
// that support 220,000 iterations. Keep their original parameters on read.
async function deriveLegacy(value: string, salt: string) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(value), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(salt), iterations: 220000, hash: 'SHA-512' },
    key,
    256,
  );
  return btoa(String.fromCharCode(...new Uint8Array(bits)));
}
export async function verifyPassword(value: unknown, stored: string) {
  if (!validPassword(value)) return false;
  const [method, cost, salt, hash, ...rest] = stored.split(':');
  const scheme = method + ':' + cost;
  if (
    (scheme !== FORMAT && scheme !== LEGACY_FORMAT) ||
    !salt ||
    !hash ||
    !/^[A-Za-z0-9+/]{43}=$/.test(hash) ||
    rest.length ||
    !/^[a-f0-9]{32}$/.test(salt)
  )
    throw new Error('Invalid credential');
  const result = scheme === FORMAT ? deriveScrypt(value, salt) : await deriveLegacy(value, salt);
  const enc = new TextEncoder();
  return timingSafeEqual(enc.encode(result), enc.encode(hash));
}
function encodePassword(password: string) {
  if (!validPassword(password)) throw new InvalidAccess();
  const salt = randomToken(16);
  return FORMAT + ':' + salt + ':' + deriveScrypt(password, salt);
}
export async function prepareAccess(options: unknown, password?: unknown, shareDomain?: string) {
  validateAccess(options, password);
  let link;
  if (options.shareLink) {
    if (!shareDomain || !isSiteDomain(shareDomain)) throw new InvalidAccess();
    const secret = randomToken();
    link = { domain: shareDomain, secret, hash: await digest(secret) };
  }
  const generated = options.passwordMode === 'generate' ? randomToken(16) : undefined;
  const value = generated ?? password;
  const hash = typeof value === 'string' ? encodePassword(value) : null;
  return { options, hash, generated, link };
}
export type PreparedAccess = Awaited<ReturnType<typeof prepareAccess>>;

// These statements run in the activation batch. A malformed or stale request
// must roll back the entire activation, including its visibility and alias.
export function activation(db: CatalogDatabase, op: string, access?: PreparedAccess) {
  const receipt: AccessReceipt = {};
  if (!access) return { writes: [], receipt };
  const { options, hash, generated } = access;
  const mode = accessMode(options);
  const issued = Date.now();
  const end = deadline(options, issued);
  if (Boolean(access.link) !== Boolean(options.shareLink)) throw new InvalidAccess();
  if ((mode === 'password') !== !!hash) throw new InvalidAccess();
  const writes = [
    db
      .prepare(
        `UPDATE publications SET access_mode=?,expires_at=?
    WHERE creation_op=? AND state='active' AND revision=2`,
      )
      .bind(mode, end, op),
  ];
  if (hash)
    writes.push(
      db
        .prepare(
          `INSERT INTO publication_passwords(publication_id,password_hash)
    SELECT id,? FROM publications WHERE creation_op=? AND access_mode='password'`,
        )
        .bind(hash, op),
    );
  writes.push(
    db
      .prepare(
        `UPDATE operations SET result=NULL WHERE operation_id=? AND NOT EXISTS
    (SELECT 1 FROM publications p WHERE p.id=operations.publication_id AND p.state='active' AND p.access_mode=? AND p.expires_at IS ?
     AND (p.expires_at IS NULL OR p.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER))
     AND (p.access_mode<>'password' OR EXISTS(SELECT 1 FROM publication_passwords c WHERE c.publication_id=p.id)))`,
      )
      .bind(op, mode, end),
  );
  if (access.link) {
    const link = access.link;
    const custom = shareDeadline(options, issued);
    writes.push(
      db
        .prepare(
          `INSERT INTO publication_share_links(publication_id,domain,digest,generation,revision,issued_at,expires_at)
    SELECT id,?,?,revision,access_revision,?,? FROM publications WHERE creation_op=? AND state='active' AND access_mode='password' AND revision=2`,
        )
        .bind(link.domain, link.hash, issued, custom, op),
      assertShare(db, op, link.hash),
    );
    receipt.shareUrl = shareUrl(link.domain, link.secret);
    receipt.shareLinkExpiresAt = utc(custom ?? end);
  }
  receipt.access = { mode, expiresAt: end === null ? null : new Date(end).toISOString() };
  if (generated) receipt.generatedPassword = generated;
  return { writes, receipt };
}

export type PolicyChange =
  | { action: 'password'; password: string }
  | { action: 'generate' | 'lock' | 'remove-password' | 'revoke' | 'clear-expiry' }
  | { action: 'expiry'; expiresAt?: string; expiresIn?: string };

export async function setPublicationAccess(
  db: CatalogDatabase,
  target: Target,
  input: PolicyChange,
) {
  const action = input.action;
  const generated = action === 'generate' ? randomToken(16) : undefined;
  const hash =
    action === 'password'
      ? encodePassword(input.password)
      : generated
        ? encodePassword(generated)
        : undefined;
  const expiry = action === 'expiry' || action === 'clear-expiry';
  const end = action === 'expiry' ? deadline(input) : null;
  if (action === 'expiry' && end === null) throw new InvalidAccess();
  const assignment = expiry
    ? "access_revision=access_revision+CASE WHEN expires_at<=CAST(unixepoch('subsec')*1000 AS INTEGER) THEN 1 ELSE 0 END,expires_at=?"
    : 'access_revision=access_revision+1' +
      (hash
        ? ",access_mode='password'"
        : action === 'lock'
          ? ",access_mode='pending'"
          : action === 'remove-password'
            ? ",access_mode='link'"
            : '');
  const shares = await hasShareLinks(db);
  const result = await mutatePublication(
    db,
    target,
    action,
    ['active', 'disabled'],
    assignment,
    expiry ? [end] : [],
    undefined,
    (op) => {
      const id = '(SELECT publication_id FROM operations WHERE operation_id=?)';
      const writes = shares ? invalidateShare(db, op, action, end) : [];
      if (hash || action === 'remove-password') {
        writes.push(
          db.prepare('DELETE FROM publication_passwords WHERE publication_id=' + id).bind(op),
        );
        if (hash)
          writes.push(
            db
              .prepare(
                'INSERT INTO publication_passwords(publication_id,password_hash) SELECT publication_id,? FROM operations WHERE operation_id=?',
              )
              .bind(hash, op),
          );
      }
      for (const table of ['reader_sessions', 'reader_challenges']) {
        writes.push(
          db
            .prepare(
              `DELETE FROM ${table} WHERE publication_id=${id} AND revision<>(SELECT access_revision FROM publications WHERE id=publication_id)`,
            )
            .bind(op),
        );
        if (end !== null)
          writes.push(
            db
              .prepare(`UPDATE ${table} SET deadline=min(deadline,?) WHERE publication_id=${id}`)
              .bind(end, op),
          );
      }
      writes.push(
        db
          .prepare(
            `UPDATE operations SET result=NULL WHERE operation_id=? AND EXISTS(
        SELECT 1 FROM publications p WHERE p.id=operations.publication_id AND
        ((p.access_mode='password')<>EXISTS(SELECT 1 FROM publication_passwords c WHERE c.publication_id=p.id)
        OR (? IS NOT NULL AND p.expires_at<=CAST(unixepoch('subsec')*1000 AS INTEGER))))`,
          )
          .bind(op, end),
      );
      return writes;
    },
  );
  return result && { ...result, ...(generated ? { generatedPassword: generated } : {}) };
}

export interface ReaderPolicy {
  id: number;
  access_revision: number;
  access_mode: 'link' | 'pending' | 'password';
  expires_at: number | null;
}
export function readerPolicy(row: ReaderPolicy) {
  // The old schema can be served during a rolling upgrade before migration 0006.
  if (!('access_mode' in row) && !('access_revision' in row) && !('expires_at' in row)) return {};
  const { id, access_revision, access_mode, expires_at } = row;
  if (
    !Number.isSafeInteger(id) ||
    !Number.isSafeInteger(access_revision) ||
    !['link', 'pending', 'password'].includes(access_mode) ||
    (expires_at !== null && !Number.isSafeInteger(expires_at))
  )
    throw new Error('Invalid policy');
  return access_mode === 'link' && expires_at === null
    ? {}
    : { policy: { id, access_revision, access_mode, expires_at } };
}
