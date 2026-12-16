// Codex 独立多账号 OAuth 登录（借鉴 yetone/magpie 的 signin.go 与 codex_device_signin.go）：
// - 不依赖本机 codex CLI，也不触碰 ~/.codex/auth.json，可为第 2 个及更多 ChatGPT 账号
//   或同邮箱的其它 Workspace 独立换取专属 refresh_token 链（与本机登录互不踢号）。
// - 支持两种模式：
//   1. 浏览器 PKCE 授权（auth.openai.com/oauth/authorize + 127.0.0.1:1455/auth/callback）：
//      Windows 上 1455 端口若被 Hyper-V / WSL / Docker 保留（EACCES）或被其它进程占用
//      （EADDRINUSE），不会中断登录——仍返回授权链接，用户粘贴浏览器最终跳转的回调地址即可完成。
//   2. 设备码授权（auth.openai.com/api/accounts/deviceauth/usercode → /codex/device）：
//      完全不监听本地端口，交互与 GitHub Copilot 设备码一致；若 OpenAI 对当前渠道关闭
//      设备码（404），返回明确提示引导改用浏览器登录。
const http = require('node:http');
const crypto = require('node:crypto');
const { cliIdentity, __constants } = require('./cli-auth.cjs');
const { CODEX_CLIENT_ID, CODEX_TOKEN_URL } = __constants;

const CODEX_ISSUER = 'https://auth.openai.com';
const CODEX_AUTHORIZE_URL = `${CODEX_ISSUER}/oauth/authorize`;
const CODEX_DEVICE_USERCODE_URL = `${CODEX_ISSUER}/api/accounts/deviceauth/usercode`;
const CODEX_DEVICE_TOKEN_URL = `${CODEX_ISSUER}/api/accounts/deviceauth/token`;
const CODEX_DEVICE_VERIFY_URL = `${CODEX_ISSUER}/codex/device`;
const CODEX_DEVICE_CALLBACK_URI = `${CODEX_ISSUER}/deviceauth/callback`;
const CODEX_SCOPES = 'openid profile email offline_access api.connectors.read api.connectors.invoke';
const CODEX_CALLBACK_HOST = '127.0.0.1';
const CODEX_CALLBACK_PORT = 1455;
const CODEX_CALLBACK_PATH = '/auth/callback';
const CODEX_USER_AGENT = 'codex-cli';

const EXCHANGE_TIMEOUT_MS = 30_000;
const DEVICE_POLL_TIMEOUT_MS = 15_000;
const DEVICE_TTL_MS = 15 * 60_000;
const BROWSER_TTL_MS = 10 * 60_000;

const randomBase64Url = (bytes) => crypto.randomBytes(bytes).toString('base64url');
const sha256Base64Url = (text) => crypto.createHash('sha256').update(text).digest('base64url');

const parseJwtClaims = (token) => {
  const part = String(token || '').split('.')[1];
  if (!part) return null;
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); }
  catch { return null; }
};

const isLoopbackHost = (host) => {
  const normalized = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
};

const isCodeLike = (value) => {
  const text = String(value || '');
  return text.length > 0 && text.length <= 4096 && /^[A-Za-z0-9._~-]+$/.test(text);
};

// 解析响应体的错误摘要（不透传任何 token）
const extractOAuthErrorText = (payload, fallback = '') => {
  if (!payload || typeof payload !== 'object') return fallback;
  const raw = payload.error_description
    || payload.detail
    || payload.message
    || (typeof payload.error === 'object' ? payload.error?.message || payload.error?.code : payload.error)
    || '';
  return String(raw || fallback).trim().slice(0, 200);
};

