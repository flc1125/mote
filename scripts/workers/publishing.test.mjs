import { expect, it } from 'vitest';
import { targets, targetFor, expectedConfig } from './config.mjs';
import { publishingPlan } from './publishing.mjs';

const workers = {
  admin: 'mote-test-admin',
  site: 'mote-test-site',
  adminMode: 'managed',
  adminAud: 'a'.repeat(64),
  siteEnabled: true,
};
const storage = {
  api: 'managed',
  viewer: 'managed',
  spaceId: 'sample',
  databaseName: 'example-test',
  databaseId: '12345678-1234-4321-8123-123456789abc',
};
const plan = (overrides = {}, changes = {}) =>
  publishingPlan('access-test', { ...workers, ...overrides }, { ...storage, ...changes });

it('keeps production Admin on its exact hostname alongside the Site wildcard', () => {
  const { admin, site } = publishingPlan('production');
  const { storage } = targetFor('production');
  expect(admin.compatibility_flags).toContain('nodejs_compat');
  expect(site.compatibility_flags).toContain('nodejs_compat');
  expect(site).toMatchObject({
    name: 'mote-site',
    workers_dev: false,
    preview_urls: false,
    cache: { enabled: false },
    d1_databases: [{ binding: 'CATALOG', database_id: storage.databaseId }],
    r2_buckets: [{ binding: 'DOCUMENTS', bucket_name: 'mote-documents' }],
  });
  expect(site.routes).toEqual([{ pattern: '*.mote.pub/*', zone_name: 'mote.pub' }]);
  expect(site.vars).toEqual({
    MOTE_STORAGE_MODE: 'managed',
    MOTE_SITE_DOMAIN: 'mote.pub',
    MOTE_SHARE_LINKS: 'write',
    MOTE_SITE_ALIASES: 'write',
    MOTE_SITE_DRAFTS: 'write',
    MOTE_SITE_DRAFTS_EPOCH: expect.stringMatching(/^\d{13}$/),
  });
  expect(site).not.toHaveProperty('secrets');
  expect(site).not.toHaveProperty('triggers');
  expect(admin).not.toHaveProperty('triggers');
  expect(admin.routes).toEqual([{ pattern: 'admin.mote.pub/*', zone_name: 'mote.pub' }]);
  expect(admin).toMatchObject({
    name: 'mote-admin',
    workers_dev: false,
    preview_urls: false,
    cache: { enabled: false },
    d1_databases: [{ binding: 'CATALOG', database_id: storage.databaseId }],
    r2_buckets: [{ binding: 'DOCUMENTS', bucket_name: 'mote-documents' }],
    secrets: { required: ['MOTE_ADMIN_SUBJECT', 'MOTE_CSRF_SECRET'] },
  });
  expect(admin.vars).toEqual({
    MOTE_STORAGE_MODE: 'managed',
    MOTE_SITE_DOMAIN: 'mote.pub',
    MOTE_SHARE_LINKS: 'write',
    MOTE_SITE_ALIASES: 'write',
    MOTE_SITE_DRAFTS: 'write',
    MOTE_PUBLICATION_RECOVERY: 'write',
    MOTE_DOCUMENT_VERSIONS: 'write',
    MOTE_ACCESS_WRITES: 'enabled',
    MOTE_ACCESS_HOSTNAME: 'admin.mote.pub',
    MOTE_ACCESS_ISSUER: targets.issuer,
    MOTE_ACCESS_AUD: targets.publishingWorkers.production.adminAud,
    MOTE_SPACE_ID: 'mote-production',
  });
});

it('requires managed Admin while the production wildcard is enabled', () => {
  const workers = { ...targets.publishingWorkers.production, adminMode: 'migrating' };
  expect(() => publishingPlan('production', workers)).toThrow(/managed Admin/);
});

