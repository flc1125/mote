import {
  consumeShareHandoff,
  hasShareGrant,
  redeemShare,
  startShareHandoff,
} from './share-reader.js';
import { type AliasPolicy, isSiteDomain } from '@mote/core';
import { DAY, digest, randomToken, verifyPassword, type ReaderPolicy } from './access.js';
import type { CatalogDatabase } from './catalog.js';

const cookieName = '__Host-mote-reader';
const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
function deny(status = 404) {
  return new Response(status === 429 ? 'Too Many Requests' : '404 Not Found', { status, headers });
}
function browser(request: Request) {
  const values = (request.headers.get('Cookie') ?? '')
    .split(';')
    .map((x) => x.trim())
    .filter((x) => x.startsWith(cookieName + '='));
  const value = values[0]?.slice(cookieName.length + 1);
  return values.length === 1 && value && /^[0-9a-f]{64}$/.test(value) ? value : undefined;
}
function remember(response: Response, token: string) {
  response.headers.set(
    'Set-Cookie',
    cookieName + '=' + token + '; Path=/; Max-Age=86400; HttpOnly; Secure; SameSite=Lax',
  );
  return response;
}
function redirect(location: string) {
  return new Response(null, { status: 303, headers: { ...headers, Location: location } });
}
interface Grant {
  verified_at: number;
  deadline: number;
}
async function grant(db: CatalogDatabase, p: ReaderPolicy, token: string, host: string) {
  return db
    .prepare(
      `SELECT s.verified_at,s.deadline FROM reader_sessions s
       JOIN publication_passwords k ON s.publication_id=k.publication_id
       JOIN publications p ON p.id=s.publication_id AND p.access_revision=s.revision
       WHERE s.publication_id=? AND s.digest=? AND s.host=? AND s.revision=? AND s.deadline>?
         AND p.state='active' AND p.access_mode='password' AND (p.expires_at IS NULL OR p.expires_at>?)`,
    )
    .bind(p.id, await digest(token), host, p.access_revision, Date.now(), Date.now())
    .first<Grant>();
}
async function limit(db: CatalogDatabase, scope: string, budget: number) {
  const now = Date.now();
  const row = await db
    .prepare(
      `INSERT INTO reader_limits(scope,attempts,reset_at) VALUES(?,1,?)
    ON CONFLICT(scope) DO UPDATE SET attempts=CASE WHEN reset_at<=? THEN 1 ELSE attempts+1 END,
    reset_at=CASE WHEN reset_at<=? THEN excluded.reset_at ELSE reset_at END RETURNING attempts`,
    )
    .bind(await digest(scope), now + 60000, now, now)
    .first<{ attempts: number }>();
  return !!row && row.attempts <= budget;
}
async function prune(db: CatalogDatabase) {
  await db.batch(
    [
      ['reader_sessions', 'deadline'],
      ['reader_challenges', 'expires'],
      ['reader_limits', 'reset_at'],
    ].map(([table, col]) =>
      db
        .prepare(
          `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${col}<=? LIMIT 64)`,
        )
        .bind(Date.now()),
    ),
  );
}

export async function checkReader(
  db: CatalogDatabase,
  request: Request,
  policy: ReaderPolicy | undefined,
  domain: string,
  page: boolean,
  shares = false,
) {
  if (!policy) return null;
  const url = new URL(request.url);
  if (
    policy.access_mode === 'pending' ||
    (policy.expires_at !== null && policy.expires_at <= Date.now())
  )
    return deny();
  if (policy.access_mode === 'link') return null;
  if (url.protocol !== 'https:' || url.port || !isSiteDomain(domain)) return deny();
  const token = browser(request);
  if (token && (await grant(db, policy, token, url.hostname))) return null;
  if (token && shares && (await hasShareGrant(db, policy.id, token, domain, url.hostname)))
    return null;
  const dest = request.headers.get('Sec-Fetch-Dest');
  if (
    !page ||
    request.method !== 'GET' ||
    (dest ? dest !== 'document' : !request.headers.get('Accept')?.includes('text/html')) ||
    [
      'Range',
      'If-Match',
      'If-None-Match',
      'If-Range',
      'If-Modified-Since',
      'If-Unmodified-Since',
    ].some((h) => request.headers.has(h)) ||
    url.href.length > 4096
  )
    return deny();
  if (!(await limit(db, 'open/' + (request.headers.get('CF-Connecting-IP') ?? 'local'), 60)))
    return deny(429);
  const handle = randomToken();
  const session = token ?? randomToken();
  await prune(db);
  const created = await db
    .prepare(
      `INSERT INTO reader_challenges(handle,publication_id,revision,browser,destination,expires)
    SELECT ?,id,access_revision,?,?,? FROM publications WHERE id=? AND state='active' AND access_mode='password' AND access_revision=?`,
    )
    .bind(
      handle,
      await digest(session),
      url.href,
      Date.now() + 300000,
      policy.id,
      policy.access_revision,
    )
    .run();
  if (!created.meta.changes) return deny();
  return remember(redirect('https://' + domain + '/unlock?r=' + handle), session);
}

