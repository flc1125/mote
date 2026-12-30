import { webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { client } from '../../apps/admin/src/client.ts';
import { documentClient } from '../../apps/admin/src/document-client.ts';
import { recoveryClient } from '../../apps/admin/src/recovery-client.ts';

const intent = {
  id: 'a'.repeat(20),
  deploymentId: 'b'.repeat(20),
  version: 5,
  revision: 9,
  action: 'promote-draft',
  kind: 'site',
};
const operationId = 'e22a7830-463b-4907-84a3-688966042044';
const receipt = { siteId: intent.id, deploymentId: intent.deploymentId, version: 5, revision: 10 };
function page(api, storage = new Map(), recovery = 'write', hostname = 'admin.example.com') {
  const node = (tag, cls, textContent) => ({
    tag,
    cls,
    textContent,
    children: [],
    append(...nodes) {
      this.children.push(...nodes);
    },
    replaceChildren(...nodes) {
      this.children = nodes;
    },
  });
  const section = node('section');
  const localStorage = {
    get length() {
      return storage.size;
    },
    key: (index) => [...storage.keys()][index],
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, val) => storage.set(key, val),
    removeItem: (key) => storage.delete(key),
  };
  const context = {
    node,
    $: () => section,
    api,
    localStorage,
    crypto: { randomUUID: () => operationId, subtle: webcrypto.subtle },
    TextEncoder: globalThis.TextEncoder,
    document: { body: { dataset: { recovery, documents: 'write' } } },
    load: vi.fn(),
    window: { addEventListener: vi.fn(), location: { hostname } },
  };
  const promote = runInNewContext(recoveryClient + '\nrenderOperations(); promoteDraft;', context);
  const buttons = () =>
    section.children.flatMap((item) => item.children).filter((item) => item.tag === 'button');
  const rollback = runInNewContext(documentClient + '\nrollbackDocument;', context);
  return { section, promote, rollback, storage, buttons, localStorage };
}
it('saves only a private ID and target digest before the POST and only queries on recovery, even across reloads', async () => {
  const store = new Map();
  const api = vi.fn(async (path, input) => {
    expect(path).toBe('sites/drafts');
    expect(input).toEqual({ ...intent, operationId });
    expect(store.size).toBe(1);
    throw new Error('connection interrupted');
  });
  const p = page(api, store);
  await expect(p.promote(intent)).rejects.toThrow(/核对/);
  expect(api).toHaveBeenCalledTimes(1);
  const saved = JSON.stringify([...store]);
  expect(saved).toContain(operationId);
  expect(saved).not.toContain(intent.id);
  expect(saved).not.toContain(intent.deploymentId);
  const pending = vi.fn(async () => ({ operationId, status: 'unknown' }));
  const after = page(pending, store);
  expect(after.section.hidden).toBe(false);
  await after.buttons()[0].onclick();
  expect(pending).toHaveBeenCalledExactlyOnceWith('operations', { action: 'status', operationId });
  expect(store.size).toBe(1);
  const result = {
    operationId,
    action: 'promote-draft',
    status: 'committed',
    receipt: { ...receipt, url: 'https://' + intent.id + '.example.com' },
    current: {
      state: 'active',
      expired: false,
      access: { mode: 'link', expiresAt: null },
      liveVersion: 6,
      isCurrent: false,
      customUrl: 'https://reports.example.com',
    },
  };
  pending.mockResolvedValueOnce({ ...result, receipt: { ...receipt, version: 6 } });
  await after.buttons()[0].onclick();
  expect(store.size).toBe(1);
  pending.mockResolvedValueOnce(result);
  await after.buttons()[0].onclick();
  expect(store.size).toBe(0);
  expect(JSON.stringify(after.section)).toMatch(/v5.*v6/);
});
it('prevents submission if local persistence fails and keeps mismatched acknowledgements unresolved', async () => {
  const api = vi.fn(async () => ({ ...receipt, status: 'live', operationId: 'wrong' }));
  const blocked = page(api);
  blocked.localStorage.setItem = () => {
    throw new Error('storage is disabled');
  };
  await expect(blocked.promote(intent)).rejects.toThrow(/未提交/);
  expect(api).not.toHaveBeenCalled();
  const p = page(api);
  await expect(p.promote(intent)).rejects.toThrow(/核对/);
  expect(p.storage.size).toBe(1);
});

it('retains a contradictory live acknowledgement and clears a complete one', async () => {
  const live = {
    ...receipt,
    operationId,
    status: 'live',
    access: { mode: 'link', expiresAt: null },
    expired: false,
    url: 'https://' + intent.id + '.example.com',
  };
  for (const change of [
    { error: 'DRAFT_STALE' },
    { url: 'https://' + intent.id + '.other.example' },
    { url: live.url + '.other.example' },
    { url: live.url + ':443' },
    { customUrl: 'https://reports.other.example' },
    { customUrl: 'https://reports.extra.example.com' },
    { customUrl: 'https://admin.example.com' },
    { customUrl: 'https://Reports.example.com' },
    { customUrl: 'https://v-preview.example.com' },
    { customUrl: live.url },
  ]) {
    const damaged = page(async () => ({ ...live, ...change }));
    await expect(damaged.promote(intent)).rejects.toThrow(/核对/);
    expect(damaged.storage.size).toBe(1);
  }
  const valid = page(async () => live);
  await expect(valid.promote(intent)).resolves.toEqual(live);
  expect(valid.storage.size).toBe(0);
});

