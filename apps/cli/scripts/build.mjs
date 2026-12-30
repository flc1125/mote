import { rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

await rm(resolve(packageDir, 'dist'), { recursive: true, force: true });
await build({
  absWorkingDir: packageDir,
  // Ship the stdio server beside the CLI without loading its SDK for other commands.
  entryPoints: { cli: 'src/cli.ts', index: 'src/index.ts', mcp: '../mcp/src/mcp.ts' },
  bundle: true,
  external: ['@napi-rs/keyring'],
  platform: 'node',
  format: 'esm',
  // Bundled CommonJS dependencies (YAML) still require Node built-ins.
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  target: 'node20',
  outdir: 'dist',
  logLevel: 'info',
});
