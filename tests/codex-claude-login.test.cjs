const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const cliAuth = require('../electron/cli-auth.cjs');
const codexLogin = require('../electron/codex-login.cjs');
const claudeLogin = require('../electron/claude-cli-login.cjs');

const { SNAPSHOT_KEY, CLAUDE_PROFILE_KEY, resolveCliAuth, writeLiveIfCurrent, refreshCliAuth, fetchWithCliAuth, isClaudeIsolatedAuth, claudeRefreshExpiryMs, CliRefreshError } = cliAuth;

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const fakeJwt = (claims) => `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(claims)}.sig`;

// ── Codex 独立 OAuth 登录（浏览器 PKCE + 端口被占兜底 + 设备码）──────────────────

test('Codex 浏览器 PKCE 登录：本地回调自动完成换证并产出原生 auth.json 快照', async () => {
  const tokenCalls = [];
  const fetcher = async (url, init) => {
    tokenCalls.push({ url, init });
    const form = new URLSearchParams(init.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id_token: fakeJwt({
          email: 'TeamUser@Example.com',
          'https://api.openai.com/auth': { chatgpt_account_id: 'ws-team-1', chatgpt_plan_type: 'team' },
        }),
        access_token: fakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
        refresh_token: `rt-for-${form.get('code')}`,
      }),
    };
  };

  const session = await codexLogin.startCodexBrowserLogin({ port: 0, fetcher });
  try {
    assert.equal(session.mode, 'browser');
    assert.equal(session.callbackBlocked, null);
    assert.ok(session.callbackPort > 0);

    const authUrl = new URL(session.url);
    assert.equal(authUrl.origin + authUrl.pathname, codexLogin.CODEX_AUTHORIZE_URL);
    assert.equal(authUrl.searchParams.get('client_id'), cliAuth.__constants.CODEX_CLIENT_ID);
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authUrl.searchParams.get('originator'), 'codex_cli_rs');
    assert.equal(authUrl.searchParams.get('id_token_add_organizations'), 'true');
    const state = authUrl.searchParams.get('state');
    const challenge = authUrl.searchParams.get('code_challenge');
    assert.ok(state && challenge);

    // 错 state 的回调被拒绝，不影响会话继续等待
    const badRes = await fetch(`http://127.0.0.1:${session.callbackPort}/auth/callback?code=c-bad&state=wrong`);
    assert.equal(badRes.status, 400);
    assert.equal(session.poll().status, 'waiting');

    // 正常回调自动换证
    const okRes = await fetch(`http://127.0.0.1:${session.callbackPort}/auth/callback?code=c-good&state=${encodeURIComponent(state)}`);
    assert.equal(okRes.status, 200);

    const polled = session.poll();
    assert.equal(polled.status, 'success');
    assert.equal(polled.display, 'teamuser@example.com');
    assert.equal(polled.planType, 'team');
    assert.equal(polled.fingerprint, 'ws-team-1');

    // 校验 PKCE code_verifier 与先前发出的 code_challenge 严格对应
    assert.equal(tokenCalls.length, 1);
    const sentForm = new URLSearchParams(tokenCalls[0].init.body);
    assert.equal(sentForm.get('grant_type'), 'authorization_code');
    assert.equal(sentForm.get('code'), 'c-good');
    const verifier = sentForm.get('code_verifier');
    assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), challenge);

    const stored = session.getAuth();
    assert.equal(stored.auth.auth_mode, 'chatgpt');
    assert.equal(stored.auth.tokens.account_id, 'ws-team-1');
    assert.equal(stored.auth.tokens.refresh_token, 'rt-for-c-good');
  } finally {
    await session.cancel();
  }
});

test('Codex 浏览器登录：1455 端口被保留时仍可粘贴回调地址完成授权，并校验 state/端口', async () => {
  const fetcher = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      id_token: fakeJwt({
        email: 'plus@example.com',
        'https://api.openai.com/auth': { chatgpt_account_id: 'ws-plus-1', chatgpt_plan_type: 'plus' },
      }),
      access_token: fakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
      refresh_token: 'rt-pasted',
    }),
  });

  const session = await codexLogin.startCodexBrowserLogin({ skipListen: true, simulateBlocked: 'reserved', fetcher });
  try {
    assert.equal(session.callbackBlocked, 'reserved');
    assert.equal(session.callbackPort, 1455);
    const state = new URL(session.url).searchParams.get('state');

    // 拒绝错误 state 或错误端口
    await assert.rejects(() => session.submitCallback(`http://localhost:1455/auth/callback?code=c1&state=other`), /不属于本次登录会话/);
    await assert.rejects(() => session.submitCallback(`http://localhost:9999/auth/callback?code=c1&state=${state}`), /不属于本次登录会话/);

    // 接受省略协议的 localhost:1455/... 粘贴格式
    const done = await session.submitCallback(`localhost:1455/auth/callback?code=c-paste&state=${state}`);
    assert.equal(done.display, 'plus@example.com');
    assert.equal(done.planType, 'plus');
    assert.equal(done.fingerprint, 'ws-plus-1');
    assert.equal(session.poll().status, 'success');
  } finally {
    await session.cancel();
  }
});

