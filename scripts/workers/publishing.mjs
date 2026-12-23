import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import {
  expectedConfig,
  root,
  routeHosts,
  targetFor,
  targets,
  validatePublishingRoutes,
} from './config.mjs';

// Derive both Workers from the same reviewed catalog, bucket, hostname and zone.
// Only offline verification supplies overrides. The preparation command always uses targets.json.
export function publishingPlan(
  environment,
  workers = targets.publishingWorkers[environment],
  storage = targetFor(environment).storage,
) {
  const target = targetFor(environment);
  const otherName = environment === 'production' ? 'access-test' : 'production';
  const other = targetFor(otherName);
  const peer = targets.publishingWorkers[otherName];
  const { adminMode, adminAud, siteEnabled } = workers;
  validatePublishingRoutes(environment);
  const names = [
    target.api,
    target.viewer,
    workers.admin,
    workers.site,
    other.api,
    other.viewer,
    peer.admin,
    peer.site,
  ];
  assert(
    names.every((name) => typeof name === 'string' && /^[a-z0-9-]+$/.test(name)) &&
      new Set(names).size === names.length,
    'Worker names must be distinct',
  );
  assert(['off', 'migrating', 'managed'].includes(adminMode), 'Invalid Admin mode');
  assert(typeof siteEnabled === 'boolean', 'Explicit Site switch required');
  assert(!storage.sites || siteEnabled, 'Enable the Site Worker before the Site API');
  assert(!siteEnabled || adminMode === 'managed', 'Reserve managed Admin before the wildcard');
  const viewer = expectedConfig('viewer', environment, { ...target, storage });
  if (storage.viewer === 'r2') {
    assert(adminMode === 'off', 'Admin requires a catalog');
    return { admin: null, site: null };
  }
  assert(
    typeof storage.databaseId === 'string' &&
      /^(?!00000000-)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(storage.databaseId) &&
      typeof storage.databaseName === 'string' &&
      storage.databaseName.trim(),
    'Reviewed D1 binding required',
  );
  assert(
    typeof storage.spaceId === 'string' && storage.spaceId.trim(),
    'Explicit catalog space required',
  );
  if (adminMode === 'off') return { admin: null, site: null };
  assert(storage.api !== 'r2', 'Admin requires the catalog on both Workers');
  assert(
    adminMode !== 'managed' || (storage.api === 'managed' && storage.viewer === 'managed'),
    'Admin writes require fully managed storage',
  );
  assert(
    typeof adminAud === 'string' &&
      /^[a-f0-9]{64}$/.test(adminAud) &&
      ![target.aud, other.aud, peer.adminAud].includes(adminAud),
    'Distinct Admin Access audience required',
  );
  const base = (role) => ({
    ...viewer,
    name: workers[role],
    account_id: targets.accountId,
    workers_dev: false,
    preview_urls: false,
    routes: [{ pattern: targets.publishingRoutes[environment][role], zone_name: target.zoneName }],
    vars: { MOTE_STORAGE_MODE: adminMode, MOTE_SITE_DOMAIN: target.hostname },
  });
  const admin = base('admin');
  // Exact routes take precedence over Site. Custom domains provide DNS and
  // TLS for the nested test hostnames outside Universal SSL's wildcard coverage.
  if (environment === 'access-test') {
    const hosts = routeHosts(environment);
    admin.routes = [
      ...hosts.map(({ hostname, zoneName }) => ({
        pattern: 'admin.' + hostname + '/*',
        zone_name: zoneName,
      })),
      ...hosts.map(({ hostname }) => ({ pattern: 'admin.' + hostname, custom_domain: true })),
    ];
  }
  return {
    admin: {
      ...admin,
      vars: {
        ...admin.vars,
        MOTE_ACCESS_ISSUER: targets.issuer,
        MOTE_ACCESS_AUD: adminAud,
        MOTE_ACCESS_HOSTNAME: 'admin.' + target.hostname,
        ...(target.previous
          ? { MOTE_ACCESS_PREVIOUS_HOSTNAME: 'admin.' + target.previous.hostname }
          : {}),
        MOTE_SPACE_ID: storage.spaceId,
      },
      secrets: { required: ['MOTE_ADMIN_SUBJECT', 'MOTE_CSRF_SECRET'] },
    },
    site: siteEnabled ? base('site') : null,
  };
}

// Wrangler resolves entrypoints and migrations relative to the generated file.
export async function writePublishingConfig(file, component, config) {
  const fromApp = (path) => relative(dirname(file), join(root, 'apps', component, path));
  await writeFile(
    file,
    JSON.stringify(
      {
        ...config,
        main: fromApp(config.main),
        d1_databases: config.d1_databases.map((db) => ({
          ...db,
          migrations_dir: fromApp(db.migrations_dir),
        })),
      },
      null,
      2,
    ) + '\n',
    { flag: 'wx' },
  );
}
