import { join } from 'node:path';
import { vi } from 'vitest';
import { CredentialStore } from '../src/auth/store.js';

export function ownerStore(dir: string, api: string) {
  const store = new CredentialStore({ directory: join(dir, 'auth') });
  vi.spyOn(store, 'load').mockResolvedValue({
    version: 1,
    apiUrl: api,
    resource: api + '/api/mcp',
    issuer: 'https://test.cloudflareaccess.com',
    clientId: 'dummy',
    accessToken: 'fixture-only',
    expiresAt: Date.now() + 3600000,
    identity: { kind: 'user' },
    server: {
      issuer: 'https://test.cloudflareaccess.com',
      authorization_endpoint: api + '/authorize',
      token_endpoint: api + '/token',
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    },
  });
  return store;
}
