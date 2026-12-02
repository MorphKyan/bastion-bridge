import { useState, useRef, useEffect } from 'react';
import type { Asset, Config } from '../src/shared';

export function ConfigEditor({
  initial,
  busy,
  save,
  assetIndex,
  close,
  closeRequest,
}: {
  initial: Config;
  busy: boolean;
  assetIndex?: number;
  close: () => void;
  closeRequest: number;
  save: (config: Config) => Promise<unknown>;
}) {
  const [config, setConfig] = useState(initial);
  const [error, setError] = useState('');
  const [confirmClose, setConfirmClose] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const dirty = JSON.stringify(config) !== JSON.stringify(initial);
  const asset =
    assetIndex !== undefined && config.assets.length === initial.assets.length
      ? config.assets[assetIndex]
      : undefined;
  function updateAsset(values: Partial<Asset>) {
    setConfig({
      ...config,
      assets: config.assets.map((a, i) => (i === assetIndex ? { ...a, ...values } : a)),
    });
  }
  function dismiss() {
    if (busy) return;
    if (!dirty) return close();
    setConfirmClose(true);
  }
  useEffect(() => {
    if (closeRequest) dismiss();
  }, [closeRequest]);
  return (
    <form
      ref={form}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          dismiss();
        }
      }}
      onSubmit={async (event) => {
        event.preventDefault();
        setError('');
        try {
          await save(config);
        } catch (error) {
          setError(error instanceof Error ? error.message : '保存失败，请重试。');
        }
      }}
    >
      {assetIndex !== undefined && (
        <p>
          连接参数修改后在下次连接生效；删除或重命名已连接资产前需关闭连接。密码通过“用户名与密码”单独设置。
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {assetIndex === undefined && (
        <fieldset disabled={busy} className="config-fields">
          <legend>堡垒机</legend>
          {config.bastions.map((bastion, index) => (
            <fieldset key={index}>
              <legend>堡垒机 {index + 1}</legend>
              <div className="config-grid">
                {(
                  ['id', 'name', 'host', 'port', 'username', 'fingerprint', 'portalUrl'] as const
                ).map((field) => (
                  <label key={field}>
                    {
                      {
                        id: '标识',
                        name: '显示名称',
                        host: '主机地址',
                        port: 'SSH 端口',
                        username: '登录用户名',
                        fingerprint: 'SSH 指纹（可选）',
                        portalUrl: '门户地址（可选，默认 https://主机/shterm）',
                      }[field]
                    }
                    <input
                      required={field !== 'fingerprint' && field !== 'portalUrl'}
                      type={field === 'port' ? 'number' : 'text'}
                      min={field === 'port' ? 1 : undefined}
                      max={field === 'port' ? 65535 : undefined}
                      placeholder={field === 'portalUrl' ? 'https://域名/shterm' : undefined}
                      value={bastion[field] ?? ''}
                      onChange={(event) =>
                        setConfig({
                          ...config,
                          bastions: config.bastions.map((b, i) =>
                            i === index
                              ? {
                                  ...b,
                                  [field]:
                                    field === 'port'
                                      ? Number(event.target.value)
                                      : event.target.value || undefined,
                                }
                              : b,
                          ),
                        })
                      }
                    />
                  </label>
                ))}
              </div>
              <button
                type="button"
                className="danger"
                onClick={() =>
                  setConfig({ ...config, bastions: config.bastions.filter((_, i) => i !== index) })
                }
              >
                删除堡垒机 {index + 1}
              </button>
            </fieldset>
          ))}
          <button
            type="button"
            onClick={() =>
              setConfig({
                ...config,
                bastions: [
                  ...config.bastions,
                  { id: '', name: '', host: '', port: 22, username: '' },
                ],
              })
            }
          >
            添加堡垒机
          </button>
        </fieldset>
      )}
      {asset && assetIndex !== undefined && (
        <fieldset disabled={busy} className="config-fields">
          <legend>服务器</legend>
          <fieldset>
            <legend>服务器 {assetIndex + 1}</legend>
            <div className="config-grid">
              {(['name', 'ip', 'username', 'promptPattern'] as const).map((field) => (
                <label key={field}>
                  {
                    {
                      name: '服务器名称',
                      ip: 'IP 地址',
                      username: '服务器用户名（可选）',
                      promptPattern: 'Shell 提示符正则（可选）',
                    }[field]
                  }
                  <input
                    required={field === 'name' || field === 'ip'}
                    value={asset[field] ?? ''}
                    onChange={(event) => updateAsset({ [field]: event.target.value || undefined })}
                  />
                </label>
              ))}
              <label>
                所属堡垒机
                <select
                  required
                  value={asset.bastion}
                  onChange={(event) => updateAsset({ bastion: event.target.value })}
                >
                  <option value="">请选择堡垒机</option>
                  {config.bastions.map((b, i) => (
                    <option key={i} value={b.id}>
                      {b.name || b.id}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <button
              type="button"
              className="danger"
              onClick={() =>
                setConfig({ ...config, assets: config.assets.filter((_, i) => i !== assetIndex) })
              }
            >
              删除服务器 {assetIndex + 1}
            </button>
          </fieldset>
        </fieldset>
      )}
      {assetIndex === undefined && (
        <fieldset disabled={busy} className="config-fields">
          <legend>后台设置</legend>
          <div className="config-grid">
            <label>
              占用时长（秒）
              <input
                required
                type="number"
                min={10}
                max={86400}
                value={config.leaseSeconds}
                onChange={(event) =>
                  setConfig({ ...config, leaseSeconds: Number(event.target.value) })
                }
              />
            </label>
            <label>
              网页端口
              <input
                required
                type="number"
                min={1024}
                max={65535}
                value={config.port}
                onChange={(event) => setConfig({ ...config, port: Number(event.target.value) })}
              />
            </label>
          </div>
          <p>网页端口修改后需重启后台生效。</p>
        </fieldset>
      )}
      {confirmClose && (
        <div role="alert">
          <p>配置已修改，是否保存？</p>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setConfirmClose(false);
              form.current?.requestSubmit();
            }}
          >
            保存并关闭
          </button>
          <button type="button" disabled={busy} onClick={close}>
            不保存
          </button>
          <button type="button" onClick={() => setConfirmClose(false)}>
            继续编辑
          </button>
        </div>
      )}
      <div className="modal-actions">
        <button className="primary" disabled={busy}>
          保存配置
        </button>
      </div>
    </form>
  );
}
