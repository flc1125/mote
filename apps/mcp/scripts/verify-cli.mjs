import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Exercise the installed binary from outside the checkout, without publishing.
export async function verifyMcpCommand(command, cwd, version) {
  const client = new Client({ name: 'mote-package-test', version });
  const transport = new StdioClientTransport({
    command,
    args: ['mcp'],
    cwd,
    env: { XDG_CONFIG_HOME: cwd },
    stderr: 'pipe',
  });
  const errors = [];
  client.onerror = (error) => errors.push(error);
  transport.stderr.on('data', (chunk) => errors.push(String(chunk)));
  try {
    await client.connect(transport, { timeout: 15000 });
    assert.deepEqual(client.getServerVersion(), { name: 'mote', version });
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      'check_site_subdomain',
      'clear_publication_expiry',
      'get_publication_settings',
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
      'set_publication_expiry',
      'set_publication_password',
      'set_site_subdomain',
    ]);
    for (const tool of tools.filter(
      (tool) => tool.name.startsWith('publish_') && !tool.name.startsWith('publish_markdown'),
    )) {
      assert.equal(tool.inputSchema.properties?.subdomain?.type, 'string');
      assert.equal(tool.outputSchema?.properties?.customUrl?.type, 'string');
    }
    for (const tool of tools.filter((t) => !t.name.startsWith('publish_'))) {
      const readOnly = ['get_publication_settings', 'check_site_subdomain'].includes(tool.name);
      assert.equal(tool.annotations?.readOnlyHint, readOnly, tool.name);
      assert.equal(tool.inputSchema.properties?.password, undefined, tool.name);
      if (!readOnly) assert.ok(tool.inputSchema.required?.includes('revision'), tool.name);
    }
    for (const tool of tools.filter((tool) => tool.name.endsWith('_with_access'))) {
      assert.ok(tool.inputSchema.required?.includes('access'), tool.name);
      assert.equal(tool.inputSchema.properties?.siteId, undefined, tool.name);
      assert.ok(tool.outputSchema?.required?.includes('access'), tool.name);
    }
  } finally {
    await client.close();
  }
  assert.deepEqual(errors, []);
}
