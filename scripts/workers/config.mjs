import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { env, execPath } from 'node:process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const targets = JSON.parse(
  await readFile(join(root, 'scripts/workers/targets.json'), 'utf8'),
);
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const require = createRequire(join(root, 'apps/api/package.json'));
export const wranglerVersion = require('wrangler/package.json').version;
const wranglerBin = join(dirname(require.resolve('wrangler/package.json')), 'bin/wrangler.js');

export function targetFor(environment) {
  assert(Object.hasOwn(targets.environments, environment), 'Unsupported environment');
  return targets.environments[environment];
}

// Validate the planned routes together, without attaching either local Worker.
// The exact admin hostname must always take precedence over the site wildcard.
export function validatePublishingRoutes(
  environment,
  routes = targets.publishingRoutes[environment],
) {
  const { hostname } = targetFor(environment);
  assert.deepEqual(
    routes,
    { admin: 'admin.' + hostname + '/*', site: '*.' + hostname + '/*' },
    'Invalid Admin or Site route',
  );
}

// Keep the previous host on the same Worker during the test migration.
export function routeHosts(environment, target = targetFor(environment)) {
  if (!target.previous) return [target];
  const { hostname, zoneName } = target.previous;
  assert(
    environment === 'access-test' &&
      hostname !== target.hostname &&
      hostname !== targetFor('production').hostname &&
      typeof hostname === 'string' &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(hostname) &&
      typeof zoneName === 'string' &&
      hostname.endsWith('.' + zoneName) &&
      !hostname.endsWith('.' + targetFor('production').hostname) &&
      !hostname.endsWith('.workers.dev'),
    'Invalid previous test domain',
  );
  return [target, target.previous];
}

export function expectedConfig(component, environment, target = targetFor(environment)) {
  assert(['api', 'viewer'].includes(component), 'Only formal api/viewer Workers are allowed');
  const { storage } = target;
  const other = targetFor(environment === 'production' ? 'access-test' : 'production');
  const names = [target.api, target.viewer, other.api, other.viewer];
  assert(
    names.every((name) => typeof name === 'string' && name.trim()) &&
      new Set(names).size === names.length,
    'Worker names must be distinct across roles and environments',
  );
  for (const field of ['hostname', 'bucket', 'aud']) {
    assert(
      target[field] && target[field] !== other[field],
      'Environments must use distinct ' + field,
    );
  }
  const modes = ['r2', 'migrating', 'managed'];
  assert(modes.includes(storage.api) && modes.includes(storage.viewer), 'Unknown storage mode');
  assert(
    storage.viewer === 'migrating' ||
      (storage.viewer === 'r2' ? storage.api === 'r2' : storage.api !== 'r2'),
    'Unsafe Viewer cutover',
  );
  if (storage.sites) {
    validatePublishingRoutes(environment);
    assert(
      storage.sites === true && storage.api === 'managed' && storage.viewer === 'managed',
      'Sites require managed storage',
    );
  }
  const mode = storage[component];
  const useCatalog = mode !== 'r2';
  if (useCatalog) {
    assert(storage.databaseName && storage.databaseId, 'Explicit D1 binding required');
    assert(
      storage.databaseId !== other.storage.databaseId &&
        storage.databaseName !== other.storage.databaseName,
      'D1 environments must be isolated',
    );
  }
  return {
    name: target[component],
    main: 'src/index.ts',
    compatibility_date: targets.compatibilityDate,
    ...(environment === 'access-test' ? { account_id: targets.accountId } : {}),
    ...(component === 'api' || environment === 'access-test'
      ? { workers_dev: false, preview_urls: false }
      : {}),
    routes: routeHosts(environment, target).map(({ hostname, zoneName }) => ({
      pattern: `${hostname}/${component === 'api' ? 'api/*' : '*'}`,
      zone_name: zoneName,
    })),
    ...(useCatalog
      ? {
          d1_databases: [
            {
              binding: 'CATALOG',
              database_name: storage.databaseName,
              database_id: storage.databaseId,
              migrations_dir: '../../packages/storage/migrations',
            },
          ],
        }
      : {}),
    ...(component === 'viewer'
      ? { cache: { enabled: !useCatalog }, vars: { MOTE_STORAGE_MODE: mode } }
      : {
          vars: {
            MOTE_STORAGE_MODE: mode,
            ...(storage.sites ? { MOTE_SITE_DOMAIN: target.hostname } : {}),
            VIEWER_BASE_URL: `https://${target.hostname}`,
            MOTE_AUTH_MODE: 'cloudflare-access',
            MOTE_ACCESS_ISSUER: targets.issuer,
            MOTE_ACCESS_AUD: target.aud,
            MOTE_ACCESS_HOSTNAME: target.hostname,
            ...(target.previous ? { MOTE_ACCESS_PREVIOUS_HOSTNAME: target.previous.hostname } : {}),
          },
        }),
    r2_buckets: [{ binding: 'DOCUMENTS', bucket_name: target.bucket }],
  };
}

