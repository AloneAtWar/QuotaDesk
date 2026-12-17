// Xiaomi MiMo Token Plan 适配的单元测试。
// 接口语义参考 Javis603/token-monitor（src/shared/providers/mimo/limits.js）与
// cc-switch issue #2488 社区抓包；现官方地址已迁移到 mimo.mi.com/platform/api/v1 下的
// tokenPlan/usage（data.usage.items 的 plan_total_token 或 data.monthUsage.items
// 的 month_total_token）、tokenPlan/detail（currentPeriodEnd 重置时间）与
// balance（钱包余额）。percent 是 0–1 比例而非百分比（token-monitor #292）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  fetchMimoSnapshot,
  fetchMimoApiSnapshot,
  fetchMimoUsage,
  probeMimoSession,
  normalizeMimoApiKey,
  normalizeMimoOrigin,
  resolveMimoApiRequest,
  isAllowedMimoLoginUrl,
  isMimoCookieDomain,
  mimoCookieHeader,
  ProviderUsageError,
  __test,
} = require('../electron/provider-usage.cjs');
const { __mimo, queryAccount } = require('../electron/poller.cjs');
const { builtinConfigs } = require('../electron/builtin-configs.cjs');
const { readMimocodeLocalAuth } = require('../electron/cli-auth.cjs');

const jsonResponse = (payload, { status = 200, url = 'https://mimo.mi.com/platform/api/v1/x' } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  url,
  json: async () => payload,
});

const usagePayload = (items, container = 'usage') => ({
  code: 0,
  data: { [container]: { items, percent: 0.32 } },
});

const detailPayload = (overrides = {}) => ({
  code: 0,
  data: { planCode: 'Pro', planStatus: 'active', currentPeriodEnd: '2027-05-27 23:59:59', ...overrides },
});

const balancePayload = (overrides = {}) => ({
  code: 0,
  data: { balance: '12.34', cashBalance: '10.00', giftBalance: '2.34', currency: 'CNY', ...overrides },
});

const snapshotFetcher = ({ usage = usagePayload([{ name: 'plan_total_token', used: 1.2e11, limit: 4.56e11, percent: 0.263 }]), detail = detailPayload(), balance = balancePayload() } = {}) =>
  async (url) => {
    if (url.includes('/tokenPlan/usage')) return jsonResponse(usage);
    if (url.includes('/tokenPlan/detail')) return jsonResponse(detail);
    if (url.includes('/balance')) return jsonResponse(balance);
    throw new Error(`unexpected url ${url}`);
  };

test('isAllowedMimoLoginUrl allows current and legacy platform hosts plus Xiaomi passport hosts only', () => {
  assert.equal(isAllowedMimoLoginUrl('https://mimo.mi.com/platform/console/plan-manage'), true);
  assert.equal(isAllowedMimoLoginUrl('https://mimo.mi.com/platform/api/v1/genLoginUrl?currentPath=%2F'), true);
  assert.equal(isAllowedMimoLoginUrl('https://mimo.mi.com/sts?sign=token'), true);
  assert.equal(isAllowedMimoLoginUrl('https://platform.xiaomimimo.com/console/plan-manage'), true);
  assert.equal(isAllowedMimoLoginUrl('https://platform.xiaomimimo.com/api/v1/genLoginUrl?currentPath=%2F'), true);
  assert.equal(isAllowedMimoLoginUrl('https://account.xiaomi.com/fe/service/login?sid=mimo-mi-st'), true);
  assert.equal(isAllowedMimoLoginUrl('https://i.account.xiaomi.com/fe/service/login'), true);
  assert.equal(isAllowedMimoLoginUrl('https://mimo.mi.com.evil.com/'), false);
  assert.equal(isAllowedMimoLoginUrl('https://evil.xiaomi.com.example.com'), false);
  assert.equal(isAllowedMimoLoginUrl('http://mimo.mi.com'), false);
  assert.equal(isAllowedMimoLoginUrl('http://platform.xiaomimimo.com'), false);
  assert.equal(isAllowedMimoLoginUrl('https://mimo.mi.com:8443/'), false);
  assert.equal(isAllowedMimoLoginUrl('https://platform.xiaomimimo.com:8443/'), false);
  assert.equal(isAllowedMimoLoginUrl('not a url'), false);
});

