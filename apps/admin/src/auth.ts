import { createAccessVerifier, type AccessConfig, type KeyResolver } from '@mote/access';
import { aliasPolicy, type AliasBindings, isSiteDomain } from '@mote/core';

export interface AdminBindings extends AccessConfig, AliasBindings {
  MOTE_DOCUMENT_VERSIONS?: string;
  MOTE_SITE_DRAFTS?: string;
  MOTE_PUBLICATION_RECOVERY?: string;
  MOTE_ACCESS_WRITES?: string;
  MOTE_SHARE_LINKS?: string;
  MOTE_SITE_DOMAIN?: string;
  MOTE_ADMIN_SUBJECT?: string;
  MOTE_SPACE_ID?: string;
  MOTE_CSRF_SECRET?: string;
  MOTE_STORAGE_MODE?: string;
  DOCUMENTS: R2Bucket;
  CATALOG: D1Database;
}

const encoder = new TextEncoder();
export function createOwnerVerifier(keys?: KeyResolver) {
  const verify = createAccessVerifier(keys, true);
  return async (request: Request, env: AdminBindings) => {
    const spaceId = env.MOTE_SPACE_ID;
    const secret = env.MOTE_CSRF_SECRET;
    const siteDomain = env.MOTE_SITE_DOMAIN;
    const hostname = env.MOTE_ACCESS_HOSTNAME;
    if (
      !isSiteDomain(siteDomain) ||
      hostname !== 'admin.' + siteDomain ||
      !spaceId?.trim() ||
      !env.MOTE_ADMIN_SUBJECT?.trim() ||
      !secret ||
      encoder.encode(secret).length < 32 ||
      !['migrating', 'managed'].includes(env.MOTE_STORAGE_MODE ?? '')
    )
      return null;
    const identity = await verify(request, env);
    if (identity?.kind !== 'user' || identity.subject !== env.MOTE_ADMIN_SUBJECT) return null;
    // Bind the CSRF token to the configured host, space and verified Access session.
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify'],
    );
    const message = encoder.encode(
      JSON.stringify([hostname, spaceId, request.headers.get('Cf-Access-Jwt-Assertion')]),
    );
    return {
      spaceId,
      siteDomain,
      aliases: aliasPolicy(env),
      actorId: 'owner',
      recoverySubject: JSON.stringify([
        'admin',
        env.MOTE_ACCESS_ISSUER,
        identity.kind,
        identity.subject,
      ]),
      writable: env.MOTE_STORAGE_MODE === 'managed',
      accessWritable: env.MOTE_STORAGE_MODE === 'managed' && env.MOTE_ACCESS_WRITES === 'enabled',
      async csrf() {
        const signature = await crypto.subtle.sign('HMAC', key, message);
        return btoa(String.fromCharCode(...new Uint8Array(signature)));
      },
      async allowsPost(token = request.headers.get('X-Mote-CSRF')) {
        if (request.headers.get('Origin') !== 'https://' + hostname) return false;
        if (!token || !/^[A-Za-z0-9+/]{43}=$/.test(token)) return false;
        return crypto.subtle.verify(
          'HMAC',
          key,
          Uint8Array.from(atob(token), (c) => c.charCodeAt(0)),
          message,
        );
      },
    };
  };
}
export type Owner = NonNullable<Awaited<ReturnType<ReturnType<typeof createOwnerVerifier>>>>;
