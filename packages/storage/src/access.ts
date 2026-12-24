import { sha256Hex } from '@mote/core';
import {
  accessMode,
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
const format = 'pbkdf2-sha512:220000';
async function derive(value: string, salt: string) {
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
  if (
    method + ':' + cost !== format ||
    !salt ||
    !hash ||
    rest.length ||
    !/^[a-f0-9]{32}$/.test(salt)
  )
    throw new Error('Invalid credential');
  const result = await derive(value, salt);
  if (result.length !== hash.length) return false;
  let diff = 0;
  for (let i = 0; i < result.length; i++) diff |= result.charCodeAt(i) ^ hash.charCodeAt(i);
  return diff === 0;
}
async function encodePassword(password: string) {
  if (!validPassword(password)) throw new InvalidAccess();
  const salt = randomToken(16);
  return format + ':' + salt + ':' + (await derive(password, salt));
}
export async function prepareAccess(options: unknown, password?: unknown) {
  validateAccess(options, password);
  const generated = options.passwordMode === 'generate' ? randomToken(16) : undefined;
  const value = generated ?? password;
  const hash = typeof value === 'string' ? await encodePassword(value) : null;
  return { options, hash, generated };
}
export type PreparedAccess = Awaited<ReturnType<typeof prepareAccess>>;

// These statements run in the activation batch. A malformed or stale request
// must roll back the entire activation, including its visibility and alias.
export function activation(db: CatalogDatabase, op: string, access?: PreparedAccess) {
  const receipt: AccessReceipt = {};
  if (!access) return { writes: [], receipt };
  const { options, hash, generated } = access;
  const mode = accessMode(options);
  const end = deadline(options);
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
  receipt.access = { mode, expiresAt: end === null ? null : new Date(end).toISOString() };
  if (generated) receipt.generatedPassword = generated;
  return { writes, receipt };
}

export type PolicyChange =
  | { action: 'password'; password: string }
  | { action: 'generate' | 'remove-password' | 'revoke' | 'clear-expiry' }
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
      ? await encodePassword(input.password)
      : generated
        ? await encodePassword(generated)
        : undefined;
  const expiry = action === 'expiry' || action === 'clear-expiry';
  const end = action === 'expiry' ? deadline(input) : null;
  if (action === 'expiry' && end === null) throw new InvalidAccess();
  const assignment = expiry
    ? "access_revision=access_revision+CASE WHEN expires_at<=CAST(unixepoch('subsec')*1000 AS INTEGER) THEN 1 ELSE 0 END,expires_at=?"
    : 'access_revision=access_revision+1' +
      (hash
        ? ",access_mode='password'"
        : action === 'remove-password'
          ? ",access_mode='link'"
          : '');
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
      const writes = [];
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
