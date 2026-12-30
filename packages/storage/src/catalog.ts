import { readerPolicy, type ReaderPolicy } from './access.js';
import { sha256Hex } from '@mote/core';
import type { DocumentPointer } from './document-roots.js';

// Keep the capability itself out of completed deletions, while still reserving its ID.
export async function capabilityTombstone(id: string) {
  return 'deleted:' + (await sha256Hex(new TextEncoder().encode(id)));
}

export const documentTombstone = capabilityTombstone;

// Structural types keep Worker globals out of the Node CLI and MCP adapters.
interface WriteResult {
  meta: { changes: number };
  results?: unknown[];
}
interface Statement {
  bind(...values: unknown[]): Statement;
  first<T>(): Promise<T | null>;
  run(): Promise<WriteResult>;
  all<T>(): Promise<{ results: T[] }>;
}

export interface CatalogDatabase {
  prepare(query: string): Statement;
  batch(statements: Statement[]): Promise<WriteResult[]>;
}

// Legacy publication and deletion must still work before migration 0008.
export function hasPublicationRequests(db: CatalogDatabase) {
  return db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='publication_requests'")
    .first();
}

// Remote MCP learns its target only after receiving JSON. Capture one indexed
// value before the stream, then compare just the target's last committed change.
// Allocate the next value in the same atomic UPDATE that advances its revision.
const latestChange = "SELECT COALESCE(MAX(site_change), 0) FROM publications WHERE kind='site'";
export const advanceSiteChange = `site_change=(${latestChange})+1`;

export async function latestSiteChange(db: CatalogDatabase): Promise<number> {
  const row = await db
    .prepare(`SELECT (${latestChange}) AS sequence`)
    .first<{ sequence: number }>();
  if (!row || !Number.isSafeInteger(row.sequence))
    throw new Error('Site change sequence unavailable');
  return row.sequence;
}

export type Layout = 'legacy' | 'managed';
type Lookup =
  | { status: 'active'; layout: Layout; policy?: ReaderPolicy; pointer?: DocumentPointer }
  | { status: 'missing' }
  | { status: 'hidden' };

export function createCatalog(db: Pick<CatalogDatabase, 'prepare'>) {
  return {
    async lookupPublication(kind: 'document' | 'site', id: string): Promise<Lookup> {
      const row = await db
        .prepare(
          `SELECT * FROM publications WHERE kind = ? AND public_id IN (?,?)
          ORDER BY state='deleted' DESC LIMIT 1`,
        )
        .bind(kind, id, await capabilityTombstone(id))
        .first<ReaderPolicy & DocumentPointer & { state: string; layout: Layout }>();
      if (row === null) return { status: 'missing' };
      if (row.state !== 'active') return { status: 'hidden' };
      if (row.layout !== 'legacy' && row.layout !== 'managed') throw new Error('Unknown layout');
      const { id: publicationId, document_version, document_max } = row;
      return {
        status: 'active',
        layout: row.layout,
        ...readerPolicy(row),
        ...(document_version != null || document_max != null
          ? { pointer: { id: publicationId, document_version, document_max } }
          : {}),
      };
    },
  };
}

export interface StorageBindings {
  MOTE_SHARE_LINKS?: string;
  MOTE_STORAGE_MODE?: string;
  CATALOG?: CatalogDatabase;
}

export function storageFor(env: StorageBindings) {
  const mode = env.MOTE_STORAGE_MODE ?? (env.CATALOG ? undefined : 'r2');
  if (mode === 'r2') return { mode } as const;
  if ((mode !== 'migrating' && mode !== 'managed') || !env.CATALOG) {
    throw new Error('Invalid catalog configuration');
  }
  return { mode, db: env.CATALOG } as const;
}
