import assert from 'node:assert/strict';
import { log } from 'node:console';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { argv } from 'node:process';
import {
  offlineWrangler,
  root,
  sourceConfig,
  targets,
  uploadParts,
  wranglerVersion,
} from './config.mjs';
import { publishingPlan, writePublishingConfig } from './publishing.mjs';

const component = argv[2];
sourceConfig(component);
const publishing = ['admin', 'site'].includes(component);

// Exercise both route shapes even before remote resources have been provisioned.
// Simulated bindings never enter the preparation command or an app directory.
function simulation(environment) {
  const digit = environment === 'production' ? '1' : '2';
  const plan = publishingPlan(
    environment,
    {
      ...targets.publishingWorkers[environment],
      adminMode: 'managed',
      adminAud: digit.repeat(64),
      siteEnabled: true,
    },
    {
      api: 'managed',
      viewer: 'managed',
      spaceId: 'example',
      databaseName: 'simulation-' + environment,
      databaseId: digit.repeat(8) + '-1234-4321-8123-123456789abc',
    },
  );
  return { ...plan[component], account_id: '0'.repeat(32) };
}
const app = join(root, 'apps', component);
const scratch = await mkdtemp(join(tmpdir(), `mote-${component}-dry-run-`));
try {
  const environments = ['production', 'access-test'];
  if (publishing) environments.unshift('local');
  for (const environment of environments) {
    let configPath = join(app, 'wrangler.toml');
    let simulated = false;
    if (publishing && environment !== 'local') {
      const config = publishingPlan(environment)[component];
      simulated = !config;
      configPath = join(scratch, environment + '.json');
      await writePublishingConfig(configPath, component, config ?? simulation(environment));
    }
    const output = join(scratch, `${environment}.multipart`);
    offlineWrangler(
      [
        'deploy',
        '--config',
        configPath,
        '--env',
        !publishing && environment === 'access-test' ? environment : '',
        '--dry-run',
        '--outfile',
        output,
      ],
      app,
      join(scratch, 'wrangler.log'),
    );
    const parts = await uploadParts(output);
    assert(parts['index.js'].size > 0, 'Worker bundle is empty');
    log(
      `Verified ${component}/${environment}${simulated ? ' (simulation)' : ''}: Wrangler ${wranglerVersion} dry-run produced ${parts['index.js'].size} bytes`,
    );
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
