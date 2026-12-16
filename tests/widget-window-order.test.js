import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isDefaultWidgetOrder,
  moveOrderIndex,
  orderWidgetWindows,
  resolveAccountWidgetOrderItems,
  widgetMeterShort,
  windowDisplayLabel,
} from '../src/widget-window-order.js';
import {
  currencySymbol,
  normalizeBalanceHistoryPoints,
} from '../src/balance-currency.js';

test('Antigravity 浮窗默认顺序将 Gemini 相关池子（5h / 7d / 动态 Gemini 池）排在 Claude/GPT 之前', () => {
  const mixedInput = [
    { key: 'agy_claudegpt_7d', remaining: 100 },
    { key: 'agy_claudegpt_5h', remaining: 95 },
    { key: 'agy_pool_gemini-4-argon_7d', remaining: 65, label: 'Gemini 4 Argon · 7 天' },
    { key: 'agy_gemini_7d', remaining: 67 },
    { key: 'agy_gemini_5h', remaining: 43 },
  ];
  const ordered = orderWidgetWindows(mixedInput);
  assert.deepEqual(
    ordered.map((item) => item.key),
    ['agy_gemini_5h', 'agy_gemini_7d', 'agy_pool_gemini-4-argon_7d', 'agy_claudegpt_5h', 'agy_claudegpt_7d'],
  );
  // 空间不足时按逆序裁减，前两个优先保留的一定是 Gemini 5h 与 Gemini 7d
  const dropPriority = [...ordered].reverse();
  const keptTwo = ordered.filter((item) => !new Set(dropPriority.slice(0, 3).map((m) => m.key)).has(item.key));
  assert.deepEqual(keptTwo.map((item) => item.key), ['agy_gemini_5h', 'agy_gemini_7d']);
});

test('免费档 Antigravity（后端先出 Claude/GPT 后推导出 Gemini 5h）浮窗依然把 Gemini 5h 排最前', () => {
  const freeTier = [
    { key: 'agy_claudegpt_5h', remaining: 100 },
    { key: 'agy_claudegpt_7d', remaining: 100 },
    { key: 'agy_gemini_5h', remaining: 55 },
  ];
  assert.deepEqual(
    orderWidgetWindows(freeTier).map((item) => item.key),
    ['agy_gemini_5h', 'agy_claudegpt_5h', 'agy_claudegpt_7d'],
  );
});

test('自定义浮窗顺序按用户排序生效，新增未排序窗口按默认序追加末尾，可判断是否为默认序', () => {
  const windows = [
    { key: 'five_hour', remaining: 80 },
    { key: 'weekly', remaining: 60 },
    { key: 'monthly', remaining: 90 },
  ];
  assert.equal(isDefaultWidgetOrder(windows, null), true);
  assert.equal(isDefaultWidgetOrder(windows, ['five_hour', 'weekly', 'monthly']), true);
  assert.equal(isDefaultWidgetOrder(windows, ['monthly', 'five_hour', 'weekly']), false);

  const custom = orderWidgetWindows(windows, ['monthly', 'nonexistent_key', 'five_hour']);
  assert.deepEqual(custom.map((item) => item.key), ['monthly', 'five_hour', 'weekly']);

  assert.deepEqual(moveOrderIndex(['a', 'b', 'c'], 2, 0), ['c', 'a', 'b']);
  assert.deepEqual(moveOrderIndex(['a', 'b', 'c'], 0, 1), ['b', 'a', 'c']);
});