export async function readOriginForm(request: Request, origin: string) {
  if (
    request.method !== 'POST' ||
    request.headers.get('Origin') !== origin ||
    request.headers.get('Content-Type')?.split(';')[0] !== 'application/x-www-form-urlencoded' ||
    !request.body
  )
    return null;
  const r = request.body.getReader();
  const bytes = new Uint8Array(2048);
  let n = 0;
  for (;;) {
    const { value, done } = await r.read();
    if (done) break;
    if (n + value.length > bytes.length) {
      await r.cancel();
      return null;
    }
    bytes.set(value, n);
    n += value.length;
  }
  return new URLSearchParams(new TextDecoder().decode(bytes.subarray(0, n)));
}

// Chrome sends Origin: null with no-referrer. Keep the origin for POST checks.
// These forms carry credentials. Ask the edge to leave their HTML untouched.
const formHeaders = {
  ...headers,
  'Cache-Control': 'no-store, no-transform',
  'Content-Type': 'text/html; charset=utf-8',
  'Referrer-Policy': 'strict-origin',
};

// Edge-injected scripts can inherit CSP nonces. Authorize only the exact
// inline script for this page, even if an intermediary rewrites the HTML.
async function scriptedFormHeaders(script: string, formAction: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(script));
  const hash = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  return {
    ...formHeaders,
    'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${hash}'; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
  };
}

