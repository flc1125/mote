import { beforeAll, afterAll, it, expect, vi } from 'vitest';
import { aliasPolicy, generateDocumentId, sha256Hex } from '@mote/core';
import { deadline, validateAccess } from '@mote/protocol';
import { openTestDatabase } from './test-db.js';
import {
  activateDocument,
  managePublication,
  editPublication,
  reserveDocument,
  prepareAccess,
  setPublicationAccess,
  createCatalog,
  changeAccess,
  checkReader,
  unlock,
  exchange,
  createSite,
  resolveSiteDeployment,
  DAY,
  updateSite,
  siteUpdateTarget,
  rollbackSite,
  setSiteAlias,
} from './index.js';

let fixture: Awaited<ReturnType<typeof openTestDatabase>>;
beforeAll(async () => {
  fixture = await openTestDatabase();
});
afterAll(async () => {
  await fixture?.close();
});
const owner = { actorId: 'test', spaceId: 'test' };
const actor = { ...owner, actorKind: 'user' as const };
const password = 'fake test password';
const domain = 'mote.pub';
const origin = 'https://' + domain;
const cookie = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const page = (url: string, session = '') =>
  new Request(url, { headers: { Cookie: session, 'Sec-Fetch-Dest': 'document' } });
const post = (url: string, session: string, data: Record<string, string>) =>
  new Request(url, {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: session,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(data).toString(),
  });