test('resolveAccountWidgetOrderItems 根据账号当前实际窗口数量提供排序列表', () => {
  const agyPaid = {
    windows: [
      { key: 'agy_claudegpt_5h', remaining: 100 },
      { key: 'agy_gemini_5h', remaining: 40 },
      { key: 'agy_gemini_7d', remaining: 60 },
      { key: 'agy_pool_gemini-4-argon_7d', remaining: 50, label: 'Gemini 4 Argon · 7 天' },
    ],
  };
  assert.deepEqual(
    resolveAccountWidgetOrderItems(agyPaid, { cliProvider: true }).map((m) => m.key),
    ['agy_gemini_5h', 'agy_gemini_7d', 'agy_pool_gemini-4-argon_7d', 'agy_claudegpt_5h'],
  );

  // 非 CLI 账号尊重编辑表单当前勾选的 selectedKeys，同时兼容旧版 windowKeys=['balance']
  const zaiAccount = {
    windows: [
      { key: 'five_hour', remaining: 90 },
      { key: 'weekly', remaining: 70 },
      { key: 'monthly', remaining: 95 },
    ],
  };
  assert.deepEqual(
    resolveAccountWidgetOrderItems(zaiAccount, { cliProvider: false, selectedKeys: ['five_hour', 'weekly'] }).map((m) => m.key),
    ['five_hour', 'weekly'],
  );

  const legacyDeepSeek = {
    windows: [{ key: 'balance_cny', unit: 'CNY', amount: 50, remaining: 100 }],
  };
  assert.deepEqual(
    resolveAccountWidgetOrderItems(legacyDeepSeek, { cliProvider: false, selectedKeys: ['balance'] }).map((m) => m.key),
    ['balance_cny'],
  );

  // 未同步过的新账号退回 selectedKeys / fallbackKeys
  assert.deepEqual(
    resolveAccountWidgetOrderItems({ windows: [] }, { selectedKeys: ['weekly', 'five_hour'] }).map((m) => m.key),
    ['five_hour', 'weekly'],
  );
});

test('widgetMeterShort 与 windowDisplayLabel 正确格式化动态池与多币种余额', () => {
  assert.equal(widgetMeterShort({ key: 'agy_gemini_5h' }), 'Gem 5h');
  assert.equal(widgetMeterShort({ key: 'agy_pool_gemini-4-argon_7d', label: 'Gemini 4 Argon · 7 天' }), 'Argon 7d');
  assert.equal(widgetMeterShort({ key: 'balance_cny' }), 'CNY');
  assert.equal(widgetMeterShort({ key: 'balance_usd' }), 'USD');
  assert.equal(widgetMeterShort({ key: 'balance_eur' }), 'EUR');
  assert.equal(windowDisplayLabel('balance_cny'), '余额 (CNY)');
  assert.equal(windowDisplayLabel('balance_eur'), '余额 (EUR)');
  assert.equal(currencySymbol('CNY'), '¥');
  assert.equal(currencySymbol('USD'), '$');
});

test('normalizeBalanceHistoryPoints 自动拆分混杂人民币与美元的旧历史并无缝接续新版币种键', () => {
  const mixedHistory = [
    { at: '2026-12-01T01:00:00Z', windows: { balance: { remaining: 100, amount: 72, limit: 72, unit: 'CNY' } } },
    { at: '2026-12-01T01:05:00Z', windows: { balance: { remaining: 100, amount: 10, limit: 10, unit: 'USD' } } },
    { at: '2026-12-01T01:10:00Z', windows: { balance_cny: { remaining: 100, amount: 71.5, limit: 71.5, unit: 'CNY' } } },
  ];
  const normalized = normalizeBalanceHistoryPoints(mixedHistory);
  assert.deepEqual(Object.keys(normalized[0].windows), ['balance_cny']);
  assert.equal(normalized[0].windows.balance_cny.amount, 72);
  assert.deepEqual(Object.keys(normalized[1].windows), ['balance_usd']);
  assert.equal(normalized[1].windows.balance_usd.amount, 10);
  assert.deepEqual(Object.keys(normalized[2].windows), ['balance_cny']);
  assert.equal(normalized[2].windows.balance_cny.amount, 71.5);

  // 普通单币种百分比余额（如 new-api）不被误拆
  const percentBalance = [
    { at: '2026-12-01T01:00:00Z', windows: { balance: { remaining: 80, amount: 8, limit: 10, unit: '%' } } },
  ];
  assert.equal(normalizeBalanceHistoryPoints(percentBalance), percentBalance);
});
