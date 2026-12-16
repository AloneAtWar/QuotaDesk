const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cliAuth = require('../electron/cli-auth.cjs');
const cliQuota = require('../electron/cli-quota.cjs');
const grokLogin = require('../electron/grok-login.cjs');
const grokBotLogin = require('../electron/grokbot-login.cjs');

const { SNAPSHOT_KEY, cliIdentity, refreshCliAuth, writeLiveIfCurrent, __grokbot: { oscryptDecrypt, parseGrokBotLiveEntry }, __constants } = cliAuth;
const { queryGrokBotUsage } = cliQuota;

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const fakeJwt = (claims) => `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(claims)}.sig`;
const jsonRes = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });

// ── Grok（xAI）独立设备码登录 ────────────────────────────────────────────────

test('Grok 设备码登录：discovery + 设备码申请 + pending/slow_down/success 完整流程', async () => {
  const calls = [];
  let tokenAttempts = 0;
  const fetcher = async (url, init = {}) => {
    calls.push({ url, init });
    if (url === __constants.GROK_DISCOVERY_URL) {
      return jsonRes(200, {
        issuer: __constants.GROK_ISSUER,
        device_authorization_endpoint: __constants.GROK_DEVICE_CODE_URL,
        token_endpoint: __constants.GROK_TOKEN_URL,
      });
    }
    if (url === __constants.GROK_DEVICE_CODE_URL) {
      return jsonRes(200, {
        device_code: 'dc-xai-1',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://accounts.x.ai/oauth2/device',
        verification_uri_complete: 'https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH',
        expires_in: 1800,
        interval: 5,
      });
    }
    if (url === __constants.GROK_TOKEN_URL) {
      tokenAttempts += 1;
      if (tokenAttempts === 1) return jsonRes(400, { error: 'authorization_pending' });
      if (tokenAttempts === 2) return jsonRes(400, { error: 'slow_down' });
      return jsonRes(200, {
        access_token: fakeJwt({ sub: 'xai-user-42', exp: Math.floor(Date.now() / 1000) + 3600 }),
        id_token: fakeJwt({ sub: 'xai-user-42', email: 'Alice@Example.com' }),
        refresh_token: 'rt-xai-fresh',
        expires_in: 3600,
      });
    }
    throw new Error(`unexpected url: ${url}`);
  };

  const session = await grokLogin.startGrokDeviceLogin({ fetcher });
  assert.equal(session.mode, 'device');
  assert.equal(session.userCode, 'ABCD-EFGH');
  assert.equal(session.verificationUri, 'https://accounts.x.ai/oauth2/device');
  assert.equal(session.verificationUriComplete, 'https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH');
  assert.equal(session.intervalMs, 5_000);

  // 校验设备码请求表单
  const deviceCall = calls.find((c) => c.url === __constants.GROK_DEVICE_CODE_URL);
  const deviceForm = new URLSearchParams(deviceCall.init.body);
  assert.equal(deviceForm.get('client_id'), __constants.GROK_CLIENT_ID);
  assert.equal(deviceForm.get('scope'), __constants.GROK_SCOPE);

  // 第 1 次 pending
  assert.deepEqual(await session.poll(), { status: 'pending' });
  // 第 2 次 slow_down 退避增加 intervalMs
  const slowed = await session.poll();
  assert.equal(slowed.status, 'pending');
  assert.equal(slowed.slowDown, true);
  assert.equal(slowed.intervalMs, 10_000);

  // 第 3 次成功，产出 qdIsolated 快照
  const done = await session.poll();
  assert.equal(done.status, 'success');
  assert.equal(done.display, 'alice@example.com');
  assert.equal(done.fingerprint, 'xai-user-42');

  const stored = session.getAuth();
  assert.equal(stored.auth.qdIsolated, true);
  assert.equal(stored.auth.refresh_token, 'rt-xai-fresh');
  assert.equal(stored.auth.key, stored.auth.access_token);
  assert.equal(stored.auth.scopeKey, `${__constants.GROK_ISSUER}::${__constants.GROK_CLIENT_ID}`);
  assert.deepEqual(cliIdentity('grok', stored.auth), { fingerprint: 'xai-user-42', display: 'alice@example.com' });

  // 校验令牌轮询表单参数
  const tokenCall = calls.find((c) => c.url === __constants.GROK_TOKEN_URL);
  const tokenForm = new URLSearchParams(tokenCall.init.body);
  assert.equal(tokenForm.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code');
  assert.equal(tokenForm.get('client_id'), __constants.GROK_CLIENT_ID);
  assert.equal(tokenForm.get('device_code'), 'dc-xai-1');
});

test('Grok 设备码安全边界：拦截非 xAI discovery 端点与钓鱼验证链接，discovery 网络失败平滑回落', async () => {
  // 篡改 discovery endpoint 必须直接拒绝
  await assert.rejects(
    () => grokLogin.startGrokDeviceLogin({
      fetcher: async (url) => {
        if (url === __constants.GROK_DISCOVERY_URL) {
          return jsonRes(200, { issuer: __constants.GROK_ISSUER, device_authorization_endpoint: 'https://evil.example/device' });
        }
        throw new Error('should not call evil endpoint');
      },
    }),
    /设备码地址无效/,
  );

  // discovery 网络异常时回落内置端点，且过滤掉非 xAI 验证链接
  const session = await grokLogin.startGrokDeviceLogin({
    fetcher: async (url) => {
      if (url === __constants.GROK_DISCOVERY_URL) throw new Error('network down');
      if (url === __constants.GROK_DEVICE_CODE_URL) {
        return jsonRes(200, {
          device_code: 'dc-fallback',
          user_code: 'WXYZ-1234',
          verification_uri: 'https://phish.example/login',
          verification_uri_complete: 'https://phish.example/login?code=1',
        });
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  assert.equal(session.verificationUri, grokLogin.GROK_DEVICE_VERIFY_URL);
  assert.equal(session.verificationUriComplete, '');
});

test('Grok 设备码错误与生命周期：拒绝、过期、瞬时网络错误、并发轮询去重与取消', async () => {
  let tokenFetches = 0;
  let releasePending;
  const session = await grokLogin.startGrokDeviceLogin({
    discover: false,
    fetcher: async (url) => {
      if (url === __constants.GROK_DEVICE_CODE_URL) {
        return jsonRes(200, { device_code: 'dc-2', user_code: 'CODE-2' });
      }
      tokenFetches += 1;
      if (tokenFetches === 1) {
        await new Promise((resolve) => { releasePending = resolve; });
        return jsonRes(400, { error: 'authorization_pending' });
      }
      if (tokenFetches === 2) throw new Error('ETIMEDOUT');
      if (tokenFetches === 3) return jsonRes(503, { error: 'temporarily_unavailable' });
      return jsonRes(400, { error: 'access_denied' });
    },
  });

  // 并发两次 poll 共用同一在途请求
  const p1 = session.poll();
  const p2 = session.poll();
  releasePending();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(tokenFetches, 1);
  assert.equal(r1.status, 'pending');
  assert.equal(r2.status, 'pending');

  // 瞬时网络错误与 503 均保持 pending
  const netErr = await session.poll();
  assert.equal(netErr.status, 'pending');
  assert.ok(netErr.error);
  const srvErr = await session.poll();
  assert.equal(srvErr.status, 'pending');
  assert.match(srvErr.error, /503/);

  // access_denied 立即失败
  const denied = await session.poll();
  assert.equal(denied.status, 'failed');
  assert.match(denied.error, /拒绝/);

  // expired_token 立即过期
  const expSession = await grokLogin.startGrokDeviceLogin({
    discover: false,
    fetcher: async (url) => url === __constants.GROK_DEVICE_CODE_URL
      ? jsonRes(200, { device_code: 'dc-3', user_code: 'CODE-3' })
      : jsonRes(400, { error: 'expired_token' }),
  });
  assert.deepEqual(await expSession.poll(), { status: 'expired' });

  // cancel 后轮询直接返回 canceled
  const cancelSession = await grokLogin.startGrokDeviceLogin({
    discover: false,
    fetcher: async () => jsonRes(200, { device_code: 'dc-4', user_code: 'CODE-4' }),
  });
  await cancelSession.cancel();
  assert.deepEqual(await cancelSession.poll(), { status: 'canceled' });
});

test('Grok 独立快照隔离：续期保留 qdIsolated 且绝不写回本机 GROK_HOME/auth.json', async () => {
  const prevHome = process.env.GROK_HOME;
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-isolated-'));
  try {
    process.env.GROK_HOME = tempHome;
    const scope = `${__constants.GROK_ISSUER}::${__constants.GROK_CLIENT_ID}`;
    const liveFile = {
      [scope]: { key: 'live-at', refresh_token: 'shared-rt', email: 'live@example.com' },
    };
    const authFilePath = path.join(tempHome, 'auth.json');
    fs.writeFileSync(authFilePath, JSON.stringify(liveFile));

    // 即使 refresh_token 巧合一致，带 qdIsolated 的快照也绝不写回 live 文件
    const isolated = grokLogin.buildGrokAuthSnapshot({
      access_token: fakeJwt({ sub: 'u1', email: 'iso@example.com' }),
      refresh_token: 'shared-rt',
      expires_in: 3600,
    }).auth;
    const refreshed = await refreshCliAuth('grok', isolated, async (url) => {
      if (url === __constants.GROK_DISCOVERY_URL) {
        return jsonRes(200, { issuer: __constants.GROK_ISSUER, token_endpoint: __constants.GROK_TOKEN_URL });
      }
      return jsonRes(200, { access_token: 'new-iso-at', refresh_token: 'new-iso-rt', expires_in: 3600 });
    }, 5_000);

    assert.equal(refreshed.qdIsolated, true);
    assert.equal(refreshed.refresh_token, 'new-iso-rt');
    assert.equal(writeLiveIfCurrent('grok', isolated, refreshed), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(authFilePath, 'utf8')), liveFile);
  } finally {
    if (prevHome === undefined) delete process.env.GROK_HOME; else process.env.GROK_HOME = prevHome;
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

// ── Grok Bot 独立 PKCE 登录（loginDeepControl + auth/poll + GetMe）────────────

test('Grok Bot 独立登录：PKCE 链接参数准确、轮询 404→200、调 GetMe 补齐邮箱并保留 team_id', async () => {
  const calls = [];
  let pollCount = 0;
  const accessJwt = fakeJwt({
    iss: 'https://authentication.cursor.sh',
    aud: 'https://cursor.com',
    type: 'session',
    sub: 'google-oauth2|user_grokbot_99',
    exp: Math.floor(Date.now() / 1000) + 3600,
  });

  const fetcher = async (url, init = {}) => {
    calls.push({ url, init });
    if (String(url).startsWith(grokBotLogin.GROKBOT_POLL_URL)) {
      pollCount += 1;
      if (pollCount === 1) return jsonRes(404, {});
      return jsonRes(200, {
        accessToken: accessJwt,
        refreshToken: 'rt-grokbot-isolated',
        selectedTeamId: 789,
      });
    }
    if (url === grokBotLogin.GROKBOT_GET_ME_URL) {
      return jsonRes(200, {
        authId: 'google-oauth2|user_grokbot_99',
        email: 'SandUser@Example.com',
      });
    }
    throw new Error(`unexpected url: ${url}`);
  };

  const session = grokBotLogin.startGrokBotLogin({ fetcher });
  assert.equal(session.mode, 'browser');

  const loginUrl = new URL(session.url);
  assert.equal(loginUrl.origin, 'https://cursor.com');
  assert.equal(loginUrl.pathname, '/loginDeepControl');
  assert.equal(loginUrl.searchParams.get('mode'), 'login');
  assert.equal(loginUrl.searchParams.get('redirectTarget'), 'sand');
  assert.equal(loginUrl.searchParams.get('supportsSelectedTeamLogin'), 'true');
  assert.equal(loginUrl.searchParams.get('verifier'), null); // verifier 绝不进登录链接
  const uuid = loginUrl.searchParams.get('uuid');
  const challenge = loginUrl.searchParams.get('challenge');
  assert.ok(uuid && challenge);

  // 第 1 次 404 → pending
  assert.deepEqual(await session.poll(), { status: 'pending' });
  // 第 2 次 200 → 自动调 GetMe 并完成
  const done = await session.poll();
  assert.equal(done.status, 'success');
  assert.equal(done.display, 'sanduser@example.com');
  assert.equal(done.fingerprint, 'google-oauth2|user_grokbot_99');

  // 校验轮询 URL 中的 PKCE verifier 与 challenge 严格匹配
  const pollUrl = new URL(calls[0].url);
  assert.equal(pollUrl.searchParams.get('uuid'), uuid);
  const verifier = pollUrl.searchParams.get('verifier');
  assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), challenge);

  // 校验 GetMe 请求头带 checksum 与 x-cursor-team-id
  const meCall = calls.find((c) => c.url === grokBotLogin.GROKBOT_GET_ME_URL);
  assert.ok(meCall);
  assert.equal(meCall.init.headers['x-cursor-team-id'], '789');
  assert.equal(meCall.init.headers['x-cursor-client-type'], 'sand');

  const stored = session.getAuth();
  assert.equal(stored.auth.qdIsolated, true);
  assert.equal(stored.auth.team_id, '789');
  assert.equal(stored.auth.email, 'sanduser@example.com');
  assert.ok(stored.auth.machine_id);
  assert.ok(meCall.init.headers['x-cursor-checksum'].endsWith(stored.auth.machine_id));

  // 用产出的快照直接查 GetSandUsageStatus，确认会透传 x-cursor-team-id 与 machine_id checksum
  const usageCalls = [];
  const meter = (key, remaining, total, unit, resetAt, extra = {}) => ({ key, remaining, total, unit, resetAt, ...extra });
  const windows = await queryGrokBotUsage(
    async (url, init) => {
      usageCalls.push({ url, init });
      return jsonRes(200, {
        currentPeriodStart: '2026-09-16T14:32:26.781Z',
        nextResetTimestampUtc: '2026-09-23T14:32:26.781Z',
        usagePercent: 35,
      });
    },
    meter,
    10_000,
    { variables: { [SNAPSHOT_KEY]: JSON.stringify(stored.auth) } },
  );
  assert.equal(windows[0].remaining, 65);
  assert.equal(usageCalls[0].init.headers['x-cursor-team-id'], '789');
  assert.ok(usageCalls[0].init.headers['x-cursor-checksum'].endsWith(stored.auth.machine_id));
});

test('Grok Bot 独立登录：GetMe 失败不阻塞登录、拒绝策略 403、拒绝 xAI JWT、忽略 teamId=0', async () => {
  // GetMe 500 时回落 JWT email，且 selectedTeamId=0 不写 team_id
  const session = grokBotLogin.startGrokBotLogin({
    fetcher: async (url) => {
      if (String(url).startsWith(grokBotLogin.GROKBOT_POLL_URL)) {
        return jsonRes(200, {
          accessToken: fakeJwt({ sub: 'auth0|u2', email: 'jwt@example.com', exp: Math.floor(Date.now() / 1000) + 3600 }),
          refreshToken: 'rt-2',
          selectedTeamId: 0,
        });
      }
      return jsonRes(500, { error: 'internal' });
    },
  });
  const done = await session.poll();
  assert.equal(done.status, 'success');
  assert.equal(done.display, 'jwt@example.com');
  assert.equal(session.getAuth().auth.team_id, undefined);

  // 403 sign_in_policy_violation 明确失败
  const denied = grokBotLogin.startGrokBotLogin({
    fetcher: async () => jsonRes(403, { code: 'sign_in_policy_violation' }),
  });
  const deniedRes = await denied.poll();
  assert.equal(deniedRes.status, 'failed');
  assert.match(deniedRes.error, /策略拒绝/);

  // 拒绝误发的 xAI JWT
  assert.throws(
    () => grokBotLogin.buildGrokBotAuthSnapshot({
      accessToken: fakeJwt({ iss: 'https://auth.x.ai', sub: 'x1' }),
      refreshToken: 'rt-x',
    }),
    /不是 Grok Bot/,
  );

  // 5xx 保持 pending，cancel 立即取消
  const transient = grokBotLogin.startGrokBotLogin({
    fetcher: async () => jsonRes(502, {}),
  });
  const tRes = await transient.poll();
  assert.equal(tRes.status, 'pending');
  assert.match(tRes.error, /502/);
  await transient.cancel();
  assert.deepEqual(await transient.poll(), { status: 'canceled' });
});

test('Grok Bot 本机 sand-secrets 解析：从 cursor-account-profile 补齐邮箱、读取 team_id 并兼容 plaintext:v1:', () => {
  assert.equal(oscryptDecrypt(Buffer.alloc(32), 'plaintext:v1:hello-plain'), 'hello-plain');

  const noEmailJwt = fakeJwt({ sub: 'google-oauth2|u3', exp: Math.floor(Date.now() / 1000) + 3600 });
  const parsed = parseGrokBotLiveEntry(
    { 'cursor-machine-id': 'plaintext:v1:mach-9' },
    {
      'cursor-access-token': `plaintext:v1:${noEmailJwt}`,
      'cursor-refresh-token': 'plaintext:v1:rt-live-9',
      'cursor-account-profile': `plaintext:v1:${JSON.stringify({ email: 'Profile@Example.com' })}`,
      'cursor-selected-team-id': 'plaintext:v1:456',
    },
    (cipher) => oscryptDecrypt(Buffer.alloc(32), cipher),
  );
  assert.equal(parsed.machine_id, 'mach-9');
  assert.equal(parsed.sub, 'google-oauth2|u3');
  assert.equal(parsed.email, 'profile@example.com');
  assert.equal(parsed.team_id, '456');
  assert.deepEqual(cliIdentity('grokbot', parsed), { fingerprint: 'google-oauth2|u3', display: 'profile@example.com' });

  // 损坏的 profile JSON 和 team_id='0' 均安全忽略
  const partial = parseGrokBotLiveEntry(
    { 'cursor-machine-id': 'plaintext:v1:mach-10' },
    {
      'cursor-access-token': `plaintext:v1:${noEmailJwt}`,
      'cursor-refresh-token': 'plaintext:v1:rt-live-10',
      'cursor-account-profile': 'plaintext:v1:{broken',
      'cursor-selected-team-id': 'plaintext:v1:0',
    },
    (cipher) => oscryptDecrypt(Buffer.alloc(32), cipher),
  );
  assert.equal(partial.email, undefined);
  assert.equal(partial.team_id, undefined);
});