it('can prepare a read-only production Admin before enabling Site', () => {
  const { admin } = publishingPlan('production');
  const fallback = publishingPlan(
    'production',
    { ...targets.publishingWorkers.production, adminMode: 'migrating', siteEnabled: false },
    {
      ...targetFor('production').storage,
      sites: false,
      aliases: 'off',
      accessWrites: false,
      drafts: 'off',
      shareLinks: 'off',
    },
  );
  const vars = { ...admin.vars, MOTE_STORAGE_MODE: 'migrating' };
  delete vars.MOTE_SITE_ALIASES;
  delete vars.MOTE_ACCESS_WRITES;
  delete vars.MOTE_SITE_DRAFTS;
  delete vars.MOTE_PUBLICATION_RECOVERY;
  delete vars.MOTE_DOCUMENT_VERSIONS;
  delete vars.MOTE_SHARE_LINKS;
  expect(fallback).toEqual({
    admin: { ...admin, vars },
    site: null,
  });
});

it('keeps disabled production Workers out of the deployment plan', () => {
  const off = {
    ...targets.publishingWorkers.production,
    adminMode: 'off',
    adminAud: null,
    siteEnabled: false,
  };
  expect(() => publishingPlan('production', off)).toThrow(/before the Site API/);
  const storage = {
    ...targetFor('production').storage,
    sites: false,
    aliases: 'off',
    drafts: 'off',
  };
  expect(() => publishingPlan('production', off, storage)).toThrow(/access requires managed Admin/);
  const noWrites = { ...storage, accessWrites: false, shareLinks: 'write' };
  expect(() => publishingPlan('production', off, noWrites)).toThrow(/Issuing links requires/);
  expect(publishingPlan('production', off, { ...noWrites, shareLinks: 'off' })).toEqual({
    admin: null,
    site: null,
  });
});

it('enables test Site and drafts while keeping owner-only bindings on Admin', () => {
  const { admin, site } = publishingPlan('access-test');
  expect(site.name).toBe('mote-test-site');
  expect(site.routes).toEqual([{ pattern: '*.test.mote.pub/*', zone_name: 'mote.pub' }]);
  expect(site.vars).toEqual({
    MOTE_STORAGE_MODE: 'managed',
    MOTE_SITE_DOMAIN: 'test.mote.pub',
    MOTE_SITE_ALIASES: 'write',
    MOTE_SITE_DRAFTS: 'write',
    MOTE_SITE_DRAFTS_EPOCH: expect.stringMatching(/^\d{13}$/),
  });
  expect(site).not.toHaveProperty('secrets');
  expect(admin.name).toBe('mote-test-admin');
  expect(admin.secrets).toEqual({ required: ['MOTE_ADMIN_SUBJECT', 'MOTE_CSRF_SECRET'] });
  expect(admin.vars).toEqual({
    MOTE_STORAGE_MODE: 'managed',
    MOTE_SITE_DOMAIN: 'test.mote.pub',
    MOTE_ACCESS_ISSUER: targets.issuer,
    MOTE_ACCESS_AUD: targets.publishingWorkers['access-test'].adminAud,
    MOTE_ACCESS_HOSTNAME: 'admin.test.mote.pub',
    MOTE_SPACE_ID: 'mote-test',
    MOTE_SITE_ALIASES: 'write',
    MOTE_ACCESS_WRITES: 'enabled',
    MOTE_SITE_DRAFTS: 'write',
    MOTE_PUBLICATION_RECOVERY: 'write',
  });
  expect(admin.routes).toEqual([
    { pattern: 'admin.test.mote.pub/*', zone_name: 'mote.pub' },
    { pattern: 'admin.test.mote.pub', custom_domain: true },
  ]);
});

it('allows read-only Admin during import and delays the wildcard and API independently', () => {
  const { admin, site } = plan(
    { adminMode: 'migrating', siteEnabled: false },
    { api: 'migrating', viewer: 'migrating' },
  );
  expect(site).toBeNull();
  expect(admin.vars.MOTE_STORAGE_MODE).toBe('migrating');
  expect(plan({ siteEnabled: false }).site).toBeNull();
  expect(plan({}, { sites: true })).toEqual(plan());
});

