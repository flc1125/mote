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

export const ownerEnv = async () => ({
  ...(await managedEnv()),
  VIEWER_BASE_URL: 'https://mote.pub',
  MOTE_SITE_DOMAIN: 'mote.pub',
  MOTE_AUTH_MODE: 'cloudflare-access',
  MOTE_STORAGE_MODE: 'managed',
  MOTE_ACCESS_WRITES: 'enabled',
  MOTE_SITE_ALIASES: 'write',
  MOTE_MANAGEMENT_SUBJECT: 'fixture-owner',
  MOTE_MANAGEMENT_MODE: 'write',
  MOTE_PUBLISHERS: JSON.stringify({
    spaceId: 'personal',
    actors: {
      'user:fixture-owner': 'alice',
      'service:fixture-owner': 'machine',
      token: 'static',
      'user:other': 'bob',
    },
  }),
});