test('isMimoCookieDomain covers current and legacy platform sessions plus Xiaomi passport cookies', () => {
  assert.equal(isMimoCookieDomain('mimo.mi.com'), true);
  assert.equal(isMimoCookieDomain('.mimo.mi.com'), true);
  assert.equal(isMimoCookieDomain('.platform.xiaomimimo.com'), true);
  assert.equal(isMimoCookieDomain('.xiaomimimo.com'), true);
  assert.equal(isMimoCookieDomain('account.xiaomi.com'), true);
  assert.equal(isMimoCookieDomain('.xiaomi.com'), true);
  assert.equal(isMimoCookieDomain('.mi.com'), false);
  assert.equal(isMimoCookieDomain('mimo.mi.com.evil.com'), false);
  assert.equal(isMimoCookieDomain('xiaomimimo.com.evil.com'), false);
  assert.equal(isMimoCookieDomain('minimaxi.com'), false);
});

test('mimoCookieHeader only sends platform cookies to the platform API', () => {
  const cookies = [
    { name: 'mimo-mi-st_serviceToken', value: 'new-tok', domain: '.mimo.mi.com' },
    { name: 'api-platform_serviceToken', value: 'tok', domain: '.platform.xiaomimimo.com' },
    { name: 'userId', value: '123', domain: '.xiaomimimo.com' },
    { name: 'passToken', value: 'secret', domain: '.xiaomi.com' },
    { name: 'serviceToken', value: 'passport', domain: 'account.xiaomi.com' },
    { name: 'unrelated', value: 'x', domain: '.mi.com' },
    { name: '', value: 'x', domain: '.platform.xiaomimimo.com' },
  ];
  const header = mimoCookieHeader(cookies);
  assert.match(header, /mimo-mi-st_serviceToken=new-tok/);
  assert.match(header, /api-platform_serviceToken=tok/);
  assert.match(header, /userId=123/);
  assert.equal(header.includes('passToken'), false);
  assert.equal(header.includes('passport'), false);
  assert.equal(header.includes('unrelated'), false);
});

test('mimoUsageItem reads plan_total_token and falls back to month shape', () => {
  const plan = __test.mimoUsageItem(usagePayload([
    { name: 'compensation_total_token', used: 1, limit: 10 },
    { name: 'plan_total_token', used: 25, limit: 100, percent: 0.25 },
  ]), ['plan_total_token', 'month_total_token']);
  assert.equal(plan.name, 'plan_total_token');
  assert.equal(plan.used, 25);
  assert.equal(plan.limit, 100);
  assert.equal(plan.usedPercent, 25);

  const month = __test.mimoUsageItem({
    code: 0,
    data: { monthUsage: { items: [{ name: 'month_total_token', used: 40, limit: 200 }] } },
  }, ['plan_total_token', 'month_total_token']);
  assert.equal(month.name, 'month_total_token');
  assert.equal(month.usedPercent, 20);
});

test('mimoUsageItem treats percent as a 0-1 ratio, never a percentage', () => {
  // token-monitor #292：用尽后的 percent 会超过 1（如 1.005），按百分比读会把
  // 用尽的套餐看成 99% 剩余
  const spent = __test.mimoUsageItem(usagePayload([
    { name: 'plan_total_token', used: 1.005e11, limit: 1e11, percent: 1.005 },
  ]), ['plan_total_token']);
  assert.equal(spent.usedPercent, 100);

  const ratioOnly = __test.mimoUsageItem(usagePayload([
    { name: 'plan_total_token', percent: 0.5 },
  ]), ['plan_total_token']);
  assert.equal(ratioOnly.usedPercent, 50);
});

test('mimoPlanDetail parses plan label, status and UTC period end', () => {
  const detail = __test.mimoPlanDetail(detailPayload());
  assert.equal(detail.label, 'Pro');
  assert.equal(detail.active, true);
  assert.equal(detail.expired, false);
  assert.equal(detail.resetsAt, '2027-05-27T23:59:59.000Z');
  assert.equal(detail.periodStartAt, null);

  const withStart = __test.mimoPlanDetail(detailPayload({ currentPeriodStart: '2026-05-27 23:59:59' }));
  assert.equal(withStart.periodStartAt, '2026-05-27T23:59:59.000Z');

  const expired = __test.mimoPlanDetail(detailPayload({ planStatus: 'expired', currentPeriodEnd: '2026-01-01 00:00:00' }));
  assert.equal(expired.expired, true);
  assert.equal(expired.active, false);

  const iso = __test.mimoPlanDetail(detailPayload({ currentPeriodEnd: '2027-05-27T23:59:59+08:00' }));
  assert.equal(iso.resetsAt, '2027-05-27T15:59:59.000Z');

  assert.equal(__test.mimoPlanDetail({ code: 0, data: {} }).resetsAt, null);
});

