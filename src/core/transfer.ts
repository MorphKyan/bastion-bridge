import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { shellQuote } from './framing.js';
import { ToolError } from '../shared.js';

const KiB = 1024;
const checkpointSize = 4096 * KiB;
export const transferIdleMs = 60_000;
export const transferTotalMs = 540_000;
const launcher = fs.readFileSync(new URL('./transfer-launcher.py', import.meta.url), 'utf8');
const workerPath = fileURLToPath(new URL('./transfer-worker.py', import.meta.url));
const worker = fs.readFileSync(workerPath);
const version = createHash('sha256').update(worker).digest('hex');
const bootstrap = deflateSync(launcher).toString('base64');
const digest = /^[a-f0-9]{64}$/;

export interface TransferArgs {
  asset: string;
  direction: 'upload' | 'download';
  localPath: string;
  remotePath: string;
  requestId?: string;
  resumeTransferId?: string;
}
export interface TransferResult {
  transferId: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown';
  confirmedBytes: number;
  checkpointBytes: number;
  resumedFrom: number;
  totalBytes: number | null;
  sha256: string | null;
  elapsedMs: number;
  targetPath: string;
  code?: string;
}
export interface TransferRecord {
  result: TransferResult;
  signature: string;
  account?: string;
  asset: string;
  requests: string[];
  commitPending: boolean;
  terminalUnconfirmed: boolean;
}
export interface TransferOptions {
  signal?: AbortSignal;
  progress?: (result: TransferResult) => void;
}
type Frame = Record<string, unknown> & { type: string };
type Write = (text: string | Buffer) => Promise<void>;

export const transferPrefix = '\x1bP+AITERM1:';
const transferEnd = '\x1b\\';

function protocol(condition: unknown): asserts condition {
  if (!condition) throw new ToolError('PROTOCOL_ERROR', '文件传输协议校验失败。');
}
function bytes(value: unknown): asserts value is number {
  protocol(Number.isSafeInteger(value) && (value as number) >= 0);
}
function hash(value: unknown): asserts value is string {
  protocol(typeof value === 'string' && digest.test(value));
}

// Relay one acknowledged batch at a time. Tmux receives the DCS bytes through
// control mode while its terminal renderer ignores them.
export class TransferPeer {
  exited = false;
  private pending = '';
  private frames: string[] = [];
  private queuedBytes = 0;
  private wake?: () => void;
  private failure?: Error;
  constructor(
    private readonly signal: AbortSignal,
    private readonly activity: () => void,
    readonly write: Write,
    readonly nonce = randomUUID().replaceAll('-', ''),
  ) {}

  push(text: string) {
    this.pending += text;
    const start = transferPrefix + this.nonce + ':';
    let index: number;
    while ((index = this.pending.indexOf(start)) !== -1) {
      const end = this.pending.indexOf(transferEnd, index + start.length);
      if (end < 0) {
        if (this.pending.length - index > start.length + 8192)
          return this.fail(new ToolError('PROTOCOL_ERROR', '文件传输帧过长。'));
        this.pending = this.pending.slice(index);
        return;
      }
      const frame = this.pending.slice(index + start.length, end);
      this.pending = this.pending.slice(end + transferEnd.length);
      if (frame === '{"type":"exit"}') {
        this.exited = true;
        this.fail(new ToolError('REMOTE_HELPER_EXITED', '文件传输进程已退出。'));
        continue;
      }
      if (this.failure || this.signal.aborted) continue;
      this.activity();
      if (frame === '{"type":"receiving"}') continue;
      this.frames.push(frame);
      this.queuedBytes += frame.length + 1;
      if (this.queuedBytes > 2 * 1024 * KiB)
        return this.fail(new ToolError('PROTOCOL_ERROR', '文件传输批次过大。'));
      this.wake?.();
    }
    this.pending = this.pending.slice(1 - start.length);
  }

  fail(error: Error) {
    this.failure ??= error;
    this.wake?.();
  }

