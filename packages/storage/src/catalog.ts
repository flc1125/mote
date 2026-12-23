import { sha256Hex } from '@mote/core';

// Keep the capability itself out of completed deletions, while still reserving its ID.
export async function capabilityTombstone(id: string) {
  return 'deleted:' + (await sha256Hex(new TextEncoder().encode(id)));
}

export const documentTombstone = capabilityTombstone;

// Structural types keep Worker globals out of the Node CLI and MCP adapters.
interface WriteResult {
  meta: { changes: number };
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

export type Layout = 'legacy' | 'managed';
type Lookup = { status: 'active'; layout: Layout } | { status: 'missing' } | { status: 'hidden' };

export function createCatalog(db: Pick<CatalogDatabase, 'prepare'>) {
  return {
    async lookupPublication(kind: 'document' | 'site', id: string): Promise<Lookup> {
      const row = await db
        .prepare(
          `SELECT state, layout FROM publications WHERE kind = ? AND public_id IN (?,?)
          ORDER BY state='deleted' DESC LIMIT 1`,
        )
        .bind(kind, id, await capabilityTombstone(id))
        .first<{ state: string; layout: Layout }>();
      if (row === null) return { status: 'missing' };
      if (row.state !== 'active') return { status: 'hidden' };
      if (row.layout !== 'legacy' && row.layout !== 'managed') throw new Error('Unknown layout');
      return { status: 'active', layout: row.layout };
    },
  };
}

export interface StorageBindings {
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
