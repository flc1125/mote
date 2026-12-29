import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeAll, afterAll, it, expect } from 'vitest';
import { testSchema } from '../test-schema.js';
import { aliasPolicy, generateDocumentId, sha256Hex } from '@mote/core';
import { SHARE_ENTRY_SCRIPT, SITE_HANDOFF_SCRIPT } from './reader-scripts.js';
import { openTestDatabase } from './test-db.js';
import {
  shareEntry,
  type CatalogDatabase,
  unlock,
  exchange,
  checkReader,
  createSite,
  resolveSiteDeployment,
  setSiteAlias,
  createCatalog,
  activateDocument,
  prepareAccess,
  reserveDocument,
  manageShareLink,
  changeAccess,
  setPublicationAccess,
} from './index.js';
let f: Awaited<ReturnType<typeof openTestDatabase>>;
beforeAll(async () => {
  f = await openTestDatabase();
});
afterAll(async () => {
  await f?.close();
});
const domain = 'mote.pub';
const owner = { spaceId: 'demo', actorId: 'demo' };
const scope = () => ({
  ...owner,
  db: f.db,
  domain,
  canEditAccess: true,
  canEditAliases: true,
  sites: true,
  aliases: aliasPolicy({}),
  shareLinks: 'write' as const,
});
async function create() {
  const id = generateDocumentId();
  const op = crypto.randomUUID();
  await reserveDocument(f.db, op, { ...owner, actorKind: 'user' }, 'rest', {
    id,
    title: 'demo',
    filename: 'report.md',
    bytes: 1,
    createdAt: new Date().toISOString(),
  });
  const receipt = await activateDocument(
    f.db,
    op,
    owner.spaceId,
    await prepareAccess(
      { passwordMode: 'generate', shareLink: true, shareLinkExpiresIn: '1h' },
      undefined,
      domain,
    ),
  );
  return { target: { kind: 'document' as const, id }, receipt };
}
it('atomically activates a protected document without storing the bearer value, and rotates only once', async () => {
  const { receipt, target } = await create();
  expect(receipt.shareUrl).toMatch(/^https:\/\/mote\.pub\/s#[a-f0-9]{64}$/);
  const snapshot = await f.db.prepare('SELECT * FROM publication_share_links').all();
  expect(JSON.stringify(snapshot)).not.toContain(receipt.shareUrl!.split('#')[1]);
  const get = () => manageShareLink(scope(), { ...target, action: 'share-link-status' });
  expect(await get()).toMatchObject({
    revision: 2,
    status: 'active',
    expiresAt: receipt.shareLinkExpiresAt,
  });
  expect(await get()).not.toHaveProperty('shareUrl');
  const rotate = () =>
    manageShareLink(scope(), { ...target, revision: 2, action: 'rotate-share-link' });
  const results = await Promise.allSettled([rotate(), rotate()]);
  expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((x) => x.status === 'rejected')?.reason).toMatchObject({
    code: 'REVISION_CONFLICT',
  });
  expect(await get()).toMatchObject({ revision: 3, expiresAt: receipt.shareLinkExpiresAt });
  await expect(
    manageShareLink(
      { ...scope(), shareLinks: 'read' },
      { ...target, revision: 3, action: 'rotate-share-link' },
    ),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(
    manageShareLink({ ...scope(), spaceId: 'other' }, { ...target, action: 'share-link-status' }),
  ).rejects.toMatchObject({ code: 'TARGET_UNAVAILABLE' });
  await manageShareLink(
    { ...scope(), shareLinks: 'read' },
    { ...target, revision: 3, action: 'revoke-share-link' },
  );
  expect(await get()).toMatchObject({ revision: 4, status: 'revoked' });
});
it('keeps the link on session revocation and never revives links after a disable or password change', async () => {
  const { target } = await create();
  const get = () => manageShareLink(scope(), { ...target, action: 'share-link-status' });
  const t = { ...target, ...owner };
  await setPublicationAccess(f.db, { ...t, revision: 2 }, { action: 'revoke' });
  expect(await get()).toMatchObject({ status: 'active' });
  await changeAccess(f.db, { ...t, revision: 3 }, 'disable');
  await changeAccess(f.db, { ...t, revision: 4 }, 'restore');
  expect(await get()).toMatchObject({ status: 'revoked' });
  const link = await manageShareLink(scope(), {
    ...target,
    action: 'create-share-link',
    revision: 5,
  });
  expect(link).toMatchObject({ followsPublication: true, expiresAt: null });
  await setPublicationAccess(f.db, { ...t, revision: 6 }, { action: 'generate' });
  expect(await get()).toMatchObject({ status: 'revoked' });
  await changeAccess(f.db, { ...t, revision: 7 }, 'delete');
  expect(
    await f.db
      .prepare(
        'SELECT 1 FROM publication_share_links l JOIN publications p ON p.id=l.publication_id WHERE p.public_id=?',
      )
      .bind(t.id)
      .first(),
  ).toBeNull();
});

const root = 'https://mote.pub';
const aliases = aliasPolicy({ MOTE_SITE_ALIASES: 'read' });
const browser = (url: string, cookie = '') =>
  new Request(url, { headers: { cookie, 'Sec-Fetch-Dest': 'document' } });
const getCookie = (r: Response) => r.headers.get('set-cookie')!.split(';')[0]!;
const submit = (url: string, cookie: string, data: Record<string, string>) =>
  new Request(url, {
    method: 'POST',
    headers: { cookie, Origin: root, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(data).toString(),
  });

function expectIsolatedScript(headers: Headers, html: string, script: string, formAction: string) {
  expect(headers.get('Cache-Control')).toBe('no-store, no-transform');
  expect(headers.get('Referrer-Policy')).toBe('strict-origin');
  expect(html.match(/<script\b/gi)).toHaveLength(1);
  expect(html).toContain(`<script>${script}</script>`);
  const hash = createHash('sha256').update(script).digest('base64');
  expect(headers.get('Content-Security-Policy')).toBe(
    `default-src 'none'; script-src 'sha256-${hash}'; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
  );
}

it('restricts the share entry to the exact fragment-clearing script', async () => {
  const entry = await shareEntry(f.db, browser(root + '/s'), domain, aliases);
  expectIsolatedScript(
    entry.headers,
    await entry.text(),
    SHARE_ENTRY_SCRIPT,
    "'self' https://*.mote.pub",
  );
});

async function redeem(link: string, cookie = '', db = f.db) {
  const url = root + '/s';
  const resp = await shareEntry(f.db, browser(url, cookie), domain, aliases);
  const form = await resp.text();
  const csrf = form.match(/name="csrf" value="([^"]+)"/)![1]!;
  expect(form.indexOf('replaceState')).toBeGreaterThan(0);
  expect(form.indexOf('replaceState')).toBeLessThan(form.indexOf('.submit()'));
  expect(form).not.toContain(link.split('#')[1]);
  const token = getCookie(resp);
  const fields = { csrf, secret: link.split('#')[1]! };
  return {
    fields,
    token,
    result: await shareEntry(db, submit(url, token, fields), domain, aliases),
  };
}
it('exchanges only from the root, scopes the document and preserves the independent password session', async () => {
  const { receipt, target } = await create();
  const url = root + '/' + target.id;
  const state = await createCatalog(f.db).lookupPublication('document', target.id);
  if (state.status !== 'active') throw Error();
  const read = (cookie = '', enabled = true) =>
    checkReader(f.db, browser(url, cookie), state.policy, domain, true, enabled);
  const { result, token, fields } = await redeem(receipt.shareUrl!);
  expect(result.headers.get('location')).toBe(url);
  expect(await read(token)).toBeNull();
  expect((await read(token, false))?.status).toBe(303);
  expect((await shareEntry(f.db, submit(root + '/s', '', fields), domain, aliases)).status).toBe(
    404,
  );
  const bad = submit(root + '/s', token, fields);
  bad.headers.set('origin', 'https://evil.mote.pub');
  expect((await shareEntry(f.db, bad, domain, aliases)).status).toBe(404);
  const pass = (await read())!;
  const passToken = getCookie(pass);
  const login = pass.headers.get('location')!;
  const form = await (await unlock(f.db, browser(login, passToken))).text();
  const csrf = form.match(/name="csrf" value="([^"]+)"/)![1]!;
  await unlock(f.db, submit(login, passToken, { csrf, password: receipt.generatedPassword! }));
  expect((await redeem(receipt.shareUrl!, passToken)).token).toBe(passToken);
  await manageShareLink(scope(), { ...target, revision: 2, action: 'revoke-share-link' });
  expect(await read(passToken)).toBeNull();
  expect((await read(token))?.status).toBe(303);
  expect((await redeem(receipt.shareUrl!)).result.status).toBe(404);
});
it('permits only live Site hosts, single-use browser-bound handoffs, and revokes in-flight tickets', async () => {
  const { db, bucket } = f;
  const bytes = new TextEncoder().encode('hello');
  const site = await createSite(
    db,
    bucket,
    { ...owner, actorKind: 'user' },
    domain,
    crypto.randomUUID(),
    [
      {
        path: 'index.html',
        contentType: 'text/html',
        bytes,
        size: bytes.length,
        sha256: await sha256Hex(bytes),
      },
    ],
    'rest',
    'demo-weekly',
    await prepareAccess({ passwordMode: 'generate', shareLink: true }, undefined, domain),
  );
  const { token, result } = await redeem(site.shareUrl!);
  const host = 'https://demo-weekly.mote.pub';
  expect(result.headers.get('location')).toBe(host + '/');
  const state = await resolveSiteDeployment(db, domain, site.siteId, false);
  const begin = async (url: string) => {
    const first = (await checkReader(db, browser(url), state!.policy, domain, true, true))!;
    const page = await unlock(db, browser(first.headers.get('location')!, token), true);
    return { cookie: getCookie(first), body: await page.text(), headers: page.headers };
  };
  const link = await begin(host + '/');
  expectIsolatedScript(link.headers, link.body, SITE_HANDOFF_SCRIPT, host);
  const ticket = link.body.match(/name="ticket" value="([^"]+)"/)![1]!;
  const finish = (cookie: string, t: string) =>
    exchange(db, submit(host + '/_mote/reader', cookie, { ticket: t }), domain, true);
  expect((await finish('__Host-mote-reader=' + 'b'.repeat(64), ticket)).status).toBe(404);
  expect((await finish(link.cookie, ticket)).status).toBe(303);
  const grants = await db
    .prepare(
      'SELECT g.verified_at,g.deadline FROM share_reader_sessions g JOIN publications p ON p.id=g.publication_id WHERE p.public_id=?',
    )
    .bind(site.siteId)
    .all<{ verified_at: number; deadline: number }>();
  expect(grants.results).toHaveLength(2);
  const [rootGrant, siteGrant] = grants.results;
  expect(siteGrant).toEqual(rootGrant);
  expect(rootGrant!.deadline - rootGrant!.verified_at).toBe(24 * 60 * 60 * 1000);
  expect((await finish(link.cookie, ticket)).status).toBe(404);
  const file = () =>
    checkReader(db, browser(host + '/style.css', link.cookie), state!.policy, domain, false, true);
  expect(await file()).toBeNull();
  const preview = await db
    .prepare('SELECT preview_id FROM deployments WHERE site_id=?')
    .bind(site.siteId)
    .first<{ preview_id: string }>();
  expect((await begin('https://v-' + preview!.preview_id + '.mote.pub/')).body).not.toContain(
    'name="ticket"',
  );
  const pending = await begin(host + '/');
  await manageShareLink(scope(), {
    kind: 'site',
    id: site.siteId,
    action: 'revoke-share-link',
    revision: 2,
  });
  expect(
    (await finish(pending.cookie, pending.body.match(/name="ticket" value="([^"]+)"/)![1]!)).status,
  ).toBe(404);
  expect((await file())?.status).toBe(404);
});

async function createProtectedSite(alias: string) {
  const { db, bucket } = f;
  const bytes = new TextEncoder().encode('test');
  return createSite(
    db,
    bucket,
    { ...owner, actorKind: 'user' },
    domain,
    crypto.randomUUID(),
    [
      {
        path: 'index.html',
        contentType: 'text/html',
        bytes,
        size: bytes.length,
        sha256: await sha256Hex(bytes),
      },
    ],
    'rest',
    alias,
    await prepareAccess({ passwordMode: 'generate', shareLink: true }, undefined, domain),
  );
}

it('follows a renamed and detached Site without authorizing an obsolete handoff', async () => {
  const { db } = f;
  const site = await createProtectedSite('original-weekly');
  const t = { ...owner, domain, kind: 'site' as const, id: site.siteId };
  const { token, result } = await redeem(site.shareUrl!);
  const initial = site.customUrl!;
  expect(result.headers.get('location')).toBe(initial + '/');
  const state = await resolveSiteDeployment(db, domain, site.siteId, false);
  const first = (await checkReader(db, browser(initial + '/'), state!.policy, domain, true, true))!;
  const form = await unlock(db, browser(first.headers.get('location')!, token), true);
  const ticket = (await form.text()).match(/name="ticket" value="([^"]+)"/)![1]!;
  expect(await setSiteAlias(db, { ...t, revision: 2 }, 'current-weekly')).toMatchObject({
    revision: 3,
  });
  expect(
    (
      await exchange(
        db,
        submit(initial + '/_mote/reader', getCookie(first), { ticket }),
        domain,
        true,
      )
    ).status,
  ).toBe(404);
  const open = async () => (await redeem(site.shareUrl!, token)).result.headers.get('location');
  expect(await open()).toBe('https://current-weekly.mote.pub/');
  expect(await setSiteAlias(db, { ...t, revision: 3 }, null)).toMatchObject({ revision: 4 });
  expect(await open()).toBe(site.url + '/');
});

it('resolves a Site rename between validating the destination and granting access', async () => {
  const { db } = f;
  const site = await createProtectedSite('before-grant');
  const target = { ...owner, domain, kind: 'site' as const, id: site.siteId, revision: 2 };
  const changes: number[] = [];
  const racing: CatalogDatabase = {
    batch: db.batch.bind(db),
    prepare(sql) {
      const statement = db.prepare(sql);
      if (!sql.includes('INSERT OR REPLACE INTO share_reader_sessions')) return statement;
      return {
        ...statement,
        bind(...values) {
          const bound = statement.bind(...values);
          return {
            ...bound,
            async run() {
              if (!changes.length)
                expect(await setSiteAlias(db, target, 'after-grant')).toMatchObject({
                  revision: 3,
                });
              const result = await bound.run();
              changes.push(result.meta.changes);
              return result;
            },
          };
        },
      };
    },
  };
  const { result } = await redeem(site.shareUrl!, '', racing);
  expect(result.headers.get('location')).toBe('https://after-grant.mote.pub/');
  expect(changes).toEqual([0, 1]);
});

it('caps existing grants on a shorter deadline and invalidates them for good on late renewal', async () => {
  const { receipt, target } = await create();
  const { db } = f;
  const query = () => manageShareLink(scope(), { ...target, action: 'share-link-status' });
  const grantEnd = async () =>
    (
      await db
        .prepare(
          'SELECT deadline FROM share_reader_sessions g JOIN publications p ON g.publication_id=p.id WHERE p.public_id=?',
        )
        .bind(target.id)
        .first<{ deadline: number }>()
    )?.deadline;
  const { token } = await redeem(receipt.shareUrl!);
  expect((await redeem(receipt.shareUrl!, token)).result.status).toBe(303);
  expect(await grantEnd()).toBe(Date.parse(receipt.shareLinkExpiresAt!));
  const t = { ...target, ...owner };
  const short = new Date(Date.now() + 300000).toISOString();
  await setPublicationAccess(db, { ...t, revision: 2 }, { action: 'expiry', expiresAt: short });
  expect(await query()).toMatchObject({
    expiresAt: short,
    independentExpiresAt: receipt.shareLinkExpiresAt,
  });
  await setPublicationAccess(db, { ...t, revision: 3 }, { action: 'clear-expiry' });
  expect((await query()).expiresAt).toBe(receipt.shareLinkExpiresAt);
  expect(await grantEnd()).toBe(Date.parse(short));
  await db
    .prepare('UPDATE publications SET expires_at=? WHERE public_id=?')
    .bind(Date.now() - 1, target.id)
    .run();
  expect((await query()).status).toBe('expired');
  expect((await redeem(receipt.shareUrl!)).result.status).toBe(404);
  await setPublicationAccess(db, { ...t, revision: 4 }, { action: 'clear-expiry' });
  expect((await query()).status).toBe('revoked');
  expect(await grantEnd()).toBeUndefined();
  expect((await redeem(receipt.shareUrl!)).result.status).toBe(404);
});

it('checks an expired independent link even when the grant has time left', async () => {
  const { receipt, target } = await create();
  const { db } = f;
  const { token } = await redeem(receipt.shareUrl!);
  const state = await createCatalog(db).lookupPublication('document', target.id);
  if (state.status !== 'active') throw Error();
  const read = () =>
    checkReader(db, browser(root + '/' + target.id, token), state.policy, domain, true, true);
  expect(await read()).toBeNull();
  await db
    .prepare(
      'UPDATE publication_share_links SET issued_at=?,expires_at=? WHERE publication_id=(SELECT id FROM publications WHERE public_id=?)',
    )
    .bind(Date.now() - 1000, Date.now() - 1, target.id)
    .run();
  expect((await read())?.status).toBe(303);
  expect((await redeem(receipt.shareUrl!)).result.status).toBe(404);
  expect(await manageShareLink(scope(), { ...target, action: 'share-link-status' })).toMatchObject({
    status: 'expired',
    actions: ['create-share-link'],
  });
});

it('upgrades an existing password publication and session from 0010 without issuing a link', async () => {
  const migration = readFileSync(
    new URL('../migrations/0011_share_links.sql', import.meta.url),
    'utf8',
  );
  const previous = testSchema.indexOf(migration);
  expect(previous).toBeGreaterThan(0);
  const legacy = await openTestDatabase(testSchema.slice(0, previous));
  try {
    const { db } = legacy;
    const id = generateDocumentId();
    await db
      .prepare(
        "INSERT INTO publications(kind,public_id,space_id,layout,state) VALUES('document',?,?,'legacy','active')",
      )
      .bind(id, owner.spaceId)
      .run();
    await setPublicationAccess(db, { ...owner, id, revision: 1 }, { action: 'generate' });
    const active = await createCatalog(db).lookupPublication('document', id);
    if (active.status !== 'active' || !active.policy) throw Error();
    const token = 'a'.repeat(64);
    await db
      .prepare(
        'INSERT INTO reader_sessions(publication_id,digest,host,revision,verified_at,deadline) VALUES(?,?,?,?,?,?)',
      )
      .bind(
        active.policy.id,
        await sha256Hex(new TextEncoder().encode(token)),
        domain,
        active.policy.access_revision,
        Date.now(),
        Date.now() + 60000,
      )
      .run();
    const read = (enabled: boolean) =>
      checkReader(
        db,
        browser(root + '/' + id, '__Host-mote-reader=' + token),
        active.policy,
        domain,
        true,
        enabled,
      );
    expect(await read(false)).toBeNull();
    await db.batch(
      migration
        .split(';')
        .filter((s) => s.trim())
        .map((s) => db.prepare(s)),
    );
    expect(await read(true)).toBeNull();
    expect(
      await manageShareLink(
        { ...scope(), db },
        { kind: 'document', id, action: 'share-link-status' },
      ),
    ).toMatchObject({ status: 'none', revision: 2, actions: ['create-share-link'] });
    for (const table of [
      'publication_share_links',
      'share_reader_sessions',
      'share_reader_tickets',
    ]) {
      expect(await db.prepare('SELECT 1 FROM ' + table).first()).toBeNull();
    }
  } finally {
    await legacy.close();
  }
});
