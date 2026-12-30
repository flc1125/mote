import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MAX_SITE_FILE_BYTES } from '@mote/core';
import { CredentialStore, type OAuthCredential } from '@mote/cli';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';

const api = 'https://mote.example.com';
const machine = {
  MOTE_AUTH_MODE: 'service',
  MOTE_SERVICE_API_URL: api,
  MOTE_SERVICE_CLIENT_ID: 'machine.access',
  MOTE_SERVICE_CLIENT_SECRET: 'machine-secret',
};
const issuer = 'https://test.cloudflareaccess.com';
let buildDir: string, dir: string, cliFile: string;
let store: CredentialStore;
const closers: (() => Promise<void>)[] = [];
const credential = (): OAuthCredential => ({
  version: 1,
  apiUrl: api,
  issuer,
  resource: api + '/api/mcp',
  clientId: 'public',
  accessToken: 'old-access',
  refreshToken: 'old-refresh',
  expiresAt: 0,
  identity: { kind: 'user', subject: 'user-1' },
  server: {
    issuer,
    authorization_endpoint: issuer + '/authorize',
    token_endpoint: issuer + '/token',
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  },
});

// Only the network is simulated. The production CLI/MCP entry points, config,
// private-file storage, cross-process locking and stdio transport are real.
const mockNetwork = `
import {appendFile} from 'node:fs/promises';
const record = event => appendFile(process.env.XDG_CONFIG_HOME+'/events',JSON.stringify(event)+'\\n');
globalThis.fetch = async (input,init={})=>{
 const url=String(input);
 if(init.redirect!=='error')throw new Error('unsafe redirect policy');
 const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
 if(url===${JSON.stringify(issuer + '/token')}){
   await record({event:'refresh'});
   await new Promise(r=>setTimeout(r,80));
   return json({access_token:'new-access',refresh_token:'new-refresh',token_type:'Bearer',expires_in:3600});
 }
 const headers=new Headers(init.headers);
 const user=headers.get('Authorization')==='Bearer new-access';
 const service=headers.get('CF-Access-Client-Id')==='machine.access'&&headers.get('CF-Access-Client-Secret')==='machine-secret'&&!headers.has('Authorization');
 if(url===${JSON.stringify(api + '/api/v1/operations')})return json({mode:'off',actions:[],retentionDays:30});
 if(url===${JSON.stringify(api + '/api/auth/session')})return json({authenticated:true,publisher:{kind:'user',subject:'user-1'}});
 if(url===${JSON.stringify(api + '/api/v1/management')}){
   const args=JSON.parse(init.body);
   await record({event:'manage',authorized:user});
   if(!user||args.action!=='lock'||args.revision!==7||args.kind!=='document')return json({},403);
   return json({kind:'document',id:args.id,url:${JSON.stringify(api)}+'/'+args.id,state:'active',expired:false,actions:['password','generate'],access:{mode:'pending',expiresAt:null},revision:8,changed:true});
 }
 if(url===${JSON.stringify(api + '/api/v1/sites')})await record({event:'create'});
 if(url===${JSON.stringify(api + '/api/v1/sites/aaaaaaaaaaaaaaaaaaaa/deployments')}&&init.method==='POST'){
   await record({event:'deploy',authorized:service});
   return json({error:{message:'reflected machine-secret'}},503);
 }
 if(url!==${JSON.stringify(api + '/api/v1/publish')}||init.method!=='POST')throw new Error('unexpected network target');
 await record({event:'publish',authorized:user||service,mode:service?'service':'oauth',assets:[...init.body.keys()].filter(k=>k.startsWith('asset_')).length});
 if(!user&&!service)return json({error:{message:'reflected machine-secret'}},401);
 return json({id:'7Vk3mQ9x2NFaP4Ls',url:${JSON.stringify(api + '/7Vk3mQ9x2NFaP4Ls')}},201);
};
`;

beforeAll(async () => {
  buildDir = await mkdtemp(join(tmpdir(), 'mote-stdio-build-'));
  await writeFile(join(buildDir, 'package.json'), '{"type":"module"}');
  cliFile = join(buildDir, 'cli.js');
  for (const [entry, outfile] of [
    ['src/mcp.ts', join(buildDir, 'mcp.js')],
    ['../cli/src/cli.ts', cliFile],
  ] as const) {
    await build({
      stdin: {
        contents: mockNetwork + `\nawait import(${JSON.stringify(resolve(entry))});`,
        resolveDir: process.cwd(),
      },
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      // Match the production CLI/MCP CommonJS dependency interop.
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
      target: 'node20',
      external: ['@napi-rs/keyring'],
    });
  }
});
afterAll(async () => {
  await rm(buildDir, { recursive: true, force: true });
});
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mote-stdio-auth-'));
  store = new CredentialStore({ directory: join(dir, 'mote/auth') });
});
afterEach(async () => {
  while (closers.length) await closers.pop()?.();
  await rm(dir, { recursive: true, force: true });
});
async function events(): Promise<
  { event: string; authorized?: boolean; mode?: string; assets?: number }[]
