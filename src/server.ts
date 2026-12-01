import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Store } from './core/store.js';
import { Manager, terminalVisible } from './core/manager.js';
import { actions, type Action } from './actions.js';
import { ToolError, type SessionView } from './shared.js';

function errorResult(error: unknown) {
  return {
    ok: false,
    error:
      error instanceof ToolError
        ? { code: error.code, message: error.message, details: error.details }
        : { code: 'INVALID_REQUEST', message: '请求参数无效或操作失败，请在本机检查状态。' },
  };
}
async function holdLock(store: Store) {
  const child = spawn(
    'flock',
    [
      '-n',
      path.join(store.stateDir, 'daemon.lock'),
      'sh',
      '-c',
      'printf "locked\\n"; cat >/dev/null',
    ],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  );
  await new Promise<void>((resolve, reject) => {
    child.stdout.once('data', () => resolve());
    child.once('error', () => reject(new ToolError('LOCK_UNAVAILABLE', '需要本机 flock 命令。')));
    child.once('exit', () => reject(new ToolError('DAEMON_RUNNING', '同一状态目录已有后台进程。')));
  });
  return child;
}
export async function startServer(store = new Store()) {
  const lock = await holdLock(store);
  const manager = new Manager(store);
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  const port = store.config().port;
  let closing = false;
  const clients = new Set<http.ServerResponse>();
  const rpc = async (body: any) => {
    try {
      if (typeof body?.action !== 'string' || !Object.hasOwn(actions, body.action))
        throw new ToolError('UNKNOWN_ACTION', '未知调用。');
      const args = actions[body.action as Action].parse(body.args ?? {});
      return {
        ok: true,
        result: await manager.call(
          body.action,
          args,
          typeof body.owner === 'string' ? body.owner.slice(0, 100) : 'Agent',
        ),
      };
    } catch (e) {
      return errorResult(e);
    }
  };
  const unix = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || !['/rpc', '/transfer'].includes(req.url ?? '')) {
      res.writeHead(404);
      res.end();
      return;
    }
    let data = '';
    try {
      for await (const chunk of req) {
        data += chunk;
        if (data.length > 1024 * 1024) {
          res.writeHead(413);
          res.end();
          return;
        }
      }
    } catch {
      return;
    }
    let body: any;
    try {
      body = JSON.parse(data);
    } catch {
      res.writeHead(400);
      res.end(JSON.stringify(errorResult(null)));
      return;
    }
    if (req.url === '/transfer') {
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      res.setHeader('Content-Type', 'application/x-ndjson');
      const send = (value: unknown) => {
        if (res.destroyed) return;
        if (res.writableLength > 128 * 1024) res.destroy();
        else res.write(JSON.stringify(value) + '\n');
      };
      try {
        if (closing) throw new ToolError('DAEMON_STOPPED', '后台正在停止。');
        const args = actions.file_transfer.parse(body?.args);
        const result = await manager.transfer(
          args,
          typeof body.owner === 'string' ? body.owner : 'Agent',
          {
            signal: controller.signal,
            progress: (result) => send({ progress: result }),
          },
        );
        send({ ok: true, result });
      } catch (error) {
        send(errorResult(error));
      } finally {
        res.end();
      }
      return;
    }
    if (body?.action === 'shutdown') {
      res.end(JSON.stringify({ ok: true, result: { stopped: true, sessionsPreserved: true } }));
      setTimeout(() => void close(), 20);
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(await rpc(body)));
  });
  const origins = new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    'http://127.0.0.1:5173',
    'http://localhost:5173',
  ]);
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (
      (origin && !origins.has(origin)) ||
      req.headers['sec-fetch-site'] === 'cross-site' ||
      (host && ![`127.0.0.1:${port}`, `localhost:${port}`].includes(host))
    ) {
      reply.code(403).send({ error: 'Only the local application origin is accepted.' });
      return;
    }
  });
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
  });
  await app.register(websocket, { options: { maxPayload: 128 * 1024 } });
  app.post('/api/rpc', async (req, reply) => {
    // Browser control does not expose the backend shutdown action.
    const result = await rpc(req.body);
    if (!result.ok) reply.code(400);
    return result;
  });
  app.get('/api/state', () => manager.state());
  app.get('/api/events', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    clients.add(res);
    res.write(`data: ${JSON.stringify(manager.state())}\n\n`);
    req.raw.on('close', () => clients.delete(res));
  });
  let broadcastTimer: NodeJS.Timeout | undefined;
  manager.on('change', () => {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = undefined;
      const message = `data: ${JSON.stringify(manager.state())}\n\n`;
      for (const res of clients) {
        if (res.writableLength > 1024 * 1024) {
          res.destroy();
          clients.delete(res);
        } else res.write(message);
      }
    }, 100);
  });
  const keepalive = setInterval(() => {
    for (const res of clients) res.write(':keepalive\n\n');
  }, 15000);
  keepalive.unref();
  app.get<{ Params: { asset: string } }>('/terminal/:asset', { websocket: true }, (socket, req) => {
    const { asset } = req.params;
    let pending = 0;
    let missed = false;
    let leaseToken: string | undefined;
    let renewAfter = 0;
    let awaitingPong = false;
    const initial = manager.list().find((s) => s.asset === asset);
    let wasVisible = terminalVisible(initial?.status);
    let wasTransferring = Boolean(initial?.transfer);
    const send = (value: unknown) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(value));
    };
    const sendSnapshot = async () =>
      send({ type: 'snapshot', text: await manager.snapshot(asset) });
    const output = (name: string, text: string) => {
      if (name !== asset) return;
      if (socket.bufferedAmount > 1024 * 1024 || pending > 512 * 1024) {
        missed = true;
        return;
      }
      pending += Buffer.byteLength(text);
      send({ type: 'output', text });
    };
    manager.on('output', output);
    const stateChanged = (session?: SessionView) => {
      if (session?.asset !== asset) return;
      const nowVisible = terminalVisible(session.status);
      const transferring = Boolean(session.transfer);
      if (nowVisible !== wasVisible || (wasTransferring && !transferring)) {
        void sendSnapshot().catch(() => {});
      }
      wasVisible = nowVisible;
      wasTransferring = transferring;
    };
    manager.on('change', stateChanged);
    void sendSnapshot().catch(() => {});
    // Browsers answer protocol pings even when page timers are suspended.
    const heartbeat = setInterval(() => {
      if (socket.readyState !== 1) return;
      if (awaitingPong) return socket.terminate();
      awaitingPong = true;
      socket.ping();
    }, 3000);
    socket.on('pong', () => {
      if (!awaitingPong) return;
      awaitingPong = false;
      if (!leaseToken || Date.now() < renewAfter) return;
      try {
        const { expiresAt } = manager.renew(asset, leaseToken, 'human');
        renewAfter = Date.now() + Math.min(15000, (expiresAt - Date.now()) / 3);
      } catch {
        leaseToken = undefined;
      }
    });
    socket.on('message', async (data: Buffer) => {
      try {
        const message = JSON.parse(data.toString());
        if (message.type === 'lease') {
          leaseToken = undefined;
          renewAfter = 0;
          if (message.leaseToken !== null) {
            const args = actions.renew.parse({ asset, leaseToken: message.leaseToken });
            manager.renew(asset, args.leaseToken, 'human');
            leaseToken = args.leaseToken;
          }
          return;
        }
        if (message.type === 'ack') {
          if (!Number.isInteger(message.bytes) || message.bytes < 0 || message.bytes > 1024 * 1024)
            return;
          pending = Math.max(0, pending - message.bytes);
          if (missed && pending < 64 * 1024) {
            missed = false;
            await sendSnapshot();
          }
          return;
        }
        if (message.type === 'input')
          await manager.call(
            'send',
            actions.send.parse({
              asset,
              leaseToken: message.leaseToken,
              text: message.text,
            }),
          );
        else if (message.type === 'resize')
          await manager.call(
            'resize',
            actions.resize.parse({
              asset,
              leaseToken: message.leaseToken,
              cols: message.cols,
              rows: message.rows,
            }),
          );
      } catch (e) {
        send({ type: 'error', message: e instanceof ToolError ? e.message : '终端输入无效。' });
      }
    });
    socket.on('close', () => {
      clearInterval(heartbeat);
      manager.off('output', output);
      manager.off('change', stateChanged);
    });
  });
  const webDir = fileURLToPath(
    new URL(import.meta.url.endsWith('.ts') ? '../dist/web/' : './web/', import.meta.url),
  );
  const mime: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript',
    '.css': 'text/css',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
  };
  app.get('/*', async (req, reply) => {
    const url = req.url.split('?')[0];
    let relative: string;
    try {
      relative = decodeURIComponent(url).replace(/^\/+/, '');
    } catch {
      return reply.code(400).send('Invalid path');
    }
    let target = path.resolve(webDir, relative || 'index.html');
    if (!target.startsWith(path.resolve(webDir) + path.sep))
      return reply.code(404).send('Not found');
    if (!fs.existsSync(target) || !fs.statSync(target).isFile())
      target = path.join(webDir, 'index.html');
    if (!fs.existsSync(target))
      return reply.code(503).send('请先执行 npm run build，或用 npm run web:dev 启动开发网页。');
    reply.type(mime[path.extname(target)] ?? 'application/octet-stream');
    return fs.createReadStream(target);
  });
  async function close() {
    if (closing) return;
    closing = true;
    clearInterval(keepalive);
    if (broadcastTimer) clearTimeout(broadcastTimer);
    await manager.stopTransfers();
    manager.dispose();
    for (const res of clients) res.end();
    clients.clear();
    await app.close();
    await new Promise<void>((resolve) => unix.close(() => resolve()));
    try {
      fs.unlinkSync(store.socketPath);
    } catch {}
    lock.stdin.end();
    lock.kill();
  }
  try {
    try {
      fs.unlinkSync(store.socketPath);
    } catch {}
    await manager.restore();
    await app.listen({ port, host: '127.0.0.1' });
    await new Promise<void>((resolve, reject) => {
      unix.once('error', reject);
      unix.listen(store.socketPath, () => {
        fs.chmodSync(store.socketPath, 0o600);
        resolve();
      });
    });
  } catch (e) {
    await close();
    throw e;
  }
  return { manager, close };
}
