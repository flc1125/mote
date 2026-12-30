import { error, log } from 'node:console';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { root, targetFor, targets, expectedConfig } from '../workers/config.mjs';

const { getPlatformProxy } = createRequire(join(root, 'apps/api/package.json'))('wrangler');
const { build } = createRequire(join(root, 'apps/cli/package.json'))('esbuild');

async function loadBackfill(scratch) {
  const outfile = join(scratch, 'backfill.cjs');
  await build({
    entryPoints: [join(root, 'packages/storage/src/backfill.ts')],
    platform: 'node',
    format: 'cjs',
    bundle: true,
    outfile,
    target: 'node26',
  });
  return createRequire(import.meta.url)(outfile);
}

function options() {
  const string = { type: 'string' };
  const { values } = parseArgs({
    options: {
      target: string,
      'space-id': string,
      checkpoint: string,
      'persist-to': string,
      'page-size': string,
      'max-pages': string,
      apply: { type: 'boolean', default: false },
    },
  });
  const { target, checkpoint, apply } = values;
  const spaceId = values['space-id'];
  const pageSize = Number(values['page-size'] ?? 100);
  const maxPages = Number(values['max-pages'] ?? Number.MAX_SAFE_INTEGER);
  if (
    !target ||
    !spaceId?.trim() ||
    !checkpoint ||
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 1000 ||
    !Number.isSafeInteger(maxPages) ||
    maxPages < 1 ||
    (target === 'local') !== Boolean(values['persist-to'])
  )
    throw new Error('Invalid options');
  const path = target === 'local' ? resolve(values['persist-to']) : undefined;
  return { target, checkpoint, spaceId, apply, pageSize, maxPages, path };
}

async function bindings(args, scratch) {
  if (args.target === 'local') {
    return {
      configPath: join(root, 'scripts/migrations/wrangler.fixture.jsonc'),
      // Wrangler CLI adds v3 to --persist-to, getPlatformProxy takes the versioned path.
      persist: { path: join(args.path, 'v3') },
      remoteBindings: false,
      envFiles: [],
    };
  }
  // Remote runs require reviewed target names and a matching space. Never accept arbitrary bindings.
  const target = targetFor(args.target);
  const { storage } = target;
  if (storage.viewer !== 'migrating' || storage.spaceId !== args.spaceId)
    throw new Error('Not migrating');
  const config = expectedConfig('viewer', args.target);
  const configPath = join(scratch, 'wrangler.json');
  const { database_name, database_id } = config.d1_databases[0];
  await writeFile(
    configPath,
    JSON.stringify({
      name: 'mote-migration',
      account_id: targets.accountId,
      compatibility_date: targets.compatibilityDate,
      workers_dev: false,
      routes: [],
      d1_databases: [{ binding: 'CATALOG', database_name, database_id, remote: true }],
      r2_buckets: [{ ...config.r2_buckets[0], remote: true }],
    }),
    { mode: 0o600 },
  );
  return { configPath, persist: false, remoteBindings: true, envFiles: [] };
}

async function openCheckpoint(file, scope) {
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (!isDeepStrictEqual(saved.scope, scope) || !saved.cursor || saved.complete)
      throw new Error('Invalid checkpoint');
    return saved;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return { scope, pages: 0, valid: 0, inserted: 0, matched: 0, errors: [] };
  }
}

async function migrate(args) {
  const { target, spaceId, apply, checkpoint, path, pageSize, maxPages } = args;
  const resource = target === 'local' ? path : targetFor(target);
  const state = await openCheckpoint(checkpoint, { target, spaceId, resource, apply });
  const scratch = await mkdtemp(join(tmpdir(), 'mote-inventory-'));
  let proxy;
  try {
    const config = await bindings(args, scratch);
    const { createBackfill } = await loadBackfill(scratch);
    proxy = await getPlatformProxy(config);
    const { DOCUMENTS, CATALOG } = proxy.env;
    const migration = createBackfill(DOCUMENTS, CATALOG, spaceId, pageSize);
    for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
      const page = await migration.scanLegacyPage(state.cursor);
      state.valid += page.candidates.length;
      if (apply) {
        const result = await migration.importLegacyPage(page);
        state.inserted += result.inserted;
        state.matched += result.matched;
        state.errors.push(...result.errors);
        state.valid -= result.errors.filter((item) => item.reason === 'deleted').length;
      }
      state.pages++;
      state.errors.push(...page.errors);
      state.cursor = page.cursor;
      state.complete = !page.cursor;
      if (state.complete && apply) state.unique = await migration.countLegacyDocuments();

      // Only the private checkpoint contains the opaque cursor and affected object IDs.
      const next = checkpoint + '.' + randomUUID();
      await writeFile(next, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
      await rename(next, checkpoint);
      if (state.complete) break;
    }

    const { pages, complete, valid, inserted, matched, unique, errors } = state;
    const issues = {};
    for (const { reason } of errors) issues[reason] = (issues[reason] ?? 0) + 1;
    log(
      JSON.stringify({
        target,
        apply,
        pages,
        complete,
        valid,
        issues,
        ...(apply ? { inserted, matched, unique } : {}),
      }),
    );
    if (complete && (errors.length || (apply && (valid !== unique || valid !== matched))))
      process.exitCode = 2;
  } finally {
    await proxy?.dispose();
    await rm(scratch, { recursive: true, force: true });
  }
}

try {
  await migrate(options());
} catch {
  error(
    'Inventory stopped. Check the target, bindings, and private checkpoint. Resume with the same options or start a new pass with a new checkpoint.',
  );
  error(
    'Usage: --target local|access-test|production --space-id NAME --checkpoint FILE [--persist-to LOCAL_DIR] [--apply] [--page-size N] [--max-pages N]',
  );
  process.exitCode = 1;
}