function passwordPage(csrf: string, error = false) {
  const nonce = randomToken(16);
  return new Response(
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>访问密码 · Mote</title><style nonce="${nonce}">body{margin:12vh auto;padding:24px;max-width:330px;font:16px/1.6 system-ui;color:#222}p{color:#626975;font-size:14px}input,button{display:block;box-sizing:border-box;width:100%;padding:12px;border:1px solid #bbc1c9;border-radius:7px;font:inherit;margin:10px 0 18px}button{background:#20242b;color:white;cursor:pointer}</style>
  <main><strong>Mote</strong><h2>请输入访问密码</h2><form method="post"><input type="hidden" name="csrf" value="${csrf}"><input aria-label="访问密码" type="password" name="password" autofocus autocomplete="off" required>${error ? '<p role="alert">密码不正确，请重试。</p>' : ''}<button>继续访问</button></form><p>验证后，此浏览器会记住 24 小时。分享提前到期时，访问权限同时失效。</p></main></html>`,
    {
      status: error ? 403 : 200,
      headers: {
        ...formHeaders,
        'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      },
    },
  );
}

interface Challenge extends ReaderPolicy {
  destination: string;
  browser: string;
  password_hash: string;
  handle: string;
}
const challenge = `SELECT c.handle,c.destination,c.browser,p.id,p.access_revision,p.access_mode,p.expires_at,k.password_hash
  FROM reader_challenges c JOIN publications p ON p.id=c.publication_id JOIN publication_passwords k ON k.publication_id=p.id
  WHERE p.state='active' AND p.access_mode='password' AND p.access_revision=c.revision
    AND c.expires>? AND (p.expires_at IS NULL OR p.expires_at>?) AND
    (p.kind='document' OR EXISTS(SELECT 1 FROM sites s JOIN deployments d ON d.site_id=s.site_id AND d.state='committed'
      LEFT JOIN site_aliases a ON a.site_id=s.site_id AND a.state='bound'
      WHERE s.site_id=p.public_id AND (c.destination LIKE 'https://v-'||d.preview_id||'.'||substr(s.hostname,instr(s.hostname,'.')+1)||'/%'
       OR (s.current_deployment=d.deployment_id AND (c.destination LIKE 'https://'||s.hostname||'/%' OR c.destination LIKE 'https://'||a.hostname||'/%')))))`;

// Only the transaction claiming this exact ticket may establish a session.
// A second tab or an interrupted handoff cannot extend the verified deadline.
function issue(
  db: CatalogDatabase,
  ticket: string,
  host: string,
  browserHash: string,
  site: boolean,
) {
  const now = Date.now();
  return db
    .prepare(
      `INSERT OR REPLACE INTO reader_sessions(publication_id,digest,host,revision,verified_at,deadline)
    SELECT p.id,?,?,p.access_revision,c.verified_at,min(c.deadline,coalesce(p.expires_at,c.deadline))
    FROM publications p JOIN reader_challenges c ON c.publication_id=p.id
    WHERE c.ticket=? AND p.state='active' AND p.access_mode='password' AND p.access_revision=c.revision
      AND c.expires>? AND (p.expires_at IS NULL OR p.expires_at>?) AND c.deadline>?
      ${site ? "AND p.kind='site' AND c.browser=?" : ''}`,
    )
    .bind(browserHash, host, ticket, now, now, now, ...(site ? [browserHash] : []));
}

export const EXCHANGE = '/_mote/reader';
export async function unlock(db: CatalogDatabase, request: Request, shares = false) {
  const url = new URL(request.url);
  const handle = url.searchParams.get('r');
  if (
    url.protocol !== 'https:' ||
    url.port ||
    !isSiteDomain(url.hostname) ||
    !handle ||
    !/^[0-9a-f]{64}$/.test(handle) ||
    !['GET', 'POST'].includes(request.method)
  )
    return deny();
  const c = await db
    .prepare(challenge + ' AND c.handle=? AND c.ticket IS NULL')
    .bind(Date.now(), Date.now(), handle)
    .first<Challenge>();
  if (!c) return deny();
  const target = new URL(c.destination);
  const site = target.origin !== url.origin;
  if (
    target.protocol !== 'https:' ||
    target.port ||
    (site && !target.hostname.endsWith('.' + url.hostname))
  )
    return deny();
  const token = browser(request) ?? randomToken();
  const key = await digest(token);
  if (!site && c.browser !== key) return deny();
  const csrf = await digest(token + handle);
  let auth = await grant(db, c, token, url.hostname);
  if (request.method === 'POST') {
    const fields = await readOriginForm(request, url.origin);
    if (!fields || fields.get('csrf') !== csrf) return deny();
    const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
    if (
      !(await limit(db, c.id + '/' + ip, 6)) ||
      !(await limit(db, 'source/' + ip, 20)) ||
      !(await limit(db, 'item/' + c.id, 60)) ||
      !(await limit(db, 'all', 240))
    )
      return deny(429);
    if (!(await verifyPassword(fields.get('password'), c.password_hash)))
      return passwordPage(csrf, true);
    const now = Date.now();
    auth = { verified_at: now, deadline: Math.min(now + DAY, c.expires_at ?? Infinity) };
  }
  if (!auth && site && shares) {
    const handoff = 'share-' + randomToken();
    if (
      await startShareHandoff(
        db,
        c.handle,
        key,
        url.hostname,
        target.hostname,
        await digest(handoff),
      )
    )
      return handoffPage(target, handoff, token);
  }
  if (!auth) return remember(passwordPage(csrf), token);
  const ticket = randomToken();
  const ticketHash = await digest(ticket);
  const [claimed, issued] = await db.batch([
    db
      .prepare(
        `UPDATE reader_challenges SET ticket=?,verified_at=?,deadline=?,expires=min(expires,?) WHERE handle=? AND ticket IS NULL`,
      )
      .bind(ticketHash, auth.verified_at, auth.deadline, Date.now() + 30000, handle),
    issue(db, ticketHash, url.hostname, key, false),
    ...(!site ? [db.prepare('DELETE FROM reader_challenges WHERE ticket=?').bind(ticketHash)] : []),
  ]);
  if (!claimed?.meta.changes || !issued?.meta.changes) return deny();
  if (!site) return remember(redirect(target.href), token);
  return handoffPage(target, ticket, token);
}
async function handoffPage(target: URL, ticket: string, token: string) {
  const script = 'document.forms[0].submit()';
  return remember(
    new Response(
      `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Mote</title>
    <form method="post" action="${target.origin + EXCHANGE}"><input type="hidden" name="ticket" value="${ticket}"><noscript><button>继续访问</button></noscript></form>
    <script>${script}</script></html>`,
      { headers: await scriptedFormHeaders(script, target.origin) },
    ),
    token,
  );
}
export async function exchange(
  db: CatalogDatabase,
  request: Request,
  domain: string,
  shares = false,
) {
  const here = new URL(request.url);
  const token = browser(request);
  if (!token || here.protocol !== 'https:' || here.port || !here.hostname.endsWith('.' + domain))
    return deny();
  const ticket = (await readOriginForm(request, 'https://' + domain))?.get('ticket');
  if (shares && ticket && /^share-[0-9a-f]{64}$/.test(ticket)) {
    const dest = await consumeShareHandoff(
      db,
      domain,
      here.hostname,
      await digest(token),
      await digest(ticket),
    );
    return dest ? remember(redirect(dest), token) : deny();
  }
  if (!ticket || !/^[0-9a-f]{64}$/.test(ticket)) return deny();
  const hash = await digest(ticket);
  const key = await digest(token);
  const c = await db
    .prepare(challenge + ' AND c.ticket=? AND c.browser=? AND c.deadline>?')
    .bind(Date.now(), Date.now(), hash, key, Date.now())
    .first<Challenge>();
  if (!c || new URL(c.destination).origin !== here.origin) return deny();
  const [issued, consumed] = await db.batch([
    issue(db, hash, here.hostname, key, true),
    db.prepare('DELETE FROM reader_challenges WHERE ticket=?').bind(hash),
  ]);
  return issued?.meta.changes && consumed?.meta.changes
    ? remember(redirect(c.destination), token)
    : deny();
}

function shareFailure() {
  return new Response('链接无效或已过期，请联系分享者。', {
    status: 404,
    headers: {
      ...headers,
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    },
  });
}

const shareScript = `{
 const value=location.hash.slice(1);
 history.replaceState(null,'','/s');
 if(/^[0-9a-f]{64}$/.test(value)){
 const f=document.forms[0];f.elements.secret.value=value;f.submit();
 }else{document.body.textContent='链接无效或已过期，请联系分享者。'}
 }`;

// Only this trusted page sees the fragment. Clear it before submitting or
// navigating: a fragment left on a redirect could reach user-authored JS.
export async function shareEntry(
  db: CatalogDatabase,
  request: Request,
  domain: string,
  aliases: AliasPolicy,
) {
  const url = new URL(request.url);
  if (
    !isSiteDomain(domain) ||
    url.href !== 'https://' + domain + '/s' ||
    !['GET', 'POST'].includes(request.method)
  )
    return deny();
  const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
  if (!(await limit(db, 'share/' + ip, 60))) return deny(429);
  const token = browser(request);
  if (request.method === 'GET') {
    const session = token ?? randomToken();
    const start = Date.now();
    const csrf = start + '.' + (await digest(session + '/share/' + start));
    return remember(
      new Response(
        `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
 <title>一键访问 · Mote</title>
 <form method="post" action="/s"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="secret"></form>
 <noscript>请启用 JavaScript，或使用原地址和密码访问。</noscript>
 <script>${shareScript}</script></html>`,
        { headers: await scriptedFormHeaders(shareScript, `'self' https://*.${domain}`) },
      ),
      session,
    );
  }
  const fields = await readOriginForm(request, url.origin);
  const secret = fields?.get('secret');
  const csrf = fields?.get('csrf');
  if (
    !token ||
    !fields ||
    fields.size !== 2 ||
    !secret ||
    !/^[0-9a-f]{64}$/.test(secret) ||
    !csrf ||
    !/^\d{13}\.[a-f0-9]{64}$/.test(csrf)
  )
    return shareFailure();
  const start = Number(csrf.split('.')[0]);
  if (
    start > Date.now() ||
    Date.now() - start > 300000 ||
    csrf !== start + '.' + (await digest(token + '/share/' + start))
  )
    return shareFailure();
  if (!(await limit(db, 'share-all', 240))) return deny(429);
  await prune(db);
  await db.batch(
    [
      ['share_reader_sessions', 'deadline'],
      ['share_reader_tickets', 'expires'],
    ].map(([table, col]) =>
      db
        .prepare(
          `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${col}<=? LIMIT 64)`,
        )
        .bind(Date.now()),
    ),
  );
  const destination = await redeemShare(db, domain, aliases, secret, await digest(token));
  return destination ? remember(redirect(destination), token) : shareFailure();
}
