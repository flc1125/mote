import { readFileSync, readdirSync } from 'node:fs';

// Load the same ordered migrations for Worker, storage and CLI integration tests.
const migrations = new URL('./migrations/', import.meta.url);
export const testSchema = readdirSync(migrations)
  .filter((name) => /^\d+_.*\.sql$/.test(name))
  .sort()
  .map((name) => readFileSync(new URL(name, migrations), 'utf8'))
  .join('\n');