// 从 id_token / access_token / refresh_token 构造原生 ~/.codex/auth.json 快照形态
function buildCodexAuthSnapshot({ idToken, accessToken, refreshToken, accountId = '' }) {
  const idClaims = parseJwtClaims(idToken) || {};
  const authClaims = idClaims['https://api.openai.com/auth'] || {};
  const resolvedAccountId = String(authClaims.chatgpt_account_id || accountId || '').trim();
  const planType = String(authClaims.chatgpt_plan_type || '').trim();
  const auth = {
    OPENAI_API_KEY: null,
    auth_mode: 'chatgpt',
    tokens: {
      id_token: String(idToken || ''),
      access_token: String(accessToken || ''),
      refresh_token: String(refreshToken || ''),
      ...(resolvedAccountId ? { account_id: resolvedAccountId } : {}),
    },
    last_refresh: new Date().toISOString(),
    qdIsolated: true,
  };
  const identity = cliIdentity('codex', auth);
  if (!identity) throw new Error('ChatGPT 返回的登录凭据缺少账号标识，请重新登录');
  return {
    auth,
    display: identity.display || '',
    fingerprint: identity.fingerprint,
    planType,
  };
}

// 用授权码 + PKCE code_verifier 向 OpenAI 换取完整令牌
async function exchangeCodexCode({ code, verifier, redirectUri, fetcher, timeoutMs = EXCHANGE_TIMEOUT_MS, tokenUrl = CODEX_TOKEN_URL }) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: String(code || ''),
    redirect_uri: String(redirectUri || ''),
    client_id: CODEX_CLIENT_ID,
    code_verifier: String(verifier || ''),
  }).toString();
  let response;
  try {
    response = await fetcher(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': CODEX_USER_AGENT,
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`连接 OpenAI 换取令牌失败：${error?.message || error}，请检查网络或代理设置`);
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = extractOAuthErrorText(payload, `HTTP ${response.status}`);
    if (/invalid_grant/i.test(detail)) {
      throw new Error('授权码已过期或已被使用，请重新发起登录');
    }
    throw new Error(`ChatGPT 拒绝换取令牌（HTTP ${response.status}${detail && detail !== `HTTP ${response.status}` ? ` · ${detail}` : ''}）`);
  }
  if (!payload?.access_token || !payload?.refresh_token || !payload?.id_token) {
    throw new Error('ChatGPT 换取令牌响应不完整（缺少必要 token），请重新登录');
  }
  return buildCodexAuthSnapshot({
    idToken: payload.id_token,
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
  });
}

// 解析用户粘贴的回调地址或授权码：支持完整 http://localhost:1455/auth/callback?...、
// 省略协议的 localhost:1455/...、以及 code / code#state
function parseCodexCallbackInput(raw, { expectedState, expectedPort = CODEX_CALLBACK_PORT, expectedPath = CODEX_CALLBACK_PATH }) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) {
    throw new Error('请粘贴浏览器最终跳转的完整回调地址，或其中的授权码');
  }
  const notOurs = new Error('该回调地址不属于本次登录会话，请粘贴当前登录链接打开后跳转的地址');
  const candidate = /^(?:localhost|127\.0\.0\.1|\[::1\]):/i.test(trimmed) ? `http://${trimmed}` : trimmed;
  if (/^https?:\/\//i.test(candidate)) {
    let parsed;
    try { parsed = new URL(candidate); } catch {
      throw new Error('回调地址格式无效，请粘贴浏览器地址栏的完整链接');
    }
    if (!isLoopbackHost(parsed.hostname)) throw notOurs;
    if (expectedPort && (!parsed.port || Number(parsed.port) !== Number(expectedPort))) throw notOurs;
    if (expectedPath && parsed.pathname !== expectedPath) throw notOurs;
    const state = parsed.searchParams.get('state') || '';
    if (expectedState && state !== expectedState) throw notOurs;
    const errCode = parsed.searchParams.get('error');
    if (errCode) {
      const desc = String(parsed.searchParams.get('error_description') || errCode).trim().slice(0, 200);
      throw new Error(`ChatGPT 授权被拒绝：${desc}`);
    }
    const code = parsed.searchParams.get('code') || '';
    if (!code) throw notOurs;
    return { code, state };
  }
  const hashIdx = trimmed.indexOf('#');
  const code = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const state = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : '';
  if (!isCodeLike(code) || (hashIdx >= 0 && !isCodeLike(state))) {
    throw new Error('请粘贴浏览器最终跳转的完整回调地址（http://localhost:1455/auth/callback?...）或授权码');
  }
  if (hashIdx >= 0 && expectedState && state !== expectedState) throw notOurs;
  return { code, state: expectedState || state };
}

