import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';
import type { LegacyBucket } from './backfill.js';
import type { CatalogDatabase } from './catalog.js';

interface TestBucket extends LegacyBucket {
  put(key: string, value: string | Uint8Array): Promise<unknown>;
  delete(key: string | string[]): Promise<void>;
}

export async function openTestDatabase() {
  const sql = await readFile(new URL('../migrations/0001_catalog.sql', import.meta.url), 'utf8');
  const mf = new Miniflare({
    modules: true,
    script: 'export default {}',
    d1Databases: ['CATALOG'],
    r2Buckets: ['DOCUMENTS'],
  });
  const { CATALOG: db, DOCUMENTS: bucket } = await mf.getBindings<{
    CATALOG: CatalogDatabase;
    DOCUMENTS: TestBucket;
  }>();
  await db.batch(
    sql
      .split(';')
      .filter((s) => s.trim())
      .map((s) => db.prepare(s)),
  );
  return { db, bucket, close: () => mf.dispose() };
}
