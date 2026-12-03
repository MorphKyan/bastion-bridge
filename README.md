# bastion bridge

本机堡垒机会话工具：tmux 保留 SSH，网页负责登录、验证码和终端操作，CLI / MCP 供 Agent 调用。所有终端输入由同一后台进程检查占用令牌。

## 启动与配置

需要 Linux / WSL、Node.js 24+、tmux 3.x、OpenSSH 和 util-linux 的 `flock`。

```bash
npm ci
npm run build
node dist/cli.js start
```

打开 **http://127.0.0.1:8765**。网页仅监听本机，无登录或访问令牌，并校验请求来源。`serve` 前台启动，`stop` 停止后台并保留 SSH；CLI / MCP 也会自动启动后台。启动失败时检查私有状态目录的 `daemon.log`。安装命令入口后可用 `bastion-bridge` 代替 `node dist/cli.js`。

首次启动生成空配置。可在顶部“系统配置”中管理堡垒机和后台设置，在左侧“添加资产”或每项资产右侧“配置”中添加、编辑或删除服务器，修改 IP、账号及所属堡垒机等字段；保存后自动刷新列表。已连接服务器的连接参数可直接保存，供下次连接使用；删除或重命名已连接服务器前须先关闭对应连接，网页端口修改后须重启后台。也可参照 [config.example.json](config.example.json) 在私有配置中填写堡垒机和资产。示例不会自动加载，也不要覆盖已有配置。

| 内容                     | 默认位置                                   |
| ------------------------ | ------------------------------------------ |
| 连接配置                 | `~/.config/bastion-bridge/config.json`     |
| 保存的凭据、SSH 主机记录 | 同目录的 `credentials.json`、`known_hosts` |
| 会话状态、操作结果、日志 | `~/.local/state/bastion-bridge/`           |

支持 `XDG_CONFIG_HOME`、`XDG_STATE_HOME`；`BASTION_BRIDGE_HOME` 可指定独立目录，其下使用 `config/` 和 `state/`。

真实配置、凭据和运行状态应放在仓库外。私有目录权限为 `700`，配置、凭据、操作文件和 Unix socket 为 `600`。密码和验证码通过网页或私有文件输入，不要放进命令行参数；网页不使用 localStorage 保存凭据。

## 网页使用

1. 选择资产，填写堡垒机用户名与密码；勾选“记住”保存到本机私有文件。
2. 点击“连接 / 复用”，提交本次验证码；账号菜单无法自动匹配时人工选择。首次连接须核实 SSH 指纹。
3. 默认只读监控；点击“接管”撤销旧 Agent 令牌后输入命令，回到 Shell 提示符后“释放”。命令面板也需先接管。
4. 多资产可“串行登录”；失败可重试、跳过或取消，成功连接保留。
5. 顶部状态栏单独维护门户会话。点击“门户未登录”填写门户用户名与密码（留空时使用已保存的门户密码），提交短信验证码后即可供 MCP 的 `sftp` 使用；状态栏会显示待验证码、已登录或已过期。

“导入已有连接”发现默认 `bastion-bridge` socket 的终端；其他 socket 用 CLI `import`。导入前核实目标资产，导入保留 SSH。“确认终端可复用”仅在已回到配置的 Shell 提示符时恢复待确认终端。

## Agent：CLI / MCP

默认流程为 `acquire → exec → release`。CLI 和 MCP 的 `acquire` 均接受配置中的资产名或 IPv4。若同一个 IPv4 对应多个资产，请使用资产名。两种输入都按配置中的资产名复用会话。调用 `exec`、`release` 等租约相关操作时，传入 `acquire` 返回的 `session.asset` 和当前 `lease.token`。

```bash
node dist/cli.js acquire 192.0.2.20 # 假设该地址对应配置中的 example-asset
node dist/cli.js exec example-asset 'cd /path/to/app' --lease LEASE_TOKEN --request-id UNIQUE_ID_1
node dist/cli.js exec example-asset 'pwd' --lease LEASE_TOKEN --request-id UNIQUE_ID_2
node dist/cli.js release example-asset --lease LEASE_TOKEN
```

