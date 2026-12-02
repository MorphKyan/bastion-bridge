import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { eventually, localFixture } from './helpers.js';
import type { ActionArgs } from '../src/actions.js';
import type { TransferResult } from '../src/core/transfer.js';

type TransferArgs = ActionArgs<'file_transfer'>;

const MiB = 1024 * 1024;
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

test('isolated tmux transfers both directions, empty files, and execution bits', async (t) => {
  const f = await localFixture();
  t.after(f.cleanup);
  const terminal: string[] = [];
  f.manager.on('output', (_asset, text) => terminal.push(text));
  for (const [direction, mode, size] of [
    ['upload', 0o644, MiB + 7],
    ['download', 0o755, MiB + 11],
    ['upload', 0o710, 0],
    ['download', 0o644, 0],
  ] as const) {
    const localPath = path.join(f.root, `local ${mode}-${size}-${direction} '文件`);
    const remotePath = path.join(f.root, `remote ${mode}-${size}-${direction} '文件`);
    const [source, target] =
      direction === 'upload' ? [localPath, remotePath] : [remotePath, localPath];
    const input = randomBytes(size);
    fs.writeFileSync(source, input);
    fs.chmodSync(source, mode);
    const request: TransferArgs = {
      asset: '127.0.0.1',
      direction,
      localPath,
      remotePath,
      requestId: target,
    };
    const result = (await f.manager.transfer(request, 'test')) as TransferResult;
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(result.sha256, sha(input));
    assert.equal(result.confirmedBytes, size);
    assert.equal(result.checkpointBytes, size);
    assert.equal(result.targetPath, target);
    assert.deepEqual(fs.readFileSync(target), input);
    assert.equal(fs.statSync(target).mode & 0o777, 0o600 | (mode & 0o111));
    assert.deepEqual(await f.manager.transfer(request, 'replay'), result);
    const duplicate = (await f.manager.transfer(
      { ...request, requestId: undefined },
      'test',
    )) as TransferResult;
    assert.equal(duplicate.status, 'failed', JSON.stringify(duplicate));
    assert.equal(duplicate.code, 'TARGET_EXISTS');
    assert.equal(f.manager.list()[0].lease, undefined);
    assert.equal(f.manager.list()[0].status, 'ready');
  }
  assert.deepEqual(terminal, []);
  assert.doesNotMatch(await f.manager.snapshot('local-test'), /\+AITERM1:[0-9a-f]{32}:D/);
});

test('takeover waits for recovery and resume validates a durable checkpoint', async (t) => {
  const f = await localFixture();
  t.after(f.cleanup);
  const localPath = path.join(f.root, 'source');
  const remotePath = path.join(f.root, 'target');
  const input = randomBytes(5 * MiB + 1);
  fs.writeFileSync(localPath, input, { mode: 0o710 });
  const args: TransferArgs = { asset: 'local-test', direction: 'upload', localPath, remotePath };
  let takeover: ReturnType<typeof f.manager.takeover> | undefined;
  const interrupted = (await f.manager.transfer(args, 'test', {
    progress: (value) => {
      if (value.confirmedBytes >= 4 * MiB && !takeover)
        takeover = f.manager.takeover('local-test', 'browser');
    },
  })) as TransferResult;
  assert.equal(interrupted.status, 'interrupted', JSON.stringify(interrupted));
  assert.equal(interrupted.code, 'TAKEOVER');
  assert.equal(interrupted.checkpointBytes, 4 * MiB);
  assert.equal(fs.existsSync(remotePath), false);
  const human = await takeover!;
  await f.manager.release('local-test', human.lease.token);
  const part = path.join(f.root, '.aiterm-' + interrupted.transferId + '.part');
  fs.appendFileSync(part, 'unconfirmed tail');
  const resumed = (await f.manager.transfer(
    { ...args, resumeTransferId: interrupted.transferId },
    'test',
  )) as TransferResult;
  assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
  assert.equal(resumed.resumedFrom, 4 * MiB);
  assert.equal(resumed.sha256, sha(input));
  assert.deepEqual(fs.readFileSync(remotePath), input);
  assert.equal(fs.statSync(remotePath).mode & 0o777, 0o710);
});

test('upload uses single-line terminal submission and keeps an existing pane pipe', async (t) => {
  const f = await localFixture();
  t.after(f.cleanup);
  const binding = f.manager.sessions.get('local-test')!.binding!;
  const tmux = (...args: string[]) =>
    execFileSync('tmux', ['-L', f.socket, ...args], { encoding: 'utf8' });
  tmux('pipe-pane', '-O', '-t', binding.pane, 'exec cat >/dev/null');
  const localPath = path.join(f.root, 'source');
  const remotePath = path.join(f.root, 'target');
  const content = randomBytes(100 * 1024);
  const blockSizes: number[] = [];
  let uploadSample = '';
  const send = f.terminal.send.bind(f.terminal);
  f.terminal.send = (pane, text, options) => {
    if (/^[A-Za-z0-9+/]+=*$/.test(text)) {
      assert.deepEqual(options, { submit: true });
      const bytes = Buffer.from(text, 'base64');
      const newline = bytes.indexOf(10);
      if (bytes.subarray(0, newline).toString().startsWith('{"type":"chunk",')) {
        blockSizes.push(bytes.length - newline - 1);
        uploadSample ||= text.slice(120, 220);
      }
    }
    return send(pane, text, options);
  };
  fs.writeFileSync(localPath, content);
  const result = (await f.manager.transfer(
    { asset: 'local-test', direction: 'upload', localPath, remotePath },
    'test',
  )) as TransferResult;
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.deepEqual(fs.readFileSync(remotePath), content);
  assert.deepEqual(
    blockSizes,
    [45, 45, 10].map((size) => size * 1024),
  );
  const screen = (await f.terminal.capture(binding)).replace(/\s/g, '');
  assert.ok(uploadSample && !screen.includes(uploadSample));
  assert.equal(tmux('display-message', '-p', '-t', binding.pane, '#{pane_pipe}').trim(), '1');
});

