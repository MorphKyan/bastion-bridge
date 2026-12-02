import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDecipheriv, createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { Store } from '../src/core/store.js';
import { Manager } from '../src/core/manager.js';
import { eventually } from './helpers.js';
import { fakeSftpProcess } from './sftp-fixture.js';
import {
  PortalSession,
  decodeAccessClientUrl,
  encryptField,
  portalBaseUrl,
} from '../src/core/portal.js';
import type { Bastion } from '../src/shared.js';

const loginSession = '11111111-1111-4111-8111-111111111111';
const smsSession = '22222222-2222-4222-8222-222222222222';

function decryptField(value: string, sessionId: string) {
  const match = /^__RIS_ENC\{([0-9A-F]+)@([0-9a-f]+)@([0-9a-f]{64})\}$/.exec(value);
  assert.ok(match, `unexpected ciphertext: ${value}`);
  const key = createHash('md5').update(sessionId).digest();
  const decipher = createDecipheriv('aes-128-cbc', key, Buffer.from(match[2], 'hex'));
  return Buffer.concat([
    decipher.update(Buffer.from(match[1], 'hex')),
    decipher.final(),
  ]).toString();
}

function loginHtml(sessionId: string, csrf: string) {
  return `<!doctype html><html><body>
<script>var sessionId = '${sessionId}';</script>
<form action="/shterm/login" method="post">
  <input type="hidden" name="_csrf" value="${csrf}"/>
  <input type="text" name="username"/>
  <input type="password" name="password"/>
</form></body></html>`;
}

function smsHtml(password: string, expired = false) {
  return `<!doctype html><html><body>
<script>var sessionId = '${smsSession}';</script>
<form action="/shterm/login" method="post">
  <input type="hidden" name="_csrf" value="csrf-2"/>
  <input type="hidden" name="username" value="tester"/>
  <input type="hidden" name="password" value="${password}"/>
  <input type="hidden" id="smsexpire" value="${expired ? -1 : 60}"/>
  <input type="password" name="token"/>
</form></body></html>`;
}

