import { aliasHostname, siteAlias, isSiteId } from '@mote/core';
import {
  InvalidAccess,
  MANAGEMENT_BYTES,
  ManagementError,
  operationMode,
  OPERATION_HEADER,
  shareLinkRequest,
  shareLinkResultSchema,
  verifyShareLinkResult,
} from '@mote/protocol';
import {
  manageShareLink,
  setPublicationAccess,
  type PolicyChange,
  checkSiteAlias,
  setSiteAlias,
} from '@mote/storage';
import type { KeyResolver } from '@mote/access';
import { createOwnerVerifier, type AdminBindings } from './auth.js';
import {
  documentDetails,
  publicationTarget,
  InvalidRequest,
  searchPublications,
  updateMetadata,
  type Input,
} from './catalog.js';
import { manageAccess } from './lifecycle.js';
import { siteVersions, deleteVersion, retryVersion, rollbackVersion } from './versions.js';
import { page } from './page.js';
import { draftAction, draftError, draftPreview, draftScope } from './drafts.js';
import { adminOperation } from './operations.js';
import { documentScope, documentAction } from './document-versions.js';
import { json, privateHeaders } from './headers.js';

async function readInput(request: Request, limit = 32768): Promise<Input> {
  if (
    request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !==
      'application/json' ||
    !request.body
  )
    throw new InvalidRequest();
  const reader = request.body.getReader();
  const buffer = new Uint8Array(limit);
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.length > buffer.length) {
      await reader.cancel();
      throw new InvalidRequest();
    }
    buffer.set(value, length);
    length += value.length;
  }
  try {
    const input: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
        buffer.subarray(0, length),
      ),
    );
    if (input && typeof input === 'object' && !Array.isArray(input)) return input as Input;
  } catch {
    /* invalid input */
  }
  throw new InvalidRequest();
}

