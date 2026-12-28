import { aliasHostname, isDocumentId, isSiteId } from '@mote/core';
import { isDocumentManifest } from '@mote/protocol';
import {
  currentDocumentRoot,
  type DocumentPointer,
  editPublication,
  type CatalogDatabase,
  type Target,
} from '@mote/storage';
import type { AdminBindings, Owner } from './auth.js';

const pageSize = 20;
export class InvalidRequest extends Error {}
export type Input = Record<string, unknown>;

function parseCursor(cursor: unknown): [string, number] | null {
  if (cursor === undefined || cursor === null) return null;
  try {
    if (typeof cursor === 'string' && cursor.length <= 256) {
      const value: unknown = JSON.parse(atob(cursor));
      if (
        Array.isArray(value) &&
        value.length === 2 &&
        typeof value[0] === 'string' &&
        Number.isFinite(Date.parse(value[0])) &&
        Number.isSafeInteger(value[1]) &&
        value[1] > 0
      )
        return [value[0], value[1]];
    }
  } catch {
    /* invalid encoding */
  }
  throw new InvalidRequest();
}

export async function searchPublications(
  db: CatalogDatabase,
  { spaceId, siteDomain, aliases }: Pick<Owner, 'siteDomain' | 'spaceId' | 'aliases'>,
  filters: Input,
) {
  const migrated = !!(await db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reader_sessions'")
    .first());
  const now = Date.now();
  const viewer = 'https://' + siteDomain;
  const { kind = 'all', q = '', state = 'all', archived = false, favorite = false } = filters;
  if (
    (kind !== 'all' && kind !== 'document' && kind !== 'site') ||
    typeof q !== 'string' ||
    q.length > 2048 ||
    typeof state !== 'string' ||
    !['all', 'active', 'disabled', 'deleting', 'expired', 'link', 'password', 'pending'].includes(
      state,
    ) ||
    typeof archived !== 'boolean' ||
    typeof favorite !== 'boolean'
  )
    throw new InvalidRequest();
  const cursor = parseCursor(filters.cursor);
  const terms = [
    "(p.kind='document' OR (p.layout='managed' AND s.hostname=p.public_id||'.'||? AND (p.state='deleting' OR d.state='committed')))",
    'p.space_id=?',
    "p.state IN ('active','disabled','deleting')",
  ];
  const args: unknown[] = [siteDomain, spaceId];
  if (kind !== 'all') {
    terms.push('p.kind=?');
    args.push(kind);
  }
  if (state !== 'deleting' || archived || favorite) {
    terms.push('p.archived=?');
    args.push(Number(archived));
  }
  if (favorite) terms.push('p.favorite=1');
  if (['link', 'password', 'pending'].includes(state)) {
    if (migrated) {
      terms.push('p.access_mode=?');
      args.push(state);
    } else if (state !== 'link') terms.push('0');
  } else if (state === 'expired') {
    if (migrated) {
      terms.push('p.expires_at<=?');
      args.push(now);
    } else terms.push('0');
  } else if (state !== 'all') {
    if (state === 'active' && migrated) {
      terms.push("p.access_mode<>'pending' AND (p.expires_at IS NULL OR p.expires_at>?)");
      args.push(now);
    }
    terms.push('p.state=?');
    args.push(state);
  }
  const text = q.trim();
  if (text) {
    if (/^https?:\/\//i.test(text)) {
      let url: URL;
      try {
        url = new URL(text);
      } catch {
        return { items: [], next: null };
      }
      if (url.username || url.password || url.protocol !== 'https:' || url.port)
        return { items: [], next: null };
      if (url.origin === viewer) {
        const id = url.pathname.slice(1).replace(/\/$/, '');
        if (!isDocumentId(id)) return { items: [], next: null };
        terms.push("p.kind='document' AND p.public_id=?");
        args.push(id);
      } else if (url.hostname.startsWith('v-') && url.hostname.endsWith('.' + siteDomain)) {
        const preview = url.hostname.slice(2, -siteDomain.length - 1);
        if (!isSiteId(preview)) return { items: [], next: null };
        terms.push(
          "EXISTS(SELECT 1 FROM deployments v WHERE v.site_id=s.site_id AND v.preview_id=? AND v.state='committed')",
        );
        args.push(preview);
      } else {
        terms.push(aliases.readable ? '(s.hostname=? OR a.hostname=?)' : 's.hostname=?');
        args.push(url.hostname);
        if (aliases.readable) args.push(url.hostname);
      }
    } else {
      terms.push(
        '(instr(lower(p.title),lower(?)) OR instr(lower(p.filename),lower(?)) OR instr(lower(p.display_name),lower(?)) OR instr(p.public_id,?) OR s.hostname=?' +
          (aliases.readable ? ' OR a.hostname=?' : '') +
          ')',
      );
      args.push(text, text, text, text, text.toLowerCase());
      if (aliases.readable)
        args.push(aliasHostname(text, siteDomain, aliases.reserved) ?? text.toLowerCase());
    }
  }
  if (cursor) {
    terms.push('(p.updated_at,p.id)<(?,?)');
    args.push(...cursor);
  }
  const { results } = await db
    .prepare(
      `SELECT p.id AS rowId,p.kind,d.version,d.file_count AS fileCount,p.public_id AS id,p.title,p.filename,p.display_name AS displayName,p.note,
    ${migrated ? 'p.access_mode AS accessMode,p.expires_at AS expiresAt,' : ''}
    p.bytes,p.created_at AS createdAt,p.updated_at AS updatedAt,p.favorite,p.archived,p.state,p.revision,
    ${aliases.readable ? 'a.hostname' : 'NULL'} AS aliasHost,j.id AS jobId,j.state AS jobState,j.attempts
    FROM publications p
    LEFT JOIN sites s ON s.kind=p.kind AND s.site_id=p.public_id
    ${aliases.readable ? "LEFT JOIN site_aliases a ON a.site_id=s.site_id AND a.state='bound'" : ''}
    LEFT JOIN deployments d ON d.site_id=s.site_id AND d.deployment_id=s.current_deployment
    LEFT JOIN operations o ON o.publication_id=p.id AND o.action='delete' AND p.state='deleting'
    LEFT JOIN cleanup_jobs j ON o.operation_id=j.operation_id
    WHERE ${terms.join(' AND ')} ORDER BY p.updated_at DESC,p.id DESC LIMIT ?`,
    )
    .bind(...args, pageSize + 1)
    .all<{
      expiresAt?: number | null;
      rowId: number;
      aliasHost: string | null;
      kind: 'site' | 'document';
      id: string;
      updatedAt: string;
      favorite: number;
      archived: number;
    }>();
  const last = results[pageSize - 1];
  const next =
    results.length > pageSize && last ? btoa(JSON.stringify([last.updatedAt, last.rowId])) : null;
  const items = results.slice(0, pageSize).map(({ rowId, aliasHost, ...item }) => {
    if (
      !Number.isSafeInteger(rowId) ||
      !(item.kind === 'site' ? isSiteId(item.id) : isDocumentId(item.id))
    )
      throw new Error('Bad catalog entry');
    return {
      ...item,
      ...(migrated ? { expired: item.expiresAt != null && item.expiresAt <= now } : {}),
      ...aliasFields(aliasHost, siteDomain, aliases.reserved),
      url: item.kind === 'site' ? 'https://' + item.id + '.' + siteDomain : viewer + '/' + item.id,
      favorite: Boolean(item.favorite),
      archived: Boolean(item.archived),
    };
  });
  return { items, next };
}