test('portal works when the portal URL is configured separately from the SSH host', async (t) => {
  const mock = await mockPortal();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-bridge-portal-'));
  t.after(async () => {
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const store = new Store(root);
  const config = store.config();
  const bastion: Bastion = {
    id: 'qizhi',
    name: 'Test portal',
    host: '203.0.113.9',
    port: 22,
    username: 'tester',
    portalUrl: mock.baseUrl,
  };
  config.bastions = [bastion];
  store.saveConfig(config);
  const portal = new PortalSession(store, bastion);
  assert.equal((await portal.login('tester', 'secret')).status, 'awaiting_code');
  assert.equal((await portal.submitCode('123456')).status, 'logged_in');
});

test('portal URL defaults to the bastion host and is normalised', () => {
  assert.equal(portalBaseUrl({ host: '10.0.0.1' }), 'https://10.0.0.1/shterm');
  assert.equal(
    portalBaseUrl({ host: '10.0.0.1', portalUrl: 'https://portal.example.com/' }),
    'https://portal.example.com/shterm',
  );
  assert.equal(
    portalBaseUrl({ host: '10.0.0.1', portalUrl: 'https://portal.example.com/shterm///' }),
    'https://portal.example.com/shterm',
  );
  assert.equal(
    portalBaseUrl({ host: '10.0.0.1', portalUrl: 'ftp://portal.example.com' }),
    'https://10.0.0.1/shterm',
  );
  assert.equal(
    portalBaseUrl({ host: '10.0.0.1', portalUrl: 'http://127.0.0.1:1234/shterm' }),
    'http://127.0.0.1:1234/shterm',
  );
});

async function mockPortal() {
  const state = {
    password: '',
    code: '123456',
    pending: false,
    authenticated: false,
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const cookie = req.headers.cookie ?? '';
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    const form = new URLSearchParams(body);
    const json = (value: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const redirect = (location: string, cookies: string[] = []) => {
      res.writeHead(302, {
        Location: location,
        ...(cookies.length ? { 'Set-Cookie': cookies } : {}),
      });
      res.end();
    };
    if (
      url.pathname === '/shterm/login' &&
      req.method === 'GET' &&
      url.searchParams.has('msgRequest')
    ) {
      if (!cookie.includes('SESSION=pending')) return redirect('/shterm/login');
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(smsHtml(state.password, url.searchParams.has('expired')));
      return;
    }
    if (url.pathname === '/shterm/login' && url.searchParams.has('messgaeCodeFailed')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>验证码错误</body></html>');
      return;
    }
    if (url.pathname === '/shterm/login' && url.searchParams.has('errorMsg')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>用户名或密码错误</body></html>');
      return;
    }
    if (url.pathname === '/shterm/login' && url.searchParams.has('failCode')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>用户名或密码错误</body></html>');
      return;
    }
    if (url.pathname === '/shterm/login' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Set-Cookie': 'SESSION=pending; Path=/shterm',
      });
      res.end(loginHtml(loginSession, 'csrf-1'));
      return;
    }
    if (url.pathname === '/shterm/login' && req.method === 'POST') {
      if (form.has('token')) {
        if (decryptField(form.get('token')!, smsSession) !== state.code) {
          return redirect('/shterm/login?messgaeCodeFailed');
        }
        state.authenticated = true;
        return redirect('/shterm/', ['SESSION=ok; Path=/shterm']);
      }
      if (form.get('username') === 'locked') return redirect('/shterm/login?failCode=1');
      if (decryptField(form.get('password')!, loginSession) !== 'secret') {
        return redirect('/shterm/login?errorMsg');
      }
      state.password = form.get('password')!;
      state.pending = true;
      return redirect('/shterm/login?msgRequest');
    }
    if (url.pathname === '/shterm/api/asset/getAccessViewDevs') {
      if (!cookie.includes('SESSION=ok')) return redirect('/shterm/login');
      return json({ content: [] });
    }
    if (url.pathname === '/shterm/api/servSys/getLoginUserAccessDevsForTransfer/2') {
      if (!cookie.includes('SESSION=ok')) return redirect('/shterm/login');
      return json({
        content: [
          {
            id: 42,
            name: '10.0.0.5',
            ip: '10.0.0.5',
            accounts: { accounts: [{ name: 'app' }] },
          },
        ],
      });
    }
    if (url.pathname === '/shterm/api/deviceAccess/accessUrl' && req.method === 'POST') {
      if (!cookie.includes('SESSION=ok')) return redirect('/shterm/login');
      const payload = {
        Host: '127.0.0.1',
        Port: '22',
        User: 'tester',
        PWD: 'OTP:test',
        st: 'app@10.0.0.5',
      };
      return json({
        url: `accessclient://${deflateSync(Buffer.from(JSON.stringify(payload))).toString('base64')}`,
      });
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    state,
    baseUrl: `http://127.0.0.1:${port}/shterm`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('portal login, SMS code, devices and access payload', async (t) => {
  const mock = await mockPortal();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-bridge-portal-'));
  t.after(async () => {
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const store = new Store(root);
  const config = store.config();
  const bastion: Bastion = {
    id: 'qizhi',
    name: 'Test portal',
    host: '127.0.0.1',
    port: 22,
    username: 'tester',
  };
  config.bastions = [bastion];
  store.saveConfig(config);

  const portal = new PortalSession(store, { ...bastion, portalUrl: mock.baseUrl });
  assert.equal(portal.state().status, 'logged_out');
  const awaiting = await portal.login('tester', 'secret');
  assert.equal(awaiting.status, 'awaiting_code');
  assert.equal(awaiting.username, 'tester');
  const loggedIn = await portal.submitCode('123456');
  assert.equal(loggedIn.status, 'logged_in');

  const devices = await portal.devices();
  assert.equal(devices.length, 1);
  assert.equal(devices[0].id, 42);
  assert.deepEqual(devices[0].accounts, ['app']);

  const access = await portal.sftpTarget(42, 'app', '10.0.0.5');
  assert.equal(access.host, '127.0.0.1');
  assert.equal(access.password, 'OTP:test');

  const restored = new PortalSession(store, { ...bastion, portalUrl: mock.baseUrl });
  assert.equal(restored.state().status, 'logged_in');
  assert.equal((await restored.probe()).status, 'logged_in');
  assert.equal((await restored.logout()).status, 'logged_out');
  assert.equal(
    new PortalSession(store, { ...bastion, portalUrl: mock.baseUrl }).state().status,
    'logged_out',
  );
});

test('portal rejects an invalid SMS code without losing the form', async (t) => {
  const mock = await mockPortal();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-bridge-portal-'));
  t.after(async () => {
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const store = new Store(root);
  const config = store.config();
  const bastion: Bastion = {
    id: 'qizhi',
    name: 'Test portal',
    host: '127.0.0.1',
    port: 22,
    username: 'tester',
  };
  config.bastions = [bastion];
  store.saveConfig(config);
  const portal = new PortalSession(store, { ...bastion, portalUrl: mock.baseUrl });
  assert.equal((await portal.login('tester', 'secret')).status, 'awaiting_code');
  await assert.rejects(() => portal.submitCode('000000'), { code: 'PORTAL_CODE_FAILED' });
  assert.equal((await portal.submitCode('123456')).status, 'logged_in');
});

test('portal reports a failed login that bounces back to the login page', async (t) => {
  const mock = await mockPortal();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-bridge-portal-'));
  t.after(async () => {
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const store = new Store(root);
  const config = store.config();
  const bastion: Bastion = {
    id: 'qizhi',
    name: 'Test portal',
    host: '127.0.0.1',
    port: 22,
    username: 'tester',
  };
  config.bastions = [bastion];
  store.saveConfig(config);
  const portal = new PortalSession(store, { ...bastion, portalUrl: mock.baseUrl });
  await assert.rejects(() => portal.login('locked', 'secret'), {
    code: 'PORTAL_LOGIN_FAILED',
    message: '门户用户名或密码不正确。',
  });
  assert.equal(portal.state().status, 'logged_out');
});

test('portal login requires a portal password instead of the bastion password', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-bridge-portal-'));
  const store = new Store(root);
  const manager = new Manager(store);
  t.after(() => {
    manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const config = store.config();
  config.bastions = [
    { id: 'qizhi', name: 'Test portal', host: '127.0.0.1', port: 22, username: 'tester' },
  ];
  store.saveConfig(config);
  store.savePassword('qizhi', 'bastion-only-secret');
  await assert.rejects(
    () => manager.call('portal_login', { bastion: 'qizhi', username: 'tester' }),
    { code: 'PORTAL_PASSWORD_REQUIRED' },
  );
});

test('changing the portal URL invalidates the session without sending cookies to the new URL', async (t) => {
  const mock = await mockPortal();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-bridge-portal-'));
  const store = new Store(root);
  const manager = new Manager(store);
  t.after(async () => {
    manager.dispose();
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const config = store.config();
  const bastion = {
    id: 'qizhi',
    name: 'Test portal',
    host: '127.0.0.1',
    port: 22,
    username: 'tester',
    portalUrl: mock.baseUrl,
  };
  config.bastions = [bastion];
  manager.saveConfig(config);
  await manager.call('portal_login', { bastion: 'qizhi', username: 'tester', password: 'secret' });
  await manager.call('portal_code', { bastion: 'qizhi', code: '123456' });
  assert.equal(manager.state().portal.qizhi.status, 'logged_in');

  const newUrl = mock.baseUrl + '/other';
  const changed = { ...bastion, portalUrl: newUrl };
  manager.saveConfig({ ...config, bastions: [changed] });
  assert.equal(manager.state().portal.qizhi.url, newUrl);
  assert.equal(manager.state().portal.qizhi.status, 'logged_out');
  assert.equal(new PortalSession(store, changed).state().status, 'logged_out');
});

test('managed SFTP reuses its process and closes it on portal logout', async (t) => {
  const mock = await mockPortal();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-bridge-portal-'));
  const store = new Store(root);
  const fake = fakeSftpProcess(root);
  const fingerprint = 'SHA256:fixture';
  const manager = new Manager(store, undefined, async () => ({
    keys: '127.0.0.1 ssh-ed25519 fixture',
    fingerprints: [fingerprint],
  }));
  t.after(async () => {
    manager.dispose();
    fake.restore();
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const config = store.config();
  config.bastions = [
    {
      id: 'qizhi',
      name: 'Mock portal',
      host: '127.0.0.1',
      port: 22,
      username: 'tester',
      fingerprint,
      portalUrl: mock.baseUrl,
    },
  ];
  config.assets = [{ name: 'asset', ip: '10.0.0.5', username: 'app', bastion: 'qizhi' }];
  manager.saveConfig(config);
  await manager.call('portal_login', { bastion: 'qizhi', username: 'tester', password: 'secret' });
  await manager.call('portal_code', { bastion: 'qizhi', code: '123456' });
  const args = { asset: '10.0.0.5', action: 'list', remotePath: '/data' } as const;
  const results = await Promise.all([manager.sftp(args), manager.sftp(args)]);
  assert.deepEqual(
    results.map(({ asset, account }) => [asset, account]),
    [
      ['asset', 'app'],
      ['asset', 'app'],
    ],
  );
  assert.equal(fake.starts().length, 1);
  const [pid] = fake.starts();
  await manager.call('portal_logout', { bastion: 'qizhi' });
  await eventually(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      return true;
    }
  }, Boolean);
  await assert.rejects(() => manager.sftp(args), { code: 'PORTAL_LOGIN_REQUIRED' });
});

test('encrypted access URL is decoded and malformed payloads are refused', () => {
  const payload = { Host: 'h', Port: '22', User: 'u', PWD: 'OTP:x', st: 'a@10.0.0.1' };
  const url = `accessclient://${deflateSync(Buffer.from(JSON.stringify(payload))).toString('base64')}`;
  assert.deepEqual(decodeAccessClientUrl(url), payload);
  assert.throws(() => decodeAccessClientUrl('https://example.invalid'), {
    code: 'PORTAL_PROTOCOL',
  });
  assert.throws(() => decodeAccessClientUrl('accessclient://not-base64'), {
    code: 'PORTAL_PROTOCOL',
  });
});

test('encrypted field uses the documented envelope', () => {
  const iv = Buffer.alloc(16, 7);
  const value = encryptField('secret', loginSession, iv);
  assert.match(value, /^__RIS_ENC\{[0-9A-F]+@[0-9a-f]+@[0-9a-f]{64}\}$/);
  assert.equal(decryptField(value, loginSession), 'secret');
});

test('encrypted field matches the portal-side crypto-js output', () => {
  const iv = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  assert.equal(
    encryptField('secret', 'fe4885d1-a7f5-4fc9-8255-c44cd427373e', iv),
    '__RIS_ENC{5D6ACAFFE8556DFE8C6C2DB4276D6077@00112233445566778899aabbccddeeff@d57c20050549a11fa55ec14a9b6a7f491122edad3749134d1abe6f8c7f115bdc}',
  );
});