> {
  try {
    return (await readFile(join(dir, 'events'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
async function connect(extra: Record<string, string> = {}) {
  const env = { XDG_CONFIG_HOME: dir, MOTE_API_URL: api, MOTE_TOKEN: 'legacy-secret', ...extra };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliFile, 'mcp'],
    env,
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const client = new Client({ name: 'stdio-auth-test', version: '0.0.0' });
  const errors: Error[] = [];
  client.onerror = (error) => errors.push(error);
  closers.push(async () => {
    await client.close();
    expect(errors).toEqual([]);
    expect(stderr).toBe('');
  });
  await client.connect(transport);
  expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([
    'check_site_files',
    'check_site_subdomain',
    'clear_publication_expiry',
    'create_share_link',
    'discard_site_draft',
    'get_document_link',
    'get_publication_operation',
    'get_publication_settings',
    'get_share_link_status',
    'get_site_link',
    'link_document',
    'link_site',
    'list_document_links',
    'list_document_versions',
    'list_pending_publication_operations',
    'list_site_drafts',
    'new_publication_operation_id',
    'promote_site_draft',
    'publish_html',
    'publish_html_file',
    'publish_html_file_with_access',
    'publish_html_with_access',
    'publish_markdown',
    'publish_markdown_file',
    'publish_markdown_file_with_access',
    'publish_markdown_with_access',
    'publish_site',
    'publish_site_with_access',
    'remove_publication_password',
    'remove_site_subdomain',
    'revoke_publication_sessions',
    'revoke_share_link',
    'rollback_document',
    'rotate_share_link',
    'save_html_draft',
    'save_site_draft',
    'set_publication_expiry',
    'set_publication_password',
    'set_site_subdomain',
    'unlink_document',
    'unlink_site',
  ]);
  return { client, env };
}
it('shares a local link and offline checks between CLI and fresh stdio processes without auth', async () => {
  const projectRoot = join(dir, 'project');
  const path = join(projectRoot, 'dist');
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'index.html'), '<script src="missing.js?hidden=1"></script>');
  const siteId = 'a'.repeat(20);
  const { client, env } = await connect({ MOTE_AUTH_MODE: 'oauth' });
  const cli = async (...args: string[]) =>
    JSON.parse(
      (
        await promisify(execFile)(process.execPath, [cliFile, 'site', ...args, '--json'], {
          cwd: projectRoot,
          env,
        })
      ).stdout,
    );
  const checked = await client.callTool({ name: 'check_site_files', arguments: { path } });
  expect(checked.isError).not.toBe(true);
  expect(checked.structuredContent).toMatchObject({
    ok: false,
    issues: [{ code: 'MISSING_RESOURCE', target: 'missing.js' }],
  });
  expect(JSON.stringify(checked)).not.toContain('hidden');
  await writeFile(join(path, 'missing.js'), '');
  expect(
    (await client.callTool({ name: 'check_site_files', arguments: { path } })).structuredContent,
  ).toEqual(await cli('check', './dist'));
  for (const args of [{ path: 'relative' }, { path, siteId }, { path, api: api }]) {
    expect((await client.callTool({ name: 'check_site_files', arguments: args })).isError).toBe(
      true,
    );
  }
  expect(
    (await client.callTool({ name: 'get_site_link', arguments: { projectRoot: '.' } })).isError,
  ).toBe(true);
  expect(await cli('link', siteId, '--directory', 'dist')).toMatchObject({
    status: 'linked',
    changed: true,
  });
  const fresh = (await connect({ MOTE_AUTH_MODE: 'oauth' })).client;
  const status = await fresh.callTool({ name: 'get_site_link', arguments: { projectRoot } });
  expect(status.structuredContent).toEqual(await cli('status'));
  expect(status.structuredContent).toMatchObject({
    status: 'linked',
    link: { siteId, api, directory: 'dist' },
  });
  const conflict = await fresh.callTool({
    name: 'link_site',
    arguments: { projectRoot, siteId: 'b'.repeat(20), directory: 'dist' },
  });
  expect(conflict.isError).toBe(true);
  expect(JSON.stringify(conflict)).toContain('LINK_CONFLICT');
  const removed = await fresh.callTool({
    name: 'unlink_site',
    arguments: { projectRoot, ifSiteId: siteId },
  });
  expect(removed.structuredContent).toEqual({ status: 'unlinked', changed: true });
  expect(await cli('status')).toEqual({ status: 'unlinked' });
  const linked = await fresh.callTool({
    name: 'link_site',
    arguments: { projectRoot, siteId, directory: 'dist' },
  });
  expect(linked.structuredContent).toMatchObject({ status: 'linked', changed: true });
  expect(await cli('unlink', '--if-site', siteId)).toEqual({ status: 'unlinked', changed: true });
  expect(await events()).toEqual([]);
});

it('uses the installed stdio transport to manage a known document without uploading', async () => {
  await store.locked(api, () => store.save(credential(), 'file'));
  const { client } = await connect();
  const result = await client.callTool({
    name: 'set_publication_password',
    arguments: { kind: 'document', id: '7Vk3mQ9x2NFaP4Ls', revision: 7, passwordMode: 'pending' },
  });
  expect(result.structuredContent).toMatchObject({
    revision: 8,
    actions: ['generate'],
    access: { mode: 'pending' },
  });
  expect(await events()).toEqual([{ event: 'refresh' }, { event: 'manage', authorized: true }]);
});
it('shares file credentials and one refresh across CLI and real MCP stdio, deduplicating images', async () => {
  await store.locked(api, () => store.save(credential(), 'file'));
  const { client, env } = await connect();
  // Identical bytes referenced via different files must form a single asset.
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  await writeFile(join(dir, 'one.png'), png);
  await writeFile(join(dir, 'two.png'), png);
  const path = join(dir, 'doc.md');
  await writeFile(path, '# stdio\n\n![one](one.png)\n![two](two.png)');
  const [raw, file, status] = await Promise.all([
    client.callTool({ name: 'publish_markdown', arguments: { markdown: '# in memory' } }),
    client.callTool({ name: 'publish_markdown_file', arguments: { path } }),
    promisify(execFile)(process.execPath, [cliFile, 'auth', 'status', '--json'], {
      env: { PATH: process.env.PATH, ...env },
    }),
  ]);
  expect(raw.isError).toBeUndefined();
  expect(file.isError).toBeUndefined();
  expect(file.structuredContent).toMatchObject({ assetCount: 1, url: api + '/7Vk3mQ9x2NFaP4Ls' });
  expect(JSON.parse(status.stdout)).toMatchObject({ authenticated: true, storage: 'file' });
  expect(status.stderr).toBe('');
  const log = await events();
  expect(log.filter((x) => x.event === 'refresh')).toHaveLength(1);
  expect(
    log
      .filter((x) => x.event === 'publish')
      .map((x) => x.assets)
      .sort(),
  ).toEqual([0, 1]);
  expect(log.every((x) => x.event !== 'publish' || x.authorized)).toBe(true);
  expect((await store.load(api))?.refreshToken).toBe('new-refresh');
  expect((await readdir(store.directory)).some((f) => f.endsWith('.lock'))).toBe(false);
  const output = JSON.stringify([raw, file]);
  expect(output).not.toContain('new-access');
  expect(output).not.toContain('legacy-secret');
});
it('uses explicit machine credentials without refreshing or sending OAuth/legacy tokens', async () => {
  await store.locked(api, () => store.save(credential(), 'file'));
  const { client } = await connect(machine);
  const result = await client.callTool({
    name: 'publish_markdown',
    arguments: { markdown: '# machine' },
  });
  expect(result.isError).toBeUndefined();
  expect(await events()).toEqual([
    { event: 'publish', authorized: true, mode: 'service', assets: 0 },
  ]);
  expect((await store.load(api))?.accessToken).toBe('old-access');
});
it('does not resend a site update or fall back to a new site after an ambiguous 503', async () => {
  const { client } = await connect(machine);
  const result = await client.callTool({
    name: 'publish_html',
    arguments: { html: '<h1>Update</h1>', siteId: 'a'.repeat(20) },
  });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain('outcome unknown');
  expect(JSON.stringify(result)).not.toContain('machine-secret');
  expect(await events()).toEqual([{ event: 'deploy', authorized: true }]);
});

it('keeps the stdio connection open for a full-size HTML payload and its JSON envelope', async () => {
  const { client } = await connect(machine);
  const target = {
    name: 'publish_html',
    arguments: { siteId: 'a'.repeat(20), html: 'a'.repeat(MAX_SITE_FILE_BYTES) },
  };
  const result = await client.callTool(target, undefined, { timeout: 8000 });
  expect(JSON.stringify(result)).toContain('outcome unknown');
  const tooBig = await client.callTool({
    ...target,
    arguments: { ...target.arguments, html: target.arguments.html + 'a' },
  });
  expect(JSON.stringify(tooBig.content)).toContain('BUNDLE_TOO_LARGE');
  expect(await events()).toEqual([{ event: 'deploy', authorized: true }]);
}, 15000);

it('rejects misplaced Site options before publication', async () => {
  const { client } = await connect(machine);
  const misplacedOperation = {
    name: 'publish_html',
    arguments: { html: 'update' },
    operationId: 'e22a7830-463b-4907-84a3-688966042044',
  };
  await expect(client.callTool(misplacedOperation)).rejects.toThrow(
    'operationId belongs in arguments',
  );
  const misplacedMeta = {
    name: 'publish_html',
    arguments: { html: 'update' },
    _meta: { operationId: misplacedOperation.operationId },
  };
  await expect(client.callTool(misplacedMeta)).rejects.toThrow('operationId belongs in arguments');
  for (const fields of [{ shareLink: true }, { _meta: { access: { shareLink: true } } }]) {
    await expect(
      client.callTool({
        name: 'publish_markdown',
        arguments: { markdown: '# example' },
        ...fields,
      }),
    ).rejects.toThrow('arguments.access');
  }
  await expect(
    client.callTool({
      name: 'publish_markdown',
      arguments: { markdown: 'update' },
      _meta: { target: { documentId: 'A'.repeat(16), revision: 2 } },
    }),
  ).rejects.toThrow('Management fields belong in arguments');
  const misplaced = { name: 'publish_html', arguments: { html: 'update' }, siteId: 'a'.repeat(20) };
  await expect(client.callTool(misplaced)).rejects.toThrow('siteId belongs in arguments');
  const alias = { name: 'publish_html', arguments: { html: 'create' }, subdomain: 'weekly' };
  await expect(client.callTool(alias)).rejects.toThrow('subdomain belongs in arguments');
  const draft = { name: 'publish_html', arguments: { html: 'create' }, draft: true };
  await expect(client.callTool(draft)).rejects.toThrow('arguments');
  for (const request of [
    { name: 'publish_markdown', arguments: { markdown: 'test', subdomain: 'weekly' } },
    { name: 'publish_markdown_file', arguments: { path: 'test.md', subdomain: 'weekly' } },
  ]) {
    const result = await client.callTool(request);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('subdomain');
  }
  expect(await events()).toEqual([]);
});

it('surfaces revoked machine credentials without reflected secrets or a fallback', async () => {
  const { client } = await connect({
    MOTE_AUTH_MODE: 'service',
    MOTE_SERVICE_API_URL: api,
    MOTE_SERVICE_CLIENT_ID: 'machine.access',
    MOTE_SERVICE_CLIENT_SECRET: 'wrong',
  });
  const result = await client.callTool({
    name: 'publish_markdown',
    arguments: { markdown: '# rejected' },
  });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).toContain('UNAUTHORIZED');
  expect(JSON.stringify(result)).not.toContain('machine-secret');
  expect(await events()).toHaveLength(1);
});
it.each(['missing-secret', 'target-mismatch'])(
  'rejects %s before uploading or reading files',
  async (mode) => {
    const { client } = await connect({
      MOTE_AUTH_MODE: 'service',
      MOTE_SERVICE_API_URL: mode === 'target-mismatch' ? 'https://other.example.com' : api,
      MOTE_SERVICE_CLIENT_ID: 'machine.access',
      MOTE_SERVICE_CLIENT_SECRET: mode === 'missing-secret' ? '' : 'machine-secret',
    });
    const result = await client.callTool({
      name: 'publish_markdown_file',
      arguments: { path: '/does-not-exist.md' },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('service mode requires matching');
    expect(await events()).toEqual([]);
  },
);
it.each(['logged-out', 'refresh-pending'])(
  'starts without login and reports %s without browser or network',
  async (mode) => {
    await store.locked(api, () =>
      store.save({ ...credential(), refreshPending: mode === 'refresh-pending' }, 'file'),
    );
    if (mode === 'logged-out') await store.locked(api, () => store.remove(api));
    const { client } = await connect();
    for (const [name, args] of [
      ['publish_markdown', { markdown: '# no auth' }],
      ['publish_markdown_file', { path: '/does-not-exist.md' }],
      ['publish_html', { html: 'hello' }],
      ['publish_html_file', { path: '/does-not-exist.html' }],
      ['publish_site', { path: '/does-not-exist' }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('mote auth login');
    }
    expect(await events()).toEqual([]);
  },
);
