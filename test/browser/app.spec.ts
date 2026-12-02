import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { localShell } from '../helpers';
import { startServer } from '../../src/server';

test('web terminal, result isolation and password editing work without login', async ({
  page,
  request,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'demo', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '接管终端', exact: true }).click();
  await page.getByLabel('命令', { exact: true }).fill("printf 'browser-result'");
  await page.getByRole('button', { name: '执行并获取结果' }).click();
  await expect(page.locator('.result pre')).toHaveText('browser-result');
  await expect(page.locator('.result strong')).toContainText('退出码 0');
  await page.getByRole('button', { name: '释放', exact: true }).click();
  await page.getByRole('button', { name: /^用户名与密码/ }).click();
  await page.getByLabel('堡垒机密码').fill('browser-test-only-password');
  await page.getByRole('checkbox', { name: /记住用户名密码/ }).check();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('button', { name: /用户名与密码.*已记住/ })).toBeVisible();
  await page.getByRole('button', { name: /^用户名与密码/ }).click();
  await expect(page.getByLabel('堡垒机密码')).toHaveValue('');
  await page.getByLabel('堡垒机密码').fill('edited-browser-test-password');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  const state = await (await request.get('/api/state')).json();
  expect(JSON.stringify(state)).not.toContain('edited-browser-test-password');
  await page.getByRole('button', { name: '接管终端', exact: true }).click();
  await expect(page.locator('.terminal-title')).toContainText('你已获得输入权');
  await page.locator('.terminal .xterm-screen').click();
  await page.keyboard.type('echo interactive-result');
  await page.keyboard.press('Enter');
  await expect
    .poll(() => page.getByTestId('terminal').textContent())
    .toContain('interactive-result');
  await page.getByRole('button', { name: '释放', exact: true }).click();
  await expect(page.locator('.terminal-title')).toContainText('只读监控');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'demo', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});
test('default commands retain the current Shell and advanced commands isolate environment changes', async ({
  page,
}) => {
  await page.goto('/');
  const execute = page.getByRole('button', { name: '执行并获取结果' });
  await page
    .getByLabel('命令', { exact: true })
    .fill('WEB_LOCAL=retained; builtin printf initialized');
  await expect(execute).toBeDisabled();
  await page.getByRole('button', { name: '接管终端', exact: true }).click();
  await execute.click();
  await expect(page.locator('.result pre')).toHaveText('initialized');
  await page.getByLabel('命令', { exact: true }).fill('builtin printf "%s" "$WEB_LOCAL"');
  await page.getByLabel('工作目录').fill('/tmp');
  await execute.click();
  await expect(page.locator('.result pre')).toHaveText('retained');
  await page.getByLabel('工作目录').fill('');
  await page.getByLabel('命令', { exact: true }).fill('pwd');
  await execute.click();
  await expect(page.locator('.result pre')).toHaveText('/tmp\n');
  await page.getByText('高级选项', { exact: true }).click();
  await page.getByRole('checkbox', { name: '独立子 Shell', exact: true }).check();
  await page.getByLabel('命令', { exact: true }).fill('cd /; printf "%s" "${WEB_LOCAL-unset}"');
  await execute.click();
  await expect(page.locator('.result pre')).toHaveText('unset');
  await expect(page.locator('.result strong')).toContainText('独立子 Shell');
  await page.getByRole('checkbox', { name: '独立子 Shell', exact: true }).uncheck();
  await page.getByLabel('命令', { exact: true }).fill('builtin printf "%s:%s" "$PWD" "$WEB_LOCAL"');
  await execute.click();
  await expect(page.locator('.result pre')).toHaveText('/tmp:retained');
  await page.getByRole('button', { name: '释放', exact: true }).click();
  await expect(execute).toBeDisabled();
  await page.getByRole('checkbox', { name: '独立子 Shell', exact: true }).check();
  await page.getByLabel('命令', { exact: true }).fill('printf auto-lease');
  await execute.click();
  await expect(page.locator('.result pre')).toHaveText('auto-lease');
  await expect(page.locator('.terminal-title')).toContainText('只读监控');
});
test('takeover revokes an agent token and cross-origin calls are rejected', async ({
  page,
  request,
}) => {
  const response = await request.post('/api/rpc', {
    data: {
      action: 'acquire',
      args: { asset: 'demo', purpose: '查看服务日志' },
      owner: 'test-agent',
    },
  });
  const acquired = await response.json();
  expect(acquired.ok).toBeTruthy();
  await page.goto('/');
  const assetBody = page.locator('.asset-body');
  await expect(assetBody.locator('span + .asset-lease')).toHaveText('查看服务日志 · test-agent');
  await page.getByRole('button', { name: '接管并撤销占用' }).click();
  await expect(assetBody.locator('.asset-lease')).toHaveText('网页用户');
  await expect(page.locator('.terminal-title')).toContainText('你已获得输入权');
  const old = await request.post('/api/rpc', {
    data: {
      action: 'renew',
      args: { asset: 'demo', leaseToken: acquired.result.lease.token },
    },
  });
  expect((await old.json()).error.code).toBe('LEASE_INVALID');
  const blocked = await request.post('/api/rpc', {
    headers: { Origin: 'https://unrelated.example' },
    data: { action: 'list', args: {} },
  });
  expect(blocked.status()).toBe(403);
  await page.getByRole('button', { name: '释放', exact: true }).click();
  await expect(assetBody.locator('.asset-lease')).toHaveCount(0);
});