通过 MCP 调用 `acquire` 时，可传入 `purpose`（最多 200 字符）。网页左侧资产列表会在 IP 和用户名下方显示「用途 · 占用会话」。省略时仅显示占用会话，占用结束后该行消失。

`exec` 在当前远端 Bash 中运行，目录、变量和函数持续保留；可选 `--cwd` 修改当前目录。`release` 保留 SSH 和环境。`subshell-exec` / `subshell-batch` 使用独立子 Shell，可自动申请和释放占用，环境修改不传到下一步。交互程序使用 `send/read/key`；完整 CLI 参数见 `node dist/cli.js --help`。

执行结果包含操作 ID、状态、退出码、输出和字节游标；唯一输出帧确定完成，stdout / stderr 合并返回。默认等待 30 秒，最多 60 秒；返回 `running` 后继续等待，长时间闲置时续期：

```bash
node dist/cli.js wait OPERATION_ID --lease LEASE_TOKEN --wait-ms 30000
node dist/cli.js result OPERATION_ID --cursor NEXT_CURSOR
node dist/cli.js renew example-asset --lease LEASE_TOKEN
```

重试同一请求须保留 `requestId`，只查询原操作；结果游标使用返回值，不能用文本长度代替。结果为 `unknown` 时不要自动重跑。提示符只用于确认终端可复用；占用超时会中断并检查提示符，不能确认时等待网页处理。默认占用 300 秒，可配置 `leaseSeconds`；特殊 Shell 提示符可配置资产的 `promptPattern`。

在 MCP 客户端添加 stdio 服务，绝对路径按实际安装位置填写：

```json
{
  "mcpServers": {
    "bastion-bridge": {
      "command": "node",
      "args": ["/path/to/project/dist/mcp.js"]
    }
  }
}
```

工具：`list`、`acquire`、`exec`、`renew`、`release`、`send`、`read`、`key`、`operation_wait`、`operation_read`、`subshell_exec`、`subshell_batch`、`file_transfer`、`sftp`。需要验证码时返回状态和网页地址。升级后重启后台及 MCP 客户端刷新接口；后台停止保留 SSH，未完成操作标为未知，旧令牌失效。网络断开或本机重启后需重新登录。

`list` 返回每个配置资产的名称（`asset`）、IP（`ip`）、登录状态和占用信息；尚未连接的资产也包含 IP。

### MCP 文件传输

`file_transfer` 自动占用并释放资产终端。传入 `asset`（配置 IP 或资产名）、`direction`（`upload` 或 `download`）、`localPath`、`remotePath`。两端路径必须是完整的绝对文件路径，源必须是普通文件。两端需有 Python 3，远端 helper 按版本安装在账号私有目录 `~/.aiterm-transfer/`。

调用等待终态，并返回 `transferId`、`status`、`confirmedBytes`、`checkpointBytes`、`totalBytes`、`sha256`、`elapsedMs` 和 `targetPath`。启用 MCP 进度通知可提前取得 `transferId`。客户端调用上限设为至少 10 分钟。服务端无进展超时为 60 秒，总时限为 9 分钟。上传每块最多 45 KiB，通过与单行命令相同的终端提交路径发送一行 Base64，由远端 Bash 解码后逐块校验 SHA-256。上传需要 Bash 和 `base64`。下载每批 1 MiB。

- 同一调用重试使用同一个可选 `requestId`，可以查询该传输的最新状态。收到 `interrupted` 或 `unknown` 后，使用原路径和 `resumeTransferId` 开始恢复。可为该次恢复使用新的 `requestId`。
- 接收端每 4 MiB 及最后一段保存一个检查点。恢复从 `resumedFrom` 继续。收到 `unknown` 时，恢复会先检查原 ID 对应的提交记录。目标已经提交时返回原文件的结果。
- 接收端使用目标目录内的 `.part` 文件和私有记录。校验完成后原子发布，已存在的目标会被拒绝。目标模式为 `0600 | (源模式 & 0111)`。
- 终端下方的状态栏显示正在上传、正在下载或正在等待 Shell 恢复。获得总大小后显示已确认字节数和总大小。网页接管先取消传输，再等待对应的退出帧和 Shell 提示符。

