import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { ToolError } from '../shared.js';

interface SftpTarget {
  host: string;
  port: number;
  username: string;
  password: string;
  knownHosts: string;
  stateDir: string;
}
export interface SftpProgress {
  phase: 'upload' | 'download';
  transferredBytes: number;
  totalBytes: number | null;
}
export interface SftpOptions {
  signal?: AbortSignal;
  progress?: (progress: SftpProgress) => void;
}
interface SftpSessionOptions {
  /** 空闲多久后关闭常驻会话；0 表示不自动关闭。 */
  idleMs?: number;
}
interface SftpEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'link' | 'other';
  size: number;
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
}

const maxOutputBytes = 16 * 1024 * 1024;
const maxErrorBytes = 1024 * 1024;
const askpassName = 'sftp-askpass.sh';
const idleCloseMs = 120_000;
const startTimeoutMs = 60_000;
const commandTimeoutMs = 540_000;
const closeGraceMs = 300;
const markerPrefix = 'BASTION_SFTP_MARK_';
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const typeBits: Record<string, number> = {
  '-': 0o100000,
  d: 0o040000,
  l: 0o120000,
  c: 0o020000,
  b: 0o060000,
  p: 0o010000,
  s: 0o140000,
};

// sftp expands wildcards in remote paths and in the local source of `put`, so a
// literal path containing glob characters could address a different file.
export function assertBatchPath(value: string, label: string) {
  if (/[\r\n]/.test(value)) throw new ToolError('INVALID_ARGUMENT', `${label}不能包含换行符。`);
  if (/[*?[\]]/.test(value))
    throw new ToolError('SFTP_PATH_UNSUPPORTED', `${label}不能包含通配符 * ? [ ]。`);
}

