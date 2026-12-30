import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { client } from '../../apps/admin/src/client.ts';

const target = { kind: 'document', id: 'B'.repeat(16) };
const item = {
  ...target,
  revision: 3,
  state: 'active',
  accessMode: 'password',
  url: 'https://test.example.com/' + target.id,
  title: 'Weekly',
  bytes: 20,
};
const noLink = {
  ...target,
  revision: 3,
  status: 'none',
  issuedAt: null,
  expiresAt: null,
  followsPublication: true,
  actions: ['create-share-link'],
};
const active = {
  ...noLink,
  status: 'active',
  issuedAt: '2026-12-29T01:00:00.000Z',
  actions: ['rotate-share-link', 'revoke-share-link'],
};
const shareUrl = 'https://test.example.com/s#' + 'a'.repeat(64);
const receipt = { ...active, revision: 4, changed: true, shareUrl };

// Run the same nonce-bound script as the shell, with only its DOM, network
// and clipboard boundaries replaced. Never load or open the fixture URL.
async function page(status = noLink, result = receipt, publication = item) {
  const events = {};
  const nodes = new Map();
  function element() {
    return {
      value: '',
      textContent: '',
      children: [],
      classList: { toggle() {} },
      setAttribute(key, value) {
        this[key] = value;
      },
      removeAttribute(key) {
        delete this[key];
      },
      replaceChildren(...children) {
        this.children = children;
      },
      append(...children) {
        this.children.push(...children);
      },
      addEventListener(name, fn) {
        events[name] = fn;
      },
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
        events.close();
      },
      focus() {},
    };
  }
  const get = (id) => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const requests = [];
  const clipboard = vi.fn();
  const confirm = vi.fn(() => true);
  const context = {
    document: {
      body: { dataset: { writable: 'true', recovery: 'off', drafts: 'off', documents: 'off' } },
      querySelector: () => ({ content: 'fixture' }),
      querySelectorAll: () => [],
      getElementById: get,
      createElement: element,
      createElementNS: element,
      addEventListener() {},
    },
    window: {
      confirm,
      addEventListener(name, fn) {
        events[name] = fn;
      },
      location: { hostname: 'admin.test.example.com' },
    },
    navigator: { clipboard: { writeText: clipboard } },
    clearTimeout() {},
    setTimeout() {},
    TextEncoder: globalThis.TextEncoder,
    async fetch(path, options) {
      if (path === '/api/publications/search')
        return globalThis.Response.json({ items: [publication] });
      if (path === '/api/documents/details')
        return globalThis.Response.json({ markdownBytes: 20, assetCount: 0, assetBytes: 0 });
      const input = JSON.parse(options.body);
      requests.push({ path, input });
      if (input.action === 'share-link-status') return globalThis.Response.json(status);
      if (result instanceof Error) throw result;
      if (result instanceof globalThis.Response) return result;
      return globalThis.Response.json(result);
    },
  };
  const open = runInNewContext(client + '\nopenDetails;', context);
  open(publication);
  await setImmediate();
  return { get, requests, clipboard, confirm, events, nodes };
}

it('copies only the verified one-time link and keeps list copy on the ordinary URL', async () => {
  const { get, requests, clipboard, confirm, nodes } = await page();
  expect(requests).toEqual([
    { path: '/api/publications/share-link', input: { ...target, action: 'share-link-status' } },
  ]);
  expect(get('shareStatus').textContent).toContain('未生成');
  expect(get('issueShare').hidden).toBe(false);
  await get('issueShare').onclick();
  expect(requests[1]).toEqual({
    path: '/api/publications/share-link',
    input: { ...target, revision: 3, action: 'create-share-link' },
  });
  expect(confirm.mock.calls[0][0]).toMatch(/长期有效/);
  expect(clipboard).not.toHaveBeenCalled();
  expect(JSON.stringify([...nodes])).not.toContain(shareUrl);
  await get('copyShare').onclick();
  expect(clipboard).toHaveBeenCalledExactlyOnceWith(shareUrl);
  expect(get('copyShare').onclick).toBeNull();
  get('details').close();
  const tools = get('rows').children[0].children.at(-1);
  await tools.children.find((button) => button.title === '复制链接').onclick();
  expect(clipboard).toHaveBeenLastCalledWith(item.url);
});

