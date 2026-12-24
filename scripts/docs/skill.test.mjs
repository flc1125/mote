import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL } from 'node:url';
import MarkdownIt from 'markdown-it';
import { expect, it, vi } from 'vitest';
import { run } from '../../apps/cli/src/run.ts';
import { managementCall, managementTools } from '../../packages/protocol/src/management.ts';
import { checkDocuments } from './documents.mjs';

const source = new URL('../../skills/mote/', import.meta.url);

it('keeps all task guides reachable in a standalone installation', () => {
  const root = mkdtempSync(join(tmpdir(), 'mote-skill-'));
  try {
    cpSync(source, root, { recursive: true });
    const read = (file) => readFileSync(join(root, file), 'utf8');
    const files = readdirSync(root, { recursive: true });
    const { documents, errors } = checkDocuments(files, read);
    expect(errors).toEqual([]);
    const links = documents.get('SKILL.md').links.map(({ url }) => url);
    const guides = files.filter((file) => file.startsWith('references/') && file.endsWith('.md'));
    expect(guides).toHaveLength(7);
    expect(links).toEqual(expect.arrayContaining(guides));
    expect(files).toEqual(
      expect.arrayContaining(['agents/openai.yaml', 'assets/icon.png', 'assets/icon.svg']),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const siteId = 'a'.repeat(20);
const api = 'https://mote.example';
const markdown = new MarkdownIt();

function guideTokens(guide) {
  const text = readFileSync(new URL('references/' + guide + '.md', source), 'utf8');
  return markdown.parse(text, {});
}

it('maps the owner tools to their actual permissions and sends a revision for renames', () => {
  const tokens = guideTokens('management');
  const permissions = new Map();
  let cells = [];
  for (const token of tokens) {
    if (token.type === 'tr_open') cells = [];
    if (token.type === 'inline') {
      cells.push(
        token.children
          .filter((child) => child.type === 'code_inline')
          .map((child) => child.content),
      );
    }
    if (token.type === 'tr_close' && cells[2]?.length) permissions.set(cells[2][0], cells[1]);
  }
  for (const tool of managementTools) {
    const expected =
      tool.action === 'settings'
        ? []
        : tool.action === 'generate'
          ? ['lock', 'generate', 'password']
          : [tool.action];
    expect(permissions.get(tool.name), tool.name).toEqual(expected);
  }
  const example = tokens.find((token) => token.type === 'fence' && token.info === 'json');
  const params = JSON.parse(example.content.replace('<siteId>', siteId));
  const tool = managementTools.find((tool) => tool.name === params.name);
  expect(managementCall(tool, params.arguments)).toEqual({
    kind: 'site',
    id: siteId,
    action: 'set-subdomain',
    subdomain: 'report',
    revision: 12,
  });
});

it('runs the four local Site examples without login, upload or an existing profile', async () => {
  const examples = guideTokens('sites')
    .flatMap((token) => token.children ?? [])
    .filter((token) => token.type === 'code_inline' && token.content.startsWith('mote site '))
    .map((token) => token.content.split(/\s+/));
  const root = mkdtempSync(join(tmpdir(), 'mote-skill-project-'));
  const project = join(root, 'project');
  const dist = join(project, 'dist');
  const fetchImpl = vi.fn();
  async function example(action) {
    const [, ...args] = examples.find(([, , verb]) => verb === action);
    const argv = args.map((arg) => {
      if (arg === '"$SITE_ID"') return siteId;
      if (arg === './dist') return dist;
      return arg;
    });
    if (action !== 'check') argv.push('--project', project);
    const stdout = vi.fn();
    const stderr = vi.fn();
    const code = await run(
      argv,
      { stdout, stderr },
      { env: { MOTE_API_URL: api }, configPath: join(root, 'config.json'), fetchImpl },
    );
    expect(code, action).toBe(0);
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).toHaveBeenCalledTimes(1);
    return JSON.parse(stdout.mock.calls[0][0]);
  }
  try {
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<h1>Weekly</h1>');
    expect(await example('check')).toMatchObject({ ok: true, fileCount: 1 });
    expect(await example('link')).toMatchObject({ changed: true, status: 'linked' });
    expect(await example('status')).toMatchObject({
      link: { api, siteId, directory: 'dist' },
      directoryExists: true,
    });
    expect(await example('unlink')).toEqual({ changed: true, status: 'unlinked' });
    expect(fetchImpl).not.toHaveBeenCalled();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  ['sites', '/api/v1/sites/' + siteId + '/deployments'],
  ['access-control', '/api/v1/sites'],
])('runs the %s CLI example once against a fake instance', async (guide, endpoint) => {
  const examples = guideTokens(guide).filter(
    (token) => token.type === 'fence' && token.info === 'sh',
  );
  expect(examples).toHaveLength(1);
  // Pass argv to the real parser without ever evaluating shell code from the guide.
  const [command, path, ...flags] = examples[0].content.trim().split(/\s+/);
  expect([command, path]).toEqual(['mote', './dist']);
  const root = mkdtempSync(join(tmpdir(), 'mote-example-'));
  try {
    writeFileSync(join(root, 'index.html'), '<link rel="stylesheet" href="site.css">');
    writeFileSync(join(root, 'site.css'), 'body { color: green }');
    const creating = guide === 'access-control';
    const receipt = {
      siteId,
      url: 'https://' + siteId + '.mote.example',
      deploymentId: 'b'.repeat(20),
      version: creating ? 1 : 2,
      ...(creating && {
        customUrl: 'https://weekly.mote.example',
        access: { mode: 'pending', expiresAt: new Date(Date.now() + 7 * 86400000).toISOString() },
      }),
    };
    const fetchImpl = vi.fn(async () => globalThis.Response.json(receipt, { status: 201 }));
    const out = [];
    const code = await run(
      [root, ...flags.map((arg) => (arg === '"$SITE_ID"' ? siteId : arg))],
      {
        stdout: (line) => out.push(line),
        stderr: () => {},
      },
      {
        env: { MOTE_API_URL: api, MOTE_AUTH_MODE: 'token', MOTE_TOKEN: 'fixture-only' },
        configPath: join(root, 'missing.json'),
        interactive: false,
        fetchImpl,
      },
    );
    expect(code).toBe(0);
    expect(JSON.parse(out.join(''))).toEqual(receipt);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, request] = fetchImpl.mock.calls[0];
    expect(url).toBe(api + endpoint);
    const manifest = JSON.parse(request.body.get('manifest'));
    expect(manifest.files.map((file) => file.path)).toEqual(['index.html', 'site.css']);
    expect(manifest.subdomain).toBe(creating ? 'weekly' : undefined);
    expect(manifest.access).toEqual(
      creating ? { passwordMode: 'pending', expiresIn: '7d' } : undefined,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
