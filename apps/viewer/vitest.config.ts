import { testSchema } from '../../packages/storage/test-schema.js';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineProject } from 'vitest/config';

import { expectedConfig, targetFor } from '../../scripts/workers/config.mjs';

const earlyCache = Object.fromEntries(
  ['r2', 'migrating', 'managed'].map((mode) => {
    const config = expectedConfig('viewer', 'access-test', {
      ...targetFor('access-test'),
      storage: {
        api: mode,
        viewer: mode,
        databaseName: 'fixture',
        databaseId: '00000000-0000-4000-8000-000000000001',
      },
    });
    return [mode, config.cache.enabled];
  }),
);

export default defineProject({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        d1Databases: ['TEST_CATALOG', 'TEST_LIFECYCLE', 'TEST_VERSIONS', 'TEST_SHARES'],
        bindings: {
          // The legacy fixtures seed only R2. Catalog tests provide their own mode and schema.
          MOTE_STORAGE_MODE: 'r2',
          TEST_EARLY_CACHE: earlyCache,
          TEST_SCHEMA: testSchema,
        },
      },
    }),
  ],
});
