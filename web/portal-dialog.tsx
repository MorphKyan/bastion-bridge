import { useState } from 'react';
import type { Bastion, PortalState } from '../src/shared';
import { call } from './rpc';

export function PortalDialog({
  bastion,
  portal,
  saved,
  busy,
  perform,
  close,
  notice,
}: {
  bastion: Bastion;
  portal?: PortalState;
  saved: boolean;
  busy: boolean;
  perform: <T>(fn: () => Promise<T>) => Promise<T | undefined>;
  close: () => void;
  notice: (message: string) => void;
}) {
  const [username, setUsername] = useState(portal?.username ?? bastion.username);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [remember, setRemember] = useState(saved);

  async function login() {
    const result: PortalState | undefined = await perform(() =>
      call('portal_login', {
        bastion: bastion.id,
        username,
        password: password || undefined,
        remember,
      }),
    );
    if (result) setPassword('');
    if (result?.status === 'logged_in') {
      close();
      notice('门户已登录。');
    }
  }

  async function submitCode() {
    const result: PortalState | undefined = await perform(() =>
      call('portal_code', { bastion: bastion.id, code }),
    );
    if (result?.status === 'logged_in') {
      close();
      notice('门户已登录。');
    }
  }

  function logout(dismiss: boolean) {
    return perform(async () => {
      await call('portal_logout', { bastion: bastion.id });
      setCode('');
      if (dismiss) close();
    });
  }

  return (
    <div className="portal-panel">
      <p>
        {bastion.name} · {portal?.url ?? bastion.host}
      </p>
      {portal?.status === 'logged_in' ? (
        <>
          <p className="portal-hint">
            门户已登录{portal.username ? `：${portal.username}` : ''}。SFTP
            会复用此会话，不需要再次输入验证码。
          </p>
          <div className="modal-actions">
            <button className="primary" disabled={busy} onClick={() => void logout(true)}>
              退出门户
            </button>
          </div>
        </>
      ) : portal?.status === 'awaiting_code' ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submitCode();
          }}
        >
          <p className="portal-hint">{portal.message}</p>
          <label>
            短信验证码
            <input
              value={code}
              onChange={(event) => setCode(event.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="请输入手机收到的验证码"
              required
            />
          </label>
          <div className="modal-actions">
            <button type="button" disabled={busy} onClick={() => void logout(false)}>
              重新登录
            </button>
            <button className="primary" disabled={busy || !code.trim()}>
              提交验证码
            </button>
          </div>
        </form>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void login();
          }}
        >
          <label>
            门户用户名
            <input
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="username"
              required
            />
          </label>
          <label>
            门户密码
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              placeholder={saved ? '已记住；留空使用已保存密码' : '输入门户密码'}
            />
          </label>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={remember}
              onChange={(event) => setRemember(event.target.checked)}
            />
            记住密码（保存在本机私有文件）
          </label>
          <div className="modal-actions">
            <button className="primary" disabled={busy || !username.trim()}>
              登录门户
            </button>
          </div>
        </form>
      )}
      {portal?.message && portal.status !== 'awaiting_code' && (
        <p className="portal-message">{portal.message}</p>
      )}
    </div>
  );
}