test('mimoBalanceOf parses string amounts and defaults the currency', () => {
  const balance = __test.mimoBalanceOf(balancePayload());
  assert.equal(balance.balance, 12.34);
  assert.equal(balance.cashBalance, 10);
  assert.equal(balance.giftBalance, 2.34);
  assert.equal(balance.currency, 'CNY');
  assert.equal(__test.mimoBalanceOf({ code: 0, data: { balance: '5', currency: 'USD' } }).currency, 'USD');
  assert.equal(__test.mimoBalanceOf({ code: 0, data: {} }).balance, null);
});

test('probeMimoSession succeeds when the balance endpoint answers', async () => {
  const balance = await probeMimoSession(snapshotFetcher(), { timeoutMs: 1000 });
  assert.equal(balance.balance, 12.34);
});

test('MiMo requests use the migrated API origin and accept its response host', async () => {
  let request = null;
  const fetcher = async (url, init) => {
    request = { url, init };
    return jsonResponse(balancePayload(), { url });
  };
  const balance = await probeMimoSession(fetcher, { timeoutMs: 1000 });
  assert.equal(balance.balance, 12.34);
  assert.equal(__test.MIMO_API_BASE, 'https://mimo.mi.com/platform/api/v1');
  assert.equal(request.url, 'https://mimo.mi.com/platform/api/v1/balance');
  assert.equal(request.init.headers.Origin, 'https://mimo.mi.com');
  assert.equal(request.init.headers.Referer, 'https://mimo.mi.com/platform/console/plan-manage');
});

test('probeMimoSession fails on a missing balance field', async () => {
  await assert.rejects(
    () => probeMimoSession(snapshotFetcher({ balance: { code: 0, data: {} } }), { timeoutMs: 1000 }),
    (error) => error instanceof ProviderUsageError && error.code === 'SCHEMA_INCOMPATIBLE',
  );
});

test('fetchMimoSnapshot merges usage, detail and balance', async () => {
  const snapshot = await fetchMimoSnapshot(snapshotFetcher(), { timeoutMs: 1000 });
  assert.equal(snapshot.plan.limit, 4.56e11);
  assert.equal(snapshot.detail.label, 'Pro');
  assert.equal(snapshot.balance.balance, 12.34);
});

test('fetchMimoSnapshot degrades gracefully when detail or balance fail', async () => {
  const fetcher = async (url) => {
    if (url.includes('/tokenPlan/usage')) return jsonResponse(usagePayload([{ name: 'plan_total_token', used: 1, limit: 10 }]));
    throw new Error('network hiccup');
  };
  const snapshot = await fetchMimoSnapshot(fetcher, { timeoutMs: 1000 });
  assert.equal(snapshot.plan.limit, 10);
  assert.equal(snapshot.detail, null);
  assert.equal(snapshot.balance, null);
});

test('expired session (redirect to Xiaomi passport) maps to AUTH_EXPIRED', async () => {
  const fetcher = async () => jsonResponse({}, { status: 200, url: 'https://account.xiaomi.com/fe/service/login?sid=api-platform' });
  await assert.rejects(
    () => fetchMimoSnapshot(fetcher, { timeoutMs: 1000 }),
    (error) => error.code === 'AUTH_EXPIRED',
  );
});

test('plain 401/403 and body code 401 map to AUTH_EXPIRED', async () => {
  const unauthorized = async () => jsonResponse({ code: 0 }, { status: 401 });
  await assert.rejects(
    () => fetchMimoSnapshot(unauthorized, { timeoutMs: 1000 }),
    (error) => error.code === 'AUTH_EXPIRED',
  );
  const bodyCode = async () => jsonResponse({ code: 401, message: 'unauthorized' });
  await assert.rejects(
    () => probeMimoSession(bodyCode, { timeoutMs: 1000 }),
    (error) => error.code === 'AUTH_EXPIRED',
  );
});

test('business failure surfaces the platform message', async () => {
  const fetcher = async () => jsonResponse({ code: 500, message: 'boom' });
  await assert.rejects(
    () => probeMimoSession(fetcher, { timeoutMs: 1000 }),
    (error) => error.code === 'PLATFORM_ERROR' && error.message.includes('boom'),
  );
});

