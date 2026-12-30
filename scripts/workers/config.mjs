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

export function aliasVars(storage) {
  const { aliases = 'off', reservedSubdomains = [] } = storage;
  assert(['off', 'read', 'write'].includes(aliases), 'Unknown Site alias mode');
  assert(aliases === 'off' || storage.sites === true, 'Aliases require Site publishing');
  assert(
    Array.isArray(reservedSubdomains) &&
      reservedSubdomains.every(
        (label) =>
          typeof label === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
      ),
    'Invalid reserved subdomains',
  );
  if (aliases === 'off') return {};
  return {
    MOTE_SITE_ALIASES: aliases,
    ...(reservedSubdomains.length
      ? { MOTE_RESERVED_SUBDOMAINS: reservedSubdomains.join(',') }
      : {}),
  };
}
export function draftVars(storage, preview = false) {
  const { drafts = 'off' } = storage;
  assert(['off', 'read', 'write'].includes(drafts), 'Unknown Site draft mode');
  if (drafts === 'off') return {};
  assert(
    storage.sites === true && ['read', 'write'].includes(storage.management),
    'Drafts require Site publishing and owner management',
  );
  // Each prepared Site build rejects grants issued before it was prepared.
  // Re-enabling the same mode cannot revive an old session or unused ticket.
  return {
    MOTE_SITE_DRAFTS: drafts,
    ...(preview ? { MOTE_SITE_DRAFTS_EPOCH: String(Date.now()) } : {}),
  };
}

export function recoveryVars(storage) {
  const versions = storage.documentVersions ?? 'off';
  assert(['off', 'read', 'write'].includes(versions), 'Unknown Markdown version mode');
  assert(
    versions === 'off' ||
      (['read', 'write'].includes(storage.management) &&
        ['read', 'write'].includes(storage.recovery)),
    'Markdown versions require owner management and publication recovery',
  );
  assert(
    versions !== 'write' || (storage.management === 'write' && storage.recovery === 'write'),
    'Markdown writes require writable management and recovery',
  );
  const { recovery = 'off' } = storage;
  assert(['off', 'read', 'write'].includes(recovery), 'Unknown publication recovery mode');
  if (recovery === 'off') return {};
  assert(
    storage.api === 'managed' && storage.viewer === 'managed',
    'Publication recovery requires managed storage',
  );
  return {
    MOTE_PUBLICATION_RECOVERY: recovery,
    ...(versions === 'off' ? {} : { MOTE_DOCUMENT_VERSIONS: versions }),
  };
}

export function shareVars(storage) {
  const mode = storage.shareLinks ?? 'off';
  assert(['off', 'read', 'write'].includes(mode), 'Unknown share link mode');
  if (mode === 'off') return {};
  assert(
    storage.api === 'managed' &&
      storage.viewer === 'managed' &&
      ['read', 'write'].includes(storage.management),
    'Share links require managed storage and owner management',
  );
  assert(
    mode !== 'write' ||
      (storage.accessWrites === true &&
        storage.management === 'write' &&
        storage.recovery === 'write'),
    'Issuing links requires writable access, owner management and recovery',
  );
  return { MOTE_SHARE_LINKS: mode };
}

export function accessVars(storage) {
  const writes = storage.accessWrites ?? false;
  assert(typeof writes === 'boolean', 'Explicit publication access switch required');
  assert(
    !writes || (storage.api === 'managed' && storage.viewer === 'managed'),
    'Publication access requires managed storage',
  );
  return writes ? { MOTE_ACCESS_WRITES: 'enabled' } : {};
}

export function expectedConfig(component, environment, target = targetFor(environment)) {
  assert(['api', 'viewer'].includes(component), 'Only formal api/viewer Workers are allowed');
  assert(!Object.hasOwn(target, 'previous'), 'Alternate Worker hosts are disabled');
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
  const access = accessVars(storage);
  const shares = shareVars(storage);
  const recovery = recoveryVars(storage);
  const management = storage.management ?? 'off';
  assert(['off', 'read', 'write'].includes(management), 'Unknown owner management mode');
  assert(
    management === 'off' || (storage.api === 'managed' && storage.viewer === 'managed'),
    'Owner management requires managed storage',
  );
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
    compatibility_flags: ['nodejs_compat'],
    ...(environment === 'access-test' ? { account_id: targets.accountId } : {}),
    ...(component === 'api' || environment === 'access-test'
      ? { workers_dev: false, preview_urls: false }
      : {}),
    routes: [
      {
        pattern: `${target.hostname}/${component === 'api' ? 'api/*' : '*'}`,
        zone_name: target.zoneName,
      },
    ],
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
      ? {
          cache: { enabled: !useCatalog },
          vars: {
            MOTE_STORAGE_MODE: mode,
            ...shares,
            ...(shares.MOTE_SHARE_LINKS
              ? { MOTE_SITE_DOMAIN: target.hostname, ...aliasVars(storage) }
              : {}),
          },
        }
      : {
          ...(recovery.MOTE_PUBLICATION_RECOVERY ? { triggers: { crons: ['*/5 * * * *'] } } : {}),
          vars: {
            ...recovery,
            ...shares,
            MOTE_STORAGE_MODE: mode,
            ...(storage.sites ? { MOTE_SITE_DOMAIN: target.hostname } : {}),
            ...aliasVars(storage),
            ...draftVars(storage),
            ...access,
            ...(management === 'off' ? {} : { MOTE_MANAGEMENT_MODE: management }),
            VIEWER_BASE_URL: `https://${target.hostname}`,
            MOTE_AUTH_MODE: 'cloudflare-access',
            MOTE_ACCESS_ISSUER: targets.issuer,
            MOTE_ACCESS_AUD: target.aud,
            MOTE_ACCESS_HOSTNAME: target.hostname,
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
        compatibility_flags: ['nodejs_compat'],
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
  // API schedules are configured independently for each environment.
  delete inherited.triggers;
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