export function batchQuote(value: string) {
  if (!/[\s"'\\]/.test(value)) return value;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function permissionBits(perm: string) {
  const weights = [0o400, 0o200, 0o100, 0o40, 0o20, 0o10, 0o4, 0o2, 0o1];
  let mode = 0;
  for (let i = 0; i < 9; i++) {
    const flag = perm[i];
    if (flag === 'r' || flag === 'w' || flag === 'x') mode |= weights[i];
    else if (flag === 's') mode |= weights[i] | (i === 2 ? 0o4000 : 0o2000);
    else if (flag === 'S') mode |= i === 2 ? 0o4000 : 0o2000;
    else if (flag === 't') mode |= weights[i] | 0o1000;
    else if (flag === 'T') mode |= 0o1000;
  }
  return mode;
}

function listingTime(month: string, day: number, clock: string, now: Date) {
  const index = months.indexOf(month);
  if (index < 0) return 0;
  if (clock.includes(':')) {
    const [hour, minute] = clock.split(':').map(Number);
    const guess = new Date(now.getFullYear(), index, day, hour, minute);
    // sftp omits the year for recent files, which are all within the last year.
    if (guess.getTime() > now.getTime() + 86_400_000) guess.setFullYear(guess.getFullYear() - 1);
    return guess.getTime();
  }
  return new Date(Number(clock), index, day).getTime();
}

export function parseLongListing(text: string, now = new Date()) {
  const entries: Omit<SftpEntry, 'path'>[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    // drwxr-xr-x  2 1000  1000  4096 Dec  2 09:42 name
    const match =
      /^([-dlbcps])([-rwxsStT]{9})\+?\s+(\d+|\?)\s+(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{1,2}:\d{2}|\d{4}) (.*)$/.exec(
        line,
      );
    if (!match) continue;
    const [, kind, perm, , uid, gid, size, month, day, clock, name] = match;
    const type =
      kind === '-' ? 'file' : kind === 'd' ? 'directory' : kind === 'l' ? 'link' : 'other';
    entries.push({
      name,
      type,
      size: Number(size),
      mode: (typeBits[kind] ?? 0) | permissionBits(perm),
      uid: Number(uid),
      gid: Number(gid),
      mtime: listingTime(month, Number(day), clock, now),
    });
  }
  return entries;
}

function firstLine(text: string) {
  const line = text
    .split('\n')
    .map((item) => item.trim())
    .find((item) => item && !item.startsWith('sftp>'));
  return line ? line.slice(0, 300) : undefined;
}

export function sftpFailure(stderr: string, fallback: string) {
  const detail = firstLine(stderr);
  const fail = (code: string, message: string) =>
    new ToolError(code, message, detail ? { detail } : undefined);
  if (/Host key verification failed/i.test(stderr))
    return fail('SFTP_HOST_KEY_MISMATCH', '堡垒机 SSH 主机密钥与已确认的指纹不一致。');
  if (/Permission denied \(/i.test(stderr) || /Authentication failed/i.test(stderr))
    return fail('SFTP_AUTH_FAILED', 'SFTP 认证失败，门户访问凭据可能已失效，请重试。');
  if (/No such file|not found/i.test(stderr)) return fail('SFTP_NOT_FOUND', '远端路径不存在。');
  if (/Permission denied/i.test(stderr)) return fail('SFTP_PERMISSION', '远端权限不足。');
  if (/not a directory/i.test(stderr)) return fail('SFTP_NOT_DIR', '远端路径不是目录。');
  if (/Is a directory/i.test(stderr)) return fail('SFTP_IS_DIR', '远端路径是目录。');
  if (/No space left/i.test(stderr)) return fail('SFTP_NO_SPACE', '远端磁盘空间不足。');
  if (/Connection (refused|timed out|closed|reset)|Couldn't read packet|kex_exchange/i.test(stderr))
    return fail('SFTP_CONNECT_FAILED', '无法建立 SFTP 连接。');
  return fail('SFTP_FAILED', fallback);
}

function ensureAskpass(stateDir: string) {
  const file = path.join(stateDir, askpassName);
  const script = '#!/bin/sh\nprintf \'%s\\n\' "$BASTION_BRIDGE_SFTP_PASSWORD"\n';
  let current = '';
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {}
  if (current !== script) fs.writeFileSync(file, script, { mode: 0o700 });
  fs.chmodSync(file, 0o700);
  return file;
}

type Pending = {
  out: string;
  err: string;
  fallback: string;
  handshake: boolean;
  stdout: string;
  stderr: string;
  gotOut: boolean;
  gotErr: boolean;
  timer?: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (output: string) => void;
  reject: (error: Error) => void;
};

// 一条常驻的 `sftp -b -` 进程。命令逐条写入 stdin，每条命令后跟两个本地
// 标记（stdout/stderr 各一个）；两个标记都到达才算完成。批量模式默认遇错
// 退出，所有命令加 `-` 前缀以隔离失败：远端错误留在 stderr，会话继续可用。
export class SftpClient {
  private child?: ChildProcessWithoutNullStreams;
  private chain: Promise<unknown> = Promise.resolve();
  private pending?: Pending;
  private stdoutBuffer = '';
  private stderrBuffer = '';
  private idleTimer?: NodeJS.Timeout;
  private closed = false;
  private readonly idleMs: number;

  constructor(
    private readonly target: SftpTarget,
    options: SftpSessionOptions = {},
  ) {
    this.idleMs = options.idleMs ?? idleCloseMs;
  }

  /** 会话已断开或已关闭时为 false；管理器据此决定是否重新取凭据。 */
  get alive() {
    return !this.closed;
  }

  async stat(remote: string, options: SftpOptions = {}): Promise<SftpEntry> {
    assertBatchPath(remote, 'remotePath');
    const parent = path.posix.dirname(remote);
    const name = remote === '/' ? '.' : path.posix.basename(remote);
    const entries = await this.listRaw(parent, options);
    const entry = entries.find((item) => item.name === name);
    if (!entry) throw new ToolError('SFTP_NOT_FOUND', '远端路径不存在。');
    return { ...entry, name: remote === '/' ? '/' : entry.name, path: remote };
  }

  async list(remote: string, options: SftpOptions = {}) {
    assertBatchPath(remote, 'remotePath');
    const entries = await this.listRaw(remote, options);
    return entries
      .filter(({ name }) => name !== '.' && name !== '..')
      .sort(
        (a, b) =>
          Number(b.type === 'directory') - Number(a.type === 'directory') ||
          a.name.localeCompare(b.name),
      );
  }

  async mkdir(remote: string, options: SftpOptions = {}) {
    assertBatchPath(remote, 'remotePath');
    await this.run(`mkdir ${batchQuote(remote)}`, options, '创建远端目录失败。');
  }

  async remove(remote: string, options: SftpOptions = {}) {
    const entry = await this.stat(remote, options);
    const command = entry.type === 'directory' ? 'rmdir' : 'rm';
    await this.run(`${command} ${batchQuote(remote)}`, options, '删除远端路径失败。');
  }

  async rename(from: string, to: string, overwrite = false, options: SftpOptions = {}) {
    assertBatchPath(from, 'remotePath');
    assertBatchPath(to, 'newPath');
    // shortcut: OpenSSH only checks first; atomic no-clobber needs a different SFTP primitive.
    if (!overwrite && (await this.find(to, options)))
      throw new ToolError('SFTP_EXISTS', '目标路径已存在；如确需覆盖请传 overwrite=true。');
    await this.run(`rename ${batchQuote(from)} ${batchQuote(to)}`, options, '重命名远端路径失败。');
  }

  async upload(local: string, remote: string, overwrite: boolean, options: SftpOptions = {}) {
    const stat = fs.statSync(local, { throwIfNoEntry: false });
    if (!stat?.isFile())
      throw new ToolError('LOCAL_FILE_MISSING', '本地文件不存在或不是普通文件。');
    assertBatchPath(local, 'localPath');
    assertBatchPath(remote, 'remotePath');
    // shortcut: OpenSSH put lacks exclusive create; use terminal transfer when atomic no-clobber is required.
    const target = await this.find(remote, options);
    if (target && !overwrite)
      throw new ToolError('SFTP_EXISTS', '远端文件已存在；如确需覆盖请传 overwrite=true。');
    if (target && target.type !== 'file')
      throw new ToolError('SFTP_NOT_FILE', '远端目标不是普通文件。');
    options.progress?.({ phase: 'upload', transferredBytes: 0, totalBytes: stat.size });
    await this.run(`put ${batchQuote(local)} ${batchQuote(remote)}`, options, '上传文件失败。');
    options.progress?.({ phase: 'upload', transferredBytes: stat.size, totalBytes: stat.size });
    return stat.size;
  }

  async download(remote: string, local: string, overwrite: boolean, options: SftpOptions = {}) {
    assertBatchPath(local, 'localPath');
    const localStat = fs.lstatSync(local, { throwIfNoEntry: false });
    if (localStat?.isDirectory())
      throw new ToolError('LOCAL_IS_DIR', '本地目标路径是目录，请指定文件名。');
    if (localStat && !overwrite)
      throw new ToolError('SFTP_EXISTS', '本地文件已存在；如确需覆盖请传 overwrite=true。');
    const parent = path.dirname(local);
    if (!fs.statSync(parent, { throwIfNoEntry: false })?.isDirectory())
      throw new ToolError('LOCAL_DIR_MISSING', '本地目标目录不存在。');
    const entry = await this.stat(remote, options);
    if (entry.type === 'directory') throw new ToolError('SFTP_IS_DIR', '远端路径是目录。');
    const total = entry.type === 'link' ? null : entry.size;
    const staging = fs.mkdtempSync(path.join(parent, '.bastion-sftp-'));
    const temp = path.join(staging, 'download');
    try {
      fs.writeFileSync(temp, '', { mode: 0o600 });
      options.progress?.({ phase: 'download', transferredBytes: 0, totalBytes: total });
      await this.run(`get ${batchQuote(remote)} ${batchQuote(temp)}`, options, '下载文件失败。');
      const bytes = fs.statSync(temp).size;
      if (overwrite) fs.renameSync(temp, local);
      else {
        try {
          fs.linkSync(temp, local);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          throw new ToolError('SFTP_EXISTS', '本地文件已存在；如确需覆盖请传 overwrite=true。');
        }
      }
      options.progress?.({ phase: 'download', transferredBytes: bytes, totalBytes: bytes });
      return bytes;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  close() {
    this.closed = true;
    this.disarmIdle();
    this.takePending()?.reject(this.sessionLost());
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    child.stdin.end();
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), closeGraceMs);
    timer.unref();
    child.once('close', () => clearTimeout(timer));
  }

  private async find(remote: string, options: SftpOptions) {
    try {
      return await this.stat(remote, options);
    } catch (error) {
      if (error instanceof ToolError && error.code === 'SFTP_NOT_FOUND') return undefined;
      throw error;
    }
  }

  private async listRaw(remote: string, options: SftpOptions) {
    const output = await this.run(`ls -aln ${batchQuote(remote)}`, options, '读取远端目录失败。');
    // sftp prints full paths when it is given a directory, so strip the prefix.
    const prefix = remote === '/' ? '/' : `${remote}/`;
    return parseLongListing(output).map((entry) => {
      let name = entry.name.startsWith(prefix) ? entry.name.slice(prefix.length) : entry.name;
      if (name.startsWith('/')) name = path.posix.basename(name);
      const entryPath = entry.name.startsWith('/')
        ? entry.name
        : remote === '/'
          ? `/${name}`
          : `${remote}/${name}`;
      return { ...entry, name, path: entryPath };
    });
  }

  private args() {
    return [
      // sftp appends -oBatchMode=yes for -b, and ssh keeps the first value it
      // sees, so this override has to come before the batch flag.
      '-o',
      'BatchMode=no',
      '-F',
      '/dev/null',
      '-b',
      '-',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'UpdateHostKeys=no',
      '-o',
      'GlobalKnownHostsFile=/dev/null',
      '-o',
      `UserKnownHostsFile=${this.target.knownHosts}`,
      '-o',
      'ConnectTimeout=20',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'PubkeyAuthentication=no',
      '-o',
      'PreferredAuthentications=password',
      '-o',
      'NumberOfPasswordPrompts=1',
      '-o',
      'LogLevel=ERROR',
      '-P',
      String(this.target.port),
      '--',
      `${this.target.username}@${this.target.host}`,
    ];
  }

  private run(command: string, options: SftpOptions, fallback: string) {
    const next = this.chain.catch(() => {}).then(() => this.execute(command, options, fallback));
    this.chain = next;
    return next;
  }

  private async execute(command: string, options: SftpOptions, fallback: string) {
    if (this.closed) throw this.sessionLost();
    options.signal?.throwIfAborted();
    if (!this.child) await this.startSession(options);
    options.signal?.throwIfAborted();
    if (this.closed) throw this.sessionLost();
    return this.issue(command, options, fallback);
  }

  private startSession(options: SftpOptions) {
    const askpass = ensureAskpass(this.target.stateDir);
    const child = spawn('sftp', this.args(), {
      stdio: ['pipe', 'pipe', 'pipe'],
      // The portal password reaches the askpass helper through its environment;
      // it is never part of sftp's command line or the batch script.
      env: {
        ...process.env,
        LC_ALL: 'C.UTF-8',
        SSH_ASKPASS: askpass,
        SSH_ASKPASS_REQUIRE: 'force',
        BASTION_BRIDGE_SFTP_PASSWORD: this.target.password,
      },
    });
    this.child = child;
    this.stdoutBuffer = '';
    this.stderrBuffer = '';
    child.stdin.on('error', () => {
      if (this.child === child) this.fail(this.sessionLost());
    });
    child.stdout.setEncoding('utf8').on('data', (text: string) => this.onOutput(text, false));
    child.stderr.setEncoding('utf8').on('data', (text: string) => this.onOutput(text, true));
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (this.child !== child) return;
      this.fail(
        error.code === 'ENOENT'
          ? new ToolError('SFTP_UNAVAILABLE', '未找到 sftp 命令，请先安装 openssh-client。')
          : new ToolError('SFTP_FAILED', '无法启动 SFTP 传输进程。'),
      );
    });
    child.on('close', () => {
      if (this.child === child) this.onExit();
    });
    return this.issue(undefined, options, '无法建立 SFTP 会话。');
  }

  private issue(command: string | undefined, options: SftpOptions, fallback: string) {
    const handshake = command === undefined;
    return new Promise<string>((resolve, reject) => {
      const token = randomBytes(8).toString('hex');
      const pending: Pending = {
        out: `${markerPrefix}O_${token}`,
        err: `${markerPrefix}E_${token}`,
        fallback,
        handshake,
        stdout: '',
        stderr: '',
        gotOut: false,
        gotErr: false,
        resolve,
        reject,
      };
      this.pending = pending;
      this.stdoutBuffer = '';
      this.stderrBuffer = '';
      this.disarmIdle();
      if (options.signal) {
        pending.signal = options.signal;
        pending.onAbort = () => {
          if (this.pending === pending)
            this.fail(new ToolError('CANCELLED', '操作已取消；请核实远端状态。'));
        };
        options.signal.addEventListener('abort', pending.onAbort, { once: true });
      }
      pending.timer = setTimeout(
        () => {
          if (this.pending !== pending) return;
          this.fail(
            handshake
              ? new ToolError('SFTP_CONNECT_FAILED', '连接 SFTP 会话超时，请检查网络。')
              : new ToolError('SFTP_TIMEOUT', 'SFTP 操作超时，结果未知；请核实远端状态。'),
          );
        },
        handshake ? startTimeoutMs : commandTimeoutMs,
      );
      pending.timer.unref();
      const lines = [`-!echo ${pending.out}`, `-!echo ${pending.err} >&2`];
      if (command !== undefined) lines.unshift(`-${command}`);
      const stdin = this.child?.stdin;
      if (!stdin || stdin.destroyed) this.fail(this.sessionLost());
      else stdin.write(lines.join('\n') + '\n');
    });
  }

  private onOutput(text: string, isError: boolean) {
    const pending = this.pending;
    if (!pending) return;
    if (isError) {
      if (pending.gotErr) return;
      this.stderrBuffer += text;
      if (this.stderrBuffer.length > maxErrorBytes) {
        this.fail(new ToolError('SFTP_FAILED', '远端返回的错误信息过长，已关闭会话。'));
        return;
      }
    } else {
      if (pending.gotOut) return;
      this.stdoutBuffer += text;
      if (this.stdoutBuffer.length > maxOutputBytes) {
        this.fail(new ToolError('SFTP_OUTPUT_TOO_LARGE', '远端返回的数据过大，请缩小目录范围。'));
        return;
      }
    }
    if (!isError && !pending.gotOut) {
      const index = ('\n' + this.stdoutBuffer).indexOf(`\n${pending.out}\n`);
      if (index < 0) return;
      pending.stdout = this.stdoutBuffer.slice(0, index);
      this.stdoutBuffer = '';
      pending.gotOut = true;
      this.complete(pending);
      return;
    }
    if (isError && !pending.gotErr) {
      const index = this.stderrBuffer.indexOf(`${pending.err}\n`);
      if (index < 0) return;
      pending.stderr = this.stderrBuffer.slice(0, index);
      this.stderrBuffer = '';
      pending.gotErr = true;
      this.complete(pending);
    }
  }

  private complete(pending: Pending) {
    if (!pending.gotOut || !pending.gotErr || this.pending !== pending) return;
    this.takePending();
    if (!pending.handshake && pending.stderr.trim()) {
      pending.reject(sftpFailure(pending.stderr, pending.fallback));
    } else {
      pending.resolve(pending.stdout);
    }
    this.armIdle();
  }

  private takePending() {
    const pending = this.pending;
    this.pending = undefined;
    if (pending?.timer) clearTimeout(pending.timer);
    if (pending?.onAbort) pending.signal?.removeEventListener('abort', pending.onAbort);
    return pending;
  }

  private fail(error: Error) {
    this.takePending()?.reject(error);
    this.close();
  }

  private onExit() {
    this.child = undefined;
    const pending = this.pending;
    const stderr = pending?.stderr || this.stderrBuffer;
    this.fail(
      pending?.handshake && stderr.trim()
        ? sftpFailure(stderr, pending.fallback)
        : this.sessionLost(),
    );
  }

  private sessionLost() {
    return new ToolError(
      'SFTP_SESSION_LOST',
      'SFTP 会话已断开，操作结果未知；请核实远端状态后重试。',
    );
  }

  private armIdle() {
    this.disarmIdle();
    if (this.closed || this.idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      this.close();
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private disarmIdle() {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }
}