  private async next() {
    while (!this.frames.length) {
      this.signal.throwIfAborted();
      if (this.failure) throw this.failure;
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.signal.removeEventListener('abort', wake);
          this.wake = undefined;
          resolve();
        };
        this.wake = wake;
        this.signal.addEventListener('abort', wake, { once: true });
      });
    }
    this.signal.throwIfAborted();
    const frame = this.frames.shift()!;
    this.queuedBytes -= frame.length + 1;
    return frame;
  }

  private parse(text: string, ...types: string[]): Frame {
    let frame: Frame;
    try {
      frame = JSON.parse(text);
    } catch {
      throw new ToolError('PROTOCOL_ERROR', '文件传输协议校验失败。');
    }
    if (frame?.type === 'error') {
      const code = frame.code;
      protocol(typeof code === 'string' && /^[A-Z_]+$/.test(code));
      throw new ToolError(code, '文件传输端返回错误。');
    }
    protocol(frame && types.includes(frame.type));
    return frame;
  }

  async read(...types: string[]) {
    return this.parse(await this.next(), ...types);
  }

  async batch(offset: number, size: number, upload = false) {
    const lines: string[] = [];
    let encoded = 0;
    while (true) {
      const line = await this.next();
      if (!line.startsWith('D')) {
        protocol(this.parse(line, 'batch').offset === offset + size);
        break;
      }
      protocol(/^D[A-Za-z0-9+/]{1,1024}={0,2}$/.test(line));
      encoded += line.length;
      protocol(encoded <= Math.ceil(size / 3) * 4 + Math.ceil(size / 768) + 4);
      lines.push(line);
    }
    if (upload) {
      const block = Buffer.concat(lines.map((line) => Buffer.from(line.slice(1), 'base64')));
      protocol(block.length === size);
      const sha256 = createHash('sha256').update(block).digest('hex');
      return Buffer.concat([Buffer.from(JSON.stringify({ type: 'chunk', sha256 }) + '\n'), block]);
    }
    lines.push(JSON.stringify({ type: 'batch', offset: offset + size }), '');
    return lines.join('\n');
  }

  send(type: string, data = {}) {
    return this.write(JSON.stringify({ type, ...data }) + '\n');
  }

  async configure(id: string, path: string, send: boolean, batch: number, binary = false) {
    await this.read('configure');
    await this.write(JSON.stringify({ id, path, send, batch, binary }) + '\n');
    const frame = await this.read('install', 'ready');
    if (frame.type === 'install') {
      const lines = [];
      for (let i = 0; i < worker.length; i += 768)
        lines.push(worker.subarray(i, i + 768).toString('base64'));
      await this.write([...lines, 'END', ''].join('\n'));
      await this.read('ready');
    }
  }
}

export function launchTransfer(peer: TransferPeer, upload: boolean) {
  const command =
    'import zlib,base64;exec(zlib.decompress(base64.b64decode(' + JSON.stringify(bootstrap) + ')))';
  const launch = ['command python3 -I -u -c', shellQuote(command), peer.nonce, version].join(' ');
  // Readline accepts a full upload block as one line without echoing it or saving it to history.
  const receive = upload
    ? `(trap 'exit 0' INT; exec {fd}> >(${launch}); pid=$!; trap 'exec {fd}>&-; wait "$pid"' EXIT; while IFS= builtin read -ers -t 65 line && [[ -n $line ]]; do builtin printf %s "$line" | command base64 -d >&"$fd" || break; done)`
    : launch;
  return (
    receive + `; builtin printf '\\033P+AITERM1:%s:%s\\033\\134' '${peer.nonce}' '{"type":"exit"}'`
  );
}

