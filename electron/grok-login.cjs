// Grok（xAI）独立多账号设备码 OAuth 登录（RFC 8628）：
// - 直连 xAI 官方 OIDC 设备码端点（auth.x.ai/oauth2/device/code → /oauth2/token），
//   零本机 grok CLI 依赖、无需本地回调端口，也不触碰 ~/.grok/auth.json。
// - 独立授权会获得全新的 refresh_token 链（带 qdIsolated: true 标记，续期绝不回写
//   ~/.grok/auth.json），彻底避免与本机 grok CLI 共用轮换令牌而互踢。
const { cliIdentity, __grok, __constants } = require('./cli-auth.cjs');

const {
  GROK_ISSUER,
  GROK_DISCOVERY_URL,
  GROK_CLIENT_ID,
  GROK_DEVICE_CODE_URL,
  GROK_TOKEN_URL,
  GROK_SCOPE,
} = __constants;
const { grokEndpointIsAllowed } = __grok;

const GROK_DEVICE_VERIFY_URL = 'https://accounts.x.ai/oauth2/device';
const GROK_USER_AGENT = 'quota-desk-xai-oauth';
const DISCOVERY_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_DEVICE_TTL_MS = 15 * 60_000;

const parseJwtClaims = (token) => {
  const part = String(token || '').split('.')[1];
  if (!part) return null;
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); }
  catch { return null; }
};

// 只放行 xAI 官方域名上的 https 验证链接，防止上游异常或恶意重定向诱导用户访问第三方页
const isAllowedGrokVerifyUrl = (value) => {
  try {
    const url = new URL(String(value || ''));
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:'
      && (host === 'accounts.x.ai' || host === 'auth.x.ai')
      && (!url.port || url.port === '443')
      && !url.username
      && !url.password;
  } catch { return false; }
};

const KNOWN_OAUTH_ERRORS = new Set([
  'authorization_pending',
  'slow_down',
  'access_denied',
  'expired_token',
  'invalid_grant',
  'invalid_client',
  'invalid_request',
  'invalid_scope',
  'unauthorized_client',
  'unsupported_grant_type',
  'temporarily_unavailable',
  'server_error',
]);

const extractOAuthErrorCode = (payload) => {
  const raw = typeof payload?.error === 'object' ? payload?.error?.code : payload?.error;
  const normalized = String(raw || payload?.code || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '');
  return KNOWN_OAUTH_ERRORS.has(normalized) ? normalized : '';
};

const normalizeExpiresAt = (payload) => {
  const raw = payload?.expires_at ?? payload?.expiresAt;
  if (raw !== undefined && raw !== null && raw !== '') {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) {
      return new Date(num < 10_000_000_000 ? num * 1000 : num).toISOString();
    }
    const parsed = Date.parse(String(raw));
    if (Number.isFinite(parsed) && parsed > 0) return new Date(parsed).toISOString();
  }
  const expiresIn = Number(payload?.expires_in);
  const seconds = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3_600;
  return new Date(Date.now() + seconds * 1000).toISOString();
};

// 把 xAI OAuth token 响应构造成与 cli-auth.cjs / poller.cjs 兼容的隔离快照形态
function buildGrokAuthSnapshot(payload) {
  const accessToken = String(payload?.access_token || payload?.accessToken || '').trim();
  const refreshToken = String(payload?.refresh_token || payload?.refreshToken || '').trim();
  const idToken = String(payload?.id_token || payload?.idToken || '').trim();
  if (!accessToken) {
    throw new Error('xAI 返回的登录凭据缺少 access_token，请重新登录');
  }
  const idClaims = parseJwtClaims(idToken) || {};
  const accessClaims = parseJwtClaims(accessToken) || {};
  const email = String(
    idClaims.email || idClaims.preferred_username || accessClaims.email || accessClaims.preferred_username || '',
  ).trim().toLowerCase();
  const userId = String(
    idClaims.sub || accessClaims.sub || idClaims.user_id || accessClaims.user_id || idClaims.principal_id || accessClaims.principal_id || '',
  ).trim();
  const auth = {
    key: accessToken,
    access_token: accessToken,
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
    ...(idToken ? { id_token: idToken } : {}),
    expires_at: normalizeExpiresAt(payload),
    ...(userId ? { user_id: userId } : {}),
    ...(email ? { email } : {}),
    auth_mode: 'oidc',
    oidc_issuer: GROK_ISSUER,
    oidc_client_id: GROK_CLIENT_ID,
    scopeKey: `${GROK_ISSUER}::${GROK_CLIENT_ID}`,
    last_refresh: new Date().toISOString(),
    qdIsolated: true,
  };
  const identity = cliIdentity('grok', auth);
  if (!identity) {
    throw new Error('xAI 返回的登录凭据缺少账号标识，请重新登录');
  }
  return {
    auth,
    display: identity.display || '',
    fingerprint: identity.fingerprint,
  };
}