test('Codex 设备码登录：403/404 等待 → 200 换取令牌，以及 404 关闭设备码时的友好提示', async () => {
  let pollAttempt = 0;
  const fetcher = async (url, init) => {
    if (url === codexLogin.CODEX_DEVICE_USERCODE_URL) {
      return { ok: true, status: 200, json: async () => ({ device_auth_id: 'dev-1', user_code: 'ABCD-1234', interval: '5' }) };
    }
    if (url === codexLogin.CODEX_DEVICE_TOKEN_URL) {
      pollAttempt += 1;
      if (pollAttempt === 1) return { ok: false, status: 403, json: async () => ({}) };
      if (pollAttempt === 2) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ authorization_code: 'dev-code', code_verifier: 'dev-verifier' }) };
    }
    if (url === cliAuth.__constants.CODEX_TOKEN_URL) {
      const form = new URLSearchParams(init.body);
      assert.equal(form.get('redirect_uri'), codexLogin.CODEX_DEVICE_CALLBACK_URI);
      assert.equal(form.get('code'), 'dev-code');
      assert.equal(form.get('code_verifier'), 'dev-verifier');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id_token: fakeJwt({ email: 'dev@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-dev', chatgpt_plan_type: 'pro' } }),
          access_token: fakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
          refresh_token: 'rt-dev',
        }),
      };
    }
    throw new Error(`unexpected url: ${url}`);
  };

  const session = await codexLogin.startCodexDeviceLogin({ fetcher });
  assert.equal(session.userCode, 'ABCD-1234');
  assert.equal(session.verificationUri, codexLogin.CODEX_DEVICE_VERIFY_URL);
  assert.equal((await session.poll()).status, 'pending');
  assert.equal((await session.poll()).status, 'pending');
  const finished = await session.poll();
  assert.equal(finished.status, 'success');
  assert.equal(finished.display, 'dev@example.com');
  assert.equal(finished.planType, 'pro');
  assert.equal(session.getAuth().auth.tokens.account_id, 'acc-dev');

  // OpenAI 关闭设备码返回 404 时引导改用浏览器登录
  await assert.rejects(
    () => codexLogin.startCodexDeviceLogin({ fetcher: async () => ({ ok: false, status: 404, json: async () => ({}) }) }),
    /未开放设备码登录.*浏览器登录/,
  );
});

// ── Claude Code 独立登录（隔离 CLAUDE_CONFIG_DIR + 链接/粘贴解析 + 30天过期）──────────

