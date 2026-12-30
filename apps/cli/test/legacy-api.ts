import { expect } from 'vitest';

/** Emulate the known untracked instance for tests that inspect the original write. */
export function legacyApi(upload: typeof fetch): typeof fetch {
  return async (input, init) => {
    if (!String(input).endsWith('/api/v1/operations')) return upload(input, init);
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      body: JSON.stringify({ action: 'capabilities' }),
    });
    return Response.json({ mode: 'off', actions: [], retentionDays: 30 });
  };
}