test('returning to the terminal reconnects after a socket close and a failed renewal', async ({
  page,
}) => {
  let dropConnection: (() => void) | undefined;
  let connections = 0;
  await page.routeWebSocket('**/terminal/demo', (socket) => {
    socket.connectToServer();
    connections++;
    dropConnection = () => socket.close();
  });
  await page.goto('/');
  await page.getByRole('button', { name: '接管终端', exact: true }).click();
  await expect(page.locator('.terminal-title')).toContainText('你已获得输入权');
  await expect.poll(() => connections).toBe(1);
  await page.route('**/api/rpc', async (route) => {
    if (route.request().postDataJSON().action === 'renew') await route.abort();
    else await route.continue();
  });
  const renewal = page.waitForEvent('requestfailed', {
    predicate: (request) => request.postDataJSON()?.action === 'renew',
  });
  dropConnection!();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await renewal;
  await expect.poll(() => connections).toBe(2);
  await expect(page.locator('.terminal-title')).toContainText('你已获得输入权');
  await page.locator('.terminal .xterm-screen').click();
  await page.keyboard.insertText("printf '%s%s\\n' reconnect -ok");
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('terminal')).toContainText('reconnect-ok');
  await page.getByRole('button', { name: '释放', exact: true }).click();
});

test('a connected terminal renews its lease while the page timers are paused', async ({
  page,
  request,
}) => {
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  await page.goto('/');
  await page.getByRole('button', { name: '接管终端', exact: true }).click();
  await expect(page.locator('.terminal-title')).toContainText('你已获得输入权');
  const expiresAt = async () =>
    (await (await request.get('/api/state')).json()).sessions[0].lease?.expiresAt ?? 0;
  const initialExpiry = await expiresAt();
  expect(initialExpiry).toBeGreaterThan(0);
  await expect.poll(expiresAt, { timeout: 7000 }).toBeGreaterThan(initialExpiry + 1000);
  await page.getByRole('button', { name: '释放', exact: true }).click();
});