it.each(['close', 'pagehide'])('forgets an uncollected credential on %s', async (event) => {
  const { get, events } = await page();
  await get('issueShare').onclick();
  expect(typeof get('copyShare').onclick).toBe('function');
  events[event]();
  expect(get('copyShare').onclick).toBeNull();
});

it('refuses an overlong expiry inline and sends the corrected duration only on user confirmation', async () => {
  const expiresAt = Date.now() + 8 * 3600000;
  const { get, requests } = await page(noLink, receipt, { ...item, expiresAt });
  get('shareDuration').value = '24h';
  await get('issueShare').onclick();
  expect(get('shareIssue').textContent).toContain('作品截止时间');
  expect(requests).toHaveLength(1);
  get('shareDuration').value = '1h';
  await get('issueShare').onclick();
  expect(requests[1].input).toEqual({
    ...target,
    revision: 3,
    action: 'create-share-link',
    expiresIn: '1h',
  });
});

it('requires a fresh review on a revision conflict without substituting the new revision', async () => {
  const conflict = globalThis.Response.json({ error: 'REVISION_CONFLICT' }, { status: 409 });
  const { get, requests } = await page(active, conflict);
  await get('revokeShare').onclick();
  expect(requests[1].input).toEqual({ ...target, revision: 3, action: 'revoke-share-link' });
  expect(get('shareIssue').textContent).toMatch(/变更.*核对/);
  expect(get('shareActions').hidden).toBe(true);
  await get('revokeShare').onclick();
  expect(requests).toHaveLength(2);
});

it('confirms rotation with the existing independent deadline and never retries an uncertain result', async () => {
  const expiresAt = '2099-01-02T03:04:05.000Z';
  const status = {
    ...active,
    followsPublication: false,
    expiresAt,
    independentExpiresAt: expiresAt,
  };
  const { get, confirm, requests } = await page(status, new Error('network: ' + shareUrl));
  expect(get('shareStatus').textContent).toMatch(/有效.*独立/);
  confirm.mockReturnValueOnce(false);
  await get('issueShare').onclick();
  expect(requests).toHaveLength(1);
  expect(confirm.mock.calls[0][0]).toMatch(/旧.*失效.*2099/);
  await get('issueShare').onclick();
  expect(requests.map((r) => r.input.action)).toEqual(['share-link-status', 'rotate-share-link']);
  expect(requests[1].input).toEqual({ ...target, revision: 3, action: 'rotate-share-link' });
  expect(get('shareIssue').textContent).toContain('核对');
  expect(get('shareIssue').textContent).not.toContain(shareUrl);
});

it('warns when removing the publication deadline would extend the effective link deadline', async () => {
  const expiresAt = '2098-01-02T03:04:05.000Z';
  const status = {
    ...active,
    followsPublication: false,
    expiresAt,
    independentExpiresAt: '2099-01-02T03:04:05.000Z',
    actions: ['revoke-share-link'],
  };
  const { get, confirm } = await page(status, receipt, {
    ...item,
    expiresAt: Date.parse(expiresAt),
  });
  expect(get('issueShare').hidden).toBe(true);
  expect(get('revokeShare').hidden).toBe(false);
  confirm.mockReturnValue(false);
  get('clearExpiry').onclick();
  get('revoke').onclick();
  get('revokeShare').onclick();
  expect(confirm.mock.calls[0][0]).toMatch(/一键链接.*延长.*2099/);
  expect(confirm.mock.calls[1][0]).toMatch(/一键链接.*仍.*有效/);
  expect(confirm.mock.calls[2][0]).toMatch(/密码.*不受影响/);
});

it.each([
  { id: 'C'.repeat(16) },
  { revision: 3 },
  { status: 'expired' },
  { shareUrl: shareUrl.replace('test.', '') },
  { shareUrl: shareUrl + '&next=bad' },
])('withholds an inconsistent issuance receipt %#', async (bad) => {
  const { get, clipboard, requests } = await page(noLink, { ...receipt, ...bad });
  await get('issueShare').onclick();
  expect(get('copyShare').onclick).toBeFalsy();
  expect(clipboard).not.toHaveBeenCalled();
  expect(requests).toHaveLength(2);
  expect(get('shareIssue').textContent).toContain('核对');
});