it('selects only the reviewed test resources and isolates user code from Admin bindings', () => {
  const { admin, site } = plan();
  const target = targetFor('access-test');
  for (const [role, config] of Object.entries({ admin, site })) {
    expect(config).toMatchObject({
      name: workers[role],
      account_id: targets.accountId,
      routes: expect.arrayContaining([
        { pattern: targets.publishingRoutes['access-test'][role], zone_name: target.zoneName },
      ]),
      workers_dev: false,
      preview_urls: false,
      cache: { enabled: false },
      d1_databases: [
        {
          binding: 'CATALOG',
          database_id: storage.databaseId,
          database_name: storage.databaseName,
        },
      ],
      r2_buckets: [{ binding: 'DOCUMENTS', bucket_name: target.bucket }],
    });
  }
  expect(site.vars).toEqual({ MOTE_SITE_DOMAIN: target.hostname, MOTE_STORAGE_MODE: 'managed' });
  expect(site).not.toHaveProperty('secrets');
  expect(admin.secrets.required).toEqual(['MOTE_ADMIN_SUBJECT', 'MOTE_CSRF_SECRET']);
  expect(admin.vars).toEqual({
    ...site.vars,
    MOTE_ACCESS_HOSTNAME: 'admin.' + target.hostname,
    MOTE_ACCESS_ISSUER: targets.issuer,
    MOTE_ACCESS_AUD: workers.adminAud,
    MOTE_SPACE_ID: storage.spaceId,
  });
});

it.each([
  [{ adminMode: 'off', siteEnabled: false }, { databaseId: 'fixture' }],
  [{ adminMode: 'off' }, {}],
  [
    { adminMode: 'migrating', siteEnabled: false },
    { api: 'r2', viewer: 'migrating' },
  ],
  [{ adminMode: 'migrating' }, {}],
  [{ adminMode: 'invalid' }, {}],
  [{ adminAud: null }, {}],
  [{ adminAud: targetFor('production').aud }, {}],
  [{ adminAud: targetFor('access-test').aud }, {}],
  [{ admin: workers.site }, {}],
  [{ site: targetFor('production').viewer }, {}],
  [{ site: targets.publishingWorkers.production.admin }, {}],
  [{ siteEnabled: false }, { sites: true }],
  [{}, { api: 'migrating' }],
  [{}, { viewer: 'migrating' }],
  [{}, { spaceId: ' ' }],
  [{}, { databaseId: '00000000-0000-4000-8000-000000000002' }],
  [{}, { databaseName: '' }],
])('rejects unsafe Worker or storage settings %#', (settings, bindings) => {
  expect(() => plan(settings, bindings)).toThrow();
});

it('rejects reused Admin audiences and D1 resources across environments', () => {
  const production = targets.publishingWorkers.production;
  const otherStorage = targetFor('production').storage;
  const snapshot = { ...production };
  try {
    production.adminAud = workers.adminAud;
    expect(() => plan()).toThrow(/audience/);
    production.adminAud = snapshot.adminAud;
    targetFor('production').storage = { ...otherStorage, databaseId: storage.databaseId };
    expect(() => plan()).toThrow(/D1/);
  } finally {
    Object.assign(production, snapshot);
    targetFor('production').storage = otherStorage;
  }
});

