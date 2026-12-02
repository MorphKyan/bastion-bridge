import type { FastifyInstance } from 'fastify';
import { actions } from './actions.js';
import { terminalVisible, type Manager } from './core/manager.js';
import { ToolError, type SessionView } from './shared.js';

export function registerWebTerminal(app: FastifyInstance, manager: Manager) {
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
        if (message.type === 'input') {
          const args = actions.send.parse({
            asset,
            leaseToken: message.leaseToken,
            text: message.text,
          });
          await manager.send(asset, args.leaseToken, args.text);
        } else if (message.type === 'resize') {
          const args = actions.resize.parse({
            asset,
            leaseToken: message.leaseToken,
            cols: message.cols,
            rows: message.rows,
          });
          await manager.resize(asset, args.leaseToken, args.cols, args.rows);
        }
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
}