// 优先从 OIDC discovery 读取设备码与令牌端点（严格限制到 auth.x.ai）；
// discovery 暂时不可达时回落内置端点，若返回被篡改的非 auth.x.ai 地址则直接拒绝。
async function discoverGrokDeviceEndpoints({ fetcher, discoveryUrl = GROK_DISCOVERY_URL, timeoutMs = DISCOVERY_TIMEOUT_MS }) {
  let response;
  let payload;
  try {
    response = await fetcher(discoveryUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': GROK_USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response?.ok) {
      return { deviceCodeUrl: GROK_DEVICE_CODE_URL, tokenUrl: GROK_TOKEN_URL };
    }
    payload = await response.json().catch(() => null);
  } catch {
    return { deviceCodeUrl: GROK_DEVICE_CODE_URL, tokenUrl: GROK_TOKEN_URL };
  }
  if (!payload || typeof payload !== 'object') {
    return { deviceCodeUrl: GROK_DEVICE_CODE_URL, tokenUrl: GROK_TOKEN_URL };
  }
  const issuer = String(payload.issuer || '').replace(/\/$/, '');
  if (issuer && issuer !== GROK_ISSUER) {
    throw new Error('xAI OIDC discovery issuer 不匹配，已拒绝登录');
  }
  const rawDevice = String(payload.device_authorization_endpoint || '').trim();
  const rawToken = String(payload.token_endpoint || '').trim();
  if (rawDevice && !grokEndpointIsAllowed(rawDevice)) {
    throw new Error('xAI OIDC discovery 的设备码地址无效，已拒绝登录');
  }
  if (rawToken && !grokEndpointIsAllowed(rawToken)) {
    throw new Error('xAI OIDC discovery 的令牌地址无效，已拒绝登录');
  }
  return {
    deviceCodeUrl: rawDevice || GROK_DEVICE_CODE_URL,
    tokenUrl: rawToken || GROK_TOKEN_URL,
  };
}

