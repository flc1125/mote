import { createHash } from 'node:crypto';
import { lstat, open, readdir, realpath, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isSha256Hex } from '@mote/core';
import { operationActionSchema, operationIdSchema, type OperationAction } from '@mote/protocol';
import { apiOrigin } from './auth/urls.js';
import { defaultConfigPath } from './config.js';
import { CliError } from './errors.js';
import { readRecord, safeDirectory, save } from './site-project.js';

const QUERY_WINDOW_MS = 30 * 86400000;
type Instance = { apiUrl: string; configPath?: string };
/** @internal */
export type PendingRecord = {
  api: string;
  operationId: string;
  action: OperationAction;
  createdAt: string;
  project?: string;
  target: string;
};
type PendingItem = Pick<PendingRecord, 'operationId' | 'action' | 'createdAt'> & {
  mayHaveExpired?: true;
};

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

/** @internal No raw target IDs, deployment IDs or project paths go into the record. */
export function targetDigest(...fields: (string | number | boolean | null | undefined)[]) {
  return digest(JSON.stringify(fields));
}

async function projectDigest(projectRoot?: string) {
  if (projectRoot === undefined) return;
  const path = resolve(projectRoot);
  const info = await lstat(path);
  if (!projectRoot || !info.isDirectory()) throw new Error();
  return digest(JSON.stringify([await realpath(path), info.dev, info.ino]));
}

function storage(instance: Instance) {
  const api = apiOrigin(instance.apiUrl);
  const dir = join(dirname(instance.configPath ?? defaultConfigPath(process.env)), '.operations');
  const prefix = digest(api) + '-';
  const filename = (id: string) => prefix + digest(id) + '.json';
  async function ready(create = false) {
    if (process.platform !== 'win32' && !(await safeDirectory(dirname(dir), create))) return;
    return safeDirectory(dir, create, true);
  }
  async function read(name: string): Promise<PendingRecord | undefined> {
    const raw = await readRecord(join(dir, name));
    if (raw === undefined) return;
    const value = JSON.parse(raw) as PendingRecord;
    if (
      value.api !== api ||
      !operationIdSchema.safeParse(value.operationId).success ||
      filename(value.operationId) !== name ||
      !operationActionSchema.safeParse(value.action).success ||
      new Date(value.createdAt).toISOString() !== value.createdAt ||
      (value.project !== undefined && !isSha256Hex(value.project)) ||
      !isSha256Hex(value.target) ||
      Object.keys(value).some(
        (key) => !['api', 'operationId', 'action', 'createdAt', 'project', 'target'].includes(key),
      )
    )
      throw new Error();
    return value;
  }
  return { api, dir, prefix, filename, ready, read };
}

function storageError() {
  return new CliError(
    'Cannot safely access pending publication records. Check the private Mote configuration directory.',
  );
}

/** @internal */
export async function recordOperation(
  instance: Instance,
  input: Pick<PendingRecord, 'operationId' | 'action' | 'target'>,
  projectRoot?: string,
) {
  const { api, dir, ready, filename } = storage(instance);
  try {
    const record: PendingRecord = {
      api,
      ...input,
      createdAt: new Date().toISOString(),
      project: await projectDigest(projectRoot),
    };
    await ready(true);
    // Atomic, exclusive creation. A second process cannot replace another intent.
    await save(join(dir, filename(input.operationId)), JSON.stringify(record), false);
    if (process.platform !== 'win32') {
      const parent = await open(dir, 'r');
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    }
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new CliError('Operation already pending. Check its status without resubmitting.');
    throw storageError();
  }
}

/** @internal */
export async function pendingOperations(instance: Instance, projectRoot?: string) {
  const { dir, prefix, ready, read } = storage(instance);
  const operations: PendingItem[] = [];
  try {
    const project = await projectDigest(projectRoot);
    if (await ready()) {
      for (const name of await readdir(dir)) {
        if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
        const record = await read(name);
        if (!record || (project !== undefined && record.project !== project)) continue;
        const { operationId, action, createdAt } = record;
        const item: PendingItem = { operationId, action, createdAt };
        if (Date.now() - Date.parse(createdAt) >= QUERY_WINDOW_MS) item.mayHaveExpired = true;
        operations.push(item);
      }
    }
    return { operations: operations.sort((a, b) => a.createdAt.localeCompare(b.createdAt)) };
  } catch {
    throw storageError();
  }
}

/** @internal */
export async function pendingRecord(instance: Instance, operationId: string) {
  const { ready, read, filename } = storage(instance);
  try {
    if (await ready()) return await read(filename(operationId));
  } catch {
    throw storageError();
  }
}

/** @internal */
export async function forgetOperation(instance: Instance, record: PendingRecord) {
  const { dir, filename } = storage(instance);
  try {
    const current = await pendingRecord(instance, record.operationId);
    if (!current) return;
    if (
      current.createdAt !== record.createdAt ||
      current.action !== record.action ||
      current.target !== record.target ||
      current.project !== record.project
    )
      throw new Error();
    await unlink(join(dir, filename(record.operationId)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw storageError();
  }
}
