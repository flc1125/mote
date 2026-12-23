import { env } from 'cloudflare:workers';
import { TEST_PUBLISH_TOKEN } from './test-token.js';

export async function managedEnv() {
  const { TEST_CATALOG: db, TEST_SCHEMA: sql } = env as unknown as {
    TEST_CATALOG: D1Database;
    TEST_SCHEMA: string;
  };
  if (
    !(await db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='publications'")
      .first())
  )
    await db.batch(
      sql
        .split(';')
        .filter((s) => s.trim())
        .map((s) => db.prepare(s)),
    );
  return {
    DOCUMENTS: env.DOCUMENTS,
    VIEWER_BASE_URL: env.VIEWER_BASE_URL,
    MOTE_AUTH_MODE: 'token',
    MOTE_TOKEN: TEST_PUBLISH_TOKEN,
    MOTE_STORAGE_MODE: 'migrating',
    MOTE_PUBLISHERS: JSON.stringify({ spaceId: 'personal', actors: { token: 'automation' } }),
    CATALOG: db,
  };
}
