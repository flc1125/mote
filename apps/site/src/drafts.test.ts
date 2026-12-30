import { env } from 'cloudflare:workers';
import { beforeAll, expect, it, vi } from 'vitest';
import { aliasPolicy, sha256Hex, type SiteContentType } from '@mote/core';
import {
  changeAccess,
  createSite,
  EXCHANGE,
  issueDraftTicket,
  manageDraft,
  prepareDraft,
  saveDraft,
} from '@mote/storage';
import worker, { type SiteBindings } from './index.js';

const db = env.CATALOG;
const domain = 'mote.pub';
const admin = 'https://admin.' + domain;
const bindings = { ...env, MOTE_SITE_DRAFTS: 'read', MOTE_SITE_DRAFTS_EPOCH: '1' };
const actor = { actorKind: 'user', actorId: 'owner', spaceId: 'personal' } as const;
const scope = {
  db,
  bucket: env.DOCUMENTS,
  ...actor,
  domain,
  aliases: aliasPolicy({}),
  writable: true,
};

beforeAll(async () => {
  const schema = (env as unknown as { TEST_SCHEMA: string }).TEST_SCHEMA;
  await db.batch(
    schema
      .split(';')
      .filter((s) => s.trim())
      .map((s) => db.prepare(s)),
  );
});

async function file(path: string, contentType: SiteContentType, body: string | Uint8Array) {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  return { path, contentType, size: bytes.length, bytes, sha256: await sha256Hex(bytes) };
}

const gif = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='), (c) =>
  c.charCodeAt(0),
);

