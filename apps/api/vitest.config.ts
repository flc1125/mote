import { readFileSync } from 'node:fs';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineProject } from 'vitest/config';

import { TEST_PUBLISH_TOKEN } from './src/test-token.js';

export default defineProject({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        d1Databases: ['TEST_CATALOG'],
        bindings: {
          TEST_SCHEMA: readFileSync('../../packages/storage/migrations/0001_catalog.sql', 'utf8'),
          // Legacy API integration fixtures must not inherit production auth mode.
          MOTE_AUTH_MODE: 'token',
          MOTE_TOKEN: TEST_PUBLISH_TOKEN,
        },
      },
    }),
  ],
});