test('cancelling upload waits for the exit frame before releasing the terminal', async (t) => {
  const f = await localFixture();
  t.after(f.cleanup);
  const s = f.manager.sessions.get('local-test')!;
  const bridge = s.bridge!;
  const emit = bridge.emit.bind(bridge);
  let lateExit: string | undefined;
  bridge.emit = (event, ...items) => {
    if (event === 'data' && String(items[0]).includes('"type":"exit"')) {
      lateExit = String(items[0]);
      return true;
    }
    return emit(event, ...items);
  };
  const localPath = path.join(f.root, 'source');
  const remotePath = path.join(f.root, 'target');
  fs.writeFileSync(localPath, randomBytes(100 * 1024));
  const controller = new AbortController();
  const result = (await f.manager.transfer(
    { asset: 'local-test', direction: 'upload', localPath, remotePath },
    'test',
    {
      signal: controller.signal,
      progress: ({ confirmedBytes }) => {
        if (confirmedBytes === 45 * 1024) controller.abort();
      },
    },
  )) as TransferResult;
  assert.equal(result.status, 'interrupted');
  assert.equal(result.code, 'CANCELLED');
  assert.equal(fs.existsSync(remotePath), false);
  assert.equal(
    execFileSync(
      'tmux',
      ['-L', f.socket, 'display-message', '-p', '-t', s.binding!.pane, '#{pane_pipe}'],
      { encoding: 'utf8' },
    ).trim(),
    '0',
  );
  assert.deepEqual(f.manager.list()[0].transfer, { phase: 'recovering' });
  await assert.rejects(f.manager.takeover('local-test', 'browser'), { code: 'TERMINAL_BUSY' });
  assert.ok(lateExit);
  emit('data', lateExit);
  await eventually(
    () => f.manager.list()[0].status,
    (status) => status === 'ready',
  );
  const human = await f.manager.takeover('local-test', 'browser');
  emit('data', lateExit);
  assert.equal(f.manager.list()[0].lease?.kind, 'human');
  await f.manager.release('local-test', human.lease.token);
});

test('content hash mismatch rejects commit and a lost receipt is recovered by transfer ID', async (t) => {
  const f = await localFixture();
  t.after(f.cleanup);
  const localPath = path.join(f.root, 'source');
  const remotePath = path.join(f.root, 'target');
  const content = Buffer.from('user content never appears in progress');
  fs.writeFileSync(localPath, content);
  const args: TransferArgs = { asset: 'local-test', direction: 'upload', localPath, remotePath };
  const send = f.terminal.send.bind(f.terminal);
  f.terminal.send = (binding, text, options) => {
    if (/^[A-Za-z0-9+/]+=*$/.test(text)) {
      const bytes = Buffer.from(text, 'base64');
      const newline = bytes.indexOf(10);
      if (bytes.subarray(0, newline).toString().startsWith('{"type":"chunk",')) {
        bytes[newline + 1] ^= 1;
        text = bytes.toString('base64');
      }
    }
    return send(binding, text, options);
  };
  const bad = (await f.manager.transfer(args, 'test')) as TransferResult;
  assert.equal(bad.status, 'failed', JSON.stringify(bad));
  assert.equal(bad.code, 'CHECKSUM_MISMATCH', JSON.stringify(bad));
  assert.equal(fs.existsSync(remotePath), false);
  f.terminal.send = send;
  const bridge = f.manager.sessions.get('local-test')!.bridge!;
  const push = bridge.emit.bind(bridge);
  let lost = false;
  const controller = new AbortController();
  bridge.emit = (event, ...items) => {
    if (event === 'data' && String(items[0]).includes('"type":"done"') && !lost) {
      lost = true;
      controller.abort();
      items[0] = String(items[0]).replace(
        /\x1bP\+AITERM1:[0-9a-f]+:\{"type":"done"[^\x1b]*\x1b\\/,
        '',
      );
    }
    return push(event, ...items);
  };
  const unknown = (await f.manager.transfer({ ...args, requestId: 'lost' }, 'test', {
    signal: controller.signal,
  })) as TransferResult;
  assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
  assert.deepEqual(fs.readFileSync(remotePath), content);
  const before = fs.statSync(remotePath);
  assert.deepEqual(await f.manager.transfer({ ...args, requestId: 'lost' }, 'test'), unknown);
  const recovered = (await f.manager.transfer(
    { ...args, resumeTransferId: unknown.transferId },
    'test',
  )) as TransferResult;
  assert.equal(recovered.status, 'completed', JSON.stringify(recovered));
  assert.equal(recovered.sha256, sha(content));
  assert.equal(fs.statSync(remotePath).ino, before.ino);
  assert.equal(f.manager.list()[0].status, 'ready');
});
