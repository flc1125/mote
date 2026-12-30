import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  expectedConfig,
  validatePublishingRoutes,
  targets,
  offlineWrangler,
  root,
  sourceConfig,
  targetFor,
  validateSourceConfig,
} from './config.mjs';

const require = createRequire(join(root, 'apps/api/package.json'));
const { experimental_readRawConfig: readRaw } = require('wrangler');

describe('Worker source configuration allowlist', () => {
  it.each(['api', 'viewer'])('accepts checked-in formal %s configuration', (component) => {
    expect(() => sourceConfig(component)).not.toThrow();
  });

  it('allows only an offline site fixture and paired exact Admin and wildcard Site routes', () => {
    const raw = sourceConfig('site');
    for (const change of [
      (c) => (c.cache.enabled = true),
      (c) => (c.workers_dev = true),
      (c) => c.routes.push('*.mote.pub/*'),
      (c) => (c.d1_databases[0].remote = true),
      (c) => (c.r2_buckets[0].remote = true),
      (c) => (c.vars.MOTE_SITE_DOMAIN = 'wrong.invalid'),
    ]) {
      const bad = globalThis.structuredClone(raw);
      change(bad);
      expect(() => validateSourceConfig(bad, 'site')).toThrow();
    }
    for (const name of ['production', 'access-test']) {
      const domain = targetFor(name).hostname;
      const routes = targets.publishingRoutes[name];
      expect(routes).toEqual({ admin: 'admin.' + domain + '/*', site: '*.' + domain + '/*' });
      expect(() => validatePublishingRoutes(name, routes)).not.toThrow();
      for (const invalid of [
        { admin: routes.site },
        { site: '*' + domain + '/*' },
        { site: '*.other.invalid/*' },
        { admin: 'admin.' + domain + '/api/*' },
      ])
        expect(() => validatePublishingRoutes(name, { ...routes, ...invalid })).toThrow();
    }
  });
  it('accepts only an isolated, uncached admin fixture without remote routes', () => {
    const raw = sourceConfig('admin');
    for (const change of [
      (c) => (c.cache.enabled = true),
      (c) => (c.workers_dev = true),
      (c) => (c.preview_urls = true),
      (c) => c.routes.push('admin.mote.pub/*'),
      (c) => (c.d1_databases[0].remote = true),
      (c) => (c.r2_buckets[0].remote = true),
      (c) => (c.vars.MOTE_ACCESS_HOSTNAME = 'mote.pub'),
      (c) => (c.d1_databases[0].database_name = 'wrong'),
    ]) {
      const unsafe = globalThis.structuredClone(raw);
      change(unsafe);
      expect(() => validateSourceConfig(unsafe, 'admin')).toThrow();
    }
  });
  it('validates null-prototype TOML tables against the same allowlist', () => {
    const raw = {
      ...expectedConfig('api', 'production'),
      env: { 'access-test': expectedConfig('api', 'access-test') },
    };
    Object.setPrototypeOf(raw.routes[0], null);
    Object.setPrototypeOf(raw.env['access-test'].vars, null);

    expect(() => validateSourceConfig(raw, 'api')).not.toThrow();

    raw.env['access-test'].vars.MOTE_ACCESS_AUD = 'wrong-audience';
    expect(() => validateSourceConfig(raw, 'api')).toThrow('Test configuration drift');
  });

  it.each(['staging', '__proto__', '../production', ''])(
    'rejects environment %s',
    (environment) => {
      expect(() => targetFor(environment)).toThrow();
    },
  );

  it.each([
    [
      'wrong bucket',
      (raw) => {
        raw.r2_buckets[0].bucket_name = 'wrong-bucket';
      },
    ],
    [
      'wrong route',
      (raw) => {
        raw.routes[0].pattern = 'wrong.invalid/*';
      },
    ],
    [
      'wrong production zone',
      (raw) => {
        raw.routes[0].zone_name = 'flc.io';
      },
    ],
    [
      'legacy production hostname',
      (raw) => {
        raw.vars.MOTE_ACCESS_HOSTNAME = 'mote.flc.io';
      },
    ],
    [
      'wrong test zone',
      (raw) => {
        raw.env['access-test'].routes[0].zone_name = 'flc.io';
      },
    ],
    [
      'legacy token mode',
      (raw) => {
        raw.vars.MOTE_AUTH_MODE = 'token';
      },
    ],
    [
      'wrong Access audience',
      (raw) => {
        raw.vars.MOTE_ACCESS_AUD = 'wrong-audience';
      },
    ],
    [
      'unknown binding',
      (raw) => {
        raw.services = [{ binding: 'OTHER', service: 'other' }];
      },
    ],
    [
      'unknown environment',
      (raw) => {
        raw.env.other = {};
      },
    ],
  ])('rejects %s', (_label, change) => {
    const raw = globalThis.structuredClone(sourceConfig('api'));
    change(raw);
    expect(() => validateSourceConfig(raw, 'api')).toThrow();
  });

  it.each(['migrating', 'managed'])(
    'requires an isolated D1 binding and disables early hits in %s',
    (mode) => {
      const t = targetFor('access-test');
      const storage = {
        api: mode,
        viewer: mode,
        databaseName: 'test-only',
        databaseId: '00000000-0000-4000-8000-000000000001',
      };
      const config = expectedConfig('viewer', 'access-test', { ...t, storage });
      const withSites = () =>
        expectedConfig('api', 'access-test', { ...t, storage: { ...storage, sites: true } });
      if (mode === 'managed') expect(withSites().vars.MOTE_SITE_DOMAIN).toBe(t.hostname);
      else expect(withSites).toThrow();
      expect(
        expectedConfig('api', 'access-test', { ...t, storage }).vars.MOTE_SITE_DOMAIN,
      ).toBeUndefined();
      expect(config.cache.enabled).toBe(false);
      const original = t.storage;
      try {
        t.storage = storage;
        const raw = { ...expectedConfig('viewer', 'production'), env: { 'access-test': config } };
        expect(() => validateSourceConfig(raw, 'viewer')).not.toThrow();
        config.cache.enabled = true;
        expect(() => validateSourceConfig(raw, 'viewer')).toThrow('Test configuration drift');
      } finally {
        t.storage = original;
      }
      expect(config.vars.MOTE_STORAGE_MODE).toBe(mode);
      expect(config.d1_databases).toEqual([
        {
          binding: 'CATALOG',
          database_name: storage.databaseName,
          database_id: storage.databaseId,
          migrations_dir: '../../packages/storage/migrations',
        },
      ]);
      expect(() =>
        expectedConfig('api', 'access-test', {
          ...t,
          storage: { ...storage, databaseId: undefined },
        }),
      ).toThrow();
      expect(() =>
        expectedConfig('api', 'access-test', { ...t, storage: { ...storage, viewer: 'r2' } }),
      ).toThrow();
    },
  );
  it.each(['production', 'access-test'])('keeps managed Site resources isolated in %s', (name) => {
    const target = targetFor(name);
    const other = targetFor(name === 'production' ? 'access-test' : 'production');
    const storage = {
      api: 'managed',
      viewer: 'managed',
      sites: true,
      databaseName: 'isolated',
      databaseId: '00000000-0000-4000-8000-000000000002',
    };
    const config = (override = {}) =>
      expectedConfig('api', name, { ...target, storage, ...override });
    expect(config().vars.MOTE_SITE_DOMAIN).toBe(target.hostname);
    for (const field of ['hostname', 'bucket', 'aud', 'api', 'viewer']) {
      expect(() => config({ [field]: other[field] }), field).toThrow();
    }
    for (const source of [target, other]) {
      expect(() => config({ api: source.viewer })).toThrow('Worker names');
      expect(() => config({ viewer: source.api })).toThrow('Worker names');
    }
    const routes = targets.publishingRoutes[name];
    for (const admin of [
      'admin*.' + target.hostname + '/*',
      routes.site,
      routes.admin.replace('/*', '*'),
      'admin.' + other.hostname + '/*',
    ]) {
      expect(() => validatePublishingRoutes(name, { ...routes, admin })).toThrow();
    }
  });

  it.each(['api', 'viewer'])('keeps production %s on its own managed catalog', (role) => {
    const config = sourceConfig(role);
    const { storage } = targetFor('production');
    expect(config.compatibility_flags).toContain('nodejs_compat');
    expect(storage.spaceId).toBe('mote-production');
    expect(storage.shareLinks).toBe('write');
    expect(config.vars.MOTE_SHARE_LINKS).toBe('write');
    expect(config.vars.MOTE_SITE_DOMAIN).toBe('mote.pub');
    expect(config.vars.MOTE_SITE_ALIASES).toBe('write');
    expect(storage.databaseId).not.toBe(targetFor('access-test').storage.databaseId);
    expect(config.vars.MOTE_STORAGE_MODE).toBe('managed');
    expect(config.vars).not.toHaveProperty('MOTE_SITE_DRAFTS_EPOCH');
    expect(config.d1_databases).toMatchObject([
      { binding: 'CATALOG', database_name: 'mote-catalog', database_id: storage.databaseId },
    ]);
    expect(config.r2_buckets).toEqual([{ binding: 'DOCUMENTS', bucket_name: 'mote-documents' }]);
    if (role === 'viewer') {
      expect(config.triggers).toBeUndefined();
      expect(config.vars).not.toHaveProperty('MOTE_PUBLICATION_RECOVERY');
      expect(config.vars).not.toHaveProperty('MOTE_DOCUMENT_VERSIONS');
      expect(config.cache.enabled).toBe(false);
      expect(config.vars).not.toHaveProperty('MOTE_SITE_DRAFTS');
      expect(config.vars).not.toHaveProperty('MOTE_ACCESS_WRITES');
    } else {
      expect(storage.sites).toBe(true);
      expect(storage.aliases).toBe('write');
      expect(storage.accessWrites).toBe(true);
      expect(storage.drafts).toBe('write');
      expect(storage.recovery).toBe('write');
      expect(storage.documentVersions).toBe('write');
      expect(config.vars.MOTE_DOCUMENT_VERSIONS).toBe('write');
      expect(config.vars.MOTE_PUBLICATION_RECOVERY).toBe('write');
      expect(config.triggers).toEqual({ crons: ['*/5 * * * *'] });
      expect(config.vars.MOTE_SITE_DRAFTS).toBe('write');
      expect(config.vars.MOTE_ACCESS_WRITES).toBe('enabled');
    }
  });

  it.each(['api', 'viewer'])(
    'keeps %s on the managed test catalog with only its canonical route',
    (role) => {
      const config = sourceConfig(role).env['access-test'];
      expect(config.vars).not.toHaveProperty('MOTE_SHARE_LINKS');
      const suffix = role === 'api' ? '/api/*' : '/*';
      expect(config.routes).toEqual([{ pattern: 'test.mote.pub' + suffix, zone_name: 'mote.pub' }]);
      expect(config.vars.MOTE_STORAGE_MODE).toBe('managed');
      expect(config.d1_databases[0].database_id).toBe(targetFor('access-test').storage.databaseId);
      if (role === 'viewer') {
        expect(config.cache.enabled).toBe(false);
        expect(config.vars).toEqual({ MOTE_STORAGE_MODE: 'managed' });
        expect(config.triggers).toBeUndefined();
      } else {
        expect(config.vars).toMatchObject({
          VIEWER_BASE_URL: 'https://test.mote.pub',
          MOTE_ACCESS_HOSTNAME: 'test.mote.pub',
          MOTE_SITE_DOMAIN: 'test.mote.pub',
          MOTE_SITE_ALIASES: 'write',
          MOTE_ACCESS_WRITES: 'enabled',
          MOTE_MANAGEMENT_MODE: 'write',
          MOTE_SITE_DRAFTS: 'write',
          MOTE_PUBLICATION_RECOVERY: 'write',
        });
        expect(config.triggers).toEqual({ crons: ['*/5 * * * *'] });
      }
      expect(config.vars).not.toHaveProperty('MOTE_ACCESS_PREVIOUS_HOSTNAME');
      expect(expectedConfig(role, 'production').vars).not.toHaveProperty(
        'MOTE_ACCESS_PREVIOUS_HOSTNAME',
      );
      expect(() =>
        expectedConfig(role, 'access-test', {
          ...targetFor('access-test'),
          previous: { hostname: 'mote-test.flc.io', zoneName: 'flc.io' },
        }),
      ).toThrow();
    },
  );

  it('pins isolated test resources and a distinct Access audience', () => {
    expect(targetFor('access-test')).toEqual({
      storage: {
        api: 'managed',
        viewer: 'managed',
        sites: true,
        aliases: 'write',
        accessWrites: true,
        management: 'write',
        drafts: 'write',
        recovery: 'write',
        databaseName: 'mote-test-catalog',
        databaseId: expect.stringMatching(/^[a-f0-9-]{36}$/),
        spaceId: 'mote-test',
      },
      hostname: 'test.mote.pub',
      zoneName: 'mote.pub',
      api: 'mote-test-api',
      viewer: 'mote-test-viewer',
      bucket: 'mote-test-documents',
      aud: 'd4a8fb385f160677a736f54466c781d99b4806ae6b85d7d752c27ceda51ab859',
    });
    expect(targetFor('access-test').aud).not.toBe(targetFor('production').aud);
  });

  it.each(['api', 'viewer'])('keeps the %s probe local-only', (component) => {
    const config = readRaw({
      config: join(root, `apps/auth-probe/wrangler.${component}.jsonc`),
    });
    expect(config.redirected).toBeFalsy();
    const raw = config.rawConfig;
    expect(raw.account_id).toBe('00000000000000000000000000000000');
    expect(raw.name).toBe(`mote-local-probe-${component}`);
    expect(raw.routes).toEqual([]);
    expect(raw.workers_dev).toBe(false);
    expect(raw.preview_urls).toBe(false);
    expect(raw.r2_buckets).toEqual([
      { binding: 'DOCUMENTS', bucket_name: 'mote-local-probe-documents', remote: false },
    ]);
  });

  it('never lets the offline helper run a real deploy', () => {
    expect(() => offlineWrangler(['deploy'], '', '')).toThrow('dry-run');
  });
});