// 启动 Grok（xAI）设备码独立登录会话
async function startGrokDeviceLogin(options = {}) {
  const fetcher = options.fetcher || globalThis.fetch;
  if (typeof fetcher !== 'function') throw new Error('当前运行环境缺少 HTTP 请求能力');
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : REQUEST_TIMEOUT_MS;

  let deviceCodeUrl = options.deviceCodeUrl || '';
  let tokenUrl = options.tokenUrl || '';
  if (!deviceCodeUrl || !tokenUrl) {
    if (options.discover === false) {
      deviceCodeUrl = deviceCodeUrl || GROK_DEVICE_CODE_URL;
      tokenUrl = tokenUrl || GROK_TOKEN_URL;
    } else {
      const discovered = await discoverGrokDeviceEndpoints({
        fetcher,
        discoveryUrl: options.discoveryUrl || GROK_DISCOVERY_URL,
        timeoutMs: Math.min(timeoutMs, DISCOVERY_TIMEOUT_MS),
      });
      deviceCodeUrl = deviceCodeUrl || discovered.deviceCodeUrl;
      tokenUrl = tokenUrl || discovered.tokenUrl;
    }
  }

  let response;
  try {
    response = await fetcher(deviceCodeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': GROK_USER_AGENT,
      },
      body: new URLSearchParams({
        client_id: GROK_CLIENT_ID,
        scope: GROK_SCOPE,
      }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`请求 xAI 设备码失败：${error?.message || error}，请检查网络或代理设置`);
  }

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const code = extractOAuthErrorCode(payload);
    throw new Error(`获取 xAI 设备码失败（HTTP ${response.status}${code ? ` · ${code}` : ''}）`);
  }

  const deviceCode = String(payload?.device_code || '').trim();
  const userCode = String(payload?.user_code || '').trim();
  if (!deviceCode || !userCode) {
    throw new Error('xAI 设备码响应缺少必要字段，请稍后重试');
  }

  const rawVerify = String(payload?.verification_uri || '').trim();
  const rawVerifyComplete = String(payload?.verification_uri_complete || '').trim();
  const verificationUri = isAllowedGrokVerifyUrl(rawVerify) ? rawVerify : GROK_DEVICE_VERIFY_URL;
  const verificationUriComplete = isAllowedGrokVerifyUrl(rawVerifyComplete) ? rawVerifyComplete : '';

  const rawInterval = Number(payload?.interval);
  let intervalMs = Math.min(30_000, Math.max(3_000, (Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : 5) * 1000));
  const rawExpiresIn = Number(payload?.expires_in);
  const ttlMs = Number(options.ttlMs) > 0
    ? Number(options.ttlMs)
    : Math.min(30 * 60_000, Math.max(60_000, (Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? rawExpiresIn : DEFAULT_DEVICE_TTL_MS / 1000) * 1000));
  const deadline = Date.now() + ttlMs;

  let status = 'pending'; // pending | success | expired | failed | canceled
  let result = null;
  let errorMessage = '';
  let inFlight = null;

  const poll = async () => {
    if (status === 'success' && result) {
      return { status: 'success', display: result.display, fingerprint: result.fingerprint };
    }
    if (status === 'canceled') return { status: 'canceled' };
    if (status === 'expired' || Date.now() > deadline) {
      status = 'expired';
      return { status: 'expired' };
    }
    if (status === 'failed') return { status: 'failed', error: errorMessage || 'xAI 设备码授权失败' };
    if (inFlight) return inFlight;

    inFlight = (async () => {
      try {
        let pollRes;
        try {
          pollRes = await fetcher(tokenUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
              'User-Agent': GROK_USER_AGENT,
            },
            body: new URLSearchParams({
              grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
              client_id: GROK_CLIENT_ID,
              device_code: deviceCode,
              scope: GROK_SCOPE,
            }).toString(),
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (netError) {
          const raw = String(netError?.message || netError || '');
          const text = /abort|timeout/i.test(raw) ? '请求 auth.x.ai 超时' : '连接 auth.x.ai 失败，请检查网络或代理';
          return { status: 'pending', error: text };
        }
        if (status === 'canceled') return { status: 'canceled' };
        const body = await pollRes.json().catch(() => null);
        if (pollRes.ok && body && (body.access_token || body.accessToken)) {
          const snapshot = buildGrokAuthSnapshot(body);
          if (status === 'canceled') return { status: 'canceled' };
          result = snapshot;
          status = 'success';
          return { status: 'success', display: snapshot.display, fingerprint: snapshot.fingerprint };
        }
        const errCode = extractOAuthErrorCode(body);
        if (errCode === 'authorization_pending') {
          return { status: 'pending' };
        }
        if (errCode === 'slow_down') {
          intervalMs = Math.min(30_000, intervalMs + 5_000);
          return { status: 'pending', intervalMs, slowDown: true };
        }
        if (errCode === 'expired_token') {
          status = 'expired';
          return { status: 'expired' };
        }
        if (errCode === 'access_denied') {
          status = 'failed';
          errorMessage = '你在浏览器拒绝了 xAI 授权，请重新发起登录';
          return { status: 'failed', error: errorMessage };
        }
        if (pollRes.status === 429 || pollRes.status >= 500 || errCode === 'temporarily_unavailable' || errCode === 'server_error') {
          return { status: 'pending', error: `xAI 暂时响应异常（HTTP ${pollRes.status}${errCode ? ` · ${errCode}` : ''}）` };
        }
        status = 'failed';
        errorMessage = `xAI 拒绝了设备码授权（HTTP ${pollRes.status}${errCode ? ` · ${errCode}` : ''}）`;
        return { status: 'failed', error: errorMessage };
      } catch (error) {
        if (status === 'canceled') return { status: 'canceled' };
        status = 'failed';
        errorMessage = error?.message || '处理 xAI 授权响应失败';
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
    verificationUri,
    verificationUriComplete,
    userCode,
    intervalMs,
    poll,
    getAuth: () => result,
    cancel,
    cancelSync,
  };
}

module.exports = {
  GROK_ISSUER,
  GROK_DISCOVERY_URL,
  GROK_CLIENT_ID,
  GROK_DEVICE_CODE_URL,
  GROK_DEVICE_VERIFY_URL,
  GROK_TOKEN_URL,
  GROK_SCOPE,
  isAllowedGrokVerifyUrl,
  buildGrokAuthSnapshot,
  discoverGrokDeviceEndpoints,
  startGrokDeviceLogin,
};
