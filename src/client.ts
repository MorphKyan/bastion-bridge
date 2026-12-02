import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { transferTotalMs, type TransferResult } from './core/transfer.js';
import type { SftpProgress } from './core/sftp.js';
import { Store } from './core/store.js';
import { ToolError } from './shared.js';

export function rpc(
  action: string,
  args: unknown = {},
  owner = 'CLI',
  store = new Store(),
): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: store.socketPath,
        path: '/rpc',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('error', reject);
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          try {
            const result = JSON.parse(text);
            if (result.ok) resolve(result.result);
            else
              reject(new ToolError(result.error.code, result.error.message, result.error.details));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on('error', () => reject(new ToolError('DAEMON_UNAVAILABLE', '后台未运行。')));
    req.setTimeout(70000, () => req.destroy());
    req.end(JSON.stringify({ action, args, owner }));
  });
}
interface StreamOptions {
  signal?: AbortSignal;
  progress?: (value: TransferResult | SftpProgress) => void;
}
export function streamRpc(
  action: 'file_transfer' | 'sftp',
  args: unknown,
  owner: string,
  options: StreamOptions = {},
  store = new Store(),
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: store.socketPath,
        path: '/stream',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: options.signal,
      },
      (res) => {
        let pending = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          try {
            pending += chunk;
            let newline: number;
            while ((newline = pending.indexOf('\n')) !== -1) {
              const message = JSON.parse(pending.slice(0, newline));
              pending = pending.slice(newline + 1);
              if (message.progress) options.progress?.(message.progress);
              else if (message.ok) resolve(message.result);
              else
                reject(
                  new ToolError(message.error.code, message.error.message, message.error.details),
                );
            }
          } catch (error) {
            reject(error);
            req.destroy();
          }
        });
        res.on('error', reject);
        res.on('end', () => reject(new ToolError('STREAM_CONNECTION_LOST', '操作回执连接中断。')));
      },
    );
    req.on('error', reject);
    req.setTimeout(action === 'file_transfer' ? transferTotalMs + 15_000 : 600_000, () =>
      req.destroy(),
    );
    req.end(JSON.stringify({ action, args, owner }));
  });
}
export async function ensureDaemon() {
  const store = new Store();
  try {
    await rpc('list', {}, 'CLI', store);
    return;
  } catch (e) {
    if (!(e instanceof ToolError) || e.code !== 'DAEMON_UNAVAILABLE') throw e;
  }
  const source = import.meta.url.endsWith('.ts');
  const entry = fileURLToPath(new URL(source ? './cli.ts' : './cli.js', import.meta.url));
  const log = fs.openSync(path.join(store.stateDir, 'daemon.log'), 'a', 0o600);
  const child = spawn(process.execPath, [...(source ? ['--import', 'tsx'] : []), entry, 'serve'], {
    detached: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  fs.closeSync(log);
  for (let i = 0; i < 100; i++) {
    await delay(100);
    try {
      await rpc('list', {}, 'CLI', store);
      return;
    } catch {}
  }
  throw new ToolError(
    'DAEMON_START_FAILED',
    '后台启动失败，请检查本机私有 daemon.log；可能端口已被占用。',
  );
}
export async function stopDaemon(store = new Store()) {
  const result = await rpc('shutdown', {}, 'CLI', store);
  for (let i = 0; i < 100; i++) {
    await delay(100);
    try {
      await rpc('list', {}, 'CLI', store);
    } catch (e) {
      if (e instanceof ToolError && e.code === 'DAEMON_UNAVAILABLE') return result;
      throw e;
    }
  }
  throw new ToolError('STOP_TIMEOUT', '后台停止尚未完成，请检查本机状态。');
}