describe('Workers Builds migration contract', () => {
  it('keeps the test check separate and rejects develop as a source for main before checkout', async () => {
    const ci = await readFile(join(root, '.github/workflows/ci.yml'), 'utf8');
    expect(ci).toContain('branches: [main, develop]');
    expect(ci).toContain('types: [opened, synchronize, reopened, edited]');
    expect(ci).toContain(
      "(github.base_ref || github.ref_name) == 'develop' && 'check-develop' || 'check'",
    );
    const guard = ci.split('      - uses: actions/checkout')[0].split('        run: |\n')[1];
    expect(guard).toBeTruthy();
    for (const [head, base, status] of [
      ['develop', 'main', 1],
      ['main', 'develop', 0],
      ['fix/site', 'main', 0],
      ['fix/site', 'develop', 0],
      ['', '', 0],
    ]) {
      const result = spawnSync('sh', ['-c', guard], {
        env: { GITHUB_BASE_REF: base, GITHUB_HEAD_REF: head },
      });
      expect(result.status, head + ' -> ' + base).toBe(status);
    }
  });

  it('keeps CI quality checks, Worker dry-runs and CLI package verification', async () => {
    const ci = await readFile(join(root, '.github/workflows/ci.yml'), 'utf8');
    for (const command of [
      'pnpm lint',
      'pnpm typecheck',
      'pnpm test',
      'pnpm build',
      'pnpm --filter @mote/cli test:package',
      'pnpm format:check',
    ]) {
      expect(ci).toContain(command);
    }
    const rootPackage = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    expect(rootPackage.scripts).not.toHaveProperty('artifacts:prepare');
    expect(rootPackage.scripts).not.toHaveProperty('artifacts:verify');
    for (const component of ['api', 'viewer']) {
      const packageJson = JSON.parse(
        await readFile(join(root, `apps/${component}/package.json`), 'utf8'),
      );
      expect(packageJson.scripts.build).toBe(`node ../../scripts/workers/verify.mjs ${component}`);
      const production = globalThis.structuredClone(sourceConfig(component));
      delete production.env;
      expect(production).toEqual(expectedConfig(component, 'production'));
    }
  });

  it('has no repository-owned Worker deployment or secret-diagnostic workflow', async () => {
    for (const file of [
      '_deploy.yml',
      'deploy.yml',
      '_diagnose-secrets.yml',
      'diagnose-secrets.yml',
    ]) {
      await expect(access(join(root, '.github/workflows', file))).rejects.toThrow();
    }
    const release = await readFile(join(root, '.github/workflows/release.yml'), 'utf8');
    expect(release).not.toMatch(
      /CLOUDFLARE|wrangler deploy|scripts\/deploy|MOTE_SMOKE_|MOTE_DEPLOY_|deployment-result|deployments: write/,
    );
  });
});

it('keeps owner management off unless the managed API explicitly enables it', () => {
  for (const env of ['production', 'access-test']) {
    const base = targets.environments[env];
    const config = (role, management, extra = {}) =>
      expectedConfig(role, env, {
        ...base,
        storage: {
          ...base.storage,
          drafts: 'off',
          recovery: 'off',
          documentVersions: 'off',
          shareLinks: 'off',
          management,
          ...extra,
        },
      }).vars;
    expect(config('api', 'off')).not.toHaveProperty('MOTE_MANAGEMENT_MODE');
    for (const mode of ['read', 'write']) {
      expect(config('api', mode).MOTE_MANAGEMENT_MODE).toBe(mode);
      expect(config('api', mode)).not.toHaveProperty('MOTE_MANAGEMENT_SUBJECT');
      expect(config('viewer', mode)).not.toHaveProperty('MOTE_MANAGEMENT_MODE');
    }
    expect(() => config('api', 'enabled')).toThrow();
    expect(() =>
      config('api', 'write', {
        api: 'migrating',
        viewer: 'migrating',
        sites: false,
        aliases: 'off',
        accessWrites: false,
      }),
    ).toThrow(/management requires/);
  }
});