async function create() {
  const { db } = fixture;
  const id = generateDocumentId();
  const op = crypto.randomUUID();
  await reserveDocument(db, op, actor, 'rest', {
    id,
    title: 'Private',
    filename: 'file.md',
    bytes: 1,
    createdAt: new Date().toISOString(),
  });
  return { id, op };
}
it('validates strict deadlines without normalizing invalid calendar dates', () => {
  expect(deadline({ expiresIn: '1d' }, 0)).toBe(DAY);
  expect(deadline({ expiresAt: '1970-01-02T08:00:00+08:00' }, 0)).toBe(DAY);
  for (const expiresAt of [
    '2030-02-30T00:00:00Z',
    '2028-09-01',
    '2030-01-01T00:00:00',
    '1970-01-01T00:00:00Z',
  ])
    expect(() => deadline({ expiresAt }, 0)).toThrow();
  for (const options of [
    { passwordMode: 'none' },
    { passwordMode: 'provided' },
    { passwordMode: 'generate', expiresIn: '-2d' },
    { passwordMode: 'none', expiresIn: '2h', expiresAt: '2099-01-01T00:00:00Z' },
  ])
    expect(() => validateAccess(options)).toThrow();
});
it('rejects elapsed activation and does not expose pending publications', async () => {
  const { db } = fixture;
  const { id, op } = await create();
  const access = await prepareAccess({ passwordMode: 'pending' });
  access.options.expiresAt = new Date(0).toISOString();
  await expect(activateDocument(db, op, owner.spaceId, access)).rejects.toThrow();
  expect(await createCatalog(db).lookupPublication('document', id)).toEqual({ status: 'hidden' });
  await activateDocument(db, op, owner.spaceId, await prepareAccess({ passwordMode: 'pending' }));
  const result = await createCatalog(db).lookupPublication('document', id);
  if (result.status !== 'active') throw Error();
  expect(
    (await checkReader(db, page(origin + '/' + id), result.policy, domain, true))?.status,
  ).toBe(404);
});
it('binds a document grant to one browser and revision, caps it on shortening, revokes on disable, and clears secrets on deletion', async () => {
  const { db } = fixture;
  const { id, op } = await create();
  await activateDocument(
    db,
    op,
    owner.spaceId,
    await prepareAccess({ passwordMode: 'provided' }, password),
  );
  const url = origin + '/' + id + '?tab=public';
  const target = { id, ...owner, revision: 2 };
  async function read(token = '') {
    const state = await createCatalog(db).lookupPublication('document', id);
    if (state.status !== 'active') throw Error();
    return checkReader(db, page(url, token), state.policy, domain, true);
  }
  const start = (await read())!;
  const session = cookie(start);
  const login = start.headers.get('location')!;
  expect(login).not.toContain(id);
  const form = await unlock(db, page(login, session));
  expect(form.headers.get('Cache-Control')).toBe('no-store, no-transform');
  const html = await form.text();
  const csrf = html.match(/name="csrf" value="([^"]+)"/)![1]!;
  const wrong = await unlock(db, post(login, session, { csrf, password: 'invalid' }));
  expect(wrong.status).toBe(403);
  expect(wrong.headers.get('Cache-Control')).toBe('no-store, no-transform');
  const ok = await unlock(db, post(login, session, { csrf, password }));
  expect(ok.headers.get('location')).toBe(url);
  expect(await read(session)).toBeNull();
  expect((await read())?.status).toBe(303);
  expect(
    await setPublicationAccess(db, { ...target, spaceId: 'other' }, { action: 'revoke' }),
  ).toBeNull();
  const grant = await db
    .prepare(
      'SELECT verified_at,deadline FROM reader_sessions WHERE publication_id=(SELECT id FROM publications WHERE public_id=?)',
    )
    .bind(id)
    .first<{ verified_at: number; deadline: number }>();
  expect(grant!.deadline - grant!.verified_at).toBe(DAY);
  const clock = vi.spyOn(Date, 'now');
  try {
    clock.mockReturnValue(grant!.deadline - 1);
    expect(await read(session)).toBeNull();
    clock.mockReturnValue(grant!.deadline);
    const state = await createCatalog(db).lookupPublication('document', id);
    if (state.status !== 'active') throw Error();
    expect((await checkReader(db, page(url, session), state.policy, domain, false))?.status).toBe(
      404,
    );
  } finally {
    clock.mockRestore();
  }
  const time = Date.now() + 60000;
  await setPublicationAccess(db, target, {
    action: 'expiry',
    expiresAt: new Date(time).toISOString(),
  });
  expect(await setPublicationAccess(db, target, { action: 'remove-password' })).toBeNull();
  await setPublicationAccess(db, { ...target, revision: 3 }, { action: 'clear-expiry' });
  expect(
    await db
      .prepare(
        'SELECT deadline FROM reader_sessions WHERE publication_id=(SELECT id FROM publications WHERE public_id=?)',
      )
      .bind(id)
      .first(),
  ).toEqual({ deadline: time });
  await changeAccess(db, { ...target, revision: 4 }, 'disable');
  await changeAccess(db, { ...target, revision: 5 }, 'restore');
  expect((await read(session))?.status).toBe(303);
  await changeAccess(db, { ...target, revision: 6 }, 'delete');
  for (const table of ['publication_passwords', 'reader_challenges', 'reader_sessions'])
    expect(
      await db
        .prepare(
          'SELECT 1 FROM ' +
            table +
            ' WHERE publication_id=(SELECT id FROM publications WHERE public_id=?)',
        )
        .bind(id)
        .first(),
    ).toBeNull();
});
it('shares the Admin revision and revokes both issued and unfinished reader grants', async () => {
  const { db } = fixture;
  const { id, op } = await create();
  await activateDocument(db, op, owner.spaceId);
  const scope = {
    ...owner,
    db,
    domain,
    sites: true,
    aliases: aliasPolicy({}),
    canEditAliases: false,
    canEditAccess: true,
  };
  const target = { kind: 'document' as const, id };
  const policy = async () => {
    const state = await createCatalog(db).lookupPublication('document', id);
    if (state.status !== 'active') throw new Error('Missing test document');
    return state.policy;
  };
  const read = async (session = '') =>
    checkReader(db, page(origin + '/' + id, session), await policy(), domain, true);
  expect(await read()).toBeNull();
  await managePublication(scope, { ...target, revision: 2, action: 'lock' });
  expect((await read())?.status).toBe(404);
  await managePublication(scope, { ...target, revision: 3, action: 'password', password });
  const challenge = async () => {
    const start = (await read())!;
    const session = cookie(start);
    const login = start.headers.get('location')!;
    const form = await (await unlock(db, page(login, session))).text();
    const csrf = form.match(/name="csrf" value="([^"]+)"/)![1]!;
    return { session, verify: () => unlock(db, post(login, session, { csrf, password })) };
  };
  const signedIn = await challenge();
  await signedIn.verify();
  expect(await read(signedIn.session)).toBeNull();
  const pending = await challenge();
  await managePublication(scope, { ...target, revision: 4, action: 'revoke' });
  expect((await read(signedIn.session))?.status).toBe(303);
  await pending.verify();
  expect((await read(pending.session))?.status).toBe(303);
  const fresh = await challenge();
  await fresh.verify();
  expect(await read(fresh.session)).toBeNull();
  // The web owner and API owner must compete for the same publication revision.
  const [admin, client] = await Promise.all([
    editPublication(db, { id, ...owner, revision: 5 }, { action: 'favorite', value: true }),
    managePublication(scope, { ...target, revision: 5, action: 'expiry', expiresIn: '7d' }).catch(
      (e: unknown) => {
        expect(e).toMatchObject({ code: 'REVISION_CONFLICT' });
        return null;
      },
    ),
  ]);
  expect([admin, client].filter(Boolean)).toHaveLength(1);
  expect(await managePublication(scope, { ...target, action: 'settings' })).toMatchObject({
    revision: 6,
    access: { mode: 'password' },
  });
  await managePublication(scope, { ...target, revision: 6, action: 'remove-password' });
  expect(await read()).toBeNull();
});
it('exchanges one ticket on its original host and browser only, with a shared non-sliding deadline across hosts', async () => {
  const { db, bucket } = fixture;
  const bytes = new TextEncoder().encode('<h1>example</h1>');
  const site = await createSite(
    db,
    bucket,
    actor,
    domain,
    crypto.randomUUID(),
    [
      {
        path: 'index.html',
        contentType: 'text/html',
        size: bytes.length,
        bytes,
        sha256: await sha256Hex(bytes),
      },
    ],
    'rest',
    'weekly',
    await prepareAccess({ passwordMode: 'generate', expiresIn: '1h' }),
  );
  const deployment = await resolveSiteDeployment(db, domain, site.siteId, false);
  const policy = deployment!.policy!;
  const root = 'https://weekly.mote.pub';
  const url = root + '/docs/?q=1';
  const start = (await checkReader(db, page(url), policy, domain, true))!;
  const login = start.headers.get('location')!;
  const hostToken = cookie(start);
  const form = await unlock(db, page(login));
  const token = cookie(form);
  const csrf = (await form.text()).match(/name="csrf" value="([^"]+)"/)![1]!;
  const response = await unlock(
    db,
    post(login, token, { csrf, password: site.generatedPassword! }),
  );
  const ticket = (await response.text()).match(/name="ticket" value="([^"]+)"/)![1]!;
  const submit = (base = root, session = hostToken) =>
    exchange(db, post(base + '/_mote/reader', session, { ticket }), domain);
  expect((await submit(site.url)).status).toBe(404);
  expect((await submit(root, token)).status).toBe(404);
  expect((await submit()).headers.get('location')).toBe(url);
  expect((await submit()).status).toBe(404);
  expect(await checkReader(db, page(url, hostToken), policy, domain, true)).toBeNull();
  const again = await checkReader(db, page(site.url), policy, domain, true);
  const next = await unlock(db, page(again!.headers.get('location')!, token));
  expect(await next.text()).toContain('name="ticket"');
  expect(policy.expires_at).toBe(Date.parse(site.access!.expiresAt!));
  expect(
    (
      await checkReader(
        db,
        page(url, hostToken),
        { ...policy, expires_at: Date.now() },
        domain,
        true,
      )
    )?.status,
  ).toBe(404);
});

