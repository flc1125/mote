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
import { draftTools, draftCall, saveHtmlDraftTool } from '../../packages/protocol/src/drafts.ts';
import { rollbackDocumentTool } from '../../packages/protocol/src/document-versions.ts';
import {
  getPublicationOperationTool,
  newPublicationOperationIdTool,
  OPERATIONS_PATH,
  OPERATION_HEADER,
} from '../../packages/protocol/src/operations.ts';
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
    expect(guides).toHaveLength(8);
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

it('runs the Markdown association examples offline without creating or updating a document', async () => {
  const commands = guideTokens('markdown')
    .flatMap((token) => token.children ?? [])
    .filter((token) => token.type === 'code_inline')
    .map((token) => token.content);
  const root = mkdtempSync(join(tmpdir(), 'mote-skill-doc-'));
  const project = join(root, 'project');
  const file = join(project, 'report.md');
  const documentId = 'B'.repeat(16);
  const fetchImpl = vi.fn();
  async function example(action) {
    const command = commands.find((text) => text.startsWith('mote doc ' + action));
    expect(command, action).toBeDefined();
    const args = command
      .split(' ')
      .slice(1)
      .map((arg) => (arg === '"$DOC_ID"' ? documentId : arg === 'report.md' ? file : arg));
    const stdout = vi.fn();
    const stderr = vi.fn();
    const code = await run(
      [...args, '--project', project],
      { stdout, stderr },
      { env: { MOTE_API_URL: api }, configPath: join(root, 'config.json'), fetchImpl },
    );
    expect(code, command).toBe(0);
    expect(stderr).not.toHaveBeenCalled();
    return JSON.parse(stdout.mock.calls[0][0]);
  }
  try {
    mkdirSync(project);
    writeFileSync(file, '# Report');
    expect(await example('link')).toMatchObject({ changed: true, documentId });
    expect(await example('status')).toMatchObject({ status: 'linked', api, documentId });
    expect(await example('list')).toMatchObject({ items: [{ file: 'report.md', documentId }] });
    expect(await example('unlink')).toMatchObject({ changed: true, status: 'unlinked' });
    expect((await example('list')).items).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('uses the reviewed revision and selected version in the Markdown rollback example', () => {
  const call = guideTokens('markdown')
    .filter((token) => token.type === 'fence' && token.info === 'json')
    .map((token) => JSON.parse(token.content))
    .find((params) => params.name === rollbackDocumentTool.name);
  const documentId = 'B'.repeat(16);
  const operationId = 'e22a7830-463b-4907-84a3-688966042044';
  expect(call.arguments).toMatchObject({
    documentId: '<documentId>',
    operationId: '<operationId>',
  });
  expect(
    rollbackDocumentTool.inputSchema.parse({ ...call.arguments, documentId, operationId }),
  ).toEqual({ documentId, version: 2, revision: 9, operationId });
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
    const action = creating ? 'create-site' : 'deploy-site';
    const fetchImpl = vi.fn(async (url, init) =>
      url === api + OPERATIONS_PATH
        ? globalThis.Response.json({ mode: 'write', actions: [action], retentionDays: 30 })
        : globalThis.Response.json(
            { ...receipt, operationId: init.headers[OPERATION_HEADER] },
            { status: 201 },
          ),
    );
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
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [[probe, options], [url, request]] = fetchImpl.mock.calls;
    expect(probe).toBe(api + OPERATIONS_PATH);
    expect(JSON.parse(options.body)).toEqual({ action: 'capabilities' });
    const operationId = request.headers[OPERATION_HEADER];
    expect(newPublicationOperationIdTool.outputSchema.parse({ operationId })).toEqual({
      operationId,
    });
    expect(JSON.parse(out.join(''))).toEqual({ ...receipt, operationId });
    expect(url).toBe(api + OPERATIONS_PATH + endpoint.slice('/api/v1'.length));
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

it('keeps the Skill draft commands and tool names aligned with the owner interfaces', async () => {
  const examples = guideTokens('sites')
    .flatMap((t) => t.children ?? [])
    .filter((t) => t.type === 'code_inline')
    .map((t) => t.content);
  for (const tool of [...draftTools, saveHtmlDraftTool, { name: 'save_site_draft' }])
    expect(examples).toContain(tool.name);
  const examplesForDraft = examples.filter((value) =>
    /^mote (?:\.\/dist .*--draft |site (?:drafts|promote|discard) )/.test(value),
  );
  expect(examplesForDraft).toHaveLength(4);
  const root = mkdtempSync(join(tmpdir(), 'mote-example-draft-'));
  try {
    writeFileSync(join(root, 'index.html'), '<h1>draft</h1>');
    for (const example of examplesForDraft) {
      const args = example
        .split(' ')
        .slice(1)
        .map((v) => (v === '"$SITE_ID"' ? siteId : v === './dist' ? root : v));
      const change = ['promote', 'discard'].includes(args[1]);
      if (change) args.push('--if-revision', '13', '--yes', '--json');
      const fetchImpl = vi.fn();
      const stderr = vi.fn();
      const code = await run(
        args,
        { stdout: vi.fn(), stderr },
        {
          interactive: false,
          fetchImpl,
          env: { MOTE_API_URL: api, MOTE_AUTH_MODE: 'token', MOTE_TOKEN: 'fixture-only' },
          configPath: join(root, 'no-config.json'),
        },
      );
      expect(code).toBe(1);
      expect(JSON.parse(stderr.mock.calls[0][0])).toMatchObject({ error: { code: 'FORBIDDEN' } });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
    const call = JSON.parse(
      markdown
        .parse(readFileSync(new URL('../../docs/mcp.md', source), 'utf8'), {})
        .find(
          (t) =>
            t.type === 'fence' && t.info === 'json' && t.content.includes('"promote_site_draft"'),
        ).content,
    );
    const tool = draftTools.find((t) => t.name === call.name);
    expect(draftCall(tool, call.arguments)).toEqual({
      action: 'promote-draft',
      kind: 'site',
      id: siteId,
      deploymentId: 'b'.repeat(20),
      version: 5,
      revision: 13,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('uses the recovery guide to check a lost response without making another publication', async () => {
  const guide = guideTokens('recovery');
  const call = JSON.parse(guide.find((t) => t.type === 'fence' && t.info === 'json').content);
  expect(call.name).toBe(getPublicationOperationTool.name);
  const { operationId } = getPublicationOperationTool.inputSchema.parse(call.arguments);
  const lines = guide
    .find((t) => t.type === 'fence' && t.info === 'sh')
    .content.trim()
    .split('\n');
  expect(lines).toHaveLength(2);
  const dir = mkdtempSync(join(tmpdir(), 'mote-example-recovery-'));
  try {
    const fetchImpl = vi.fn(async () =>
      globalThis.Response.json({ operationId, status: 'unknown' }),
    );
    for (const [index, line] of lines.entries()) {
      const [command, ...args] = line.replace('"$OPERATION_ID"', operationId).split(' ');
      expect(command).toBe('mote');
      const stdout = vi.fn(),
        stderr = vi.fn();
      const code = await run(
        args,
        { stdout, stderr },
        {
          env: { MOTE_API_URL: api, MOTE_AUTH_MODE: 'token', MOTE_TOKEN: 'fixture-only' },
          configPath: join(dir, 'empty.json'),
          fetchImpl,
        },
      );
      expect(code).toBe(index ? 3 : 0);
      expect(stdout).toHaveBeenCalledTimes(1);
      expect(JSON.parse(stdout.mock.calls[0][0])).toEqual(
        index ? { operationId, status: 'unknown' } : { operations: [] },
      );
      expect(fetchImpl).toHaveBeenCalledTimes(index);
    }
    expect(fetchImpl.mock.calls[0][0]).toBe(api + OPERATIONS_PATH);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ action: 'status', operationId });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