const escapeHtml = (value) => String(value || '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const renderCallbackHtml = (ok, title, message) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · Quota Desk</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#141d1f;color:#edf3f2;font:14px/1.6 system-ui,-apple-system,sans-serif}.card{max-width:420px;padding:28px 30px;border-radius:14px;background:#1c282b;border:1px solid ${ok ? 'rgba(69,201,158,.35)' : 'rgba(235,107,107,.4)'};box-shadow:0 18px 48px rgba(0,0,0,.35)}h1{margin:0 0 8px;font-size:18px;color:${ok ? '#68e2b8' : '#ff8c8c'}}p{margin:0;color:#b8c7c8;word-break:break-word}</style></head><body><main class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body></html>`;

// 尝试监听回调端口（默认 127.0.0.1:1455）；若被占用且为标准端口，先发一次 /cancel 唤醒旧监听器（对齐 codex / magpie）。
// 注意：/cancel 必须走直连回环请求（loopbackFetcher），避免被应用手动代理拦截导致无法唤醒本地监听。
async function listenCallbackServer(server, {
  host = CODEX_CALLBACK_HOST,
  port = CODEX_CALLBACK_PORT,
  loopbackFetcher = globalThis.fetch,
  allowCancelOnConflict = port === CODEX_CALLBACK_PORT,
} = {}) {
  const tryOnce = () => new Promise((resolve, reject) => {
    const onError = (err) => { server.off('listening', onListening); reject(err); };
    const onListening = () => { server.off('error', onError); resolve(server.address()); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  let lastError = null;
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const addr = await tryOnce();
      return { ok: true, port: typeof addr === 'object' && addr ? addr.port : port, blocked: null };
    } catch (error) {
      lastError = error;
      if (error?.code === 'EACCES') {
        return { ok: false, port, blocked: 'reserved' };
      }
      if (attempt === 0 && error?.code === 'EADDRINUSE' && allowCancelOnConflict && typeof loopbackFetcher === 'function') {
        try { await loopbackFetcher(`http://${host}:${port}/cancel`, { signal: AbortSignal.timeout(1_500) }); } catch {}
      }
      if (attempt < maxAttempts - 1) await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  return { ok: false, port, blocked: lastError?.code === 'EACCES' ? 'reserved' : 'busy' };
}

// 启动 Codex 浏览器 PKCE 独立登录会话：返回授权链接、本地回调监听状态与轮询/粘贴/取消句柄
async function startCodexBrowserLogin(options = {}) {
  const fetcher = options.fetcher || globalThis.fetch;
  if (typeof fetcher !== 'function') throw new Error('当前运行环境缺少 HTTP 请求能力');
  const authorizeUrlBase = options.authorizeUrl || CODEX_AUTHORIZE_URL;
  const tokenUrl = options.tokenUrl || CODEX_TOKEN_URL;
  const requestedPort = options.port !== undefined ? Number(options.port) : CODEX_CALLBACK_PORT;
  const host = options.host || CODEX_CALLBACK_HOST;
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : BROWSER_TTL_MS;

  const verifier = randomBase64Url(48);
  const challenge = sha256Base64Url(verifier);
  const state = randomBase64Url(24);

  let status = 'waiting'; // waiting | exchanging | success | failed | canceled
  let result = null;
  let errorMessage = '';
  let claimed = false;
  let closed = false;
  let redirectUri = '';
  let effectivePort = requestedPort;
  let server = null;
  let shutdownTimer = null;

  const closeServer = () => {
    if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = null; }
    if (!server || closed) return Promise.resolve();
    closed = true;
    const srv = server;
    return new Promise((resolve) => {
      try {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      } catch { resolve(); }
    });
  };

  const scheduleServerShutdown = () => {
    if (shutdownTimer || closed || !server) return;
    shutdownTimer = setTimeout(() => { closeServer(); }, 1_000);
    shutdownTimer.unref?.();
  };

  const completeWithCode = async (code) => {
    if (status === 'canceled') throw new Error('本次登录已取消，请重新发起');
    if (claimed) throw new Error('正在换取令牌，请勿重复提交');
    claimed = true;
    status = 'exchanging';
    try {
      const exchanged = await exchangeCodexCode({
        code,
        verifier,
        redirectUri,
        fetcher,
        timeoutMs: options.exchangeTimeoutMs || EXCHANGE_TIMEOUT_MS,
        tokenUrl,
      });
      if (status === 'canceled') throw new Error('本次登录已取消');
      result = exchanged;
      status = 'success';
      scheduleServerShutdown();
      return exchanged;
    } catch (error) {
      if (status !== 'canceled') {
        status = 'failed';
        errorMessage = error?.message || '换取 ChatGPT 令牌失败';
      }
      scheduleServerShutdown();
      throw error;
    }
  };

  server = http.createServer(async (req, res) => {
    let parsed;
    try { parsed = new URL(req.url || '/', `http://localhost:${effectivePort}`); } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    if (parsed.pathname === '/cancel') {
      if (status === 'waiting') {
        status = 'canceled';
        errorMessage = '登录已被取消';
      }
      const closeNow = () => { setImmediate(() => { closeServer(); }); };
      res.once('finish', closeNow);
      res.once('close', closeNow);
      res.writeHead(204, { Connection: 'close' });
      res.end();
      return;
    }
    if (parsed.pathname !== CODEX_CALLBACK_PATH) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    if (status !== 'waiting' && status !== 'exchanging') {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderCallbackHtml(false, '本次登录已结束', '请返回 Quota Desk 重新发起登录。'));
      return;
    }
    const gotState = parsed.searchParams.get('state') || '';
    if (gotState !== state) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderCallbackHtml(false, '链接已失效或来自旧会话', '请关闭此页面，回到 Quota Desk 打开最新登录链接。'));
      return;
    }
    if (claimed) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderCallbackHtml(true, '正在完成登录', 'Quota Desk 正在处理该授权，请返回应用查看。'));
      return;
    }
    const oauthErr = parsed.searchParams.get('error');
    if (oauthErr) {
      const desc = String(parsed.searchParams.get('error_description') || oauthErr).trim().slice(0, 200);
      status = 'failed';
      errorMessage = `ChatGPT 授权失败：${desc}`;
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderCallbackHtml(false, '授权未完成', desc));
      scheduleServerShutdown();
      return;
    }
    const gotCode = parsed.searchParams.get('code') || '';
    if (!gotCode) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderCallbackHtml(false, '链接已失效或来自旧会话', '请关闭此页面，回到 Quota Desk 打开最新登录链接。'));
      return;
    }
    try {
      const done = await completeWithCode(gotCode);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderCallbackHtml(true, 'ChatGPT 授权成功', `已识别账号 ${done.display || 'ChatGPT'}，可以关闭此页面并返回 Quota Desk。`));
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderCallbackHtml(false, '授权换取失败', error?.message || '请返回 Quota Desk 重试。'));
    }
  });

  const listen = options.skipListen
    ? { ok: false, port: requestedPort, blocked: options.simulateBlocked || 'reserved' }
    : await listenCallbackServer(server, {
      host,
      port: requestedPort,
      loopbackFetcher: options.loopbackFetcher || globalThis.fetch,
      allowCancelOnConflict: options.allowCancelOnConflict !== undefined ? Boolean(options.allowCancelOnConflict) : requestedPort === CODEX_CALLBACK_PORT,
    });
  effectivePort = listen.port || requestedPort || CODEX_CALLBACK_PORT;
  if (!listen.ok) {
    closed = true;
    server = null;
  }
  redirectUri = `http://localhost:${effectivePort}${CODEX_CALLBACK_PATH}`;

  const query = new URLSearchParams({
    response_type: 'code',
    client_id: CODEX_CLIENT_ID,
    redirect_uri: redirectUri,
    scope: CODEX_SCOPES,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    state,
    originator: 'codex_cli_rs',
  });
  const url = `${authorizeUrlBase}?${query.toString()}`;

  const ttlTimer = setTimeout(() => {
    if (status === 'waiting') {
      status = 'failed';
      errorMessage = '等待浏览器授权超时，请重新发起登录';
      closeServer();
    }
  }, ttlMs);
  ttlTimer.unref?.();

  const poll = () => {
    if (status === 'success' && result) {
      return { status: 'success', display: result.display, planType: result.planType, fingerprint: result.fingerprint };
    }
    if (status === 'failed') return { status: 'failed', error: errorMessage || '登录失败' };
    if (status === 'canceled') return { status: 'canceled' };
    return { status, callbackBlocked: listen.blocked, callbackPort: effectivePort };
  };

  const submitCallback = async (raw) => {
    if (status === 'success' && result) {
      return { auth: result.auth, display: result.display, planType: result.planType, fingerprint: result.fingerprint };
    }
    if (status !== 'waiting') {
      throw new Error(status === 'exchanging' ? '正在换取令牌，请稍候' : (errorMessage || '本次登录会话已结束，请重新发起'));
    }
    const { code } = parseCodexCallbackInput(raw, {
      expectedState: state,
      expectedPort: effectivePort,
      expectedPath: CODEX_CALLBACK_PATH,
    });
    const done = await completeWithCode(code);
    return { auth: done.auth, display: done.display, planType: done.planType, fingerprint: done.fingerprint };
  };

  const cancel = async () => {
    clearTimeout(ttlTimer);
    if (status === 'waiting' || status === 'exchanging') status = 'canceled';
    await closeServer();
  };

  const cancelSync = () => {
    clearTimeout(ttlTimer);
    if (status === 'waiting' || status === 'exchanging') status = 'canceled';
    try { server?.closeAllConnections?.(); server?.close(); } catch {}
    closed = true;
  };

  return {
    mode: 'browser',
    url,
    callbackBlocked: listen.blocked,
    callbackPort: effectivePort,
    poll,
    submitCallback,
    getAuth: () => result,
    closeListener: closeServer,
    cancel,
    cancelSync,
  };
}