export function validateSourceConfig(raw, component) {
  // Wrangler's TOML parser can return tables with a null prototype.
  const { env: environments, ...base } = globalThis.structuredClone(raw);
  if (component === 'admin' || component === 'site') {
    for (const name of Object.keys(targets.environments)) validatePublishingRoutes(name);
    const fixture = 'mote-' + component + '-fixture';
    const isAdmin = component === 'admin';
    assert.equal(environments, undefined, 'Unexpected local Worker environments');
    assert.deepEqual(
      base,
      {
        name: fixture,
        main: 'src/index.ts',
        compatibility_date: targets.compatibilityDate,
        account_id: '0'.repeat(32),
        workers_dev: false,
        preview_urls: false,
        routes: [],
        cache: { enabled: false },
        vars: {
          ...(isAdmin ? { MOTE_ACCESS_HOSTNAME: 'admin.mote.pub' } : {}),
          MOTE_SITE_DOMAIN: 'mote.pub',
          MOTE_STORAGE_MODE: 'managed',
        },
        r2_buckets: [{ binding: 'DOCUMENTS', bucket_name: fixture, remote: false }],
        d1_databases: [
          {
            binding: 'CATALOG',
            database_name: fixture,
            database_id: isAdmin
              ? '00000000-0000-4000-8000-000000000002'
              : '00000000-0000-4000-8000-000000000003',
            migrations_dir: '../../packages/storage/migrations',
            remote: false,
          },
        ],
      },
      'Local Worker configuration drift',
    );
    return;
  }
  assert(
    isDeepStrictEqual(base, expectedConfig(component, 'production')),
    'Production configuration drift',
  );
  assert.deepEqual(Object.keys(environments ?? {}), ['access-test'], 'Unexpected environments');
  // Bindings are not inherited by Wrangler environments.
  const inherited = { ...base };
  delete inherited.d1_databases;
  assert(
    isDeepStrictEqual(
      { ...inherited, ...environments['access-test'] },
      expectedConfig(component, 'access-test'),
    ),
    'Test configuration drift',
  );
  assert(
    Object.hasOwn(environments['access-test'], 'r2_buckets'),
    'Explicit test R2 binding required',
  );
  assert(Object.hasOwn(environments['access-test'], 'vars'), 'Explicit test vars required');
}

export function sourceConfig(component, projectRoot = root) {
  assert(['api', 'viewer', 'admin', 'site'].includes(component), 'Invalid component');
  const { experimental_readRawConfig: readRaw } = require('wrangler');
  const parsed = readRaw({ config: join(projectRoot, `apps/${component}/wrangler.toml`) });
  assert(!parsed.redirected, 'Redirected Wrangler configuration is not allowed');
  validateSourceConfig(parsed.rawConfig, component);
  return parsed.rawConfig;
}

export function offlineWrangler(args, cwd, logPath) {
  assert(
    args[0] === 'deploy' && args.includes('--dry-run'),
    'Offline helper requires deploy --dry-run',
  );
  const envFile = join(dirname(logPath), 'empty.env');
  writeFileSync(envFile, '', { mode: 0o600 });
  const cleanEnv = Object.fromEntries(
    ['PATH', 'HOME', 'SystemRoot', 'TMPDIR', 'TEMP']
      .filter((key) => env[key])
      .map((key) => [key, env[key]]),
  );
  execFileSync(execPath, [wranglerBin, ...args, '--env-file', envFile], {
    cwd,
    stdio: 'pipe',
    env: {
      ...cleanEnv,
      WRANGLER_SEND_METRICS: 'false',
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
      WRANGLER_LOG_PATH: logPath,
    },
  });
}

export async function uploadParts(file) {
  const bytes = await readFile(file);
  const boundary = bytes.subarray(0, bytes.indexOf('\r\n')).toString().slice(2);
  assert(/^[-\w]+$/.test(boundary), 'Invalid Wrangler multipart output');
  const form = await new globalThis.Response(bytes, {
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
  }).formData();
  const parts = {};
  for (const [name, value] of form) {
    assert(!Object.hasOwn(parts, name), 'Duplicate upload part');
    const content =
      typeof value === 'string' ? Buffer.from(value) : Buffer.from(await value.arrayBuffer());
    parts[name] =
      name === 'metadata'
        ? JSON.parse(content.toString())
        : { sha256: sha256(content), size: content.length };
  }
  assert.deepEqual(
    Object.keys(parts).sort(),
    ['index.js', 'metadata'],
    'Unexpected upload modules',
  );
  assert.equal(parts.metadata.main_module, 'index.js');
  return parts;
}