test('fetchMimoUsage returns the shared shape with plan summary and empty days', async () => {
  const data = await fetchMimoUsage(snapshotFetcher(), { startDate: '2026-09-01', endDate: '2026-09-22', timeoutMs: 1000 });
  assert.equal(data.provider, 'mimo');
  assert.deepEqual(data.days, []);
  assert.equal(data.summary.planName, 'Pro');
  assert.equal(data.summary.balance, 12.34);
  assert.equal(data.summary.planCreditsLimit, 4.56e11);
  assert.equal(data.summary.planCreditsUsed, 1.2e11);
  assert.equal(data.coverage.partial, true);
});

test('queryMimoQuota maps an annual plan (far reset) to the yearly window in 亿', async () => {
  const meter = (key, remaining, total, unit, resetAt, extra = {}) => ({ key, remaining, total, unit, resetAt, ...extra });
  const windows = await __mimo.queryMimoQuota(snapshotFetcher(), meter, 1000, {
    providerUsageAuth: JSON.stringify({ cookies: [{ name: 'api-platform_serviceToken', value: 'tok', domain: '.platform.xiaomimimo.com' }] }),
  });
  assert.equal(windows.length, 1);
  const plan = windows[0];
  // 详情 fixture 的重置时间在 8 个月外：距重置超过阈值 → 包年 → yearly「一年」窗口
  assert.equal(plan.key, 'yearly');
  assert.equal(plan.unit, '%');
  // 1.2e11 / 4.56e11 ≈ 26.32% 已用 → 剩余 ≈ 73.68
  assert.ok(Math.abs(plan.remaining - (100 - (1.2e11 / 4.56e11) * 100)) < 0.01);
  assert.equal(plan.limitAmount, 4560);
  assert.equal(plan.amount, Number(((4.56e11 - 1.2e11) / 1e8).toFixed(2)));
  assert.equal(plan.resetAt, '2027-05-27T23:59:59.000Z');
});

test('queryMimoQuota maps a monthly plan (near reset) to the monthly window', async () => {
  const meter = (key) => ({ key });
  // 包月：距重置只剩两周，周期起点也在本月内
  const detail = detailPayload({ currentPeriodStart: '2026-09-10 00:00:00', currentPeriodEnd: '2026-10-10 23:59:59' });
  const windows = await __mimo.queryMimoQuota(snapshotFetcher({ detail }), meter, 1000, {
    providerUsageAuth: JSON.stringify({ cookies: [{ name: 'api-platform_serviceToken', value: 'tok', domain: '.platform.xiaomimimo.com' }] }),
  });
  assert.deepEqual(windows.map((window) => window.key), ['monthly']);
});

test('queryMimoQuota tells annual from monthly by full period span even near renewal', async () => {
  const meter = (key) => ({ key });
  // 年付临近续期：距重置只剩 5 天（只看剩余时长会误判成包月），周期起点在一年前 → 仍按包年
  const detail = detailPayload({ currentPeriodStart: '2025-09-27 00:00:00', currentPeriodEnd: '2026-09-27 23:59:59' });
  const windows = await __mimo.queryMimoQuota(snapshotFetcher({ detail }), meter, 1000, {
    providerUsageAuth: JSON.stringify({ cookies: [{ name: 'api-platform_serviceToken', value: 'tok', domain: '.platform.xiaomimimo.com' }] }),
  });
  assert.deepEqual(windows.map((window) => window.key), ['yearly']);
});

test('queryMimoQuota falls back to monthly when plan detail is unavailable', async () => {
  const meter = (key) => ({ key });
  const fetcher = async (url) => {
    if (url.includes('/tokenPlan/usage')) return jsonResponse(usagePayload([{ name: 'plan_total_token', used: 1, limit: 10 }]));
    throw new Error('network hiccup');
  };
  const windows = await __mimo.queryMimoQuota(fetcher, meter, 1000, {
    providerUsageAuth: JSON.stringify({ cookies: [{ name: 'api-platform_serviceToken', value: 'tok', domain: '.platform.xiaomimimo.com' }] }),
  });
  assert.deepEqual(windows.map((window) => window.key), ['monthly']);
});