### MCP 门户 SFTP

`sftp` 通过门户签发的 SFTP 直连通道操作目标机，不占用终端，也不需要 AccessClient。先在网页顶部登录门户（门户密码需单独输入或使用已保存的门户密码，另需短信验证码）；门户会话保存在本机私有目录，过期后状态栏会提示重新登录，工具返回 `PORTAL_LOGIN_REQUIRED`。

门户默认使用 `https://<堡垒机地址>/shterm`。若门户证书只签发给域名，或网页入口与管理地址不同，在“系统配置”中把该堡垒机的“门户地址”改为 `https://门户域名/shterm`；地址与证书不匹配时工具返回 `PORTAL_TLS_MISMATCH`。门户域名会自动加入 `NO_PROXY` 直连访问，避免被环境中的 `HTTPS_PROXY` 拦截。

参数：`asset`（配置 IP 或资产名）、`action`（`upload`、`download`、`list`、`stat`、`mkdir`、`remove`、`rename`）、`remotePath`、`localPath`、`newPath`、`account`、`overwrite`。`upload`/`download` 需要两端路径；`list`/`stat` 只读；`mkdir`/`remove`/`rename` 修改远端。默认拒绝覆盖，覆盖需传 `overwrite=true`。账号默认取资产配置的 `username`，门户列出多个账号时用 `account` 指定。

后台调用门户 `deviceAccess/accessUrl` 取得一次性凭据，再用本机 OpenSSH 的 `sftp` 子进程连接堡垒机的 SFTP 子系统，直接落在目标机。同一资产复用一条常驻 `sftp` 会话并串行执行操作，空闲 120 秒后关闭；会话断开或空闲关闭后，下一次操作重新取一次凭据并重连。单条命令失败只返回该次操作的错误，不自动重试。

SFTP 复用终端已确认的主机指纹：连接前用 `ssh-keyscan` 扫描门户返回的主机，与配置中的指纹比对后写入 `known_hosts`；未确认指纹返回 `SFTP_HOST_KEY_UNVERIFIED`，连接期指纹不符返回 `SFTP_HOST_KEY_MISMATCH`。密码只通过 `SSH_ASKPASS` 环境变量传给 OpenSSH，不出现在命令行和批量脚本里。需要本机安装 `openssh-client`。

`remotePath`/`localPath` 不允许包含通配符 `* ? [ ]`（`sftp` 会自行展开），也不允许换行。下载先写入目标目录内的私有临时文件，完成后原子发布。SFTP 上传和重命名在操作前检查远端目标是否存在，同一目标被其他客户端并发写入时仍可能覆盖。进度按开始和完成两个节点上报。会话中途断开时返回 `SFTP_SESSION_LOST`；上传结果未知，需核实远端文件后再重试。

## 代码结构

- `src/core/manager.ts` 管理 tmux 会话、占用、命令回执和终端传输。
- `src/core/portal-files.ts` 管理门户登录和 SFTP 会话，门户协议和 OpenSSH 进程分别在 `portal.ts` 和 `sftp.ts`。
- `src/server.ts` 提供本机 HTTP 和 Unix socket 服务。CLI 与 MCP 共用 `src/client.ts`，网页终端 WebSocket 在 `src/web-terminal.ts`。
- `web/` 按终端、命令面板、门户对话框和配置表单组织界面。

## 开发与验证

`npm run dev` 启动后台，另一个终端运行 `npm run web:dev`，访问 `http://127.0.0.1:5173`。

```bash
npm run check
npm test
npx playwright install chromium
npm run build && npm run test:web
```

测试使用临时私有状态目录、模拟堡垒机及独立 tmux socket，不连接真实资产。
