import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ToolError } from '../src/shared.js';
import {
  SftpClient,
  assertBatchPath,
  batchQuote,
  parseLongListing,
  sftpFailure,
} from '../src/core/sftp.js';
import { eventually } from './helpers.js';
import { fakeSftpProcess } from './sftp-fixture.js';

const now = new Date(2026, 11, 2, 10, 0, 0);

function fakeSession(idleMs?: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-session-'));
  const fake = fakeSftpProcess(root);
  const client = new SftpClient(
    {
      host: '127.0.0.1',
      port: 22,
      username: 'tester',
      password: 'secret',
      knownHosts: path.join(root, 'known_hosts'),
      stateDir: root,
    },
    { idleMs },
  );
  return {
    client,
    root,
    ...fake,
    cleanup() {
      client.close();
      fake.restore();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('batchQuote leaves plain paths untouched and quotes the rest', () => {
  assert.equal(batchQuote('/tmp/file.bin'), '/tmp/file.bin');
  assert.equal(batchQuote('/tmp/my file.bin'), '"/tmp/my file.bin"');
  assert.equal(batchQuote('/tmp/a"b'), '"/tmp/a\\"b"');
  assert.equal(batchQuote('/tmp/a\\b'), '"/tmp/a\\\\b"');
});

test('assertBatchPath rejects newlines and glob characters', () => {
  for (const value of ['/tmp/a\nb', '/tmp/a\rb', '/tmp/*.log', '/tmp/a?.bin', '/tmp/a[1].bin']) {
    assert.throws(
      () => assertBatchPath(value, 'remotePath'),
      (error: unknown) =>
        error instanceof ToolError &&
        ['INVALID_ARGUMENT', 'SFTP_PATH_UNSUPPORTED'].includes(error.code),
    );
  }
  assert.doesNotThrow(() => assertBatchPath('/tmp/report-2026.bin', 'remotePath'));
});

test('parseLongListing reads numeric long listings', () => {
  const output = [
    'sftp> ls -ln /home/mmFast',
    'drwxr-xr-x    2 0        0            4096 Dec  2 09:42 logs dir',
    '-rw-r--r--    1 1000     1001     10485760 Dec  2 09:41 file.bin',
    'lrwxrwxrwx    1 0        0               4 Nov 30  2024 link -> literal',
    '-rwsr-xr-x    1 0        0             100 Jan  5 08:03 setuid.bin',
    'drwxrwxrwx    ? 1103     1103            0 Sep  2 19:51 /home/mmFast/conan',
    'total 12',
    '',
  ].join('\n');
  const entries = parseLongListing(output, now);
  assert.equal(entries.length, 5);
  const [dir, file, link, setuid, unknownLinks] = entries;
  assert.equal(dir.name, 'logs dir');
  assert.equal(dir.type, 'directory');
  assert.equal(dir.mode, 0o040755);
  assert.equal(dir.mtime, new Date(2026, 11, 2, 9, 42).getTime());
  assert.equal(file.name, 'file.bin');
  assert.equal(file.type, 'file');
  assert.equal(file.size, 10485760);
  assert.equal(file.mode, 0o100644);
  assert.equal(file.uid, 1000);
  assert.equal(file.gid, 1001);
  assert.equal(link.name, 'link -> literal');
  assert.equal(link.type, 'link');
  assert.equal(link.size, 4);
  assert.equal(link.mtime, new Date(2024, 10, 30).getTime());
  assert.equal(setuid.mode, 0o104755);
  assert.equal(unknownLinks.name, '/home/mmFast/conan');
  assert.equal(unknownLinks.type, 'directory');
  assert.equal(unknownLinks.uid, 1103);
});

test('parseLongListing treats a future clock time as last year', () => {
  const [entry] = parseLongListing(
    '-rw-r--r--    1 0        0               1 Dec 31 23:59 late.bin',
    now,
  );
  assert.equal(entry.mtime, new Date(2025, 11, 31, 23, 59).getTime());
});

test('sftpFailure maps transport and remote errors', () => {
  const code = (stderr: string) => {
    const error = sftpFailure(stderr, 'fallback');
    assert.ok(error instanceof ToolError);
    return error.code;
  };
  assert.equal(code('Permission denied (password,keyboard-interactive).'), 'SFTP_AUTH_FAILED');
  assert.equal(code('Host key verification failed.'), 'SFTP_HOST_KEY_MISMATCH');
  assert.equal(code('remote open("/tmp/x"): No such file'), 'SFTP_NOT_FOUND');
  assert.equal(code('remote open("/root/x"): Permission denied'), 'SFTP_PERMISSION');
  assert.equal(code("Couldn't read packet: Connection reset by peer"), 'SFTP_CONNECT_FAILED');
  assert.equal(code('Failure'), 'SFTP_FAILED');
});

test('sftp session reuses one process and serializes concurrent commands', async () => {
  const session = fakeSession();
  try {
    const [first, second] = await Promise.all([
      session.client.list('/data'),
      session.client.list('/data'),
    ]);
    assert.equal(first.length, 1);
    assert.equal(first[0].name, 'file.bin');
    assert.equal(first[0].size, 12);
    assert.equal(second[0].path, '/data/file.bin');
    assert.equal(session.starts().length, 1);
  } finally {
    session.cleanup();
  }
});

test('sftp session reports a failed command and keeps serving', async () => {
  const session = fakeSession();
  try {
    await assert.rejects(
      () => session.client.mkdir('/data/denied'),
      (error: unknown) => error instanceof ToolError && error.code === 'SFTP_PERMISSION',
    );
    const entries = await session.client.list('/data');
    assert.equal(entries[0].name, 'file.bin');
    assert.equal(session.starts().length, 1);
  } finally {
    session.cleanup();
  }
});

test('sftp session rejects work when the transport dies', async () => {
  const session = fakeSession();
  try {
    await assert.rejects(
      () => session.client.list('/die'),
      (error: unknown) => error instanceof ToolError && error.code === 'SFTP_SESSION_LOST',
    );
    assert.equal(session.client.alive, false);
  } finally {
    session.cleanup();
  }
});

test('sftp session closes itself when idle', async () => {
  const session = fakeSession(80);
  try {
    await session.client.list('/data');
    assert.equal(session.client.alive, true);
    await delay(300);
    assert.equal(session.client.alive, false);
    const pid = Number(fs.readFileSync(session.log, 'utf8').trim().split('\n')[0]);
    await eventually(
      () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      (gone) => gone,
    );
  } finally {
    session.cleanup();
  }
});

test('aborting a command tears down the session', async () => {
  const session = fakeSession();
  try {
    const controller = new AbortController();
    const pending = session.client.list('/slow', { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof ToolError && error.code === 'CANCELLED',
    );
    assert.equal(session.client.alive, false);
  } finally {
    session.cleanup();
  }
});

test('download preserves a destination created after the existence check', async (t) => {
  const f = fakeSession();
  t.after(() => f.cleanup());
  const target = path.join(f.root, 'destination');
  await assert.rejects(
    () =>
      f.client.download('/data/file.bin', target, false, {
        progress: ({ transferredBytes }) => {
          if (transferredBytes === 0) fs.writeFileSync(target, 'other writer');
        },
      }),
    { code: 'SFTP_EXISTS' },
  );
  assert.equal(fs.readFileSync(target, 'utf8'), 'other writer');
  assert.equal(await f.client.download('/data/file.bin', target, true), 4);
  assert.equal(fs.readFileSync(target, 'utf8'), 'data');
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.ok(!fs.readdirSync(f.root).some((name) => name.startsWith('.bastion-sftp-')));
});
