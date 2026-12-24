import { isSiteId } from '@mote/core';
import { DRAFT_EXCHANGE } from '@mote/protocol';
import {
  exchangeDraftTicket,
  readOriginForm,
  resolveDraftPreview,
  type CatalogDatabase,
} from '@mote/storage';
import { filePath } from './route.js';

const cookie = '__Host-mote-draft';
const tokenPattern = /^[0-9a-f]{64}$/;

export async function draftRoute(
  request: Request,
  db: CatalogDatabase,
  domain: string,
  epoch: number,
) {
  const url = new URL(request.url);
  const ref = url.hostname.slice('v-d-'.length, -domain.length - 1);
  if (!isSiteId(ref) || url.origin !== 'https://v-d-' + ref + '.' + domain) return null;

  if (url.pathname === DRAFT_EXCHANGE) {
    if (url.search) return null;
    const fields = await readOriginForm(request, 'https://admin.' + domain);
    const ticket = fields?.get('ticket');
    if (!ticket || fields?.size !== 1 || !tokenPattern.test(ticket)) return null;
    const token = await exchangeDraftTicket(db, domain, ref, ticket, epoch);
    if (!token || !tokenPattern.test(token)) return null;
    return {
      cookie: cookie + '=' + token + '; Path=/; Max-Age=900; Secure; HttpOnly; SameSite=Strict',
    };
  }

  const path = filePath(request, url.pathname);
  if (!path) return null;
  const origin = request.headers.get('Origin');
  if (origin !== null && origin !== url.origin) return null;
  // Sibling hosts are same-site for cookies. Only the top-level navigation
  // following the handoff may come from another origin.
  const site = request.headers.get('Sec-Fetch-Site');
  if (
    site !== null &&
    site !== 'same-origin' &&
    site !== 'none' &&
    !(
      site === 'same-site' &&
      request.headers.get('Sec-Fetch-Dest') === 'document' &&
      request.headers.get('Sec-Fetch-Mode') === 'navigate'
    )
  )
    return null;
  const matches = (request.headers.get('Cookie') ?? '')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.startsWith(cookie + '='));
  const token = matches[0]?.slice(cookie.length + 1);
  if (matches.length !== 1 || !token || !tokenPattern.test(token)) return null;
  const deployment = await resolveDraftPreview(db, domain, ref, token, epoch);
  return deployment ? { deployment, path } : null;
}