test('queryMimoQuota never surfaces the wallet balance as a quota window', async () => {
  const meter = (key) => ({ key });
  // 钱包有余额也不出 balance 窗口：额度窗口只保留套餐 Credits
  const windows = await __mimo.queryMimoQuota(snapshotFetcher({ balance: balancePayload({ balance: '88.5' }) }), meter, 1000, {
    providerUsageAuth: JSON.stringify({ cookies: [{ name: 'api-platform_serviceToken', value: 'tok', domain: '.platform.xiaomimimo.com' }] }),
  });
  assert.deepEqual(windows.map((window) => window.key), ['yearly']);
});

test('queryMimoQuota requires a saved login and rejects expired sessions with reauth_required', async () => {
  const meter = () => ({});
  await assert.rejects(
    () => __mimo.queryMimoQuota(snapshotFetcher(), meter, 1000, {}),
    (error) => error.authStatus === 'reauth_required' && /尚未连接小米账号/.test(error.message),
  );
  await assert.rejects(
    () => __mimo.queryMimoQuota(snapshotFetcher(), meter, 1000, { providerUsageAuth: JSON.stringify({ cookies: [{ name: 'passToken', value: 'x', domain: '.xiaomi.com' }] }) }),
    (error) => error.authStatus === 'reauth_required' && /Cookie 缺失/.test(error.message),
  );
  const expired = async () => jsonResponse({}, { status: 200, url: 'https://account.xiaomi.com/fe/service/login' });
  await assert.rejects(
    () => __mimo.queryMimoQuota(expired, meter, 1000, {
      providerUsageAuth: JSON.stringify({ cookies: [{ name: 'api-platform_serviceToken', value: 'tok', domain: '.platform.xiaomimimo.com' }] }),
    }),
    (error) => error.authStatus === 'reauth_required' && /已失效/.test(error.message),
  );
});

test('queryMimoQuota throws a plain error when the account has no plan', async () => {
  const meter = () => ({});
  const fetcher = snapshotFetcher({
    usage: usagePayload([{ name: 'compensation_total_token', used: 0, limit: 0 }]),
    balance: balancePayload({ balance: '99' }),
  });
  await assert.rejects(
    () => __mimo.queryMimoQuota(fetcher, meter, 1000, {
      providerUsageAuth: JSON.stringify({ cookies: [{ name: 'api-platform_serviceToken', value: 'tok', domain: '.platform.xiaomimimo.com' }] }),
    }),
    (error) => error.authStatus === undefined && /没有识别到 Token Plan 套餐 Credits/.test(error.message),
  );
});

test('readMimoAuthCookies tolerates malformed snapshots', () => {
  assert.equal(__mimo.readMimoAuthCookies({}).length, 0);
  assert.equal(__mimo.readMimoAuthCookies({ providerUsageAuth: 'not json' }).length, 0);
  assert.equal(__mimo.readMimoAuthCookies({ providerUsageAuth: JSON.stringify({ cookies: [{ name: 'a', value: 'b', domain: '.platform.xiaomimimo.com' }] }) }).length, 1);
});

// ── 免登录 API Key 模式（开放平台 token_plan & balance） ─────────────────────

test('resolveMimoApiRequest routes regional Token Plan and Pay-as-you-go hosts and rejects untrusted hosts', () => {
  assert.equal(normalizeMimoApiKey(' Bearer tp-abc123 '), 'tp-abc123');
  assert.equal(normalizeMimoApiKey('bad key with space'), '');

  const cn = resolveMimoApiRequest('https://token-plan-cn.xiaomimimo.com/v1', 'tp-test');
  assert.equal(cn.mode, 'token_plan');
  assert.equal(cn.url, 'https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan');

  const sgp = resolveMimoApiRequest('https://token-plan-sgp.xiaomimimo.com/anthropic', 'tp-test');
  assert.equal(sgp.mode, 'token_plan');
  assert.equal(sgp.url, 'https://token-plan-sgp.xiaomimimo.com/v1/platform/token_plan');

  const ams = resolveMimoApiRequest('https://token-plan-ams.xiaomimimo.com', 'ttp-team');
  assert.equal(ams.mode, 'token_plan');
  assert.equal(ams.url, 'https://token-plan-ams.xiaomimimo.com/v1/platform/token_plan');

  const payg = resolveMimoApiRequest('https://api.xiaomimimo.com/v1', 'sk-test');
  assert.equal(payg.mode, 'balance');
  assert.equal(payg.url, 'https://api.xiaomimimo.com/v1/platform/balance');

  // 旧控制台地址或空地址时按 Key 前缀回落
  assert.equal(resolveMimoApiRequest('https://mimo.mi.com/platform', 'sk-only').url, 'https://api.xiaomimimo.com/v1/platform/balance');
  assert.equal(resolveMimoApiRequest('', 'tp-only').url, 'https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan');
  assert.equal(normalizeMimoOrigin('https://platform.xiaomimimo.com', 'sk-x'), 'https://api.xiaomimimo.com');

  assert.throws(
    () => resolveMimoApiRequest('https://evil.example.com/v1', 'tp-test'),
    (error) => error instanceof ProviderUsageError && error.code === 'INVALID_ARGUMENT',
  );
  assert.throws(
    () => resolveMimoApiRequest('http://token-plan-cn.xiaomimimo.com', 'tp-test'),
    (error) => error instanceof ProviderUsageError && error.code === 'INVALID_ARGUMENT',
  );
});

