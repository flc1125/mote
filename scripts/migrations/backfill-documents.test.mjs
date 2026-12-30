import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execPath } from 'node:process';
import { expect, it } from 'vitest';
import { root } from '../workers/config.mjs';

const { getPlatformProxy } = createRequire(join(root, 'apps/api/package.json'))('wrangler');
const script = join(root, 'scripts/migrations/backfill-documents.mjs');

it('resumes a private local checkpoint and reconciles two imports without disclosing IDs', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'mote-backfill-test-'));
  const path = join(scratch, 'state');
  const id = '7Vk3mQ9x2NFaP4Ls';
  const content = '# private example';
  const proxy = () =>
    getPlatformProxy({
      configPath: join(root, 'scripts/migrations/wrangler.fixture.jsonc'),
      remoteBindings: false,
      envFiles: [],
      persist: { path: join(path, 'v3') },
    });
  function run(file, ...flags) {
    const output = execFileSync(
      execPath,
      [
        script,
        '--target',
        'local',
        '--space-id',
        'test',
        '--persist-to',
        path,
        '--checkpoint',
        join(scratch, file),
        '--page-size',
        '1',
        ...flags,
      ],
      { encoding: 'utf8', stdio: 'pipe' },
    );
    expect(output).not.toContain(id);
    expect(output).not.toContain(content);
    return JSON.parse(output);
  }
  try {
    const seed = await proxy();
    try {
      const { DOCUMENTS, CATALOG } = seed.env;
      const sql = await readFile(
        join(root, 'packages/storage/migrations/0001_catalog.sql'),
        'utf8',
      );
      await CATALOG.batch(
        sql
          .split(';')
          .filter((s) => s.trim())
          .map((s) => CATALOG.prepare(s)),
      );
      await DOCUMENTS.put(`documents/${id}/document.md`, content);
      await DOCUMENTS.put(
        `documents/${id}/manifest.json`,
        JSON.stringify({
          version: 1,
          id,
          createdAt: '2026-12-23T00:00:00Z',
          source: {
            name: 'README.md',
            size: content.length,
            sha256: createHash('sha256').update(content).digest('hex'),
          },
          assets: [],
        }),
      );
    } finally {
      await seed.dispose();
    }
    expect(run('scan', '--max-pages', '1')).toMatchObject({
      apply: false,
      pages: 1,
      complete: false,
    });
    expect((await stat(join(scratch, 'scan'))).mode & 0o777).toBe(0o600);
    expect(() => run('scan', '--apply')).toThrow();
    expect(run('scan')).toMatchObject({ apply: false, complete: true, valid: 1, pages: 2 });
    expect(run('pass1', '--apply')).toMatchObject({ inserted: 1, matched: 1, unique: 1, valid: 1 });
    expect(run('pass2', '--apply')).toMatchObject({ inserted: 0, matched: 1, unique: 1, valid: 1 });
    expect(() => run('pass2', '--apply')).toThrow();
    const update = await proxy();
    try {
      await update.env.CATALOG.prepare("UPDATE publications SET state='deleted'").run();
    } finally {
      await update.dispose();
    }
    let failure;
    try {
      run('review', '--apply');
    } catch (e) {
      failure = e;
    }
    expect(failure.status).toBe(2);
    expect(failure.stdout).not.toContain(id);
    expect(JSON.parse(failure.stdout)).toMatchObject({
      valid: 0,
      unique: 0,
      issues: { deleted: 1 },
    });
    expect(JSON.parse(await readFile(join(scratch, 'review'), 'utf8')).errors).toEqual([
      { id, reason: 'deleted' },
    ]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);

it('requires an explicit supported target before opening bindings', () => {
  for (const extra of [[], ['--target', 'unknown'], ['--target', 'local']]) {
    expect(() =>
      execFileSync(execPath, [script, '--checkpoint', 'unused', '--space-id', 'test', ...extra], {
        stdio: 'pipe',
      }),
    ).toThrow();
  }
});