it('keeps alias policy consistent across the three Site components, excluded from Viewer', () => {
  for (const aliases of ['read', 'write']) {
    const changes = { sites: true, aliases, reservedSubdomains: ['billing', 'mail'] };
    const { site, admin } = plan({}, changes);
    const target = targetFor('access-test');
    const override = { ...target, storage: { ...storage, ...changes } };
    for (const config of [site, admin, expectedConfig('api', 'access-test', override)])
      expect(config.vars).toMatchObject({
        MOTE_SITE_ALIASES: aliases,
        MOTE_RESERVED_SUBDOMAINS: 'billing,mail',
      });
    expect(expectedConfig('viewer', 'access-test', override).vars).not.toHaveProperty(
      'MOTE_SITE_ALIASES',
    );
  }
  expect(() => plan({}, { aliases: 'write' })).toThrow();
  expect(() => plan({}, { sites: true, aliases: 'invalid' })).toThrow();
  expect(() =>
    plan({}, { sites: true, aliases: 'write', reservedSubdomains: ['mail.example'] }),
  ).toThrow();
});

it('keeps drafts off by default and renews the Site preview cutoff on every preparation', () => {
  const target = targetFor('access-test');
  for (const worker of Object.values(plan()))
    expect(worker.vars).not.toHaveProperty('MOTE_SITE_DRAFTS');
  for (const drafts of ['read', 'write']) {
    const settings = {
      ...storage,
      sites: true,
      management: 'read',
      drafts,
    };
    const start = Date.now();
    const { site, admin } = plan({}, settings);
    for (const worker of [site, admin]) expect(worker.vars.MOTE_SITE_DRAFTS).toBe(drafts);
    expect(admin.vars).not.toHaveProperty('MOTE_SITE_DRAFTS_EPOCH');
    expect(Number(site.vars.MOTE_SITE_DRAFTS_EPOCH)).toBeGreaterThanOrEqual(start);
    expect(Number(site.vars.MOTE_SITE_DRAFTS_EPOCH)).toBeLessThanOrEqual(Date.now());
    const api = expectedConfig('api', 'access-test', { ...target, storage: settings });
    expect(api.vars.MOTE_SITE_DRAFTS).toBe(drafts);
    expect(api.vars).not.toHaveProperty('MOTE_SITE_DRAFTS_EPOCH');
    expect(
      expectedConfig('viewer', 'access-test', { ...target, storage: settings }).vars,
    ).not.toHaveProperty('MOTE_SITE_DRAFTS');
  }
  for (const changes of [{ drafts: 'bad' }, { sites: false }, { management: 'off' }]) {
    expect(() =>
      plan({}, { sites: true, management: 'write', drafts: 'read', ...changes }),
    ).toThrow();
  }
});

it('enables access writes only on the two managed writers after explicit review', () => {
  const changes = { accessWrites: true };
  const { admin, site } = plan({}, changes);
  expect(admin.vars.MOTE_ACCESS_WRITES).toBe('enabled');
  expect(site.vars).not.toHaveProperty('MOTE_ACCESS_WRITES');
  expect(plan().admin.vars).not.toHaveProperty('MOTE_ACCESS_WRITES');
  expect(() => plan({ adminMode: 'off', siteEnabled: false }, changes)).toThrow();
  expect(() => plan({}, { accessWrites: 'true' })).toThrow();
  const t = targetFor('access-test');
  const override = { ...t, storage: { ...storage, ...changes } };
  expect(expectedConfig('api', 'access-test', override).vars.MOTE_ACCESS_WRITES).toBe('enabled');
  expect(expectedConfig('viewer', 'access-test', override).vars).not.toHaveProperty(
    'MOTE_ACCESS_WRITES',
  );
});

