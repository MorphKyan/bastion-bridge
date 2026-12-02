#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { randomUUID } from 'node:crypto';
import { actions, agentActions, isStreamAction } from './actions.js';
import { ensureDaemon, rpc, streamRpc } from './client.js';
import { ToolError } from './shared.js';
import type { TransferResult } from './core/transfer.js';
import type { SftpProgress } from './core/sftp.js';

const server = new McpServer({ name: 'bastion-bridge', version: '0.1.0' });
const owner = `Agent ${randomUUID().slice(0, 8)}`;
for (const [name, description] of Object.entries(agentActions)) {
  const action = name as keyof typeof agentActions;
  server.registerTool(
    action,
    {
      description,
      inputSchema: actions[action].shape,
      annotations: {
        readOnlyHint: ['list', 'operation_read'].includes(action),
        destructiveHint: [
          'exec',
          'subshell_exec',
          'subshell_batch',
          'send',
          'key',
          'sftp',
        ].includes(action),
        idempotentHint: ['list', 'renew', 'read', 'operation_wait', 'operation_read'].includes(
          action,
        ),
      },
    },
    async (args: unknown, extra: RequestHandlerExtra<ServerRequest, ServerNotification>) => {
      try {
        await ensureDaemon();
        const token = extra._meta?.progressToken;
        const progress =
          token === undefined
            ? undefined
            : (value: TransferResult | SftpProgress) => {
                void extra
                  .sendNotification({
                    method: 'notifications/progress',
                    params: {
                      progressToken: token,
                      progress:
                        'confirmedBytes' in value ? value.confirmedBytes : value.transferredBytes,
                      total: value.totalBytes ?? undefined,
                      message: JSON.stringify(value),
                    },
                  })
                  .catch(() => {});
              };
        const result = isStreamAction(action)
          ? await streamRpc(action, args, owner, { signal: extra.signal, progress })
          : await rpc(action, args, owner);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
          structuredContent: { result },
        };
      } catch (e) {
        const error =
          e instanceof ToolError
            ? { code: e.code, message: e.message, details: e.details }
            : { code: 'TOOL_ERROR', message: '调用失败，请检查本机状态。' };
        return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(error) }] };
      }
    },
  );
}
server.connect(new StdioServerTransport()).catch(() => {
  process.stderr.write('MCP initialization failed.\n');
  process.exitCode = 1;
});
