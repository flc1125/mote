import { describe, expect, it } from 'vitest';

import { publishBundle, publishSite } from '../src/client.js';
import type { Bundle } from '../src/bundle.js';

const BUNDLE: Bundle = {
  entryName: 'README.md',
  markdownBytes: new TextEncoder().encode('# hi'),
  manifest: {
    version: 1,
    entry: 'README.md',
    assets: [{ field: 'asset_0', references: ['./a.png'] }],
  },
  assets: [
    {
      field: 'asset_0',
      references: ['./a.png'],
      path: '/tmp/a.png',
      bytes: new Uint8Array([1, 2, 3]),
      contentType: 'image/png',
      sha256: 'b'.repeat(64),
    },
  ],
  totalBytes: 8,
};

const TOKEN = 'secret-token-do-not-leak';

describe('publishBundle', () => {
  it('posts multipart with a Bearer token and parses the 201 response', async () => {
    let seenUrl = '';
    let seenAuth = '';
    let seenForm: unknown = null;

    const fetchImpl = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      seenUrl = String(input);
      seenAuth = new Headers(init?.headers).get('Authorization') ?? '';
      seenForm = init?.body;
      return new Response(
        JSON.stringify({ id: '7Vk3mQ9x2NFaP4Ls', url: 'https://mote.pub/7Vk3mQ9x2NFaP4Ls' }),
        { status: 201 },
      );
    };

    const result = await publishBundle(
      { apiUrl: 'https://api.example.com', token: TOKEN, fetchImpl: fetchImpl as typeof fetch },
      BUNDLE,
    );

    const form = seenForm as FormData;
    expect(seenUrl).toBe('https://api.example.com/api/v1/publish');
    expect(seenAuth).toBe(`Bearer ${TOKEN}`);
    expect(form.get('document')).toBeInstanceOf(File);
    expect(form.get('asset_0')).toBeInstanceOf(File);
    expect(JSON.parse(String(form.get('manifest')))).toEqual(BUNDLE.manifest);
    // The token must not leak into the multipart body.
    for (const value of form.values()) {
      expect(String(value)).not.toContain(TOKEN);
    }
    expect(result.url).toBe('https://mote.pub/7Vk3mQ9x2NFaP4Ls');
  });

  it('maps API errors without leaking the token', async () => {
    const fetchImpl = async (): Promise<Response> =>
      new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'invalid token' } }), {
        status: 401,
      });

    const error = await publishBundle(
      { apiUrl: 'https://api.example.com', token: TOKEN, fetchImpl: fetchImpl as typeof fetch },
      BUNDLE,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('UNAUTHORIZED');
    expect((error as Error).message).not.toContain(TOKEN);
  });

  it('wraps network failures', async () => {
    const fetchImpl = async (): Promise<Response> => {
      throw new TypeError('fetch failed');
    };

    await expect(
      publishBundle(
        { apiUrl: 'https://api.example.com', token: TOKEN, fetchImpl: fetchImpl as typeof fetch },
        BUNDLE,
      ),
    ).rejects.toThrow(/network error/);
  });
});

describe('site client', () => {
  const bundle = {
    manifest: {
      version: 1 as const,
      entry: 'index.html' as const,
      files: [{ field: 'file_0', path: 'index.html' }],
    },
    files: [
      {
        field: 'file_0',
        path: 'index.html',
        contentType: 'text/html',
        bytes: new Uint8Array([65]),
      },
    ],
    totalBytes: 1,
    excluded: [],
  };
  const options = { apiUrl: 'https://mote.pub', token: TOKEN };
  const siteId = 'a'.repeat(20);
  it('rejects missing, unexpected or off-domain aliases without retrying', async () => {
    for (const customUrl of [
      undefined,
      'https://else.mote.pub',
      'https://news.example.org',
      'https://news.mote.pub/a',
      'https://admin.mote.pub',
    ]) {
      let count = 0;
      const fetchImpl = async () => {
        count++;
        return Response.json(
          {
            siteId,
            url: 'https://' + siteId + '.mote.pub',
            customUrl,
            deploymentId: 'c'.repeat(20),
            version: 1,
          },
          { status: 201 },
        );
      };
      await expect(
        publishSite({ ...options, fetchImpl }, bundle, undefined, 'news'),
      ).rejects.toThrow(/outcome unknown.*Check Admin/);
      expect(count).toBe(1);
    }
  });
  it('sends exactly one POST to the requested deployment endpoint on failure', async () => {
    for (const failure of [409, 404, 'timeout'] as const) {
      const seen: string[] = [];
      const fetchImpl: typeof fetch = async (url, init) => {
        seen.push(String(url));
        expect(init?.method).toBe('POST');
        expect(init?.redirect).toBe('error');
        if (failure === 'timeout') throw new Error('timed out');
        return new Response(null, { status: failure });
      };
      await expect(publishSite({ ...options, fetchImpl }, bundle, siteId)).rejects.toThrow(
        failure === 'timeout' ? /outcome unknown/ : new RegExp(String(failure)),
      );
      expect(seen).toEqual(['https://mote.pub/api/v1/sites/' + siteId + '/deployments']);
    }
  });
  it.each([408, 500, 502, 504])(
    'reports an uncertain site result without retrying HTTP %i',
    async (status) => {
      for (const target of [undefined, siteId]) {
        let posts = 0;
        const fetchImpl = async () => {
          posts++;
          return new Response(TOKEN, { status });
        };
        const error = await publishSite({ ...options, fetchImpl }, bundle, target).catch(
          (cause: unknown) => cause,
        );
        expect(error).toBeInstanceOf(Error);
        const message = (error as Error).message;
        expect(message).toContain('HTTP ' + status);
        expect(message).toContain('outcome unknown');
        expect(message).toContain('not retried');
        expect(message).not.toContain(TOKEN);
        expect(posts).toBe(1);
      }
    },
  );

  it('rejects an update result for another site or a newly created site', async () => {
    for (const [id, version] of [
      [siteId, 1],
      ['c'.repeat(20), 2],
    ] as const) {
      const fetchImpl = async () =>
        Response.json(
          { siteId: id, version, url: 'https://' + id + '.mote.pub', deploymentId: 'b'.repeat(20) },
          { status: 201 },
        );
      await expect(publishSite({ ...options, fetchImpl }, bundle, siteId)).rejects.toThrow(
        /invalid site response/,
      );
    }
  });
  it('never creates a site when a caller specifies an invalid update target', async () => {
    let sent = false;
    const fetchImpl = async () => {
      sent = true;
      return new Response('unintended');
    };
    for (const invalid of ['', '../' + siteId, siteId.toUpperCase(), siteId + '.mote.pub']) {
      await expect(publishSite({ ...options, fetchImpl }, bundle, invalid)).rejects.toThrow(
        /site/i,
      );
    }
    expect(sent).toBe(false);
  });
  it('rejects malformed or untrusted create responses without repeating the POST', async () => {
    for (const url of [
      'http://' + siteId + '.mote.pub',
      'https://different.mote.pub',
      'https://' + siteId + '.mote.pub/login',
      'https://' + siteId + '.mote.pub?x=1',
    ]) {
      let posts = 0;
      const fetchImpl = async (_input: string | URL | Request, init?: RequestInit) => {
        posts++;
        expect(init!.redirect).toBe('error');
        return Response.json(
          { siteId, url, version: 1, deploymentId: 'b'.repeat(20) },
          { status: 201 },
        );
      };
      await expect(publishSite({ ...options, fetchImpl }, bundle)).rejects.toThrow(
        /invalid site response/,
      );
      expect(posts).toBe(1);
    }
  });
});