// 启动 Codex 设备码独立登录会话（与 codex login --device-auth 同协议，零本地端口依赖）
async function startCodexDeviceLogin(options = {}) {
  const fetcher = options.fetcher || globalThis.fetch;
  if (typeof fetcher !== 'function') throw new Error('当前运行环境缺少 HTTP 请求能力');
  const usercodeUrl = options.usercodeUrl || CODEX_DEVICE_USERCODE_URL;
  const deviceTokenUrl = options.deviceTokenUrl || CODEX_DEVICE_TOKEN_URL;
  const verifyUrl = options.verifyUrl || CODEX_DEVICE_VERIFY_URL;
  const tokenUrl = options.tokenUrl || CODEX_TOKEN_URL;
  const callbackUri = options.callbackUri || CODEX_DEVICE_CALLBACK_URI;
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : DEVICE_TTL_MS;

  let response;
  try {
    response = await fetcher(usercodeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': CODEX_USER_AGENT },
      body: JSON.stringify({ client_id: CODEX_CLIENT_ID }),
      signal: AbortSignal.timeout(options.timeoutMs || DEVICE_POLL_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`请求 ChatGPT 设备码失败：${error?.message || error}，请检查网络或代理设置`);
  }
  const payload = await response.json().catch(() => null);
  if (response.status === 404) {
    throw new Error('ChatGPT 当前未开放设备码登录，请改用「浏览器登录」');
  }
  if (!response.ok) {
    const detail = extractOAuthErrorText(payload, `HTTP ${response.status}`);
    throw new Error(`获取 ChatGPT 设备码失败（HTTP ${response.status}${detail && detail !== `HTTP ${response.status}` ? ` · ${detail}` : ''}）`);
  }
  const deviceAuthId = String(payload?.device_auth_id || '').trim();
  const userCode = String(payload?.user_code || payload?.usercode || '').trim();
  if (!deviceAuthId || !userCode) {
    throw new Error('ChatGPT 设备码响应缺少必要字段，请重试或改用浏览器登录');
  }
  const rawInterval = Number(payload?.interval);
  const intervalMs = Math.max(3_000, (Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : 5) * 1000);
  const deadline = Date.now() + ttlMs;

  let status = 'pending'; // pending | success | expired | failed | canceled
  let result = null;
  let errorMessage = '';
  let inFlight = null;

  const poll = async () => {
    if (status === 'success' && result) {
      return { status: 'success', display: result.display, planType: result.planType, fingerprint: result.fingerprint };
    }
    if (status === 'canceled') return { status: 'canceled' };
    if (status === 'expired' || Date.now() > deadline) {
      status = 'expired';
      return { status: 'expired' };
    }
    if (status === 'failed') return { status: 'failed', error: errorMessage || '设备码登录失败' };
    if (inFlight) return inFlight;

    inFlight = (async () => {
      try {
        let pollRes;
        try {
          pollRes = await fetcher(deviceTokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': CODEX_USER_AGENT },
            body: JSON.stringify({ device_auth_id: deviceAuthId, user_code: userCode }),
            signal: AbortSignal.timeout(options.timeoutMs || DEVICE_POLL_TIMEOUT_MS),
          });
        } catch (netError) {
          return { status: 'pending', error: netError?.message || '网络请求失败' };
        }
        if (status === 'canceled') return { status: 'canceled' };
        if (pollRes.status === 403 || pollRes.status === 404) {
          return { status: 'pending' };
        }
        const body = await pollRes.json().catch(() => null);
        if (!pollRes.ok) {
          const detail = extractOAuthErrorText(body, `HTTP ${pollRes.status}`);
          if (pollRes.status === 429 || pollRes.status >= 500) {
            return { status: 'pending', error: `ChatGPT 暂时响应异常（${detail}）` };
          }
          status = 'failed';
          errorMessage = `ChatGPT 拒绝了设备码授权（HTTP ${pollRes.status}${detail && detail !== `HTTP ${pollRes.status}` ? ` · ${detail}` : ''}）`;
          return { status: 'failed', error: errorMessage };
        }
        const authCode = String(body?.authorization_code || '').trim();
        const codeVerifier = String(body?.code_verifier || '').trim();
        if (!authCode || !codeVerifier) {
          status = 'failed';
          errorMessage = 'ChatGPT 授权完成后未返回授权码，请重新发起';
          return { status: 'failed', error: errorMessage };
        }
        const exchanged = await exchangeCodexCode({
          code: authCode,
          verifier: codeVerifier,
          redirectUri: callbackUri,
          fetcher,
          timeoutMs: options.exchangeTimeoutMs || EXCHANGE_TIMEOUT_MS,
          tokenUrl,
        });
        if (status === 'canceled') return { status: 'canceled' };
        result = exchanged;
        status = 'success';
        return { status: 'success', display: exchanged.display, planType: exchanged.planType, fingerprint: exchanged.fingerprint };
      } catch (error) {
        if (status === 'canceled') return { status: 'canceled' };
        status = 'failed';
        errorMessage = error?.message || '换取 ChatGPT 令牌失败';
        return { status: 'failed', error: errorMessage };
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };

  const cancel = async () => { status = 'canceled'; };
  const cancelSync = () => { status = 'canceled'; };

  return {
    mode: 'device',
    verificationUri: verifyUrl,
    userCode,
    intervalMs,
    poll,
    getAuth: () => result,
    cancel,
    cancelSync,
  };
}

module.exports = {
  CODEX_ISSUER,
  CODEX_AUTHORIZE_URL,
  CODEX_DEVICE_USERCODE_URL,
  CODEX_DEVICE_TOKEN_URL,
  CODEX_DEVICE_VERIFY_URL,
  CODEX_DEVICE_CALLBACK_URI,
  CODEX_CALLBACK_PORT,
  CODEX_CALLBACK_PATH,
  CODEX_SCOPES,
  buildCodexAuthSnapshot,
  exchangeCodexCode,
  parseCodexCallbackInput,
  startCodexBrowserLogin,
  startCodexDeviceLogin,
};
