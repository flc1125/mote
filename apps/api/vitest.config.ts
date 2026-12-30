import { testSchema } from '../../packages/storage/test-schema.js';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineProject } from 'vitest/config';

import { TEST_PUBLISH_TOKEN } from './src/test-token.js';

export default defineProject({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        d1Databases: ['TEST_CATALOG', 'TEST_PRE_RECOVERY_CATALOG'],
        bindings: {
          // The legacy fixtures seed only R2. Catalog tests provide their own mode and schema.
          MOTE_STORAGE_MODE: 'r2',
          TEST_SCHEMA: testSchema,
          // Legacy API integration fixtures must not inherit production auth mode.
          MOTE_AUTH_MODE: 'token',
          MOTE_TOKEN: TEST_PUBLISH_TOKEN,
        },
      },
    }),
  ],
});
