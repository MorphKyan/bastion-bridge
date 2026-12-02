import { useEffect, useState } from 'react';
import type { Operation, OperationResult } from '../src/shared';
import { call } from './rpc';
import { labels } from './status-labels';

export function CommandPanel({
  asset,
  ready,
  transferring,
  token,
  busy,
  operations,
  perform,
  notice,
}: {
  asset: string;
  ready: boolean;
  transferring: boolean;
  token?: string;
  busy: boolean;
  operations: Operation[];
  perform: <T>(fn: () => Promise<T>) => Promise<T | undefined>;
  notice: (message: string) => void;
}) {
  const [command, setCommand] = useState('');
  const [cwd, setCwd] = useState('');
  const [subshell, setSubshell] = useState(false);
  const [result, setResult] = useState<OperationResult>();
  useEffect(() => {
    if (result?.status !== 'running') return;
    let active = true;
    let waiting = false;
    const timer = setInterval(() => {
      if (waiting) return;
      waiting = true;
      void call('operation_wait', {
        operationId: result.id,
        waitMs: 0,
        leaseToken: result.leaseToken,
      })
        .then((next) => {
          if (active) setResult((r) => (r?.id === result.id && r.status === 'running' ? next : r));
        })
        .catch((e) => {
          if (!active) return;
          notice(e.message);
          setResult((r) =>
            r?.id === result.id && r.status === 'running'
              ? { ...r, status: 'unknown', message: e.message }
              : r,
          );
        })
        .finally(() => {
          waiting = false;
        });
    }, 2000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [result?.id, result?.status, result?.leaseToken, notice]);
  async function run() {
    const response = await perform(() =>
      call(subshell ? 'subshell_exec' : 'exec', {
        asset,
        command,
        cwd: cwd || undefined,
        leaseToken: token,
        requestId: crypto.randomUUID(),
        waitMs: 30000,
      }),
    );
    if (response?.id) setResult(response);
    else if (response) notice(`需要人工完成连接：${labels[response.status] ?? response.status}`);
  }
  return (
    <>
      <section className="command-panel">
        <div className="section-top">
          <h2>执行命令并返回结果</h2>
          <span>
            {subshell ? '独立子 Shell · 环境修改仅本次有效' : '当前 Shell · 目录和环境持续保留'}
          </span>
        </div>
        <textarea
          aria-label="命令"
          readOnly={transferring}
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          placeholder="输入前台命令，例如 hostname 或 tail -n 30 /path/to/log"
          rows={3}
        />
        <div className="command-controls">
          <input
            aria-label="工作目录"
            readOnly={transferring}
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            placeholder={subshell ? '工作目录（仅本次有效）' : '工作目录（修改后持续保留）'}
          />
          <button
            className="primary"
            disabled={busy || transferring || !command.trim() || !ready || (!subshell && !token)}
            onClick={run}
          >
            {busy ? '等待结果…' : '执行并获取结果'}
          </button>
        </div>
        <details>
          <summary>高级选项</summary>
          <label>
            <input
              type="checkbox"
              checked={subshell}
              onChange={(e) => setSubshell(e.target.checked)}
            />
            独立子 Shell
          </label>
        </details>
        {!subshell && !token && <p>请先接管终端取得占用，再执行命令。</p>}
        {result && (
          <div className="result">
            <div>
              <strong>
                {labels[result.status]}
                {result.executionMode === 'session' && ' · 当前 Shell'}
                {result.executionMode === 'subshell' && ' · 独立子 Shell'}
                {result.exitCode !== null ? ` · 退出码 ${result.exitCode}` : ''}
              </strong>
              <small>{result.id}</small>
            </div>
            <pre>{result.output || '（暂无输出）'}</pre>
            {result.message && <p>{result.message}</p>}
            {result.truncated && (
              <button
                onClick={() =>
                  perform(async () => {
                    const next = await call('operation_read', {
                      operationId: result.id,
                      cursor: result.cursor,
                    });
                    setResult({ ...next, output: result.output + next.output });
                  })
                }
              >
                读取后续输出
              </button>
            )}
            {result.outputDropped && (
              <p className="notice">本次输出超过 64 MiB 保存上限，后续内容未保存。</p>
            )}
          </div>
        )}
      </section>
      <details className="history">
        <summary>最近操作 ({operations.length})</summary>
        {operations.map((o) => (
          <button
            key={o.id}
            onClick={() =>
              perform(async () => setResult(await call('operation_read', { operationId: o.id })))
            }
          >
            <span>{o.asset}</span>
            <code>{o.command.slice(0, 100)}</code>
            <span>
              {labels[o.status]}
              {o.exitCode !== null ? ` (${o.exitCode})` : ''}
            </span>
          </button>
        ))}
      </details>
    </>
  );
}
