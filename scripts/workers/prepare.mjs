import assert from 'node:assert/strict';
import { log } from 'node:console';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { argv } from 'node:process';
import { root, sourceConfig, targetFor } from './config.mjs';
import { publishingPlan, writePublishingConfig } from './publishing.mjs';

const [, , component, environment] = argv;
assert(
  argv.length === 4 && ['admin', 'site'].includes(component),
  'Usage: node scripts/workers/prepare.mjs <admin|site> <production|access-test>',
);
targetFor(environment);
const dir = join(root, 'apps', component, '.wrangler');
const file = join(dir, 'mote-' + environment + '.json');
// A failed preparation must never leave an older deployable config in place.
await rm(file, { force: true });
for (const role of ['api', 'viewer', component]) sourceConfig(role);
const config = publishingPlan(environment)[component];
assert(config, component + ' is disabled for ' + environment + ' in scripts/workers/targets.json');
await mkdir(dir, { recursive: true });
await writePublishingConfig(file, component, config);
log('Prepared ' + config.name + ' at ' + file);