async function fixture(access?: 'pending' | 'expired') {
  const live = await createSite(db, scope.bucket, actor, domain, crypto.randomUUID(), [
    await file('index.html', 'text/html', 'live'),
  ]);
  if (access) {
    await db
      .prepare(
        "UPDATE publications SET access_mode=?,expires_at=? WHERE kind='site' AND public_id=?",
      )
      .bind(access === 'pending' ? 'pending' : 'link', access === 'expired' ? 0 : null, live.siteId)
      .run();
  }
  const files = [
    await file('index.html', 'text/html', 'draft'),
    await file('guide/index.html', 'text/html', 'guide'),
    await file('main.js', 'text/javascript', 'window.ready=true'),
    await file('pixel.gif', 'image/gif', gif),
  ];
  const draft = await saveDraft(scope, await prepareDraft(scope, live.siteId), files);
  const ref = new URL(draft.previewUrl).hash.slice('#draft='.length);
  const origin = 'https://v-d-' + ref + '.' + domain;
  const fetch = (path: string, init?: RequestInit, overrides?: Partial<SiteBindings>) =>
    worker.fetch(new Request(origin + path, init), { ...bindings, ...overrides });
  const ticket = await issueDraftTicket(scope, ref);
  const exchange = {
    method: 'POST',
    headers: { Origin: admin, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'ticket=' + ticket,
  };
  const redeem = async () => {
    const res = await fetch('/_mote/draft', exchange);
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const cookie = res.headers.get('Set-Cookie')!;
    expect(cookie).toMatch(/^__Host-mote-draft=[a-f0-9]{64};/);
    expect(cookie).not.toMatch(/Domain=|reader/i);
    for (const field of ['Secure', 'HttpOnly', 'Path=/', 'Max-Age=900', 'SameSite=Strict'])
      expect(cookie).toContain(field);
    return { Cookie: cookie.split(';')[0]! };
  };
  return { live, draft, origin, fetch, exchange, redeem, ref };
}

it('accepts only an exact Admin form POST bound to one enabled draft host and consumes it once', async () => {
  const { fetch, origin, exchange, redeem, live } = await fixture();
  const other = await fixture();
  for (const invalid of ['', 'null', admin + ':8000', live.url, other.origin]) {
    const request = new Request(origin + '/_mote/draft', {
      ...exchange,
      headers: { ...exchange.headers, Origin: invalid },
    });
    expect((await worker.fetch(request, bindings)).status).toBe(404);
    expect(request.bodyUsed).toBe(false);
  }
  for (const bad of [
    { ...exchange, headers: { ...exchange.headers, 'Content-Type': 'text/plain' } },
    { ...exchange, body: exchange.body + '&' + exchange.body },
    { ...exchange, body: exchange.body + '&redirect=/' },
    { ...exchange, body: 'ticket=' + 'a'.repeat(2100) },
  ])
    expect((await fetch('/_mote/draft', bad)).status).toBe(404);
  for (const path of ['/', EXCHANGE, '/_mote/draft?x=1'])
    expect((await fetch(path, exchange)).status).toBe(404);
  for (const base of [
    other.origin,
    origin + ':8000',
    origin.replace('https:', 'http:'),
    live.url,
    origin + '.invalid',
  ])
    expect(
      (await worker.fetch(new Request(base + '/_mote/draft', exchange), bindings)).status,
    ).toBe(404);
  for (const mode of ['off', 'invalid', undefined])
    expect((await fetch('/_mote/draft', exchange, { MOTE_SITE_DRAFTS: mode })).status).toBe(404);
  const headers = await redeem();
  expect((await fetch('/_mote/draft', exchange)).status).toBe(404);
  expect(
    (await fetch(EXCHANGE, { ...exchange, headers: { ...exchange.headers, ...headers } })).status,
  ).toBe(404);
});

it('authorizes every manifest path and HEAD before reading R2 and never falls back to reader access', async () => {
  const { fetch, origin, redeem, draft, live } = await fixture();
  const other = await fixture();
  const headers = await redeem();
  const get = vi.fn();
  const head = vi.fn();
  const unopened = { DOCUMENTS: { get, head } as unknown as R2Bucket };
  for (const [path, expected] of [
    ['/', 'draft'],
    ['/guide/', 'guide'],
    ['/main.js', 'window.ready=true'],
    ['/pixel.gif', gif],
  ] as const) {
    for (const method of ['GET', 'HEAD']) {
      for (const denied of [
        {},
        { Cookie: '__Host-mote-reader=' + 'a'.repeat(64) },
        { Cookie: headers.Cookie + '; ' + headers.Cookie },
        { ...headers, Origin: other.origin },
        { ...headers, 'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Dest': 'script' },
        { ...headers, 'Service-Worker': 'script' },
        { ...headers, 'Sec-Fetch-Dest': 'serviceworker' },
      ] as HeadersInit[]) {
        const res = await fetch(path, { method, headers: denied }, unopened);
        expect(res.status).toBe(404);
        expect(res.headers.get('Cache-Control')).toBe('no-store');
      }
      expect((await other.fetch(path, { method, headers }, unopened)).status).toBe(404);
      const res = await fetch(path, { method, headers });
      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
      expect(res.headers.get('X-Robots-Tag')).toContain('noindex');
      expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
      if (method === 'HEAD') expect(await res.text()).toBe('');
      else if (typeof expected === 'string') expect(await res.text()).toBe(expected);
      else expect(new Uint8Array(await res.arrayBuffer())).toEqual(expected);
    }
  }
  for (const options of [
    { MOTE_SITE_DRAFTS: 'off' },
    { MOTE_SITE_DRAFTS_EPOCH: 'bad' },
    { MOTE_SITE_DRAFTS_EPOCH: undefined },
    { MOTE_SITE_DRAFTS_EPOCH: String(Date.now() + 1) },
  ])
    expect((await fetch('/', { headers }, { ...unopened, ...options })).status).toBe(404);
  expect(get).not.toHaveBeenCalled();
  expect(head).not.toHaveBeenCalled();
  expect((await fetch('/unknown', { headers })).status).toBe(404);
  expect(await (await worker.fetch(new Request(live.url), bindings)).text()).toBe('live');
  const previewId = await db
    .prepare('SELECT preview_id FROM deployments WHERE deployment_id=?')
    .bind(draft.deploymentId)
    .first<string>('preview_id');
  for (const url of [origin.replace('v-d-', 'v-'), 'https://v-' + previewId + '.' + domain])
    expect((await worker.fetch(new Request(url, { headers }), bindings)).status).toBe(404);
});

it('checks ticket and session deadlines and fails closed on missing dependencies', async () => {
  const { fetch, redeem, ref, exchange } = await fixture();
  const expire = (id: string) =>
    db.prepare('UPDATE draft_grants SET deadline=0 WHERE ref=?').bind(id).run();
  const headers = await redeem();
  expect((await fetch('/', { headers }, { CATALOG: undefined })).status).toBe(503);
  await expire(ref);
  expect((await fetch('/guide/', { headers: { ...headers, Range: 'bytes=0-2' } })).status).toBe(
    404,
  );
  expect((await fetch('/pixel.gif', { method: 'HEAD', headers })).status).toBe(404);
  const pending = await fixture();
  await expire(pending.ref);
  expect((await pending.fetch('/_mote/draft', pending.exchange)).status).toBe(404);
  expect((await fetch('/_mote/draft', exchange)).status).toBe(404);
});

it.each(['pending', 'expired'] as const)(
  'keeps %s sharing closed during preview and after promotion',
  async (access) => {
    const { live, draft, redeem, fetch } = await fixture(access);
    const headers = await redeem();
    const reader = () => worker.fetch(new Request(live.url), bindings);
    expect((await reader()).status).toBe(404);
    expect(await (await fetch('/', { headers })).text()).toBe('draft');
    const { siteId, deploymentId, revision, version } = draft;
    const result = await manageDraft(scope, {
      action: 'promote-draft',
      kind: 'site',
      id: siteId,
      deploymentId,
      revision,
      version,
    });
    expect(result).toMatchObject({
      status: 'live',
      expired: access === 'expired',
      access: { mode: access === 'pending' ? 'pending' : 'link' },
    });
    expect((await reader()).status).toBe(404);
  },
);

it.each(['promote-draft', 'discard-draft', 'disable'] as const)(
  'revokes loaded draft resources on %s',
  async (action) => {
    const { fetch, redeem, draft } = await fixture();
    const headers = await redeem();
    const target = { kind: 'site' as const, id: draft.siteId, revision: draft.revision };
    if (action === 'disable') {
      const owner = { ...actor, ...target, domain };
      await changeAccess(db, owner, 'disable');
      await changeAccess(db, { ...owner, revision: owner.revision + 1 }, 'restore');
    } else {
      const { deploymentId, version } = draft;
      await manageDraft(scope, {
        ...target,
        deploymentId,
        version,
        ...(action === 'discard-draft'
          ? { action, confirmDeploymentId: deploymentId }
          : { action }),
      });
    }
    for (const method of ['GET', 'HEAD'])
      expect((await fetch('/main.js', { method, headers })).status).toBe(404);
  },
);

it('rejects both sessions and unused tickets from before a preview restart', async () => {
  const { fetch, redeem, ref } = await fixture();
  const headers = await redeem();
  const ticket = await issueDraftTicket(scope, ref);
  expect((await fetch('/', { headers }, { MOTE_SITE_DRAFTS: 'off' })).status).toBe(404);
  const epoch = String(Date.now() + 1);
  const restarted = { MOTE_SITE_DRAFTS: 'read', MOTE_SITE_DRAFTS_EPOCH: epoch };
  expect((await fetch('/', { headers }, restarted)).status).toBe(404);
  const post = (ticket: string) =>
    fetch(
      '/_mote/draft',
      {
        method: 'POST',
        headers: { Origin: admin, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'ticket=' + ticket,
      },
      restarted,
    );
  expect((await post(ticket)).status).toBe(404);
  const now = vi.spyOn(Date, 'now').mockReturnValue(Number(epoch));
  try {
    expect((await post(await issueDraftTicket(scope, ref))).status).toBe(303);
  } finally {
    now.mockRestore();
  }
});