it('gates recovery and reconciliation together on the managed API and keeps reader Workers unchanged', () => {
  const t = targetFor('access-test');
  const api = (recovery) =>
    expectedConfig('api', 'access-test', { ...t, storage: { ...storage, recovery } });
  expect(api('off').vars).not.toHaveProperty('MOTE_PUBLICATION_RECOVERY');
  expect(api('off')).not.toHaveProperty('triggers');
  expect(() => api('bad')).toThrow(/recovery/);
  expect(() => plan({}, { api: 'migrating', viewer: 'migrating', recovery: 'read' })).toThrow(
    /recovery/,
  );
  for (const recovery of ['read', 'write']) {
    const { site, admin } = plan(
      {},
      { sites: true, drafts: 'write', management: 'write', recovery },
    );
    expect(api(recovery).triggers).toEqual({ crons: ['*/5 * * * *'] });
    expect(api(recovery).vars.MOTE_PUBLICATION_RECOVERY).toBe(recovery);
    expect(admin.vars.MOTE_PUBLICATION_RECOVERY).toBe(recovery);
    expect(admin).not.toHaveProperty('triggers');
    expect(site.vars).not.toHaveProperty('MOTE_PUBLICATION_RECOVERY');
    expect(
      expectedConfig('viewer', 'access-test', { ...t, storage: { ...storage, recovery } }).vars,
    ).not.toHaveProperty('MOTE_PUBLICATION_RECOVERY');
  }
});

it('gates Markdown history and writes independently on API and Admin only', () => {
  const target = targetFor('access-test');
  for (const documentVersions of ['read', 'write']) {
    const changes = { documentVersions, recovery: 'write', management: 'write' };
    const { admin, site } = plan({}, changes);
    const override = { ...target, storage: { ...storage, ...changes } };
    expect(admin.vars.MOTE_DOCUMENT_VERSIONS).toBe(documentVersions);
    expect(expectedConfig('api', 'access-test', override).vars.MOTE_DOCUMENT_VERSIONS).toBe(
      documentVersions,
    );
    expect(site.vars).not.toHaveProperty('MOTE_DOCUMENT_VERSIONS');
    expect(expectedConfig('viewer', 'access-test', override).vars).not.toHaveProperty(
      'MOTE_DOCUMENT_VERSIONS',
    );
  }
  expect(plan().admin.vars).not.toHaveProperty('MOTE_DOCUMENT_VERSIONS');
  for (const disabled of [{ management: 'off' }, { recovery: 'off' }]) {
    expect(() =>
      plan({}, { documentVersions: 'read', management: 'read', recovery: 'read', ...disabled }),
    ).toThrow('Markdown versions require owner management and publication recovery');
  }
  for (const mode of ['read', 'off']) {
    const message =
      mode === 'read'
        ? 'Markdown writes require writable management and recovery'
        : 'Markdown versions require owner management and publication recovery';
    expect(() =>
      plan({}, { documentVersions: 'write', recovery: mode, management: 'write' }),
    ).toThrow(message);
    expect(() =>
      plan({}, { documentVersions: 'write', recovery: 'write', management: mode }),
    ).toThrow(message);
  }
  expect(() => plan({}, { documentVersions: 'unknown' })).toThrow();
});

it('keeps share links off unless every reader and owner path is ready', () => {
  const target = targetFor('production');
  const vars = (role, updates) =>
    expectedConfig(role, 'production', { ...target, storage: { ...target.storage, ...updates } })
      .vars;
  for (const role of ['api', 'viewer']) {
    expect(vars(role, { shareLinks: 'off' })).not.toHaveProperty('MOTE_SHARE_LINKS');
    expect(() => vars(role, { shareLinks: 'invalid' })).toThrow();
    expect(() =>
      vars(role, { shareLinks: 'write', recovery: 'read', documentVersions: 'read' }),
    ).toThrow();
    expect(() => vars(role, { shareLinks: 'write', accessWrites: false })).toThrow();
    expect(vars(role, { shareLinks: 'write' }).MOTE_SHARE_LINKS).toBe('write');
  }
  expect(vars('viewer', { shareLinks: 'read' })).toMatchObject({
    MOTE_SITE_DOMAIN: target.hostname,
    MOTE_SHARE_LINKS: 'read',
    MOTE_SITE_ALIASES: 'write',
  });
  const { admin, site } = publishingPlan('production', undefined, {
    ...target.storage,
    shareLinks: 'read',
  });
  for (const worker of [admin, site]) expect(worker.vars.MOTE_SHARE_LINKS).toBe('read');
});
