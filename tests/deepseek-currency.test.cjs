const test = require('node:test');
const assert = require('node:assert/strict');
const { queryAccount } = require('../electron/poller.cjs');
const { builtinConfigs } = require('../electron/builtin-configs.cjs');
const { snapshotWindows } = require('../electron/history.cjs');
const {
  isLegacyBuiltinDeepseekScript,
  lockedDeepSeekCurrency,
  migrateBalanceMeters,
} = require('../electron/deepseek-balance.cjs');
const { fetchDeepSeekSummary, fetchDeepSeekUsage } = require('../electron/provider-usage.cjs');

const deepseekProvider = {
  id: 'deepseek',
  name: 'DeepSeek',
  adapter: 'deepseek',
  requestConfig: builtinConfigs.deepseek,
};

const mockFetch = (payload) => async () => ({ ok: true, status: 200, json: async () => payload });

test('DeepSeek 余额按币种拆分窗口键，忽略无关的 0 占位币种，结果不随返回数组顺序漂移', async () => {
  // 模拟海外节点把 0.00 的 USD 排在前面、CNY 排在后面
  const windows = await queryAccount(
    { id: 'ds-1', providerId: 'deepseek', windowKeys: ['balance_cny', 'balance_usd'] },
    deepseekProvider,
    'sk-ds-test',
    mockFetch({
      is_available: true,
      balance_infos: [
        { currency: 'USD', total_balance: '0.00' },
        { currency: 'CNY', total_balance: '86.50' },
      ],
    }),
  );
  assert.equal(windows.length, 1);
  assert.equal(windows[0].key, 'balance_cny');
  assert.equal(windows[0].unit, 'CNY');
  assert.equal(windows[0].amount, 86.5);

  // 反向：CNY 为 0、USD 有余额时自动展示 USD
  const usdOnly = await queryAccount(
    { id: 'ds-2', providerId: 'deepseek', windowKeys: ['balance_cny', 'balance_usd'] },
    deepseekProvider,
    'sk-ds-test',
    mockFetch({
      is_available: true,
      balance_infos: [
        { currency: 'CNY', total_balance: '0.00' },
        { currency: 'USD', total_balance: '12.40' },
      ],
    }),
  );
  assert.equal(usdOnly.length, 1);
  assert.equal(usdOnly[0].key, 'balance_usd');
  assert.equal(usdOnly[0].unit, 'USD');
  assert.equal(usdOnly[0].amount, 12.4);
});

test('DeepSeek 双币种均有余额时按 CNY → USD 稳定分列，绝不复用同一 key', async () => {
  const windows = await queryAccount(
    { id: 'ds-dual', providerId: 'deepseek', windowKeys: ['balance_cny', 'balance_usd'] },
    deepseekProvider,
    'sk-ds-test',
    mockFetch({
      is_available: true,
      balance_infos: [
        { currency: 'USD', total_balance: '5.50' },
        { currency: 'CNY', total_balance: '42.00' },
      ],
    }),
  );
  assert.deepEqual(windows.map((item) => item.key), ['balance_cny', 'balance_usd']);
  assert.deepEqual(windows.map((item) => item.amount), [42, 5.5]);
});

test('DeepSeek 兼容旧账号 windowKeys=[balance]，同时支持单选币种锁定以防网络切换混入异币种', async () => {
  // 旧账号仅保存 windowKeys=['balance']：自动兼容 balance_cny / balance_usd
  const legacy = await queryAccount(
    { id: 'ds-legacy', providerId: 'deepseek', windowKeys: ['balance'] },
    deepseekProvider,
    'sk-ds-test',
    mockFetch({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '33.00' }] }),
  );
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].key, 'balance_cny');

  // 锁定 CNY 后，即使 CNY 为 0、USD 有钱也坚持只留 CNY
  const lockedZero = await queryAccount(
    { id: 'ds-locked', providerId: 'deepseek', windowKeys: ['balance_cny'] },
    deepseekProvider,
    'sk-ds-test',
    mockFetch({
      is_available: true,
      balance_infos: [
        { currency: 'CNY', total_balance: '0.00' },
        { currency: 'USD', total_balance: '9.00' },
      ],
    }),
  );
  assert.equal(lockedZero.length, 1);
  assert.equal(lockedZero[0].key, 'balance_cny');
  assert.equal(lockedZero[0].amount, 0);

  // 锁定 CNY 后，若代理切换导致接口仅返回 USD，明确报错拦截，避免污染历史与卡片
  await assert.rejects(
    () => queryAccount(
      { id: 'ds-locked', providerId: 'deepseek', windowKeys: ['balance_cny'] },
      deepseekProvider,
      'sk-ds-test',
      mockFetch({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '7.00' }] }),
    ),
    /接口仅返回 USD 余额.*CNY.*不一致/,
  );
});

test('snapshotWindows 收到同批次多条旧版 balance 且币种不同时自动按币种拆键，不相互覆盖', () => {
  const snapped = snapshotWindows([
    { key: 'balance', remaining: 100, amount: 50, limitAmount: 50, unit: 'CNY' },
    { key: 'balance', remaining: 100, amount: 7, limitAmount: 7, unit: 'USD' },
  ]);
  assert.equal(snapped.balance, undefined);
  assert.equal(snapped.balance_cny.amount, 50);
  assert.equal(snapped.balance_cny.unit, 'CNY');
  assert.equal(snapped.balance_usd.amount, 7);
  assert.equal(snapped.balance_usd.unit, 'USD');
});