export function createAdminWorker(keys?: KeyResolver) {
  const verify = createOwnerVerifier(keys);
  return {
    async fetch(request: Request, env: AdminBindings): Promise<Response> {
      try {
        const owner = await verify(request, env);
        if (!owner) return json(403);
        if (!env.CATALOG || !env.DOCUMENTS) return json(503);
        const { pathname, search } = new URL(request.url);
        const drafts = draftScope(env, owner);
        const documents = documentScope(env, owner);
        const recovery = drafts ? operationMode(env.MOTE_PUBLICATION_RECOVERY) : 'off';
        const shareLinks = owner.writable ? operationMode(env.MOTE_SHARE_LINKS) : 'off';
        if (pathname === '/draft-preview')
          return drafts && !search ? await draftPreview(request, owner, drafts) : json(404);
        if (pathname === '/' && request.method === 'GET') {
          const nonce = crypto.randomUUID();
          return new Response(
            page(
              nonce,
              await owner.csrf(),
              owner.writable,
              owner.aliases,
              owner.accessWritable,
              drafts ? (drafts.writable ? 'write' : 'read') : 'off',
              recovery,
              documents ? (documents.writable ? 'write' : 'read') : 'off',
              shareLinks !== 'off',
            ),
            {
              headers: {
                ...privateHeaders,
                'Content-Type': 'text/html; charset=utf-8',
                'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; ${documents ? "frame-src 'self';" : ''} connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
              },
            },
          );
        }
        if (request.method !== 'POST') return json(404);
        if (!(await owner.allowsPost())) return json(403);
        if (request.headers.has(OPERATION_HEADER)) return json(400);
        if (
          /^\/api\/documents\/(versions|preview|preview-image|rollback|delete-version|retry-version|version-result)$/.test(
            pathname,
          )
        ) {
          if (!documents || search) return json(404);
          return await documentAction(
            owner,
            documents,
            pathname.slice('/api/documents/'.length),
            await readInput(request, MANAGEMENT_BYTES),
          );
        }
        if (pathname === '/api/operations' || pathname === '/api/sites/drafts') {
          if (!drafts || search || (pathname === '/api/operations' && recovery === 'off'))
            return json(404);
          const input = await readInput(request, MANAGEMENT_BYTES);
          if (pathname === '/api/sites/drafts' && !('operationId' in input))
            return await draftAction(drafts, pathname, input);
          return await adminOperation(owner, drafts, recovery, pathname, input);
        }
        if (['/api/sites/preview-lookup', '/api/sites/retry-draft'].includes(pathname)) {
          if (!drafts || search) return json(404);
          return await draftAction(drafts, pathname, await readInput(request));
        }
        if (pathname === '/api/documents/search' || pathname === '/api/publications/search') {
          const input = await readInput(request);
          if (pathname === '/api/documents/search') input.kind = 'document';
          return json(200, await searchPublications(env.CATALOG, owner, input));
        }
        if (pathname === '/api/sites/subdomain/check' || pathname === '/api/sites/subdomain') {
          if (!owner.writable || !owner.aliases.writable) return json(403);
          const input = await readInput(request);
          const check = pathname.endsWith('/check');
          const name = siteAlias(input.subdomain);
          const { id } = input;
          if (
            !isSiteId(id) ||
            ((check || input.subdomain !== null) &&
              !aliasHostname(name, owner.siteDomain, owner.aliases.reserved))
          )
            throw new InvalidRequest();
          const site = { id, spaceId: owner.spaceId, domain: owner.siteDomain };
          if (check) {
            const state = await checkSiteAlias(env.CATALOG, site, name, owner.aliases.reserved);
            return state
              ? json(200, { available: state.available, current: state.unchanged, subdomain: name })
              : json(409);
          }
          const target = publicationTarget(owner, input, true);
          const result = await setSiteAlias(
            env.CATALOG,
            { ...target, ...site, kind: 'site' },
            name,
            owner.aliases.reserved,
          );
          if (result) return json(200, result);
          // Availability can change between the check and a confirmed save.
          if (name) {
            const state = await checkSiteAlias(env.CATALOG, site, name, owner.aliases.reserved);
            if (state?.revision === target.revision && !state.available)
              return json(409, { error: 'SUBDOMAIN_UNAVAILABLE' });
          }
          return json(409);
        }
        if (pathname === '/api/publications/share-link') {
          if (shareLinks === 'off' || search) return json(404);
          const input = shareLinkRequest.safeParse(await readInput(request, MANAGEMENT_BYTES));
          if (!input.success) throw new InvalidRequest();
          const started = Date.now();
          const result = await manageShareLink(
            {
              db: env.CATALOG,
              spaceId: owner.spaceId,
              actorId: owner.actorId,
              domain: owner.siteDomain,
              sites: true,
              aliases: owner.aliases,
              canEditAliases: false,
              canEditAccess: owner.accessWritable,
              shareLinks,
            },
            input.data,
          );
          const receipt = shareLinkResultSchema.parse(result);
          if (!verifyShareLinkResult(receipt, input.data, 'https://' + owner.siteDomain, started))
            throw new ManagementError('RESULT_UNKNOWN');
          return json(200, receipt);
        }
        if (pathname === '/api/publications/access') {
          if (!owner.accessWritable) return json(403);
          const input = await readInput(request);
          const { action, kind } = input;
          if (
            (kind !== 'document' && kind !== 'site') ||
            typeof action !== 'string' ||
            ![
              'password',
              'generate',
              'remove-password',
              'revoke',
              'expiry',
              'clear-expiry',
            ].includes(action)
          )
            throw new InvalidRequest();
          const allowed = [
            'id',
            'revision',
            'kind',
            'action',
            ...(action === 'expiry'
              ? ['expiresIn', 'expiresAt']
              : action === 'password'
                ? ['password']
                : []),
          ];
          if (Object.keys(input).some((k) => !allowed.includes(k))) throw new InvalidRequest();
          const result = await setPublicationAccess(
            env.CATALOG,
            publicationTarget(owner, input, kind === 'site'),
            input as PolicyChange,
          );
          return result ? json(200, result) : json(409);
        }
        if (pathname === '/api/sites/details') {
          const result = await siteVersions(env, owner, await readInput(request));
          return result ? json(200, result) : json(409);
        }
        if (pathname === '/api/documents/details') {
          const result = await documentDetails(
            env,
            publicationTarget(owner, await readInput(request)),
          );
          return result ? json(200, result) : json(409);
        }
        if (pathname === '/api/sites/delete-version' || pathname === '/api/sites/retry-version') {
          if (!owner.writable) return json(403);
          const operation = pathname === '/api/sites/delete-version' ? deleteVersion : retryVersion;
          const result = await operation(env, owner, await readInput(request));
          return result ? json(result.pending ? 202 : 200, result) : json(409);
        }
        if (pathname === '/api/sites/rollback') {
          if (!owner.writable) return json(403);
          const result = await rollbackVersion(env, owner, await readInput(request));
          return result ? json(200, result) : json(409);
        }
        const site = pathname === '/api/sites/update';
        if (!site && pathname !== '/api/documents/update') return json(404);
        if (!owner.writable) return json(403);
        const input = await readInput(request);
        const target = publicationTarget(owner, input, site);
        const { action } = input;
        const result =
          action === 'edit' || action === 'archive' || action === 'favorite'
            ? await updateMetadata(env.CATALOG, target, input)
            : await manageAccess(env, target, input);
        if (!result) return json(409);
        return json('pending' in result && result.pending ? 202 : 200, result);
      } catch (error) {
        if (error instanceof ManagementError) return draftError(error);
        return json(error instanceof InvalidRequest || error instanceof InvalidAccess ? 400 : 503);
      }
    },
  } satisfies ExportedHandler<AdminBindings>;
}
export default createAdminWorker();