test('configuration forms add, edit, validate and remove servers without JSON', async ({
  page,
  request,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const original = (await (await request.get('/api/state')).json()).config;
  const open = async () => {
    await page.getByRole('button', { name: '系统配置', exact: true }).click();
  };
  const modal = page.locator('.modal');
  const save = modal.getByRole('button', { name: '保存配置' });
  try {
    await page.goto('/');
    await open();
    await page.getByRole('button', { name: '添加堡垒机', exact: true }).click();
    const bastion = modal.getByRole('group', { name: '堡垒机 2', exact: true });
    await bastion.getByLabel('标识', { exact: true }).fill('second');
    await bastion.getByLabel('显示名称').fill('Second bastion');
    await bastion.getByLabel('主机地址').fill('192.0.2.10');
    await bastion.getByLabel('登录用户名').fill('tester');
    await expect(modal.getByRole('group', { name: '服务器', exact: true })).toHaveCount(0);
    await expect(modal.getByLabel('占用时长（秒）')).toBeVisible();
    await save.click();
    await expect(modal).toBeHidden();
    await page.getByRole('button', { name: '添加资产', exact: true }).click();
    const server = modal.getByRole('group', { name: '服务器 2', exact: true });
    await server.getByLabel('服务器名称').fill('new-server');
    await server.getByLabel('IP 地址').fill('192.0.2.20');
    await server.getByLabel('所属堡垒机').selectOption('second');
    await save.click();
    await expect(modal).toBeHidden();
    await expect(page.locator('.assets')).toContainText('new-server');
    await page.reload();
    await page.getByRole('button', { name: '配置 new-server', exact: true }).click();
    await expect(server.getByLabel('IP 地址')).toHaveValue('192.0.2.20');
    await server.getByLabel('服务器名称').fill('demo');
    await save.click();
    await expect(modal.getByRole('alert')).toContainText('Names must be unique');
    expect((await (await request.get('/api/state')).json()).config.assets[1].name).toBe(
      'new-server',
    );
    await server.getByLabel('服务器名称').fill('edited-server');
    await server.getByLabel('IP 地址').fill('192.0.2.21');
    await server.getByLabel('服务器用户名（可选）').fill('service');
    await save.click();
    await expect(modal).toBeHidden();
    await expect(page.locator('.assets')).toContainText('edited-server');
    await page.getByRole('button', { name: '配置 demo', exact: true }).click();
    await modal
      .getByRole('group', { name: '服务器 1', exact: true })
      .getByLabel('IP 地址')
      .fill('192.0.2.99');
    await save.click();
    await expect(modal).toBeHidden();
    await page.getByRole('button', { name: '配置 demo', exact: true }).click();
    await modal
      .getByRole('group', { name: '服务器 1', exact: true })
      .getByLabel('IP 地址')
      .fill('127.0.0.1');
    await save.click();
    await expect(modal).toBeHidden();
    await page.getByRole('button', { name: '配置 edited-server', exact: true }).click();
    await page.getByRole('button', { name: '删除服务器 2', exact: true }).click();
    await save.click();
    await expect(modal).toBeHidden();
    await open();
    await page.getByRole('button', { name: '删除堡垒机 2', exact: true }).click();
    await save.click();
    await expect(modal).toBeHidden();
    expect((await (await request.get('/api/state')).json()).config).toEqual(original);
    await expect(page.locator('.assets')).not.toContainText('edited-server');
    expect(errors).toEqual([]);
  } finally {
    await request
      .post('/api/rpc', { data: { action: 'config_save', args: { config: original } } })
      .catch(() => {});
  }
});

test('asset configuration opens beside the asset and prompts before discarding changes', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: '配置 demo', exact: true }).click();
  const modal = page.locator('.modal');
  await expect(modal.getByRole('button', { name: '关闭', exact: true })).toHaveCount(0);
  await modal.getByLabel('IP 地址').fill('192.0.2.55');
  await page.locator('.modal-backdrop').click({ position: { x: 2, y: 2 } });
  await expect(modal).toContainText('配置已修改，是否保存？');
  await modal.getByRole('button', { name: '继续编辑' }).click();
  await expect(modal.getByLabel('IP 地址')).toHaveValue('192.0.2.55');
  await page.locator('.modal-backdrop').click({ position: { x: 2, y: 2 } });
  await modal.getByRole('button', { name: '不保存', exact: true }).click();
  await expect(modal).toBeHidden();
  await page.getByRole('button', { name: '配置 demo', exact: true }).click();
  await modal.getByLabel('IP 地址').fill('192.0.2.56');
  await page.locator('.modal-backdrop').click({ position: { x: 2, y: 2 } });
  await modal.getByRole('button', { name: '保存并关闭' }).click();
  await expect(modal).toBeHidden();
  await page.getByRole('button', { name: '配置 demo', exact: true }).click();
  await expect(modal.getByLabel('IP 地址')).toHaveValue('192.0.2.56');
  await modal.getByLabel('IP 地址').fill('127.0.0.1');
  await modal.getByRole('button', { name: '保存配置' }).click();
  await expect(modal).toBeHidden();
  await page.getByRole('button', { name: '添加资产', exact: true }).click();
  await expect(modal.getByRole('textbox', { name: '服务器名称', exact: true })).toHaveValue('');
  await expect(modal.getByRole('button', { name: /删除服务器/ })).toBeVisible();
  await page.locator('.modal-backdrop').click({ position: { x: 2, y: 2 } });
  await expect(modal).toBeHidden();
});

