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
    ]);
    for (const tool of tools.filter((tool) => !tool.name.startsWith('publish_markdown'))) {
      assert.equal(tool.inputSchema.properties?.subdomain?.type, 'string');
      assert.equal(tool.outputSchema?.properties?.customUrl?.type, 'string');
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