it('rejects wrong-origin forms and throttles verification without changing the policy', async () => {
  const { db } = fixture;
  const { id, op } = await create();
  await activateDocument(
    db,
    op,
    owner.spaceId,
    await prepareAccess({ passwordMode: 'provided' }, password),
  );
  const entry = await createCatalog(db).lookupPublication('document', id);
  if (entry.status !== 'active') throw Error();
  const start = (await checkReader(db, page(origin + '/' + id), entry.policy, domain, true))!;
  const token = cookie(start);
  const url = start.headers.get('location')!;
  const form = await unlock(db, page(url, token));
  expect(form.headers.get('Referrer-Policy')).toBe('strict-origin');
  const csrf = (await form.text()).match(/name="csrf" value="([^"]+)"/)![1]!;
  const wrong = post(url, token, { csrf, password });
  wrong.headers.set('Origin', 'https://weekly.mote.pub');
  expect((await unlock(db, wrong)).status).toBe(404);
  expect(wrong.bodyUsed).toBe(false);
  for (let i = 0; i < 6; i++)
    expect((await unlock(db, post(url, token, { csrf, password: '' }))).status).toBe(403);
  expect((await unlock(db, post(url, token, { csrf, password }))).status).toBe(429);
  await setPublicationAccess(
    db,
    { ...owner, id, revision: 2 },
    { action: 'password', password: 'different test value' },
  );
  expect((await unlock(db, page(url, token))).status).toBe(404);
});
it('keeps a single policy through Site changes, rejects stale edits and retires pending handoffs', async () => {
  const { db, bucket } = fixture;
  const bytes = new TextEncoder().encode('fixture');
  const files = [
    {
      path: 'index.html',
      contentType: 'text/html' as const,
      bytes,
      size: bytes.length,
      sha256: await sha256Hex(bytes),
    },
  ];
  const site = await createSite(
    db,
    bucket,
    actor,
    domain,
    crypto.randomUUID(),
    files,
    'rest',
    'older',
    await prepareAccess({ passwordMode: 'provided', expiresIn: '2h' }, password),
  );
  const id = site.siteId;
  const lookup = () => resolveSiteDeployment(db, domain, id, false);
  const original = (await lookup())!.policy!;
  const target = { ...owner, kind: 'site' as const, id, siteId: id, revision: 2, domain };
  const start = await checkReader(db, page('https://older.mote.pub/'), original, domain, true);
  const login = start!.headers.get('location')!;
  expect((await unlock(db, page(login))).status).toBe(200);
  expect(await setSiteAlias(db, target, 'newer', '')).toBeTruthy();
  expect((await unlock(db, page(login))).status).toBe(404);
  const current = await siteUpdateTarget(db, actor, domain, id);
  const change = await updateSite(db, bucket, current!, crypto.randomUUID(), files);
  expect(change?.version).toBe(2);
  expect(await setPublicationAccess(db, target, { action: 'remove-password' })).toBeNull();
  expect(
    await rollbackSite(db, bucket, { ...target, revision: 4, deploymentId: site.deploymentId }),
  ).toBeTruthy();
  expect((await lookup())!.policy).toEqual(original);
  await db.prepare('UPDATE publications SET expires_at=0 WHERE id=?').bind(original.id).run();
  await changeAccess(db, { ...target, revision: 5 }, 'disable');
  await changeAccess(db, { ...target, revision: 6 }, 'restore');
  expect(
    (await checkReader(db, page(site.url), (await lookup())!.policy, domain, true))?.status,
  ).toBe(404);
  await setPublicationAccess(db, { ...target, revision: 7 }, { action: 'expiry', expiresIn: '2h' });
  const renewed = (await lookup())!.policy!;
  expect(renewed.access_revision).toBeGreaterThan(original.access_revision);
  expect((await checkReader(db, page(site.url), renewed, domain, true))?.status).toBe(303);
});
