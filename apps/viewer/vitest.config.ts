import { readFileSync } from 'node:fs';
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
        d1Databases: ['TEST_CATALOG', 'TEST_LIFECYCLE'],
        bindings: {
          TEST_EARLY_CACHE: earlyCache,
          TEST_SCHEMA: readFileSync('../../packages/storage/migrations/0001_catalog.sql', 'utf8'),
        },
      },
    }),
  ],
});
