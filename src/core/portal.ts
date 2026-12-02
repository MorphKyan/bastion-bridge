import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { ToolError, type Bastion, type PortalState } from '../shared.js';
import type { Store } from './store.js';

interface PortalDevice {
  id: number;
  ip: string;
  accounts: string[];
}
interface CookieEntry {
  value: string;
  expiresAt?: number;
}
interface PendingCode {
  sessionId: string;
  username: string;
  fields: { name: string; value: string }[];
}
const userAgent =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const requestTimeoutMs = 20_000;
const maxRedirects = 4;

export function encryptField(value: string, sessionId: string, iv = randomBytes(16)) {
  const key = createHash('md5').update(sessionId).digest();
  const cipher = createCipheriv('aes-128-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const hex = encrypted.toString('hex').toUpperCase();
  const hash = createHmac('sha256', key).update(hex).digest('hex');
  return `__RIS_ENC{${hex}@${iv.toString('hex')}@${hash}}`;
}

export function decodeAccessClientUrl(url: string) {
  const prefix = 'accessclient://';
  if (!url.startsWith(prefix))
    throw new ToolError('PORTAL_PROTOCOL', '门户返回的访问地址格式不正确。');
  let payload: unknown;
  try {
    payload = JSON.parse(
      inflateSync(Buffer.from(url.slice(prefix.length), 'base64'), {
        maxOutputLength: 64 * 1024,
      }).toString(),
    );
  } catch {
    throw new ToolError('PORTAL_PROTOCOL', '无法解析门户返回的访问凭据。');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    throw new ToolError('PORTAL_PROTOCOL', '无法解析门户返回的访问凭据。');
  return payload as Record<string, unknown>;
}

function decodeEntities(value: string) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}
function attribute(tag: string, name: string) {
  const match = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i').exec(tag);
  return match ? decodeEntities(match[1]) : undefined;
}
function parseInputs(html: string) {
  return [...html.matchAll(/<input\b[^>]*>/gi)].map((match) => {
    const tag = match[0];
    return {
      name: attribute(tag, 'name'),
      value: attribute(tag, 'value') ?? '',
      id: attribute(tag, 'id'),
    };
  });
}
function parseSessionId(html: string) {
  const match = /var\s+sessionId\s*=\s*['"]([^'"]+)['"]/.exec(html);
  return match?.[1];
}
function parseCsrf(html: string) {
  return parseInputs(html).find((input) => input.name === '_csrf')?.value;
}
function sectionForm(html: string, className: string) {
  const section = new RegExp(
    `<section\\b[^>]*${className}[^>]*>([\\s\\S]*?)<\\/section>`,
    'i',
  ).exec(html);
  if (!section) return undefined;
  const openTag = section[0].slice(0, section[0].indexOf('>') + 1);
  if (/style\s*=\s*"[^"]*display\s*:\s*none/i.test(openTag)) return undefined;
  return /<form\b[\s\S]*?<\/form>/i.exec(section[1])?.[0];
}
function parseTokenForm(html: string) {
  const sms = sectionForm(html, 'login_dynamic_mobilecode_wrap');
  if (sms) return sms;
  const totp = sectionForm(html, 'login_dynamic_code_wrap');
  if (totp) return totp;
  if (!/id\s*=\s*"smsexpire"/i.test(html)) return undefined;
  const forms = [...html.matchAll(/<form\b[\s\S]*?<\/form>/gi)].map((match) => match[0]);
  return (
    forms.find((form) => /name\s*=\s*"token"/i.test(form) && /mobilebtn|smsexpire/i.test(form)) ??
    forms.find((form) => /name\s*=\s*"token"/i.test(form))
  );
}
function formFields(form: string) {
  return parseInputs(form)
    .filter((input) => input.name)
    .map((input) => ({ name: input.name!, value: input.value }));
}
function looksLikeCaptcha(html: string) {
  return /id\s*=\s*"captchaImg"[^>]*src\s*=\s*"[^"]+"/i.test(html);
}
export function portalBaseUrl(bastion: Pick<Bastion, 'host' | 'portalUrl'>) {
  const fallback = `https://${bastion.host}/shterm`;
  const raw = bastion.portalUrl ?? fallback;
  try {
    const url = new URL(raw);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password)
      return fallback;
    url.hash = '';
    url.search = '';
    if (!url.pathname || url.pathname === '/') url.pathname = '/shterm';
    return url.toString().replace(/\/+$/, '');
  } catch {
    return fallback;
  }
}
function portalFetchError(error: any) {
  const code = String(error?.cause?.code ?? error?.code ?? '');
  const detail = String(error?.cause?.message ?? error?.message ?? '');
  if (error?.name === 'TimeoutError' || code === 'UND_ERR_CONNECT_TIMEOUT')
    return new ToolError('PORTAL_UNREACHABLE', '连接门户超时，请检查网络。');
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID')
    return new ToolError(
      'PORTAL_TLS_MISMATCH',
      '门户证书与地址不匹配：请在堡垒机配置的“门户地址”中填写证书域名，例如 https://域名/shterm。',
    );
  if (/CERT|TLS|SSL/i.test(code))
    return new ToolError('PORTAL_TLS_FAILED', '门户证书校验失败，请检查门户地址与证书。');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NONAME')
    return new ToolError('PORTAL_DNS_FAILED', '无法解析门户域名，请检查 DNS 或网络。');
  if (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH')
    return new ToolError('PORTAL_UNREACHABLE', '门户拒绝连接，请检查地址、端口和网络。');
  if (/Request was cancelled|proxy|tunnel/i.test(detail))
    return new ToolError(
      'PORTAL_PROXY_FAILED',
      '通过代理连接门户失败，请检查代理设置，或将门户地址加入 NO_PROXY。',
    );
  return new ToolError('PORTAL_UNREACHABLE', '无法连接门户，请检查网络。');
}
function bypassProxy(host: string) {
  const current = process.env.NO_PROXY ?? process.env.no_proxy ?? '';
  const entries = current
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (entries.includes(host)) return;
  const value = [...entries, host].join(',');
  process.env.NO_PROXY = value;
  process.env.no_proxy = value;
}
function loginPath(location: string, base: string) {
  try {
    return /\/login(?:[;/?]|$)/i.test(new URL(location, base).pathname);
  } catch {
    return false;
  }
}
function loginErrorMessage(html: string) {
  const known: [RegExp, string][] = [
    [/用户名或密码错误|账号或密码错误|密码错误|用户名错误/, '门户用户名或密码不正确。'],
    [/账号.{0,6}锁定|用户.{0,6}锁定/, '门户账号已被锁定，请先在门户处理。'],
    [/密码已过期|密码过期/, '门户密码已过期，请先在门户修改密码。'],
    [/验证码.{0,6}错误|验证码.{0,6}失效/, '短信验证码不正确或已失效。'],
    [/用户不存在|账号不存在/, '门户账号不存在。'],
  ];
  for (const [pattern, message] of known) if (pattern.test(html)) return message;
  return undefined;
}

export class PortalSession {
  private readonly lifetime = new AbortController();
  private readonly baseUrl: string;
  private readonly origin: string;
  private readonly cookieFile: string;
  private readonly cookieDir: string;
  private cookies = new Map<string, CookieEntry>();
  private pending?: PendingCode;
  private deviceCache?: { at: number; devices: PortalDevice[] };
  private current: PortalState;

  constructor(
    store: Store,
    private readonly bastion: Bastion,
  ) {
    this.baseUrl = portalBaseUrl(bastion);
    this.origin = new URL(this.baseUrl).origin;
    this.cookieDir = path.join(store.stateDir, 'portals');
    this.cookieFile = path.join(this.cookieDir, `${bastion.id}.json`);
    this.current = {
      url: this.baseUrl,
      status: 'logged_out',
    };
    this.loadCookies();
  }

  state(): PortalState {
    return { ...this.current };
  }

  private hasCookies() {
    this.pruneCookies();
    return this.cookies.size > 0;
  }

  async login(username: string, password: string) {
    this.current = {
      ...this.current,
      username,
      status: 'logged_out',
      message: undefined,
    };
    this.clearSession();
    const page = await this.getPage('/login');
    const html = await page.text();
    const sessionId = parseSessionId(html);
    const csrf = parseCsrf(html);
    if (!sessionId || !csrf)
      throw new ToolError('PORTAL_PROTOCOL', '门户登录页缺少会话参数，请稍后重试。');
    if (
      looksLikeCaptcha(html) &&
      /id\s*=\s*"inputCaptcha"[^>]*style\s*=\s*"(?!display:\s*none)/i.test(html)
    )
      throw new ToolError('PORTAL_CAPTCHA_REQUIRED', '门户要求图形验证码，暂不支持自动登录。');
    const encrypted = encryptField(password, sessionId);
    const form = new URLSearchParams();
    form.set('username', username);
    form.set('password', encrypted);
    form.set('_csrf', csrf);
    form.set('language', '');
    form.set('changeLocale', '');
    form.set('captcha', '');
    form.set('captchaPage', '');
    form.set('sharedLoginNodes', '');
    const response = await this.request('POST', '/login', { form, referer: '/login' });
    const location = response.headers.get('location') ?? '';
    if (response.status >= 300 && response.status < 400) {
      if (/msgRequest|tokenRequest/i.test(location)) {
        await this.openCodePage(await (await this.follow(location)).text(), sessionId, username);
        return this.state();
      }
      if (loginPath(location, this.baseUrl) || /errorMsg|messgaeCodeFailed|error/i.test(location)) {
        const body = await this.follow(location);
        this.failLogin(
          loginErrorMessage(await body.text()) ?? '门户登录失败，请核对用户名和密码。',
        );
      }
      await this.verify(username);
      return this.state();
    }
    const text = await response.text();
    if (response.status === 200 && parseTokenForm(text)) {
      await this.openCodePage(text, sessionId, username);
      return this.state();
    }
    const message = loginErrorMessage(text);
    if (message) this.failLogin(message);
    if (response.status === 401 || response.status === 403)
      this.failLogin('门户拒绝登录，请核对用户名和密码。');
    await this.verify(username);
    return this.state();
  }

  async submitCode(code: string) {
    const pending = this.pending;
    if (!pending) throw new ToolError('PORTAL_CODE_NOT_PENDING', '当前没有等待验证码的门户登录。');
    const body = new URLSearchParams();
    for (const field of pending.fields) body.append(field.name, field.value);
    body.set('token', encryptField(code, pending.sessionId));
    const response = await this.request('POST', '/login', {
      form: body,
      referer: '/login?msgRequest',
    });
    const location = response.headers.get('location') ?? '';
    if (response.status >= 300 && response.status < 400) {
      if (
        loginPath(location, this.baseUrl) ||
        /errorMsg|messgaeCodeFailed|msgRequest/i.test(location)
      ) {
        const page = await this.follow(location);
        const html = await page.text();
        throw new ToolError(
          'PORTAL_CODE_FAILED',
          loginErrorMessage(html) ?? '短信验证码不正确或已失效，请重新输入。',
        );
      }
      try {
        await (await this.follow(location)).text();
      } catch {}
      await this.verify(pending.username);
      this.pending = undefined;
      return this.state();
    }
    const text = await response.text();
    if (parseTokenForm(text))
      throw new ToolError(
        'PORTAL_CODE_FAILED',
        loginErrorMessage(text) ?? '短信验证码不正确或已失效，请重新输入。',
      );
    const message = loginErrorMessage(text);
    if (message) throw new ToolError('PORTAL_CODE_FAILED', message);
    await this.verify(pending.username);
    this.pending = undefined;
    return this.state();
  }

  logout() {
    this.clearSession();
    this.current = { url: this.baseUrl, status: 'logged_out' };
    return this.state();
  }

  close() {
    this.lifetime.abort(new ToolError('PORTAL_CLOSED', '门户会话已关闭。'));
    this.pending = undefined;
    this.deviceCache = undefined;
    this.cookies.clear();
  }

  async probe() {
    if (this.hasCookies()) await this.verify(this.current.username ?? this.bastion.username);
    else if (this.current.status === 'logged_in') this.expire();
    return this.state();
  }

  async devices(): Promise<PortalDevice[]> {
    this.requireLogin();
    if (this.deviceCache && Date.now() - this.deviceCache.at < 60_000)
      return this.deviceCache.devices;
    const response = await this.request(
      'GET',
      '/api/servSys/getLoginUserAccessDevsForTransfer/2?page=0&size=500&sort=name,asc',
    );
    this.assertAuthenticated(response);
    if (response.status === 403)
      throw new ToolError('PORTAL_FORBIDDEN', '当前门户账号没有文件传输权限。');
    if (response.status !== 200)
      throw new ToolError('PORTAL_REQUEST_FAILED', '读取门户资产列表失败。');
    const data = (await response.json()) as any;
    const content = Array.isArray(data) ? data : Array.isArray(data?.content) ? data.content : [];
    const devices: PortalDevice[] = content.map((item: any) => ({
      id: Number(item.id),
      ip: String(item.ip ?? ''),
      accounts: Array.isArray(item.accounts?.accounts)
        ? item.accounts.accounts.flatMap((account: any) =>
            typeof account?.name === 'string' && account.name ? [account.name] : [],
          )
        : [],
    }));
    this.deviceCache = { at: Date.now(), devices };
    return devices;
  }

  async sftpTarget(dev: number, account: string, ip: string) {
    this.requireLogin();
    const response = await this.request('POST', '/api/deviceAccess/accessUrl', {
      json: {
        account,
        misc: {
          resolution: '1803x1036:maximize',
          win2008IpListStr: '',
          isDualAuth: false,
          recheckCode: '',
        },
        proto: 'sftp',
        dev,
      },
      referer: '/business/resourceaccess',
    });
    this.assertAuthenticated(response);
    if (response.status === 403)
      throw new ToolError('PORTAL_FORBIDDEN', '当前门户账号没有该资产或账号的访问权限。');
    if (response.status !== 200)
      throw new ToolError('PORTAL_ACCESS_FAILED', '门户未返回可用的访问地址。');
    const data = (await response.json()) as any;
    if (!data || typeof data.url !== 'string')
      throw new ToolError('PORTAL_ACCESS_FAILED', '门户未返回可用的访问地址。');
    const {
      Host: host,
      Port,
      User: username,
      PWD: password,
      st: target,
    } = decodeAccessClientUrl(data.url);
    const port = Number(Port);
    if (
      typeof host !== 'string' ||
      !/^[a-z0-9][a-z0-9.-]*$/i.test(host) ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      typeof username !== 'string' ||
      !username ||
      /[\s\x00]/.test(username) ||
      typeof password !== 'string' ||
      !password ||
      /[\r\n\x00]/.test(password)
    )
      throw new ToolError('PORTAL_ACCESS_FAILED', '门户返回的 SFTP 访问凭据不完整。');
    if (target && target !== `${account}@${ip}`)
      throw new ToolError('PORTAL_ACCESS_MISMATCH', '门户返回的资产与请求不一致。');
    return { host, port, username, password };
  }

  private async openCodePage(text: string, sessionId: string, username: string) {
    const form = parseTokenForm(text);
    if (!form) throw new ToolError('PORTAL_PROTOCOL', '门户验证码页面结构无法识别。');
    const fields = formFields(form);
    const expire = parseInputs(text).find(
      (input) => input.id === 'smsexpire' || input.name === 'smsexpire',
    );
    this.pending = {
      sessionId: parseSessionId(text) ?? sessionId,
      username,
      fields,
    };
    const sent =
      Boolean(expire && Number(expire.value) >= 0) ||
      (await this.request('GET', '/login-sendmsgresult', { referer: '/login?msgRequest' }).then(
        (response) => response.status === 200,
        () => false,
      ));
    this.lifetime.signal.throwIfAborted();
    this.current = {
      ...this.current,
      username,
      status: 'awaiting_code',
      message: sent
        ? '短信验证码已发送，请在网页输入。'
        : '验证码发送状态未知；如未收到短信，请点击重新登录。',
    };
  }

  private clearSession() {
    this.pending = undefined;
    this.deviceCache = undefined;
    this.cookies.clear();
    this.removeCookieFile();
  }

  private failLogin(message: string): never {
    this.clearSession();
    this.current = { ...this.current, status: 'logged_out', message };
    throw new ToolError('PORTAL_LOGIN_FAILED', message);
  }

  private async verify(username: string) {
    const probes = [
      '/api/servSys/getLoginUserAccessDevsForTransfer/2?page=0&size=1',
      '/api/asset/getAccessViewDevs?page=0&size=1',
    ];
    for (const probe of probes) {
      const response = await this.request('GET', probe, { referer: '/business/resourceaccess' });
      const type = response.headers.get('content-type') ?? '';
      if (response.status !== 200 || !type.includes('json')) continue;
      this.current = {
        ...this.current,
        username,
        status: 'logged_in',
        message: undefined,
      };
      this.saveCookies();
      return;
    }
    this.expire('门户登录未完成或会话已过期。');
  }

  private requireLogin() {
    if (this.current.status === 'logged_in' && !this.hasCookies()) this.expire();
    if (this.current.status !== 'logged_in')
      throw new ToolError('PORTAL_LOGIN_REQUIRED', '请先在网页顶部登录门户。');
  }

  private assertAuthenticated(response: Response) {
    if (response.status >= 300 && response.status < 400)
      this.expire('门户会话已过期，请重新登录。');
    if (response.status === 401) this.expire('门户会话已失效，请重新登录。');
  }

  private expire(message = '门户会话已过期，请重新登录。'): never {
    this.clearSession();
    this.current = { ...this.current, status: 'expired', message };
    throw new ToolError('PORTAL_LOGIN_REQUIRED', message);
  }

  private async follow(location: string) {
    const url = new URL(location, `${this.baseUrl}/`).toString();
    return this.getPage(url);
  }

  private async getPage(pathOrUrl: string) {
    let target = pathOrUrl;
    for (let index = 0; index < maxRedirects; index++) {
      const response = await this.request('GET', target);
      if (response.status < 300 || response.status >= 400) return response;
      const location = response.headers.get('location');
      if (!location) return response;
      target = new URL(location, `${this.baseUrl}/`).toString();
    }
    throw new ToolError('PORTAL_PROTOCOL', '门户页面重定向次数过多。');
  }

  private async request(
    method: 'GET' | 'POST',
    pathOrUrl: string,
    options: { form?: URLSearchParams; json?: unknown; referer?: string } = {},
  ) {
    const url = pathOrUrl.startsWith('http')
      ? pathOrUrl
      : `${this.baseUrl}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
    this.lifetime.signal.throwIfAborted();
    const target = new URL(url);
    if (target.origin !== this.origin || target.username || target.password)
      throw new ToolError('PORTAL_PROTOCOL', '门户重定向到了不同的站点。');
    bypassProxy(target.hostname);
    const headers: Record<string, string> = {
      Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'User-Agent': userAgent,
    };
    if (/\/api\/|login-sendmsgresult/.test(pathOrUrl))
      headers['X-Requested-With'] = 'XMLHttpRequest';
    this.pruneCookies();
    if (this.cookies.size)
      headers.Cookie = [...this.cookies.entries()]
        .map(([name, entry]) => `${name}=${entry.value}`)
        .join('; ');
    let body: string | undefined;
    if (options.form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      body = options.form.toString();
    } else if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json;charset=UTF-8';
      body = JSON.stringify(options.json);
    }
    if (method === 'POST') headers.Origin = this.origin;
    if (options.referer) headers.Referer = this.baseUrl + options.referer;
    let response: Response;
    try {
      response = await fetch(target, {
        method,
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(requestTimeoutMs)]),
      });
    } catch (e) {
      this.lifetime.signal.throwIfAborted();
      throw portalFetchError(e);
    }
    this.lifetime.signal.throwIfAborted();
    this.absorbCookies(response);
    return response;
  }

  private absorbCookies(response: Response) {
    for (const value of response.headers.getSetCookie()) {
      const [pair, ...attributes] = value.split(';');
      const separator = pair.indexOf('=');
      if (separator <= 0) continue;
      const name = pair.slice(0, separator).trim();
      const cookieValue = pair.slice(separator + 1).trim();
      let expiresAt: number | undefined;
      for (const raw of attributes) {
        const attributeText = raw.trim();
        const eq = attributeText.indexOf('=');
        if (eq === -1) continue;
        const key = attributeText.slice(0, eq).trim().toLowerCase();
        const attributeValue = attributeText.slice(eq + 1).trim();
        if (key === 'max-age') {
          const seconds = Number(attributeValue);
          if (Number.isFinite(seconds)) expiresAt = Date.now() + seconds * 1000;
        } else if (key === 'expires' && expiresAt === undefined) {
          const time = Date.parse(attributeValue);
          if (Number.isFinite(time)) expiresAt = time;
        }
      }
      if (expiresAt !== undefined && expiresAt <= Date.now()) this.cookies.delete(name);
      else if (cookieValue) this.cookies.set(name, { value: cookieValue, expiresAt });
      else this.cookies.delete(name);
    }
  }

  private pruneCookies() {
    const now = Date.now();
    for (const [name, entry] of this.cookies)
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) this.cookies.delete(name);
  }

  private loadCookies() {
    try {
      const data = JSON.parse(fs.readFileSync(this.cookieFile, 'utf8')) as {
        cookies?: { name: string; value: string; expiresAt?: number }[];
        username?: string;
        url?: string;
      };
      if (data.url !== this.baseUrl) return;
      for (const cookie of data.cookies ?? [])
        if (cookie.name && cookie.value)
          this.cookies.set(cookie.name, { value: cookie.value, expiresAt: cookie.expiresAt });
      this.pruneCookies();
      if (this.cookies.size) {
        this.current = {
          ...this.current,
          username: data.username,
          status: 'logged_in',
        };
      }
    } catch {}
  }

  private saveCookies() {
    if (!this.cookies.size) {
      this.removeCookieFile();
      return;
    }
    fs.mkdirSync(this.cookieDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.cookieDir, 0o700);
    const data = {
      url: this.baseUrl,
      username: this.current.username,
      cookies: [...this.cookies.entries()].map(([name, entry]) => ({ name, ...entry })),
    };
    const file = `${this.cookieFile}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(file, this.cookieFile);
      fs.chmodSync(this.cookieFile, 0o600);
    } finally {
      try {
        fs.unlinkSync(file);
      } catch {}
    }
  }

  private removeCookieFile() {
    try {
      fs.unlinkSync(this.cookieFile);
    } catch {}
  }
}