export async function relayTransfer(
  args: TransferArgs,
  record: TransferRecord,
  remote: TransferPeer,
  signal: AbortSignal,
  activity: () => void,
  save: () => void,
  progress: () => void,
) {
  const { result } = record;
  const upload = args.direction === 'upload';
  const batchSize = (upload ? 45 : 1024) * KiB;
  const nonce = randomUUID().replaceAll('-', '');
  const localChild = spawn(
    'python3',
    [
      '-I',
      '-u',
      fileURLToPath(new URL('./transfer-launcher.py', import.meta.url)),
      nonce,
      version,
      workerPath,
    ],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  );
  const closed = new Promise<void>((resolve) => localChild.once('close', () => resolve()));
  const local = new TransferPeer(
    signal,
    activity,
    (text) =>
      new Promise<void>((resolve, reject) => {
        signal.throwIfAborted();
        localChild.stdin.write(text, (error) => (error ? reject(error) : resolve()));
      }),
    nonce,
  );
  localChild.stdout.setEncoding('utf8').on('data', (text) => local.push(text));
  const lost = () => local.fail(new ToolError('LOCAL_HELPER_LOST', '本机文件传输进程已退出。'));
  localChild.once('error', lost);
  localChild.stdout.once('end', lost);
  localChild.stdin.on('error', lost);
  try {
    await Promise.all([
      local.configure(result.transferId, args.localPath, upload, batchSize),
      remote.configure(result.transferId, args.remotePath, !upload, batchSize, upload),
    ]);
    const [source, target] = upload ? [local, remote] : [remote, local];
    let available = await target.read('available', 'done');
    if (available.type === 'available') {
      await source.send('open');
      const meta = await source.read('meta');
      const { size, mode, source: identity } = meta;
      bytes(size);
      protocol(
        typeof mode === 'number' &&
          Number.isInteger(mode) &&
          mode >= 0 &&
          mode <= 0o111 &&
          (mode & ~0o111) === 0,
      );
      protocol(
        Array.isArray(identity) &&
          identity.length === 6 &&
          identity.every((v) => typeof v === 'string' && /^-?\d{1,30}$/.test(v)),
      );
      result.totalBytes = size;
      progress();
      await target.send('meta', { size, mode, source: identity });
      const resume = await target.read('resume');
      const offset = resume.offset;
      bytes(offset);
      hash(resume.sha256);
      protocol(offset <= size && (offset === size || offset % checkpointSize === 0));
      await source.send('start', { offset, sha256: resume.sha256 });
      protocol((await source.read('started')).offset === offset);
      record.commitPending = false;
      result.confirmedBytes = result.checkpointBytes = result.resumedFrom = offset;
      save();
      progress();
      while (result.confirmedBytes < size) {
        const start = result.confirmedBytes;
        const length = Math.min(batchSize, size - start, checkpointSize - (start % checkpointSize));
        await source.send('next');
        await target.write(await source.batch(start, length, upload));
        const ack = await target.read('ack');
        protocol(ack.offset === start + length);
        const checkpoint =
          ack.offset % checkpointSize === 0 || ack.offset === size
            ? ack.offset
            : result.checkpointBytes;
        protocol(ack.checkpoint === checkpoint);
        result.confirmedBytes = ack.offset;
        if (result.checkpointBytes !== checkpoint) {
          result.checkpointBytes = checkpoint;
          save();
        }
        progress();
      }
      await source.send('finish');
      const { sha256 } = await source.read('digest');
      hash(sha256);
      result.sha256 = sha256;
      record.commitPending = true;
      save();
      await target.send('commit', { sha256 });
      try {
        available = await target.read('done');
      } catch (error) {
        // The receiver can reject these before publication. Other failures may
        // have happened after linking the target and need journal reconciliation.
        if (
          error instanceof ToolError &&
          ['CHECKSUM_MISMATCH', 'TARGET_EXISTS'].includes(error.code)
        )
          record.commitPending = false;
        throw error;
      }
    } else {
      await source.send('skip');
    }
    const { size, sha256 } = available;
    bytes(size);
    hash(sha256);
    protocol(result.totalBytes === null || result.totalBytes === size);
    protocol(result.sha256 === null || result.sha256 === sha256);
    result.confirmedBytes = result.checkpointBytes = result.totalBytes = size;
    result.sha256 = sha256;
    record.commitPending = false;
  } finally {
    localChild.stdin.destroy();
    if (localChild.exitCode === null && localChild.signalCode === null) localChild.kill();
    await closed;
  }
}
