import { testSchema } from '../test-schema.js';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import type { LegacyBucket } from './backfill.js';
import type { CatalogDatabase } from './catalog.js';

interface TestBucket extends LegacyBucket {
  put(
    key: string,
    value: string | Uint8Array,
    options?: { onlyIf: { etagDoesNotMatch: string } },
  ): Promise<unknown>;
  delete(key: string | string[]): Promise<void>;
}

export async function openTestDatabase(schema = testSchema) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {}',
      d1Databases: ['CATALOG'],
      r2Buckets: ['DOCUMENTS'],
    }),
  );
  const { CATALOG: db, DOCUMENTS: bucket } = await mf.getBindings<{
    CATALOG: CatalogDatabase;
    DOCUMENTS: TestBucket;
  }>();
  await db.batch(
    schema
      .split(';')
      .filter((s) => s.trim())
      .map((s) => db.prepare(s)),
  );
  return { db, bucket, close: () => mf.dispose() };
}