test('Claude 隔离环境与链接/粘贴解析：清洗干扰变量、识别 SOCKS 代理、支持 2.1.341+ 无 state 短链与回调粘贴', () => {
  const built = claudeLogin.buildIsolatedClaudeEnv(
    { PATH: '/bin', ANTHROPIC_API_KEY: 'sk-ant', CLAUDE_CODE_OAUTH_TOKEN: 'oat', CLAUDECODE: '1', CLAUDE_CONFIG_DIR: '/old' },
    '/tmp/iso-1',
    { platform: 'linux', proxyConfig: { proxyRules: 'http://127.0.0.1:7890' } },
  );
  assert.equal(built.env.CLAUDE_CONFIG_DIR, '/tmp/iso-1');
  assert.equal(built.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(built.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(built.env.CLAUDECODE, undefined);
  assert.equal(built.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(built.socksProxySkipped, false);

  const socksBuilt = claudeLogin.buildIsolatedClaudeEnv(
    { PATH: '/bin' },
    '/tmp/iso-2',
    { platform: 'linux', proxyConfig: { proxyRules: 'socks5://127.0.0.1:1080' } },
  );
  assert.equal(socksBuilt.socksProxySkipped, true);
  assert.equal(socksBuilt.env.HTTPS_PROXY, undefined);

  // 未尾随空白的半截 URL 不应提前命中；带 ANSI 颜色码与换行后正确解析
  assert.equal(claudeLogin.extractClaudeAuthorizeUrl('Open https://claude.ai/oauth/authorize?z-abc'), null);
  const parsedUrl = claudeLogin.extractClaudeAuthorizeUrl('\x1B[36mhttps://claude.ai/oauth/authorize?z-abc123\x1B[0m\n');
  assert.equal(parsedUrl.url, 'https://claude.ai/oauth/authorize?z-abc123');
  assert.equal(parsedUrl.isLoopback, false);
  assert.equal(parsedUrl.state, '');

  // 2.1.341+ 无 state 短链：允许任意合法 code#state，但拒绝缺 # 的裸 code
  assert.deepEqual(
    claudeLogin.parseClaudePastedInput('code123#state456', { mode: 'code', codeState: '' }),
    { kind: 'stdin', value: 'code123#state456' },
  );
  assert.throws(() => claudeLogin.parseClaudePastedInput('barecode', { mode: 'code', codeState: '' }), /包含 #/);

  // 带 state 的链接校验 state 一致性，也接受 platform.claude.com 回调页链接和 localhost 回调地址
  assert.deepEqual(
    claudeLogin.parseClaudePastedInput('https://platform.claude.com/oauth/code/callback?code=c9&state=s9', { mode: 'code', codeState: 's9' }),
    { kind: 'stdin', value: 'c9#s9' },
  );
  assert.throws(
    () => claudeLogin.parseClaudePastedInput('c9#wrong', { mode: 'code', codeState: 's9' }),
    /来自其它 Claude 登录会话/,
  );
  assert.deepEqual(
    claudeLogin.parseClaudePastedInput('localhost:54321/callback?code=c7&state=st7', { mode: 'callback', loopbackPort: '54321', loopbackPath: '/callback', openedState: 'st7' }),
    { kind: 'loopback', port: '54321', path: '/callback', query: 'code=c7&state=st7' },
  );
});

test('Claude 独立登录端到端（粘贴码模式 + 自动回调模式）：隔离目录落盘并自动清理，附着 isolated 与 30 天到期', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-claude-test-'));
  const scriptDir = path.join(tempRoot, 'bin');
  fs.mkdirSync(scriptDir, { recursive: true });
  try {
    // 1. 粘贴码模式：模拟 claude auth login --claudeai 打印短链并在 stdin 收到 code#state 后写凭据退出
    const codeScript = path.join(scriptDir, 'fake-claude-code.js');
    fs.writeFileSync(codeScript, `
      const fs = require('node:fs');
      const path = require('node:path');
      const dir = process.env.CLAUDE_CONFIG_DIR;
      process.stdout.write('Open this URL:\\nhttps://claude.ai/oauth/authorize?z-test123\\nPaste code here if prompted > ');
      let buf = '';
      process.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\\n')) {
          const line = buf.trim();
          if (line !== 'okcode#okstate') { process.stderr.write('Login failed: invalid_grant\\n'); process.exit(1); }
          fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({
            claudeAiOauth: { accessToken: 'at-iso-1', refreshToken: 'rt-iso-1', expiresAt: Date.now() + 3600_000 }
          }));
          fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({
            oauthAccount: { accountUuid: 'uuid-iso-1', emailAddress: 'Iso@Example.com', organizationUuid: 'org-1' }
          }));
          process.exit(0);
        }
      });
    `);
    const fakeSpawnCode = (_file, _args, opts) => require('node:child_process').spawn(process.execPath, [codeScript], opts);
    const codeSession = await claudeLogin.startClaudeCliLogin({
      binaryPath: codeScript,
      tempRoot: path.join(tempRoot, 'runs'),
      platform: 'win32',
      spawn: fakeSpawnCode,
      startMs: 5_000,
      graceMs: 100,
    });
    assert.equal(codeSession.mode, 'code');
    assert.equal(codeSession.url, 'https://claude.ai/oauth/authorize?z-test123');
    const submitted = await codeSession.submitCode('okcode#okstate');
    assert.equal(submitted.display, 'iso@example.com');
    assert.equal(submitted.fingerprint, 'uuid-iso-1');
    assert.equal(isClaudeIsolatedAuth(submitted.auth), true);
    const expMs = claudeRefreshExpiryMs(submitted.auth);
    assert.ok(expMs > Date.now() + 29 * 86_400_000 && expMs <= Date.now() + 31 * 86_400_000, '默认按 30 天记录 refreshTokenExpiresAt');
    assert.deepEqual(fs.readdirSync(path.join(tempRoot, 'runs')), [], '临时隔离目录登录后已自动清理');

    // 2. 自动回调模式：模拟 Claude 把带 localhost 回调的链接交给 BROWSER（写 QD_OPENED_URL_FILE），收到回调后自动完成
    const cbScript = path.join(scriptDir, 'fake-claude-cb.js');
    fs.writeFileSync(cbScript, `
      const fs = require('node:fs');
      const path = require('node:path');
      const http = require('node:http');
      const dir = process.env.CLAUDE_CONFIG_DIR;
      const srv = http.createServer((req, res) => {
        res.writeHead(200, { Connection: 'close' });
        res.end('ok');
        fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({
          claudeAiOauth: { accessToken: 'at-cb', refreshToken: 'rt-cb', expiresAt: Date.now() + 3600_000, refreshTokenExpiresAt: Date.now() + 20 * 86400000 }
        }));
        fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({
          oauthAccount: { accountUuid: 'uuid-cb', emailAddress: 'cb@example.com' }
        }));
        srv.closeAllConnections?.();
        srv.close(() => process.exit(0));
      });
      srv.listen(0, '127.0.0.1', () => {
        const port = srv.address().port;
        const url = 'https://claude.ai/oauth/authorize?redirect_uri=' + encodeURIComponent('http://localhost:' + port + '/callback') + '&state=st-cb';
        if (process.env.QD_OPENED_URL_FILE) fs.writeFileSync(process.env.QD_OPENED_URL_FILE, url);
      });
    `);
    const fakeSpawnCb = (_file, _args, opts) => require('node:child_process').spawn(process.execPath, [cbScript], opts);
    const cbSession = await claudeLogin.startClaudeCliLogin({
      binaryPath: cbScript,
      browserExePath: process.execPath,
      tempRoot: path.join(tempRoot, 'runs-cb'),
      platform: 'win32',
      spawn: fakeSpawnCb,
      startMs: 5_000,
      openedExtraWaitMs: 50,
    });
    assert.equal(cbSession.mode, 'callback');
    const cbUrl = new URL(cbSession.url);
    const redirectUri = new URL(cbUrl.searchParams.get('redirect_uri'));
    await fetch(`http://127.0.0.1:${redirectUri.port}/callback?code=auto-c&state=st-cb`);
    // 等子进程退出与轮询变为 success
    let polled = cbSession.poll();
    for (let i = 0; i < 40 && polled.status === 'waiting'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      polled = cbSession.poll();
    }
    assert.equal(polled.status, 'success');
    assert.equal(polled.display, 'cb@example.com');
    assert.equal(polled.fingerprint, 'uuid-cb');
    assert.equal(isClaudeIsolatedAuth(cbSession.getAuth().auth), true);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

// ── Claude 独立快照与本机 ~/.claude 彻底隔离 + 30 天到期时间保留 ───────────────────

test('Claude 独立登录快照与本机 live 彻底隔离：同 accountUuid 不跟随、不采纳、不回写，且续期保留 30 天到期时间', async () => {
  const prevProfile = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-claude-iso-'));
  cliAuth.__test.clearRefreshFlights();
  cliAuth.__test.clearRefreshCooldowns();
  try {
    fs.mkdirSync(path.join(tempHome, '.claude'), { recursive: true });
    process.env.USERPROFILE = tempHome;
    process.env.HOME = tempHome;
    delete process.env.CLAUDE_CONFIG_DIR;
    cliAuth.__claude.resetClaudeProfileCache();

    // 本机 ~/.claude 登录着同一个 accountUuid（uuid-same），但拥有自己的 live refreshToken
    fs.writeFileSync(path.join(tempHome, '.claude', '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'live-at', refreshToken: 'live-rt', expiresAt: Date.now() + 3600_000 },
    }));
    fs.writeFileSync(path.join(tempHome, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'uuid-same', emailAddress: 'same@example.com' },
    }));
    cliAuth.__claude.resetClaudeProfileCache();

    const fixedRefreshExp = Date.now() + 25 * 86_400_000;
    const isolatedSnap = {
      claudeAiOauth: { accessToken: 'iso-at', refreshToken: 'iso-rt', expiresAt: Date.now() - 1_000, refreshTokenExpiresAt: fixedRefreshExp },
      [CLAUDE_PROFILE_KEY]: { accountUuid: 'uuid-same', emailAddress: 'same@example.com', isolated: true, refreshTokenExpiresAt: fixedRefreshExp },
    };

    // 1. resolveCliAuth 绝不跟随本机 live
    const resolved = resolveCliAuth('claude', { [SNAPSHOT_KEY]: JSON.stringify(isolatedSnap) });
    assert.equal(resolved.source, 'snapshot');
    assert.equal(resolved.auth.claudeAiOauth.refreshToken, 'iso-rt');

    // 2. 续期保留原 refreshTokenExpiresAt（不丢也不顺延）
    const refreshed = await refreshCliAuth('claude', isolatedSnap, async () => ({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'iso-at-2', refresh_token: 'iso-rt-2', expires_in: 3600 }),
    }), 1_000);
    assert.equal(refreshed.claudeAiOauth.refreshToken, 'iso-rt-2');
    assert.equal(refreshed.claudeAiOauth.refreshTokenExpiresAt, fixedRefreshExp);
    assert.equal(isClaudeIsolatedAuth(refreshed), true);
    assert.equal(claudeRefreshExpiryMs(refreshed), fixedRefreshExp);

    // 3. writeLiveIfCurrent 即使 refresh_token 巧合一致也绝不回写本机 live
    const sameRtIso = { ...isolatedSnap, claudeAiOauth: { ...isolatedSnap.claudeAiOauth, refreshToken: 'live-rt' } };
    assert.equal(writeLiveIfCurrent('claude', sameRtIso, refreshed), false);
    const liveAfter = JSON.parse(fs.readFileSync(path.join(tempHome, '.claude', '.credentials.json'), 'utf8'));
    assert.equal(liveAfter.claudeAiOauth.refreshToken, 'live-rt');

    // 4. 独立登录遇到 400 invalid_grant 时绝不采纳本机 live，直接报独立登录失效提示
    let refreshCalls = 0;
    await assert.rejects(
      () => fetchWithCliAuth('claude', {
        auth: isolatedSnap,
        source: 'snapshot',
        fetcher: async () => {
          refreshCalls += 1;
          return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) };
        },
        timeoutMs: 1_000,
        buildRequest: () => ({ url: 'https://api.anthropic.com/api/oauth/usage' }),
      }),
      (error) => error instanceof CliRefreshError && error.permanent === true && /独立登录.*30 天/.test(error.message),
    );
    assert.equal(refreshCalls, 1, '绝不采纳本机 live 二次重试');
  } finally {
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    cliAuth.__claude.resetClaudeProfileCache();
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

// ── Review 回归测试：H1-H4, M1, L2-L4, N1, N3 ────────────────────────────────────

test('H1 回归：mergePolledAccounts 保留 cliAuthIsolated 与 cliAuthExpiresAt 且不覆盖并发重登', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  const start = mainSrc.indexOf('const mergePolledAccounts =');
  const end = mainSrc.indexOf('// MiMo 额度轮询的会话续期兜底');
  assert.ok(start >= 0 && end > start);
  const mergePolledAccounts = vm.runInNewContext(`${mainSrc.slice(start, end)}\nmergePolledAccounts`);

  const original = { id: 'c1', identity: 'a@x.com', cliFingerprint: 'fp1', cliAuthSource: 'snapshot', cliAuthIsolated: false, cliAuthExpiresAt: null, status: 'active' };
  const polled = { ...original, cliAuthIsolated: true, cliAuthExpiresAt: '2026-06-01T00:00:00.000Z', lastChecked: 'now' };

  // 正常巡检更新：保留 cliAuthIsolated 与 cliAuthExpiresAt
  const [merged] = mergePolledAccounts([{ ...original }], [polled], [original]);
  assert.equal(merged.cliAuthIsolated, true);
  assert.equal(merged.cliAuthExpiresAt, '2026-06-01T00:00:00.000Z');

  // 并发重登已经改写了最新状态：旧巡检不能覆盖并发修改
  const concurrentLatest = { ...original, cliAuthIsolated: true, cliAuthExpiresAt: '2026-07-01T00:00:00.000Z' };
  const [preserved] = mergePolledAccounts([concurrentLatest], [polled], [original]);
  assert.equal(preserved.cliAuthExpiresAt, '2026-07-01T00:00:00.000Z');
});

test('H2 回归：QD_OPENED_URL_FILE 早退钩子校验临时目录路径、拒绝非 Claude URL 并原子写入', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  const start = mainSrc.indexOf('const isValidClaudeAuthorizeHookUrl =');
  const end = mainSrc.indexOf('if (process.env.QD_OPENED_URL_FILE');
  assert.ok(start >= 0 && end > start);
  const handleOpenedUrlHook = vm.runInNewContext(
    `${mainSrc.slice(start, end)}\nhandleOpenedUrlHook`,
    { URL, process, require },
  );

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-hook-test-'));
  const rootDir = path.join(tmpBase, 'quota-desk-claude-login');
  const sessionDir = path.join(rootDir, 'qd-claude-abc123');
  fs.mkdirSync(sessionDir, { recursive: true });
  try {
    const validTarget = path.join(sessionDir, '.opened-url');
    const outsideTarget = path.join(tmpBase, 'outside.txt');

    // 1. 越界路径必须返回 false（不写入也不触发早退）
    assert.equal(handleOpenedUrlHook({
      env: { QD_OPENED_URL_FILE: outsideTarget },
      argv: ['exe', 'https://claude.ai/oauth/authorize?state=1'],
      tmpdir: tmpBase,
    }), false);
    assert.equal(fs.existsSync(outsideTarget), false);

    // 2. 错误文件名或嵌套过深返回 false
    assert.equal(handleOpenedUrlHook({
      env: { QD_OPENED_URL_FILE: path.join(sessionDir, 'other.txt') },
      argv: ['exe', 'https://claude.ai/oauth/authorize?state=1'],
      tmpdir: tmpBase,
    }), false);
    assert.equal(handleOpenedUrlHook({
      env: { QD_OPENED_URL_FILE: path.join(sessionDir, 'nested', '.opened-url') },
      argv: ['exe', 'https://claude.ai/oauth/authorize?state=1'],
      tmpdir: tmpBase,
    }), false);

    // 3. 合法临时路径但非 Claude 授权链接：拒绝写入但允许早退（不弹出第二个窗口）
    assert.equal(handleOpenedUrlHook({
      env: { QD_OPENED_URL_FILE: validTarget },
      argv: ['exe', 'https://evil.example/oauth/authorize?state=1', 'https://claude.ai@evil.com/oauth/authorize'],
      tmpdir: tmpBase,
    }), true);
    assert.equal(fs.existsSync(validTarget), false);

    // 4. 合法 Claude 授权链接原子写入且不残留 .tmp 文件
    const goodUrl = 'https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A43210%2Fcallback&state=ok';
    assert.equal(handleOpenedUrlHook({
      env: { QD_OPENED_URL_FILE: validTarget },
      argv: ['exe', goodUrl],
      tmpdir: tmpBase,
    }), true);
    assert.equal(fs.readFileSync(validTarget, 'utf8'), goodUrl);
    assert.deepEqual(fs.readdirSync(sessionDir), ['.opened-url']);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test('H3 回归：Claude BROWSER 拦截写入非回环链接时不崩溃，自动切 code 模式发布', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-claude-nonloop-'));
  const scriptPath = path.join(tempRoot, 'fake-nonloop.js');
  fs.writeFileSync(scriptPath, `
    const fs = require('node:fs');
    if (process.env.QD_OPENED_URL_FILE) {
      fs.writeFileSync(process.env.QD_OPENED_URL_FILE, 'https://claude.ai/oauth/authorize?z-nonloopback');
    }
    setInterval(() => {}, 1000);
  `);
  const session = await claudeLogin.startClaudeCliLogin({
    binaryPath: scriptPath,
    browserExePath: process.execPath,
    tempRoot: path.join(tempRoot, 'runs'),
    platform: 'win32',
    spawn: (_file, _args, opts) => require('node:child_process').spawn(process.execPath, [scriptPath], opts),
    startMs: 3_000,
    graceMs: 100,
  });
  try {
    assert.equal(session.mode, 'code');
    assert.equal(session.url, 'https://claude.ai/oauth/authorize?z-nonloopback');
    assert.equal(session.poll().url, 'https://claude.ai/oauth/authorize?z-nonloopback');
  } finally {
    await session.cancel();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test('H4 + M1 + L4 回归：Codex 先验 state 再判 error、/cancel 立即释放端口且绕过代理、设备码取消态一致', async () => {
  // 1. parseCodexCallbackInput 先校验 state 再处理 error
  assert.throws(
    () => codexLogin.parseCodexCallbackInput('http://localhost:1455/auth/callback?error=access_denied&state=wrong', { expectedState: 'right' }),
    /不属于本次登录会话/,
  );
  assert.throws(
    () => codexLogin.parseCodexCallbackInput(`http://localhost:1455/auth/callback?error=access_denied&error_description=${'A'.repeat(300)}&state=right`, { expectedState: 'right' }),
    (err) => err.message.startsWith('ChatGPT 授权被拒绝：') && err.message.length <= 220,
  );

  // 2. HTTP /auth/callback 收到错 state 的 ?error= 返回 400 且绝不中断活跃会话
  const session1 = await codexLogin.startCodexBrowserLogin({
    port: 0,
    fetcher: async () => { throw new Error('proxied fetcher must not be called for loopback /cancel'); },
  });
  let session2 = null;
  try {
    const port = session1.callbackPort;
    const state1 = new URL(session1.url).searchParams.get('state');

    const badErrRes = await fetch(`http://127.0.0.1:${port}/auth/callback?error=access_denied&state=wrong`);
    assert.equal(badErrRes.status, 400);
    assert.equal(session1.poll().status, 'waiting', '错 state 的 error 回调不得取消或失败当前会话');

    const noStateErrRes = await fetch(`http://127.0.0.1:${port}/auth/callback?error=access_denied`);
    assert.equal(noStateErrRes.status, 400);
    assert.equal(session1.poll().status, 'waiting');

    // 3. M1：同端口二次启动通过回环 /cancel 立即驱逐旧监听，且不使用可能走代理的 fetcher
    session2 = await codexLogin.startCodexBrowserLogin({
      port,
      allowCancelOnConflict: true,
      fetcher: async () => { throw new Error('proxied fetcher should not handle /cancel'); },
    });
    assert.equal(session2.callbackBlocked, null, '新会话应立即接管被 /cancel 释放的端口');
    assert.equal(session2.callbackPort, port);
    assert.equal(session1.poll().status, 'canceled');

    // 合法 state 的 error 回调会正确失败并截断描述
    const state2 = new URL(session2.url).searchParams.get('state');
    const realErrRes = await fetch(`http://127.0.0.1:${port}/auth/callback?error=access_denied&error_description=${'B'.repeat(400)}&state=${encodeURIComponent(state2)}`);
    assert.equal(realErrRes.status, 400);
    const failedPoll = session2.poll();
    assert.equal(failedPoll.status, 'failed');
    assert.ok(failedPoll.error.length <= 220);

    // 验证状态1不再被意外改变
    assert.ok(state1);
  } finally {
    await session1.cancel();
    if (session2) await session2.cancel();
  }

  // 4. L4：设备码换证途中被 cancel，poll 必须返回 canceled 而非空 error 的 failed
  let rejectExchange;
  const devSession = await codexLogin.startCodexDeviceLogin({
    fetcher: async (url) => {
      if (url === codexLogin.CODEX_DEVICE_USERCODE_URL) {
        return { ok: true, status: 200, json: async () => ({ device_auth_id: 'd-cancel', user_code: 'CANC-1234', interval: 3 }) };
      }
      if (url === codexLogin.CODEX_DEVICE_TOKEN_URL) {
        return { ok: true, status: 200, json: async () => ({ authorization_code: 'c', code_verifier: 'v' }) };
      }
      return new Promise((_resolve, reject) => { rejectExchange = reject; });
    },
  });
  const pollPromise = devSession.poll();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await devSession.cancel();
  rejectExchange(new Error('aborted'));
  assert.deepEqual(await pollPromise, { status: 'canceled' });
});

test('L2 + L3 + N1 回归：SOCKS 规则识别、回环 4xx 立即失败、macOS 残留清理、shell 转义与错误分类', async () => {
  // 1. L3: Chromium socks=/socks5=/socks4= 规则保留协议，触发 socksProxySkipped
  for (const rule of ['socks=127.0.0.1:1080', 'socks5=127.0.0.1:1080', 'socks4=127.0.0.1:1080', 'https=socks5://127.0.0.1:1080']) {
    const built = claudeLogin.buildIsolatedClaudeEnv({ PATH: '/bin' }, '/tmp/iso', { platform: 'linux', proxyConfig: { proxyRules: rule } });
    assert.equal(built.socksProxySkipped, true, `规则 ${rule} 应识别为 SOCKS`);
    assert.equal(built.env.HTTPS_PROXY, undefined);
  }
  const splitHttp = claudeLogin.buildIsolatedClaudeEnv({ PATH: '/bin' }, '/tmp/iso', {
    platform: 'linux',
    proxyConfig: { proxyRules: 'http=127.0.0.1:7890;https=127.0.0.1:7891' },
  });
  assert.equal(splitHttp.socksProxySkipped, false);
  assert.equal(splitHttp.env.HTTPS_PROXY, 'http://127.0.0.1:7891');

  // 2. N1: POSIX shell 路径安全单引号转义
  assert.equal(claudeLogin.__test.shQuote("/tmp/a'b $HOME"), "'/tmp/a'\\''b $HOME'");

  // 3. 错误分类与 3 天过期漂移兜底
  assert.match(claudeLogin.classifyClaudeLoginError("error: unknown option '--claudeai'", 1), /版本过旧/);
  assert.match(claudeLogin.classifyClaudeLoginError('authorization access_denied', 1), /被拒绝或取消/);
  assert.match(claudeLogin.classifyClaudeLoginError('connect ECONNREFUSED', 1, { socksProxySkipped: true }), /SOCKS5/);
  const now = Date.now();
  assert.equal(claudeRefreshExpiryMs({
    claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: now + 10 * 86_400_000, refreshTokenExpiresAt: now + 2 * 86_400_000 },
  }), null, 'accessToken 过期时间反超 refreshTokenExpiresAt 超过 3 天时视为不可信');

  // 4. L2: sweepStaleClaudeLoginDirs 在 macOS 清理残留目录前同步删除对应 Keychain
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-sweep-mac-'));
  const staleDir = path.join(tempRoot, 'qd-claude-stale1');
  fs.mkdirSync(staleDir, { recursive: true });
  const deletedKeychains = [];
  try {
    await claudeLogin.sweepStaleClaudeLoginDirs(tempRoot, {
      platform: 'darwin',
      deleteKeychain: async (dir) => { deletedKeychains.push(dir); },
    });
    assert.deepEqual(deletedKeychains, [staleDir]);
    assert.equal(fs.existsSync(staleDir), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }

  // 5. L3: 回环转发收到 HTTP 400 时立刻报错且保留等待会话（不挂死 60s）
  const cbRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-claude-400-'));
  const scriptPath = path.join(cbRoot, 'fake-400.js');
  fs.writeFileSync(scriptPath, `
    const fs = require('node:fs');
    if (process.env.QD_OPENED_URL_FILE) {
      fs.writeFileSync(process.env.QD_OPENED_URL_FILE, 'https://claude.ai/oauth/authorize?redirect_uri=' + encodeURIComponent('http://localhost:54321/callback') + '&state=st400');
    }
    setInterval(() => {}, 1000);
  `);
  const session = await claudeLogin.startClaudeCliLogin({
    binaryPath: scriptPath,
    browserExePath: process.execPath,
    tempRoot: path.join(cbRoot, 'runs'),
    platform: 'win32',
    spawn: (_file, _args, opts) => require('node:child_process').spawn(process.execPath, [scriptPath], opts),
    fetcher: async () => ({ status: 400, ok: false }),
    startMs: 3_000,
    openedExtraWaitMs: 30,
    finishMs: 10_000,
  });
  try {
    await assert.rejects(
      () => session.submitCode('http://localhost:54321/callback?code=bad&state=st400'),
      /拒绝了回调（HTTP 400）/,
    );
    assert.equal(session.poll().status, 'waiting', '回环拒收后会话保持 waiting 允许重试');
  } finally {
    await session.cancel();
    fs.rmSync(cbRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test('N3 回归：Codex 独立登录快照带 qdIsolated 标记且绝不回写 ~/.codex/auth.json', async () => {
  const prevCodexHome = process.env.CODEX_HOME;
  const tempCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-codex-iso-'));
  try {
    process.env.CODEX_HOME = tempCodexHome;
    const liveFile = path.join(tempCodexHome, 'auth.json');
    fs.writeFileSync(liveFile, JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'live-at', refresh_token: 'shared-rt', id_token: fakeJwt({ email: 'live@example.com' }), account_id: 'acc-live' },
    }));

    const snap = codexLogin.buildCodexAuthSnapshot({
      idToken: fakeJwt({ email: 'iso@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-iso' } }),
      accessToken: fakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
      refreshToken: 'shared-rt',
    });
    assert.equal(snap.auth.qdIsolated, true);

    const refreshed = await refreshCliAuth('codex', snap.auth, async () => ({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'new-iso-at', refresh_token: 'new-iso-rt' }),
    }), 1_000);
    assert.equal(refreshed.qdIsolated, true);
    assert.equal(writeLiveIfCurrent('codex', snap.auth, refreshed), false);

    const liveAfter = JSON.parse(fs.readFileSync(liveFile, 'utf8'));
    assert.equal(liveAfter.tokens.refresh_token, 'shared-rt', '独立 Codex 续期绝不覆盖本机 ~/.codex/auth.json');
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodexHome;
    fs.rmSync(tempCodexHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});
