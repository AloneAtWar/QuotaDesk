// Grok Bot 独立多账号 PKCE 登录（对齐 RongleCat/grok-bot-sdk 与 HarryPD168/grok-bot-auth）：
// - 不依赖本机安装 Grok Bot 桌面客户端，不触碰 %APPDATA%/Grok Bot/sand-secrets.json，
//   也不需要监听本地回调端口。
// - 生成随机 32 字节 PKCE verifier + uuid，打开 https://cursor.com/loginDeepControl
//   （redirectTarget=sand&supportsSelectedTeamLogin=true），后台轮询
//   https://api2.cursor.sh/auth/poll?uuid=...&verifier=... 换取 accessToken / refreshToken。
// - 拿到令牌后顺带调用 DashboardService/GetMe 补齐账号邮箱与身份标识，并为该账号生成
//   独立的 machine_id 用于计算 x-cursor-checksum 查询 GetSandUsageStatus 周额度。
const crypto = require('node:crypto');
const { cliIdentity } = require('./cli-auth.cjs');
const { __grokbot } = require('./cli-quota.cjs');

const { grokBotChecksum } = __grokbot;

const GROKBOT_LOGIN_ORIGIN = 'https://cursor.com';
const GROKBOT_LOGIN_PATH = '/loginDeepControl';
const GROKBOT_API_ORIGIN = 'https://api2.cursor.sh';
const GROKBOT_POLL_URL = `${GROKBOT_API_ORIGIN}/auth/poll`;
const GROKBOT_GET_ME_URL = `${GROKBOT_API_ORIGIN}/aiserver.v1.DashboardService/GetMe`;
const GROKBOT_CLIENT_VERSION = '0.78.1';

const POLL_TIMEOUT_MS = 15_000;
const GET_ME_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_LOGIN_TTL_MS = 10 * 60_000;

const parseJwtClaims = (token) => {
  const part = String(token || '').split('.')[1];
  if (!part) return null;
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); }
  catch { return null; }
};

const normalizeTeamId = (value) => {
  if (value === undefined || value === null) return '';
  const text = String(value).trim();
  if (!text || text === '0') return '';
  return text;
};

const extractErrorCode = (payload) => {
  const raw = typeof payload?.error === 'object' ? payload?.error?.code : (payload?.code || payload?.error);
  const cleaned = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '');
  return cleaned.slice(0, 64);
};

// 构造与 cli-auth.cjs / cli-quota.cjs 完全一致的 Grok Bot 独立快照
function buildGrokBotAuthSnapshot({ accessToken, refreshToken, machineId, selectedTeamId, me = null }) {
  const access = String(accessToken || '').trim();
  const refresh = String(refreshToken || '').trim();
  if (!access || !refresh) {
    throw new Error('Grok Bot 授权响应缺少必要令牌，请重新登录');
  }
  const claims = parseJwtClaims(access) || {};
  if (claims.iss === 'https://auth.x.ai') {
    throw new Error('返回的令牌不是 Grok Bot（Cursor）会话，请重新登录');
  }
  const resolvedMachineId = String(machineId || crypto.randomUUID()).trim();
  const sub = String(claims.sub || me?.authId || me?.userId || '').trim();
  const email = String(me?.email || claims.email || '').trim().toLowerCase();
  const teamId = normalizeTeamId(selectedTeamId);
  const auth = {
    machine_id: resolvedMachineId,
    access_token: access,
    refresh_token: refresh,
    ...(sub ? { sub } : {}),
    ...(email ? { email } : {}),
    ...(teamId ? { team_id: teamId } : {}),
    last_refresh: new Date().toISOString(),
    qdIsolated: true,
  };
  const identity = cliIdentity('grokbot', auth);
  if (!identity) {
    throw new Error('Grok Bot 返回的登录凭据缺少账号标识，请重新登录');
  }
  return {
    auth,
    display: identity.display || '',
    fingerprint: identity.fingerprint,
  };
}

// 登录后顺带调 DashboardService/GetMe 拿邮箱与 authId（失败不阻塞登录）
async function fetchGrokBotMe({
  accessToken,
  machineId,
  selectedTeamId,
  fetcher,
  getMeUrl = GROKBOT_GET_ME_URL,
  timeoutMs = GET_ME_TIMEOUT_MS,
}) {
  const teamId = normalizeTeamId(selectedTeamId);
  try {
    const response = await fetcher(getMeUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'connect-protocol-version': '1',
        'x-cursor-checksum': grokBotChecksum(machineId),
        'x-cursor-client-type': 'sand',
        'x-cursor-client-version': GROKBOT_CLIENT_VERSION,
        'x-cursor-client-source': 'sand-desktop',
        'x-sand-box-namespace': 'prod',
        'x-ghost-mode': 'true',
        ...(teamId ? { 'x-cursor-team-id': teamId } : {}),
      },
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response?.ok) return null;
    const data = await response.json().catch(() => null);
    if (!data || typeof data !== 'object') return null;
    const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
    const authId = typeof data.authId === 'string' ? data.authId.trim() : '';
    const userId = data.userId !== undefined && data.userId !== null ? String(data.userId).trim() : '';
    if (!email && !authId && !userId) return null;
    return { email, authId, userId };
  } catch {
    return null;
  }
}

