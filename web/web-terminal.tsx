import { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

export function WebTerminal({
  asset,
  token,
  report,
  onConnection,
}: {
  asset: string;
  token?: string;
  report: (message: string) => void;
  onConnection: (online: boolean) => void;
}) {
  const mount = useRef<HTMLDivElement>(null);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const syncInputRef = useRef<() => void>(undefined);
  useEffect(() => {
    syncInputRef.current?.();
  }, [token]);
  useEffect(() => {
    const terminal = new Terminal({
      fontSize: 13,
      fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
      cursorBlink: true,
      scrollback: 5000,
      theme: {
        background: '#101821',
        foreground: '#d7e0e9',
        cursor: '#78d6bd',
        selectionBackground: '#35536b',
      },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(mount.current!);
    fit.fit();
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/terminal/${encodeURIComponent(asset)}`;
    let socket: WebSocket | undefined;
    let retry: number | undefined;
    const resize = () => {
      fit.fit();
      if (socket?.readyState === WebSocket.OPEN && tokenRef.current)
        socket.send(
          JSON.stringify({
            type: 'resize',
            leaseToken: tokenRef.current,
            cols: terminal.cols,
            rows: terminal.rows,
          }),
        );
    };
    const syncInput = () => {
      terminal.options.disableStdin = socket?.readyState !== WebSocket.OPEN || !tokenRef.current;
      if (socket?.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify({ type: 'lease', leaseToken: tokenRef.current ?? null }));
      resize();
    };
    syncInputRef.current = syncInput;
    const connect = () => {
      if (socket && socket.readyState < WebSocket.CLOSING) return;
      clearTimeout(retry);
      const connection = new WebSocket(url);
      socket = connection;
      onConnection(false);
      syncInput();
      connection.onopen = () => {
        if (socket !== connection) return;
        syncInput();
        onConnection(true);
      };
      connection.onmessage = (event) => {
        if (socket !== connection) return;
        const message = JSON.parse(event.data);
        if (message.type === 'snapshot') {
          terminal.reset();
          terminal.write(message.text.replace(/\n\s*$/, '').replace(/\r?\n/g, '\r\n'));
        }
        if (message.type === 'output')
          terminal.write(message.text, () => {
            if (socket === connection && connection.readyState === WebSocket.OPEN)
              connection.send(
                JSON.stringify({
                  type: 'ack',
                  bytes: new TextEncoder().encode(message.text).length,
                }),
              );
          });
        if (message.type === 'error') report(message.message);
      };
      connection.onclose = () => {
        if (socket !== connection) return;
        syncInput();
        onConnection(false);
        retry = window.setTimeout(connect, 1000);
      };
    };
    const resume = () => {
      if (!document.hidden) connect();
    };
    connect();
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    window.addEventListener('online', resume);
    const subscription = terminal.onData((text) => {
      if (socket?.readyState === WebSocket.OPEN && tokenRef.current)
        socket.send(JSON.stringify({ type: 'input', text, leaseToken: tokenRef.current }));
    });
    const observer = new ResizeObserver(resize);
    observer.observe(mount.current!);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('online', resume);
      clearTimeout(retry);
      syncInputRef.current = undefined;
      observer.disconnect();
      subscription.dispose();
      const connection = socket;
      socket = undefined;
      connection?.close();
      terminal.dispose();
    };
  }, [asset]);
  return <div className="terminal-container" ref={mount} data-testid="terminal" />;
}
