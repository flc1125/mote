import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Exercise the installed binary from outside the checkout, without publishing.
export async function verifyMcpCommand(command, cwd, version) {
  const client = new Client({ name: 'mote-package-test', version });
  const transport = new StdioClientTransport({
    command,
    args: ['mcp'],
    cwd,
    env: { XDG_CONFIG_HOME: cwd, MOTE_API_URL: 'https://package.example' },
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
    for (const tool of tools.filter(
      (tool) => tool.name.startsWith('publish_') && !tool.name.startsWith('publish_markdown'),
    )) {
      assert.equal(tool.inputSchema.properties?.subdomain?.type, 'string');
      assert.equal(tool.outputSchema?.properties?.customUrl?.type, 'string');
    }
    for (const tool of tools.filter((t) => !t.name.startsWith('publish_'))) {
      const readOnly = [
        'get_document_link',
        'list_document_links',
        'list_document_versions',
        'get_publication_operation',
        'get_publication_settings',
        'get_share_link_status',
        'check_site_subdomain',
        'get_site_link',
        'check_site_files',
        'list_pending_publication_operations',
        'list_site_drafts',
        'new_publication_operation_id',
      ].includes(tool.name);
      assert.equal(tool.annotations?.readOnlyHint, readOnly, tool.name);
      assert.equal(tool.inputSchema.properties?.password, undefined, tool.name);
      if (['link_document', 'unlink_document'].includes(tool.name)) {
        assert.equal(tool.annotations?.openWorldHint, false);
        for (const key of [
          'projectRoot',
          'file',
          tool.name === 'link_document' ? 'documentId' : 'ifDocumentId',
        ])
          assert.ok(tool.inputSchema.required?.includes(key));
      } else if (tool.name === 'rollback_document') {
        for (const key of ['documentId', 'version', 'revision', 'operationId'])
          assert.ok(tool.inputSchema.required?.includes(key), key);
        for (const key of ['previousVersion', 'version', 'revision', 'operationId', 'access'])
          assert.ok(tool.outputSchema.required?.includes(key), key);
      } else if (['link_site', 'unlink_site'].includes(tool.name)) {
        assert.equal(tool.annotations?.openWorldHint, false);
        assert.ok(tool.inputSchema.required?.includes('projectRoot'));
        assert.ok(
          tool.inputSchema.required?.includes(tool.name === 'link_site' ? 'siteId' : 'ifSiteId'),
        );
      } else if (tool.name.startsWith('save_')) {
        assert.ok(tool.inputSchema.required?.includes('siteId'));
        assert.ok(
          tool.inputSchema.required?.includes(tool.name === 'save_site_draft' ? 'path' : 'html'),
        );
        assert.ok(tool.outputSchema?.required?.includes('previewUrl'));
        assert.equal(tool.outputSchema?.properties?.url, undefined);
        assert.equal(tool.outputSchema?.properties?.customUrl, undefined);
      } else if (!readOnly) assert.ok(tool.inputSchema.required?.includes('revision'), tool.name);
    }
    const projectRoot = join(cwd, 'project');
    const links = await client.callTool({
      name: 'list_document_links',
      arguments: { projectRoot },
    });
    assert.deepEqual(links.structuredContent, {
      items: [
        {
          status: 'linked',
          api: 'https://package.example',
          documentId: 'B'.repeat(16),
          file: 'weekly.md',
          fileExists: true,
        },
      ],
    });
    for (const tool of tools.filter(
      (t) => t.name === 'publish_markdown' || t.name === 'publish_markdown_file',
    )) {
      assert.equal(tool.inputSchema.properties.documentId.type, 'string');
      assert.equal(tool.inputSchema.properties.revision.type, 'integer');
      for (const key of ['documentId', 'revision', 'operationId'])
        assert.ok(!tool.inputSchema.required?.includes(key), tool.name);
      assert.equal(tool.outputSchema.properties.version.type, 'integer');
    }
    const pending = await client.callTool({
      name: 'list_pending_publication_operations',
      arguments: { projectRoot },
    });
    assert.deepEqual(pending.structuredContent, { operations: [] });
    for (const tool of tools.filter(
      (t) =>
        t.name.startsWith('publish_') ||
        t.name.startsWith('save_') ||
        t.name === 'promote_site_draft',
    )) {
      assert.equal(tool.inputSchema.properties?.operationId?.type, 'string', tool.name);
      assert.equal(tool.inputSchema.properties?.projectRoot?.type, 'string', tool.name);
      assert.ok(!tool.inputSchema.required?.includes('projectRoot'), tool.name);
      assert.equal(tool.outputSchema?.properties?.projectRoot, undefined, tool.name);
      assert.equal(tool.outputSchema?.properties?.operationId?.type, 'string', tool.name);
    }
    const status = await client.callTool({ name: 'get_site_link', arguments: { projectRoot } });
    assert.equal(status.structuredContent?.status, 'linked');
    assert.equal(status.structuredContent?.link.siteId, 'a'.repeat(20));
    const report = await client.callTool({
      name: 'check_site_files',
      arguments: { path: join(projectRoot, 'dist') },
    });
    assert.equal(report.structuredContent?.ok, true);
    assert.equal(report.structuredContent?.fileCount, 3);
    for (const tool of tools.filter((tool) => tool.name.endsWith('_with_access'))) {
      assert.ok(tool.inputSchema.required?.includes('access'), tool.name);
      assert.equal(tool.inputSchema.properties?.siteId, undefined, tool.name);
      assert.equal(tool.inputSchema.properties?.documentId, undefined, tool.name);
      assert.ok(tool.outputSchema?.required?.includes('access'), tool.name);
      assert.ok(tool.inputSchema.properties.access.properties.shareLink, tool.name);
      assert.ok(tool.outputSchema.properties.shareUrl, tool.name);
      assert.ok(tool.outputSchema.properties.shareLinkExpiresAt, tool.name);
    }
  } finally {
    await client.close();
  }
  assert.deepEqual(errors, []);
}