test('迁移辅助：识别旧内置 DeepSeek 脚本、推导锁定币种并迁移缓存窗口', () => {
  const legacyScript = `({
    request: { url: "{{endpoint}}", method: "GET", headers: { Authorization: "Bearer {{apiKey}}" } },
    extractor(response) { return (response?.balance_infos || []).map((item) => ({ key: "balance", remaining: 100, total: 100, unit: item.currency || "CNY", amount: Number(item.total_balance || 0), limitAmount: Number(item.total_balance || 0) })); }
  })`;
  assert.equal(isLegacyBuiltinDeepseekScript(legacyScript), true);
  assert.equal(isLegacyBuiltinDeepseekScript(builtinConfigs.deepseek.script), false);
  assert.equal(isLegacyBuiltinDeepseekScript('({ request: { url: "https://custom" }, extractor() { return []; } })'), false);

  assert.equal(lockedDeepSeekCurrency({ providerId: 'deepseek', windowKeys: ['balance_cny'] }), 'CNY');
  assert.equal(lockedDeepSeekCurrency({ providerId: 'deepseek', windowKeys: ['balance_usd'] }), 'USD');
  assert.equal(lockedDeepSeekCurrency({ providerId: 'deepseek', windowKeys: ['balance_cny', 'balance_usd'] }), null);
  assert.equal(lockedDeepSeekCurrency({ providerId: 'deepseek', windowKeys: ['balance'] }), null);
  assert.equal(lockedDeepSeekCurrency({ providerId: 'zai', windowKeys: ['balance_cny'] }), null);

  const migrated = migrateBalanceMeters([
    { key: 'balance', unit: 'CNY', amount: 50 },
    { key: 'balance', unit: 'USD', amount: 5 },
  ]);
  assert.deepEqual(migrated.map((m) => m.key), ['balance_cny', 'balance_usd']);
});

test('DeepSeek 官方用量：CNY 为 0 且 USD 有余额/花费时不再误选 0 的 CNY，双币种暴露独立 currencies 列表并支持币种锁定', async () => {
  const jsonRes = (payload) => ({ ok: true, status: 200, json: async () => payload });
  const localSec = (date) => {
    const [y, m, d] = date.split('-').map(Number);
    return Math.floor(Date.UTC(y, m - 1, d) / 1000) - 28_800;
  };
  const fetcher = async (url) => {
    if (url.endsWith('/api/v0/users/get_user_summary')) {
      return jsonRes({
        code: 0,
        data: {
          biz_code: 0,
          biz_data: {
            normal_wallets: [
              { currency: 'CNY', balance: '0.00', token_estimation: '0' },
              { currency: 'USD', balance: '15.00', token_estimation: '5000' },
            ],
            bonus_wallets: [],
            total_costs: [
              { currency: 'CNY', amount: '12.00' },
              { currency: 'USD', amount: '4.50' },
            ],
            monthly_costs: [{ currency: 'USD', amount: '1.20' }],
          },
        },
      });
    }
    if (url.includes('/usage/by_api_key/amount?')) {
      return jsonRes({
        code: 0,
        data: {
          biz_code: 0,
          biz_data: {
            series: [{ model: 'deepseek-chat', buckets: [{ time: localSec('2026-09-01'), usage: { PROMPT_TOKEN: '100', RESPONSE_TOKEN: '50', REQUEST: '1' } }] }],
          },
        },
      });
    }
    if (url.includes('/usage/by_api_key/cost?')) {
      return jsonRes({
        code: 0,
        data: {
          biz_code: 0,
          biz_data: {
            data: [
              { currency: 'CNY', series: [{ model: 'deepseek-chat', buckets: [{ time: localSec('2026-09-01'), cost: '3.50' }] }] },
              { currency: 'USD', series: [{ model: 'deepseek-chat', buckets: [{ time: localSec('2026-09-01'), cost: '0.50' }] }] },
            ],
          },
        },
      });
    }
    throw new Error(`unexpected: ${url}`);
  };

  // 摘要：CNY 钱包为 0、USD 为 15 → 自动选中有余额的 USD
  const summary = await fetchDeepSeekSummary('token', fetcher);
  assert.equal(summary.currency, 'USD');
  assert.equal(summary.balance, 15);

  // 自动模式：摘要主币种 USD 且有实际花费 → 主币种 USD，同时暴露 currencies: ['USD', 'CNY'] 和各自明细
  const autoReport = await fetchDeepSeekUsage('token', fetcher, { startDate: '2026-09-01', endDate: '2026-09-01' });
  assert.equal(autoReport.currency, 'USD');
  assert.deepEqual(autoReport.currencies, ['USD', 'CNY']);
  assert.equal(autoReport.summary.totalCost, 4.5);
  assert.equal(autoReport.days[0].cost, 0.5);
  assert.deepEqual(autoReport.summary.rangeCosts, [{ currency: 'CNY', amount: 3.5 }, { currency: 'USD', amount: 0.5 }]);

  // 显式锁定 CNY：主币种切换为 CNY，不混算 USD
  const cnyReport = await fetchDeepSeekUsage('token', fetcher, { startDate: '2026-09-01', endDate: '2026-09-01', currency: 'CNY' });
  assert.equal(cnyReport.currency, 'CNY');
  assert.deepEqual(cnyReport.currencies, ['CNY', 'USD']);
  assert.equal(cnyReport.summary.totalCost, 12);
  assert.equal(cnyReport.days[0].cost, 3.5);
});