// 启动 Grok Bot 独立 PKCE 登录会话（verifier 只留在主进程内存，不暴露给渲染层）
function startGrokBotLogin(options = {}) {
  const fetcher = options.fetcher || globalThis.fetch;
  if (typeof fetcher !== 'function') throw new Error('当前运行环境缺少 HTTP 请求能力');
  const loginOrigin = options.loginOrigin || GROKBOT_LOGIN_ORIGIN;
  const pollUrlBase = options.pollUrl || GROKBOT_POLL_URL;
  const getMeUrl = options.getMeUrl || GROKBOT_GET_ME_URL;
  const pollTimeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : POLL_TIMEOUT_MS;
  const getMeTimeoutMs = Number(options.getMeTimeoutMs) > 0 ? Number(options.getMeTimeoutMs) : GET_ME_TIMEOUT_MS;
  const intervalMs = Math.max(1_000, Number(options.intervalMs) > 0 ? Number(options.intervalMs) : DEFAULT_POLL_INTERVAL_MS);
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : DEFAULT_LOGIN_TTL_MS;

  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const uuid = crypto.randomUUID();
  const machineId = String(options.machineId || crypto.randomUUID());

  const loginUrlObj = new URL(GROKBOT_LOGIN_PATH, loginOrigin);
  loginUrlObj.search = new URLSearchParams({
    challenge,
    uuid,
    mode: 'login',
    redirectTarget: 'sand',
    supportsSelectedTeamLogin: 'true',
  }).toString();
  const url = loginUrlObj.toString();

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
    if (status === 'failed') return { status: 'failed', error: errorMessage || 'Grok Bot 登录失败' };
    if (inFlight) return inFlight;

    inFlight = (async () => {
      try {
        const pollUrlObj = new URL(pollUrlBase);
        pollUrlObj.search = new URLSearchParams({ uuid, verifier }).toString();
        let response;
        try {
          response = await fetcher(pollUrlObj.toString(), {
            method: 'GET',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              'x-cursor-client-type': 'sand',
            },
            signal: AbortSignal.timeout(pollTimeoutMs),
          });
        } catch (netError) {
          const raw = String(netError?.message || netError || '');
          const text = /abort|timeout/i.test(raw) ? '请求 api2.cursor.sh 超时' : '连接 api2.cursor.sh 失败，请检查网络或代理';
          return { status: 'pending', error: text };
        }
        if (status === 'canceled') return { status: 'canceled' };
        if (response.status === 404) {
          return { status: 'pending' };
        }
        const body = await response.json().catch(() => null);
        if (response.status === 403) {
          const code = extractErrorCode(body);
          status = 'failed';
          errorMessage = code === 'sign_in_policy_violation'
            ? 'Cursor 策略拒绝了本次登录，请确认该账号可用 Grok Bot 后重试'
            : `Cursor 拒绝了本次登录授权（HTTP 403${code ? ` · ${code}` : ''}）`;
          return { status: 'failed', error: errorMessage };
        }
        if (response.status === 429 || response.status >= 500) {
          return { status: 'pending', error: `Cursor 授权服务暂时响应异常（HTTP ${response.status}）` };
        }
        if (!response.ok) {
          const code = extractErrorCode(body);
          status = 'failed';
          errorMessage = `Grok Bot 授权失败（HTTP ${response.status}${code ? ` · ${code}` : ''}）`;
          return { status: 'failed', error: errorMessage };
        }
        const accessToken = String(body?.accessToken || body?.access_token || '').trim();
        const refreshToken = String(body?.refreshToken || body?.refresh_token || '').trim();
        if (!accessToken || !refreshToken) {
          status = 'failed';
          errorMessage = 'Grok Bot 授权响应缺少访问令牌，请重新发起登录';
          return { status: 'failed', error: errorMessage };
        }
        const selectedTeamId = body?.selectedTeamId ?? body?.selected_team_id;
        const me = options.skipGetMe
          ? null
          : await fetchGrokBotMe({
            accessToken,
            machineId,
            selectedTeamId,
            fetcher,
            getMeUrl,
            timeoutMs: getMeTimeoutMs,
          });
        if (status === 'canceled') return { status: 'canceled' };
        const snapshot = buildGrokBotAuthSnapshot({
          accessToken,
          refreshToken,
          machineId,
          selectedTeamId,
          me,
        });
        result = snapshot;
        status = 'success';
        return { status: 'success', display: snapshot.display, fingerprint: snapshot.fingerprint };
      } catch (error) {
        if (status === 'canceled') return { status: 'canceled' };
        status = 'failed';
        errorMessage = error?.message || '处理 Grok Bot 授权响应失败';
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
    mode: 'browser',
    url,
    intervalMs,
    poll,
    getAuth: () => result,
    cancel,
    cancelSync,
  };
}

module.exports = {
  GROKBOT_LOGIN_ORIGIN,
  GROKBOT_LOGIN_PATH,
  GROKBOT_API_ORIGIN,
  GROKBOT_POLL_URL,
  GROKBOT_GET_ME_URL,
  GROKBOT_CLIENT_VERSION,
  buildGrokBotAuthSnapshot,
  fetchGrokBotMe,
  startGrokBotLogin,
};