export function aliasFields(host: string | null, domain: string, reserved: string) {
  if (!host) return {};
  const subdomain = host.split('.')[0];
  if (aliasHostname(subdomain, domain, reserved) !== host) throw new Error('Invalid alias');
  return { subdomain, customUrl: 'https://' + host };
}

export function publicationTarget(owner: Owner, input: Input, site = false): Target {
  const { id, revision } = input;
  if (
    typeof id !== 'string' ||
    !(site ? isSiteId(id) : isDocumentId(id)) ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  )
    throw new InvalidRequest();
  const target = { spaceId: owner.spaceId, actorId: owner.actorId, id, revision };
  return site ? { ...target, kind: 'site', domain: owner.siteDomain } : target;
}

export async function updateMetadata(db: CatalogDatabase, target: Target, input: Input) {
  const { action, displayName, note, value } = input;
  if (
    action === 'edit' &&
    typeof displayName === 'string' &&
    displayName.length <= 160 &&
    typeof note === 'string' &&
    note.length <= 4000
  ) {
    return editPublication(db, target, { action, displayName, note });
  }
  if ((action === 'archive' || action === 'favorite') && typeof value === 'boolean')
    return editPublication(db, target, { action, value });
  throw new InvalidRequest();
}

export async function documentDetails(env: AdminBindings, { id, spaceId, revision }: Target) {
  const row = await env.CATALOG.prepare(
    `SELECT * FROM publications WHERE kind='document'
    AND public_id=? AND space_id=? AND revision=? AND state IN ('active','disabled')`,
  )
    .bind(id, spaceId, revision)
    .first<DocumentPointer & { layout: string }>();
  if (!row) return null;
  if (row.layout !== 'legacy' && row.layout !== 'managed') throw new Error('Unknown layout');
  const file = await env.DOCUMENTS.get(
    (await currentDocumentRoot(env.CATALOG, row.layout, id, row)) + '/manifest.json',
  );
  const manifest = await file?.json<unknown>();
  if (!isDocumentManifest(manifest) || manifest.id !== id)
    throw new Error('Missing or invalid manifest');
  return {
    markdownBytes: manifest.source.size,
    assetBytes: manifest.assets.reduce((sum, a) => sum + a.size, 0),
    assetCount: manifest.assets.length,
  };
}