test('compact header and workspace fill wide and narrow viewports', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('header').getByRole('button', { name: '系统配置' })).toBeVisible();
  await expect(
    page.locator('aside').getByRole('button', { name: '配置', exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText('连接保留在 tmux 中。', { exact: false })).toHaveCount(0);
  for (const width of [1920, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const workspace = page.locator('.workspace');
    await expect(workspace).toBeVisible();
    const box = await workspace.boundingBox();
    expect(box!.x).toBe(0);
    expect(box!.width).toBe(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    expect((await page.locator('header').boundingBox())!.height).toBe(52);
  }
});

test('transfer status survives refresh and asset switching and clears when the Shell returns', async ({
  page,
}) => {
  const f = await localShell('demo', 8767);
  const config = f.store.config();
  config.assets.push({ ...config.assets[0], name: 'idle', ip: '127.0.0.2' });
  f.store.saveConfig(config);
  const controller = new AbortController();
  const server = await startServer(f.store);
  let transfer: Promise<unknown> | undefined;
  let exit: string | undefined;
  try {
    await server.manager.importSession('demo', f.socket, 'fixture');
    const bridge = server.manager.sessions.get('demo')!.bridge!;
    const emit = bridge.emit.bind(bridge);
    bridge.emit = (event, ...items) => {
      const text = String(items[0]);
      if (event === 'data' && text.includes('"type":"ack","offset":92160')) return true;
      if (event === 'data' && text.includes('"type":"exit"')) {
        exit = text;
        return true;
      }
      return emit(event, ...items);
    };
    const localPath = path.join(f.root, 'source');
    const remotePath = path.join(f.root, 'target');
    fs.writeFileSync(localPath, Buffer.alloc(100 * 1024, 42));
    transfer = server.manager.transfer(
      { asset: 'demo', direction: 'upload', localPath, remotePath },
      'test',
      {
        signal: controller.signal,
      },
    );
    await page.goto('http://127.0.0.1:8767/');
    const status = page.locator('.transfer-status');
    await expect(status).toContainText('正在上传');
    await expect(status).toContainText('46,080 / 102,400 字节');
    await expect(page.getByLabel('命令', { exact: true })).toHaveAttribute('readonly', '');
    await page.reload();
    await expect(status).toContainText('46,080 / 102,400 字节');
    await expect(page.getByTestId('terminal')).not.toContainText('46,080');
    await page.locator('.asset-body').filter({ hasText: 'idle' }).click();
    await expect(status).toHaveCount(0);
    await page.locator('.asset-body').filter({ hasText: 'demo' }).click();
    await expect(status).toContainText('正在上传');
    controller.abort();
    await expect(status).toContainText('正在等待 Shell 恢复');
    await expect(page.getByLabel('命令', { exact: true })).toHaveAttribute('readonly', '');
    await expect.poll(() => exit).toContain('"type":"exit"');
    emit('data', exit);
    await transfer;
    await expect(status).toHaveCount(0);
    await expect(page.getByTestId('terminal')).toContainText('[tester@local ~]$');
    await expect(page.getByLabel('命令', { exact: true })).toBeEditable();
  } finally {
    controller.abort();
    await transfer?.catch(() => {});
    await server.close();
    await f.cleanup();
  }
});

test('portal status opens the login form without exposing a saved password', async ({ page }) => {
  await page.goto('/');
  const chip = page.locator('header').getByRole('button', { name: '门户未登录' });
  await expect(chip).toBeVisible();
  await chip.click();
  const modal = page.locator('.modal');
  await expect(modal.getByRole('heading', { name: '门户登录' })).toBeVisible();
  await expect(modal.getByLabel('门户用户名')).toHaveValue('tester');
  await expect(modal.getByLabel('门户密码')).toHaveValue('');
  await expect(modal.getByRole('button', { name: '登录门户' })).toBeVisible();
});