it('verifies the entire instance domain even without operation tracking', async () => {
  const result = {
    ...receipt,
    status: 'live',
    access: { mode: 'link', expiresAt: null },
    expired: false,
    url: 'https://' + intent.id + '.test.example.com',
    customUrl: 'https://reports.test.example.com',
  };
  const api = vi
    .fn()
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce({ ...result, url: 'https://' + intent.id + '.example.com' });
  const p = page(api, new Map(), 'off', 'admin.test.example.com');
  await expect(p.promote(intent)).resolves.toEqual(result);
  await expect(p.promote(intent)).rejects.toThrow(/核对/);
  expect(api).toHaveBeenCalledWith('sites/drafts', intent);
  expect(p.storage.size).toBe(0);
});

it('keeps malformed and contradictory promotion results unresolved', async () => {
  const api = vi.fn().mockRejectedValueOnce(new Error('interrupted'));
  const p = page(api);
  await expect(p.promote(intent)).rejects.toThrow(/核对/);
  for (const broken of [
    { status: 'failed' },
    { status: 'failed', error: { code: ['DRAFT_STALE'] } },
    { status: 'failed', error: { code: 'broken' } },
    { status: 'failed', error: { code: 'DRAFT_STALE', message: 'private' } },
    { status: 'failed', error: { code: 'DRAFT_STALE' }, receipt },
    { status: 'failed', error: { code: 'DRAFT_STALE' }, current: {} },
    { status: 'committed', receiptAvailable: false, receipt },
    { status: 'committed', receiptAvailable: false, current: {} },
    { status: 'committed', receipt, error: { code: 'DRAFT_STALE' } },
    { status: 'committed', receipt: { ...receipt, generatedPassword: 'private' } },
    { status: 'committed', receipt: { ...receipt, url: 'broken' } },
    {
      status: 'committed',
      receipt: { ...receipt, url: 'https://' + intent.id + '.example.com.other.example' },
    },
    { status: 'committed', receipt, current: { customUrl: 'https://reports.other.example' } },
    { status: 'committed', receipt, current: { access: { mode: 'link' } } },
    { status: 'committed', receipt, current: { liveVersion: 'private' } },
    { status: 'committed', receipt, current: { liveVersion: 6, isCurrent: true } },
  ]) {
    api.mockResolvedValueOnce({ operationId, action: intent.action, ...broken });
    await p.buttons()[0].onclick();
    expect(p.storage.size, JSON.stringify(broken)).toBe(1);
    expect(JSON.stringify(p.section)).toMatch(/核对失败/);
  }
});

it.each([
  [{ status: 'failed', error: { code: 'DRAFT_STALE' } }, /正式版已切换/],
  [{ status: 'failed', error: { code: 'STATE_CONFLICT' } }, /已确认这次未上线/],
  [{ status: 'committed', receiptAvailable: false }, /回执已不可用/],
])('only clears a validated terminal promotion result %o', async (terminal, message) => {
  const api = vi.fn().mockRejectedValueOnce(new Error('interrupted'));
  const p = page(api);
  await expect(p.promote(intent)).rejects.toThrow(/核对/);
  api.mockResolvedValueOnce({ operationId, action: intent.action, ...terminal });
  await p.buttons()[0].onclick();
  expect(p.storage.size).toBe(0);
  expect(JSON.stringify(p.section)).toMatch(message);
});

it.each([
  [409, 'OPERATION_ID_REUSED'],
  [429, 'OPERATION_LIMITED'],
])('only settles an exact HTTP %i %s refusal', async (status, error) => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(globalThis.Response.json({ error, receipt }, { status }))
    .mockResolvedValueOnce(globalThis.Response.json({ error }, { status }));
  const api = runInNewContext(
    client.slice(client.indexOf('async function api('), client.indexOf(recoveryClient)) + '\napi;',
    { fetch, csrf: 'fixture' },
  );
  const malformed = page(api);
  await expect(malformed.promote(intent)).rejects.toThrow(/核对结果|核对草稿/);
  expect(malformed.storage.size).toBe(1);
  const p = page(api);
  await expect(p.promote(intent)).rejects.toThrow(/本次未提交/);
  expect(p.storage.size).toBe(0);
});

it('retains the pending rollback if the receipt names a different previous version', async () => {
  const input = { id: 'B'.repeat(16), version: 1, revision: 5 };
  const api = vi.fn(async () => ({
    ...input,
    operationId,
    revision: 6,
    url: 'https://example.com/' + input.id,
    previousVersion: 3,
  }));
  const p = page(api);
  await expect(p.rollback(input, 2)).rejects.toThrow(/核对回滚结果/);
  expect(p.storage.size).toBe(1);
  expect(api).toHaveBeenCalledTimes(1);
});

it('checks the exact document and revision on rollback recovery without replaying the change', async () => {
  const store = new Map();
  const input = { id: 'B'.repeat(16), version: 1, revision: 5 };
  const api = vi.fn(async () => {
    throw Error('lost response');
  });
  const start = page(api, store, 'off');
  await expect(start.rollback(input, 2)).rejects.toThrow(/核对/);
  expect(api).toHaveBeenCalledExactlyOnceWith('documents/rollback', { ...input, operationId });
  expect(JSON.stringify([...store])).not.toContain(input.id);
  const check = vi.fn(async () => ({
    operationId,
    status: 'committed',
    action: 'rollback-document',
    receipt: { ...input, revision: 7, url: 'https://example.com/' + input.id },
    current: { liveVersion: 2, isCurrent: false },
  }));
  await page(check, store, 'off').buttons()[0].onclick();
  expect(store.size).toBe(1);
  check.mockResolvedValueOnce({
    operationId,
    status: 'committed',
    action: 'rollback-document',
    receipt: { ...input, revision: 6, url: 'https://example.com/' + input.id },
    current: { liveVersion: 2, isCurrent: false },
  });
  await page(check, store, 'off').buttons()[0].onclick();
  expect(check).toHaveBeenCalledWith('documents/version-result', { operationId });
  expect(store.size).toBe(0);
});