test('fetchMimoApiSnapshot parses Token Plan credits and Pay-as-you-go balance without cookies', async () => {
  const requests = [];
  const fetcher = async (url, init) => {
    requests.push({ url, auth: init.headers.Authorization });
    if (url.endsWith('/v1/platform/token_plan')) {
      return jsonResponse({
        object: 'token_plan',
        plan_code: 'pro',
        period: { start_at: '2026-09-21 23:59:59', end_at: '2027-09-21 23:59:59' },
        quota: { total_credits: 38000000000, used_credits: 1500000000, remaining_credits: 36500000000 },
      });
    }
    if (url.endsWith('/v1/platform/balance')) {
      return jsonResponse({
        object: 'balance',
        is_available: true,
        balance_infos: [{ currency: 'CNY', cash_balance: '100.50', gift_balance: '20.00', total_available: '500.50' }],
      });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const planSnap = await fetchMimoApiSnapshot(fetcher, { apiKey: 'tp-abc', endpoint: 'https://token-plan-sgp.xiaomimimo.com/v1', timeoutMs: 1000 });
  assert.equal(planSnap.kind, 'token_plan');
  assert.equal(planSnap.detail.label, 'pro');
  assert.equal(planSnap.plan.limit, 38000000000);
  assert.equal(planSnap.plan.used, 1500000000);
  assert.equal(planSnap.detail.periodStartAt, '2026-09-21T23:59:59.000Z');
  assert.equal(planSnap.detail.resetsAt, '2027-09-21T23:59:59.000Z');

  const balSnap = await fetchMimoApiSnapshot(fetcher, { apiKey: 'sk-abc', endpoint: 'https://api.xiaomimimo.com/v1', timeoutMs: 1000 });
  assert.equal(balSnap.kind, 'balance');
  assert.equal(balSnap.isAvailable, true);
  assert.deepEqual(balSnap.balances.map((item) => ({ currency: item.currency, balance: item.balance })), [{ currency: 'CNY', balance: 500.5 }]);

  assert.deepEqual(requests, [
    { url: 'https://token-plan-sgp.xiaomimimo.com/v1/platform/token_plan', auth: 'Bearer tp-abc' },
    { url: 'https://api.xiaomimimo.com/v1/platform/balance', auth: 'Bearer sk-abc' },
  ]);
});

test('mimoApiTokenPlanSnapshot and mimoApiBalanceSnapshot treat unreadable or empty replies as errors', () => {
  for (const bad of [{}, { quota: { used_credits: 5 } }, { quota: { total_credits: 0, used_credits: 0 } }, { quota: { total_credits: '10', used_credits: null } }]) {
    assert.throws(() => __test.mimoApiTokenPlanSnapshot(bad), (error) => error instanceof ProviderUsageError);
  }
  for (const bad of [{}, { balance_infos: [] }, { balance_infos: [{ currency: 'CNY', total_available: null }] }, { balance_infos: [{ currency: 'CNY', total_available: 'n/a' }] }]) {
    assert.throws(() => __test.mimoApiBalanceSnapshot(bad), (error) => error instanceof ProviderUsageError);
  }
});

test('queryAccount queries MiMo Token Plan & Pay-as-you-go via API Key without browser login', async () => {
  const mimoProvider = { id: 'mimo', name: 'Xiaomi MiMo', adapter: 'mimo', requestConfig: builtinConfigs.mimo };
  const fetcher = async (url, init) => {
    assert.match(init.headers.Authorization, /^Bearer /);
    if (url === 'https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan') {
      return jsonResponse({
        object: 'token_plan',
        plan_code: 'lite',
        period: { start_at: '2026-12-01 00:00:00', end_at: '2026-12-31 23:59:59' },
        quota: { total_credits: 4100000000, used_credits: 100000000, remaining_credits: 4000000000 },
      });
    }
    if (url === 'https://api.xiaomimimo.com/v1/platform/balance') {
      return jsonResponse({
        object: 'balance',
        is_available: true,
        balance_infos: [{ currency: 'CNY', total_available: '120.50' }],
      });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const planWindows = await queryAccount(
    { id: 'mimo-tp', endpoint: 'https://token-plan-cn.xiaomimimo.com', windowKeys: ['monthly', 'yearly'] },
    mimoProvider,
    'tp-cn-secret',
    fetcher,
  );
  assert.equal(planWindows.length, 1);
  assert.equal(planWindows[0].key, 'monthly');
  assert.equal(planWindows[0].amount, 40);
  assert.equal(planWindows[0].limitAmount, 41);
  assert.equal(planWindows[0].resetAt, '2026-12-31T23:59:59.000Z');

  const balanceWindows = await queryAccount(
    { id: 'mimo-payg', endpoint: 'https://api.xiaomimimo.com', windowKeys: ['balance_cny', 'balance_usd'] },
    mimoProvider,
    'sk-payg-secret',
    fetcher,
  );
  assert.equal(balanceWindows.length, 1);
  assert.equal(balanceWindows[0].key, 'balance_cny');
  assert.equal(balanceWindows[0].unit, 'CNY');
  assert.equal(balanceWindows[0].amount, 120.5);

  const unauthorized = async () => jsonResponse({ error: { message: 'invalid api key' } }, { status: 401 });
  await assert.rejects(
    () => queryAccount({ id: 'mimo-bad', endpoint: 'https://token-plan-cn.xiaomimimo.com' }, mimoProvider, 'tp-bad', unauthorized),
    (error) => error.authStatus === 'reauth_required' && /API Key/.test(error.message),
  );

  // 同时存在 API Key 与旧 Cookie 快照时优先走免登录 API Key，不走浏览器内部接口
  const dualWindows = await queryAccount(
    { id: 'mimo-dual', endpoint: 'https://token-plan-cn.xiaomimimo.com', windowKeys: ['monthly', 'yearly'] },
    mimoProvider,
    'tp-dual-secret',
    fetcher,
    { providerUsageAuth: JSON.stringify({ cookies: [{ name: 'mimo-mi-st_serviceToken', value: 'old', domain: '.mimo.mi.com' }] }) },
  );
  assert.equal(dualWindows[0].key, 'monthly');
  assert.equal(dualWindows[0].amount, 40);
});

test('readMimocodeLocalAuth reads ~/.local/share/mimocode/auth.json and ignores untrusted bases', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-mimo-auth-'));
  const prevEnv = process.env.MIMOCODE_DATA_DIR;
  try {
    fs.writeFileSync(path.join(tempDir, 'auth.json'), JSON.stringify({
      xiaomi: {
        type: 'api',
        key: 'tp-local-1234567890abcdef',
        metadata: { uid: '1177756201', base_url: 'https://token-plan-cn.xiaomimimo.com/v1' },
      },
    }), 'utf8');
    process.env.MIMOCODE_DATA_DIR = tempDir;
    const found = readMimocodeLocalAuth();
    assert.equal(found.apiKey, 'tp-local-1234567890abcdef');
    assert.equal(found.endpoint, 'https://token-plan-cn.xiaomimimo.com');
    assert.equal(found.mode, 'token_plan');
    assert.equal(found.uid, '1177756201');
    assert.match(found.keyTail, /^tp-loc…cdef$/);

    // 非官方域名不得误识别
    fs.writeFileSync(path.join(tempDir, 'auth.json'), JSON.stringify({
      xiaomi: { type: 'api', key: 'sk-other', metadata: { base_url: 'https://api.openai.com/v1' } },
    }), 'utf8');
    assert.equal(readMimocodeLocalAuth({ roots: [{ rootPath: tempDir }] }), null);
  } finally {
    if (prevEnv === undefined) delete process.env.MIMOCODE_DATA_DIR;
    else process.env.MIMOCODE_DATA_DIR = prevEnv;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
