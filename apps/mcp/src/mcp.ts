#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { mcpMessageLimit, misplacedSiteId } from '@mote/protocol';
import { createMoteMcpServer } from './server.js';
import { realDeps } from './tools.js';

// The SDK strips unknown tools/call fields before dispatch. Reject misplaced
// update targets here so they cannot turn a replacement into a creation.
class MoteStdioTransport extends StdioServerTransport {
  override start() {
    const receive = this.onmessage;
    this.onmessage = (message) => {
      if (
        'method' in message &&
        message.method === 'tools/call' &&
        'id' in message &&
        message.params &&
        misplacedSiteId(message.params)
      ) {
        void this.send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: ErrorCode.InvalidParams, message: 'siteId belongs in arguments' },
        }).catch((error) => this.onerror?.(error));
        return;
      }
      receive?.(message);
    };
    return super.start();
  }
}

const server = createMoteMcpServer(realDeps);
await server.connect(
  new MoteStdioTransport(process.stdin, process.stdout, {
    maxBufferSize: mcpMessageLimit(true),
  }),
);
