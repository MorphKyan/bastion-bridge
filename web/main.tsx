import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
import { ConfigEditor } from './config-editor';
import { ToolError } from '../src/shared';
import { call } from './rpc';
import { WebTerminal } from './web-terminal';
import { PortalDialog } from './portal-dialog';
import { CommandPanel } from './command-panel';
import { labels } from './status-labels';
import type { Config, SessionView, Batch, Operation, Binding, PortalState } from '../src/shared';

type State = {
  config: Config;
  sessions: SessionView[];
  batches: Batch[];
  credentials: Record<string, boolean>;
  operations: Operation[];
  portal: Record<string, PortalState>;
  portalCredentials: Record<string, boolean>;
};
const portalLabels: Record<PortalState['status'], string> = {
  logged_out: '门户未登录',
  awaiting_code: '门户待验证码',
  logged_in: '门户已登录',
  expired: '门户已过期',
};
function App() {
  const [state, setState] = useState<State>();
  const [asset, setAsset] = useState(new URLSearchParams(location.search).get('asset') ?? '');
  const [selected, setSelected] = useState<string[]>([]);
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');
  const [online, setOnline] = useState(true);
  const [terminalOnline, setTerminalOnline] = useState(false);
  const [modal, setModal] = useState<'credentials' | 'config' | 'import' | 'portal' | undefined>();
  const [configIndex, setConfigIndex] = useState<number>();
  const [configInitial, setConfigInitial] = useState<Config>();
  const [closeRequest, setCloseRequest] = useState(0);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(true);
  const [discovered, setDiscovered] = useState<Binding[]>([]);
  const [importIndex, setImportIndex] = useState(0);
  const batchRef = useRef('');
  const activeBatch = state?.batches.find((b) => b.status === 'running' || b.status === 'paused');
  const leaseSeconds = state?.config.leaseSeconds ?? 300;
  useEffect(() => {
    const events = new EventSource('/api/events');
    events.onmessage = (event) => {
      setState(JSON.parse(event.data));
      setOnline(true);
    };
    events.onerror = () => setOnline(false);
    return () => events.close();
  }, []);
  useEffect(() => {
    if (state && !state.config.assets.some((a) => a.name === asset))
      setAsset(state.config.assets[0]?.name ?? '');
    if (state)
      setSelected((names) =>
        names.filter((name) => state.config.assets.some((a) => a.name === name)),
      );
  }, [state, asset]);
  useEffect(() => {
    if (!activeBatch) return;
    const key = `${activeBatch.id}:${activeBatch.index}`;
    const current = activeBatch.assets[activeBatch.index];
    if (key !== batchRef.current && current) {
      batchRef.current = key;
      setAsset(current);
    }
  }, [activeBatch]);
  useEffect(() => {
    if (!Object.keys(tokens).length) return;
    const renew = () => {
      for (const [name, token] of Object.entries(tokens))
        void call('renew', { asset: name, leaseToken: token }).catch((error) => {
          if (
            !(error instanceof ToolError) ||
            !['LEASE_INVALID', 'NOT_CONNECTED', 'UNKNOWN_ASSET'].includes(error.code)
          )
            return;
          setTokens((t) => {
            if (t[name] !== token) return t;
            const n = { ...t };
            delete n[name];
            return n;
          });
        });
    };
    const resume = () => {
      if (!document.hidden) renew();
    };
    const timer = setInterval(renew, Math.min(15000, (leaseSeconds * 1000) / 3));
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    window.addEventListener('online', resume);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('online', resume);
    };
  }, [tokens, leaseSeconds]);
  const current = state?.sessions.find((s) => s.asset === asset);
  const transfer = current?.transfer;
  const configAsset = state?.config.assets.find((a) => a.name === asset);
  const bastion = state?.config.bastions.find((b) => b.id === configAsset?.bastion);
  const portalBastion = state?.config.bastions.find(
    (b) => b.id === (configAsset?.bastion ?? state?.config.bastions[0]?.id),
  );
  const portal = portalBastion ? state?.portal?.[portalBastion.id] : undefined;
  const token = transfer ? undefined : tokens[asset];
  async function perform<T>(fn: () => Promise<T>) {
    setBusy(true);
    setNotice('');
    try {
      return await fn();
    } catch (e: any) {
      setNotice(e.message);
    } finally {
      setBusy(false);
    }
  }
  function openConfig(index?: number, add = false) {
    const draft = structuredClone(state!.config);
    if (add) {
      index = draft.assets.length;
      draft.assets.push({ name: '', ip: '', bastion: draft.bastions[0]?.id ?? '' });
    }
    setConfigInitial(draft);
    setConfigIndex(index);
    setCloseRequest(0);
    setModal('config');
  }
  function sessionAction(action: string, extra = {}) {
    return perform(() => call(action, { asset, ...extra }));
  }
  function endInput(action: 'release' | 'confirm') {
    return perform(async () => {
      await call(action, action === 'release' ? { asset, leaseToken: token } : { asset });
      setTokens((tokens) => {
        if (tokens[asset] !== token) return tokens;
        const next = { ...tokens };
        delete next[asset];
        return next;
      });
    });
  }
  function credentialsOpen() {
    setUsername(bastion?.username ?? '');
    setPassword('');
    setRemember(Boolean(bastion && state?.credentials[bastion.id]));
    setModal('credentials');
  }
  if (!state) return <main className="loading">正在连接本机会话后台…</main>;
  return (
    <div className="app">
      <header>
        <div className="brand">
          <span className="brand-icon">›_</span>
          <strong>bastion bridge</strong>
        </div>
        <div className="header-actions">
          <span className="connection-status" role="status">
            <span className={`dot ${online ? 'on' : ''}`} />
            {online ? '在线' : '重连中'}
          </span>
          {portalBastion && (
            <button
              type="button"
              className={`portal-status ${portal?.status ?? 'logged_out'}`}
              onClick={() => setModal('portal')}
              title={portal?.message ?? `${portalBastion.name} 门户会话`}
            >
              <span className={`dot ${portal?.status === 'logged_in' ? 'on' : ''}`} />
              <span className="portal-label">{portalLabels[portal?.status ?? 'logged_out']}</span>
            </button>
          )}
          <button onClick={() => openConfig()}>系统配置</button>
        </div>
      </header>
      {notice && (
        <div className="notice" role="alert">
          {notice}
          <button onClick={() => setNotice('')}>关闭</button>
        </div>
      )}
      <div className="workspace">
        <aside>
          <div className="section-top">
            <h2>
              资产会话 <span className="asset-count">{state.config.assets.length}</span>
            </h2>
            <button onClick={() => openConfig(undefined, true)}>添加资产</button>
          </div>
          <div className="select-tools">
            <button
              onClick={() =>
                setSelected(
                  selected.length === state.config.assets.length
                    ? []
                    : state.config.assets.map((a) => a.name),
                )
              }
            >
              全选 / 清空
            </button>
            <button
              className="primary"
              disabled={busy || !selected.length || Boolean(activeBatch)}
              onClick={() => perform(() => call('batch_start', { assets: selected }))}
            >
              串行登录 ({selected.length})
            </button>
          </div>
          <div className="assets">
            {state.config.assets.map((a, index) => {
              const s = state.sessions.find((s) => s.asset === a.name)!;
              return (
                <div className={`asset ${asset === a.name ? 'active' : ''}`} key={a.name}>
                  <input
                    type="checkbox"
                    aria-label={`选择 ${a.name}`}
                    checked={selected.includes(a.name)}
                    onChange={(e) =>
                      setSelected(
                        e.target.checked
                          ? [...selected, a.name]
                          : selected.filter((n) => n !== a.name),
                      )
                    }
                  />
                  <button
                    className="asset-body"
                    onClick={() => {
                      setAsset(a.name);
                      setCode('');
                    }}
                  >
                    <strong>{a.name}</strong>
                    <span>
                      {a.ip} · {a.username ?? '自动 / 待选择'}
                    </span>
                    {s.lease && (
                      <small className="asset-lease">
                        {s.lease.purpose ? `${s.lease.purpose} · ` : ''}
                        {s.lease.owner}
                      </small>
                    )}
                    <small>
                      <i className={`status-dot ${s.status}`} />
                      {labels[s.status]}
                    </small>
                  </button>
                  <button aria-label={`配置 ${a.name}`} onClick={() => openConfig(index)}>
                    配置
                  </button>
                </div>
              );
            })}
          </div>
        </aside>
        <main>
          <div className="session-heading">
            <div>
              <div className="eyebrow">当前会话</div>
              <h1>{asset || '请选择资产'}</h1>
              <p>
                {configAsset?.ip} <span> / </span>
                {current?.connectedUsername ?? configAsset?.username ?? '等待确定账号'}
              </p>
            </div>
            <span className={`badge ${current?.status}`}>
              {labels[current?.status ?? 'disconnected']}
            </span>
          </div>
          {activeBatch && (
            <div className="batch-box">
              <div>
                <strong>
                  串行登录 · {activeBatch.index + 1} / {activeBatch.assets.length}
                </strong>
                <span>
                  {labels[activeBatch.status]} · {activeBatch.assets[activeBatch.index]}
                </span>
              </div>
              <div>
                {activeBatch.status === 'paused' && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      perform(() => call('batch_action', { id: activeBatch.id, action: 'retry' }))
                    }
                  >
                    继续 / 重试
                  </button>
                )}
                <button
                  disabled={busy}
                  onClick={() =>
                    perform(() => call('batch_action', { id: activeBatch.id, action: 'skip' }))
                  }
                >
                  跳过
                </button>
                <button
                  disabled={busy}
                  onClick={() =>
                    perform(() => call('batch_action', { id: activeBatch.id, action: 'cancel' }))
                  }
                >
                  取消整批
                </button>
              </div>
            </div>
          )}
          {current?.message && <p className="session-message">{current.message}</p>}
          {current?.status === 'waiting_code' && (
            <form
              className="challenge"
              onSubmit={(e) => {
                e.preventDefault();
                const value = code;
                setCode('');
                void sessionAction('code', { code: value });
              }}
            >
              <div>
                <strong>本次登录需要验证码</strong>
                <span>每次新登录分别验证，验证码不会保存。</span>
              </div>
              <input
                aria-label="验证码"
                type="password"
                autoComplete="off"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="输入本次验证码"
                required
              />
              <button className="primary" disabled={busy}>
                提交验证码
              </button>
            </form>
          )}
          {current?.status === 'needs_username' && (
            <div className="challenge">
              <strong>选择此资产的默认账号</strong>
              {current.accounts.map((u) => (
                <button
                  key={u}
                  disabled={busy}
                  onClick={() => sessionAction('username', { username: u })}
                >
                  {u}
                </button>
              ))}
            </div>
          )}
          {current?.status === 'needs_host_verification' && (
            <div className="challenge host-key">
              <strong>核实 SSH 主机指纹</strong>
              <code>{current.fingerprint}</code>
              <button
                disabled={busy}
                onClick={() => sessionAction('verify_host', { fingerprint: current.fingerprint })}
              >
                确认此指纹并连接
              </button>
            </div>
          )}
          <div className="toolbar">
            <div>
              <button
                className="primary"
                disabled={busy || !asset}
                onClick={() => sessionAction('connect')}
              >
                {current?.status === 'target_closed' ? '重新选择资产' : '连接 / 复用'}
              </button>
              <button
                disabled={busy || current?.status === 'disconnected'}
                onClick={() => sessionAction('reconnect')}
                title="结束当前连接并重新登录，需要新的验证码"
              >
                重连
              </button>
              <button disabled={!bastion} onClick={credentialsOpen}>
                用户名与密码{bastion && state.credentials[bastion.id] ? ' · 已记住' : ''}
              </button>
              <button
                disabled={busy}
                onClick={() =>
                  perform(async () => {
                    setDiscovered(await call('discover'));
                    setImportIndex(0);
                    setModal('import');
                  })
                }
              >
                导入已有连接
              </button>
            </div>
            <div>
              <button
                disabled={
                  busy ||
                  !['ready', 'needs_attention', 'recovering'].includes(current?.status ?? '')
                }
                onClick={() =>
                  perform(async () => {
                    const r = await call('takeover', { asset });
                    setTokens((t) => ({ ...t, [asset]: r.lease.token }));
                  })
                }
              >
                {token ? '重新接管' : current?.lease ? '接管并撤销占用' : '接管终端'}
              </button>
              <button disabled={busy || !token} onClick={() => endInput('release')}>
                释放
              </button>
              <button
                disabled={busy || !token}
                onClick={() => sessionAction('key', { leaseToken: token, key: 'Ctrl-C' })}
              >
                中断
              </button>
            </div>
          </div>
          <div className="terminal-shell">
            <div className="terminal-title">
              <span>● ● ●</span>
              <span>
                {asset && !terminalOnline
                  ? '终端重连中…'
                  : token
                    ? '你已获得输入权'
                    : current?.lease
                      ? `只读监控 · ${current.lease.owner} 占用中`
                      : '只读监控 · 接管后可输入'}
              </span>
            </div>
            {asset && (
              <WebTerminal
                key={asset}
                asset={asset}
                token={token}
                report={setNotice}
                onConnection={setTerminalOnline}
              />
            )}
          </div>
          {transfer && (
            <div className="transfer-status" role="status">
              <span>
                {transfer.phase === 'upload'
                  ? '正在上传'
                  : transfer.phase === 'download'
                    ? '正在下载'
                    : '正在等待 Shell 恢复'}
              </span>
              {transfer.phase !== 'recovering' && transfer.totalBytes !== null && (
                <span>
                  {transfer.confirmedBytes.toLocaleString()} /{' '}
                  {transfer.totalBytes.toLocaleString()} 字节
                </span>
              )}
            </div>
          )}
          <div className="terminal-footer">
            <span>
              {current?.lease
                ? `占用到期 ${new Date(current.lease.expiresAt).toLocaleTimeString()}`
                : '当前无占用'}
              {current?.activeOperation && !transfer ? ' · 命令运行中' : ''}
            </span>
            <div>
              <button
                disabled={busy || !['needs_attention', 'ready'].includes(current?.status ?? '')}
                onClick={() => endInput('confirm')}
              >
                确认终端可复用
              </button>
              <button
                className="danger"
                disabled={busy || current?.status === 'disconnected'}
                onClick={() => sessionAction('close')}
              >
                关闭连接
              </button>
            </div>
          </div>
          <CommandPanel
            asset={asset}
            ready={current?.status === 'ready'}
            transferring={Boolean(transfer)}
            token={token}
            busy={busy}
            operations={state.operations}
            perform={perform}
            notice={setNotice}
          />
          {state.batches
            .filter((b) => b.status === 'completed' || b.status === 'cancelled')
            .slice(-1)
            .map((b) => (
              <details className="history" key={b.id}>
                <summary>上次批量登录：{labels[b.status]}</summary>
                {b.results.map((r) => (
                  <p key={r.asset}>
                    {r.asset} · {r.outcome}
                  </p>
                ))}
              </details>
            ))}
        </main>
      </div>
      {modal && (
        <div
          className="modal-backdrop"
          onClick={(event) => {
            if (event.target !== event.currentTarget || busy) return;
            if (modal === 'config') setCloseRequest((n) => n + 1);
            else {
              setModal(undefined);
              setPassword('');
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="配置与连接"
            className={`modal ${modal === 'config' ? 'wide' : ''}`}
          >
            <div className="section-top">
              <h2>
                {modal === 'credentials'
                  ? '堡垒机用户名与密码'
                  : modal === 'config'
                    ? configIndex === undefined
                      ? '系统配置'
                      : '资产配置'
                    : modal === 'portal'
                      ? '门户登录'
                      : '导入已有 tmux 连接'}
              </h2>
              {modal !== 'config' && (
                <button
                  onClick={() => {
                    setModal(undefined);
                    setPassword('');
                  }}
                >
                  关闭
                </button>
              )}
            </div>
            {modal === 'credentials' && bastion && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void perform(async () => {
                    await call('credentials_save', {
                      bastion: bastion.id,
                      username,
                      password: password || undefined,
                      remember,
                    });
                    setPassword('');
                    setModal(undefined);
                  });
                }}
              >
                <p>
                  {bastion.name} · {bastion.host}:{bastion.port}
                </p>
                <label>
                  用户名
                  <input
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    required
                    autoComplete="off"
                  />
                </label>
                <label>
                  密码
                  <input
                    aria-label="堡垒机密码"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="new-password"
                    placeholder={
                      state.credentials[bastion.id] ? '已记住；输入新密码即可修改' : '输入密码'
                    }
                  />
                </label>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={remember}
                    onChange={(e) => setRemember(e.target.checked)}
                  />
                  记住用户名密码（保存在本机私有文件）
                </label>
                <div className="modal-actions">
                  <button
                    type="button"
                    onClick={() =>
                      perform(() => call('credentials_forget', { bastion: bastion.id }))
                    }
                  >
                    忘记已保存密码
                  </button>
                  <button className="primary" disabled={busy}>
                    保存
                  </button>
                </div>
              </form>
            )}
            {modal === 'portal' && portalBastion && (
              <PortalDialog
                key={portalBastion.id}
                bastion={portalBastion}
                portal={portal}
                saved={Boolean(state.portalCredentials[portalBastion.id])}
                busy={busy}
                perform={perform}
                close={() => setModal(undefined)}
                notice={setNotice}
              />
            )}
            {modal === 'config' && (
              <ConfigEditor
                initial={configInitial!}
                assetIndex={configIndex}
                closeRequest={closeRequest}
                close={() => setModal(undefined)}
                busy={busy}
                save={async (config) => {
                  setBusy(true);
                  try {
                    await call('config_save', { config });
                    setState(await (await fetch('/api/state')).json());
                    setModal(undefined);
                  } finally {
                    setBusy(false);
                  }
                }}
              />
            )}
            {modal === 'import' && (
              <>
                <p>
                  登记到当前资产：<strong>{asset}</strong>。导入会将 tmux 会话命名为该资产，保留现有
                  SSH 连接。
                </p>
                <select
                  aria-label="已有连接"
                  value={importIndex}
                  onChange={(e) => setImportIndex(Number(e.target.value))}
                >
                  {discovered.map((b, i) => (
                    <option value={i} key={`${b.socket}:${b.pane}`}>
                      {b.name} · {b.socket}
                    </option>
                  ))}
                </select>
                {!discovered.length && <p>没有发现可导入的连接。</p>}
                <div className="modal-actions">
                  <button
                    className="primary"
                    disabled={busy || !discovered.length}
                    onClick={() =>
                      perform(async () => {
                        const b = discovered[importIndex];
                        await call('import', { asset, socket: b.socket, name: b.name });
                        setModal(undefined);
                      })
                    }
                  >
                    导入连接
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
