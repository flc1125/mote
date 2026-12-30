import {
  createAccessVerifier,
  type AccessConfig,
  type AccessIdentity,
  type KeyResolver,
} from '@mote/access';

export type AuthMode = 'token' | 'cloudflare-access';
export interface AuthConfig extends AccessConfig {
  MOTE_AUTH_MODE?: string;
  MOTE_TOKEN?: string;
}
export type Publisher = { kind: 'token' } | AccessIdentity;

export type Authenticate = (request: Request, config: AuthConfig) => Promise<Publisher | null>;

/** Resolve only verified subjects. Emails and caller-supplied space IDs have no authority. */
export function resolvePublisher(publisher: Publisher, bindings?: string) {
  if (!bindings) return null;
  const key = publisher.kind === 'token' ? 'token' : `${publisher.kind}:${publisher.subject}`;
  try {
    const { spaceId, actors } = JSON.parse(bindings) as {
      spaceId: unknown;
      actors: Record<string, unknown>;
    };
    if (typeof spaceId !== 'string' || !spaceId.trim() || !Object.hasOwn(actors, key)) return null;
    const actorId = actors[key];
    return typeof actorId === 'string' && actorId.trim() ? { spaceId, actorId } : null;
  } catch {
    return null;
  }
}

export function createAuthenticator(getKeys?: KeyResolver): Authenticate {
  const verifyAccess = createAccessVerifier(getKeys);
  return async (request, config) => {
    try {
      const mode = config.MOTE_AUTH_MODE ?? 'token';
      if (mode === 'token') {
        if (!config.MOTE_TOKEN) return null;
        const header = request.headers.get('Authorization');
        if (!header?.startsWith('Bearer ')) return null;
        const token = header.slice('Bearer '.length).trim();
        if (!token) return null;
        const encoder = new TextEncoder();
        // Native HMAC verification avoids JS string comparisons and works in
        // both Workers and the Node-hosted integration harness (Web Crypto).
        const key = await crypto.subtle.importKey(
          'raw',
          encoder.encode(config.MOTE_TOKEN),
          { name: 'HMAC', hash: 'SHA-256' },
          false,
          ['sign', 'verify'],
        );
        const expected = await crypto.subtle.sign('HMAC', key, encoder.encode(config.MOTE_TOKEN));
        return (await crypto.subtle.verify('HMAC', key, expected, encoder.encode(token)))
          ? { kind: 'token' }
          : null;
      }

      return mode === 'cloudflare-access' ? await verifyAccess(request, config) : null;
    } catch {
      return null;
    }
  };
}

export const authenticate = createAuthenticator();
