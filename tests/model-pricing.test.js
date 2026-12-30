import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LOCAL_VALUE_CURRENCY,
  DEFAULT_USD_TO_CNY_RATE,
  normalizeLocalValueCurrency,
  normalizeUsdToCnyRate,
  normalizeCustomModelPricing,
  findUnpricedModels,
  resolveModelPricing,
  estimateModelRowValue,
  summarizeModelsValue,
  formatLocalValueCompact,
  formatLocalValueExact,
  formatPricingUnitTooltip,
} from '../src/local-cli-usage/model-pricing.js';
import { UNKNOWN_MODEL_FILTER_KEY } from '../src/local-cli-usage/local-cli-usage-format.js';

test('normalizeLocalValueCurrency defaults to USD and accepts CNY', () => {
  assert.equal(normalizeLocalValueCurrency(undefined), DEFAULT_LOCAL_VALUE_CURRENCY);
  assert.equal(normalizeLocalValueCurrency(''), 'USD');
  assert.equal(normalizeLocalValueCurrency('usd'), 'USD');
  assert.equal(normalizeLocalValueCurrency('EUR'), 'USD');
  assert.equal(normalizeLocalValueCurrency('cny'), 'CNY');
  assert.equal(normalizeLocalValueCurrency(' CNY '), 'CNY');
});

test('normalizeUsdToCnyRate validates, clamps, and defaults cleanly', () => {
  assert.equal(normalizeUsdToCnyRate(undefined), DEFAULT_USD_TO_CNY_RATE);
  assert.equal(normalizeUsdToCnyRate(''), DEFAULT_USD_TO_CNY_RATE);
  assert.equal(normalizeUsdToCnyRate(-3), DEFAULT_USD_TO_CNY_RATE);
  assert.equal(normalizeUsdToCnyRate('abc'), DEFAULT_USD_TO_CNY_RATE);
  assert.equal(normalizeUsdToCnyRate('7.25'), 7.25);
  assert.equal(normalizeUsdToCnyRate(0.001), 0.01);
  assert.equal(normalizeUsdToCnyRate(9999), 1000);
});

test('resolveModelPricing matches mainstream and real machine models accurately', () => {
  const expected = [
    ['gpt-5.6-sol', 'gpt-5.6-sol'],
    ['gpt-5.6-terra', 'gpt-5.6-terra'],
    ['gpt-5.6-luna', 'gpt-5.6-luna'],
    ['gpt-6-sol', 'gpt-6-sol'],
    ['gpt-6.1-sol', 'gpt-6.1-sol'],
    ['wlbclub/gpt-6.2-sol', 'gpt-6.1-sol'],
    ['gpt-6-astra', 'gpt-6-astra'],
    ['wlbclub/gpt-6.2-astra', 'gpt-6.2-astra'],
    ['gpt-6.3-astra', 'gpt-6.2-astra'],
    ['gpt-6-luna', 'gpt-6-luna'],
    ['gpt-5.4', 'gpt-5.4'],
    ['gpt-5.4-mini', 'gpt-5-mini'],
    ['gpt-5.5', 'gpt-5.5'],
    ['claude-opus-5-5', 'claude-opus-5.5'],
    ['claude-opus-5.5', 'claude-opus-5.5'],
    ['claude-opus-5-5-high', 'claude-opus-5.5'],
    ['claude-opus-5', 'claude-opus-5'],
    ['claude-sonnet-5.5', 'claude-sonnet-5.5'],
    ['claude-sonnet-4-5', 'claude-sonnet-4'],
    ['gemini-4-neon-xhigh', 'gemini-4-neon'],
    ['gemini-4-neon-high', 'gemini-4-neon'],
    ['gemini-4-neon-medium', 'gemini-4-neon'],
    ['gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen'],
    ['gemini-4-argon-high', 'gemini-4-carbon'],
    ['gemini-3.5-flash', 'gemini-3.5-flash'],
    ['glm-5.4', 'glm-5.1-5.4'],
    ['GLM-5.3', 'glm-5.1-5.4'],
    ['GLM-5.3-Flash', 'glm-5.3-flash'],
    ['glm-5.2', 'glm-5.1-5.4'],
    ['glm-5.1', 'glm-5.1-5.4'],
    ['glm-5-turbo', 'glm-5-turbo'],
    ['glm-5', 'glm-5'],
    ['k3-256k', 'kimi-k3'],
    ['kimi-code/k3', 'kimi-k3'],
    ['kimi-code/k3.1-pro', 'kimi-k3.1-pro'],
    ['kimi-for-coding', 'kimi-for-coding'],
    ['grok-4.7-build', 'grok-4.6-4.7'],
    ['grok-4.6-build', 'grok-4.6-4.7'],
    ['grok/grok-4.6@500k', 'grok-4.6-4.7'],
    ['grok/grok-4.7@500k', 'grok-4.6-4.7'],
    ['mimo-v2.5-pro', 'mimo-v2-pro'],
    ['mimo-v2.6-pro', 'mimo-v2-pro'],
    ['mimo-v2-pro', 'mimo-v2-pro'],
    ['mimo-v2.6-flash', 'mimo-v2-flash'],
    ['xiaomi-token-plan-cn/mimo-v2.5', 'mimo-v2-flash'],
    ['deepseek-flash', 'deepseek-v4-flash'],
    ['deepseek-v4-flash', 'deepseek-v4-flash'],
    ['deepseek-v4-flash-vision-exp', 'deepseek-v4-flash'],
    ['deepseek-v4.1-flash-free', 'deepseek-v4-flash'],
    ['deepseek-v4-pro', 'deepseek-v4-pro'],
    ['deepseek-v3.2', 'deepseek-v3.2'],
    ['MiniMax-M2.7-highspeed', 'minimax-m2.7-highspeed'],
    ['MiniMax M2.7-highspeed', 'minimax-m2.7-highspeed'],
    ['MiniMax-M2.7', 'minimax-m2.7'],
    ['MiniMax-M3', 'minimax-m3'],
    ['minimax-m3-free', 'minimax-m3'],
    ['workbuddy/minimax-m4', 'minimax-m4'],
    ['doubao-seed-2.0-pro', 'doubao-seed-2.0-pro'],
    ['ark-code-latest', 'doubao-seed-2.0-pro'],
    ['doubao-seed-2.0-lite', 'doubao-seed-2.0-lite'],
    ['tencent/hy3-preview-20260421:free', 'hunyuan-hy3'],
    ['hy3-preview-agent', 'hunyuan-hy3'],
    ['muse-ember-1.1-free', 'muse-ember-1.1'],
    ['qwen3-coder', 'qwen3-coder'],
  ];
  for (const [model, expectedId] of expected) {
    const pricing = resolveModelPricing(model, model);
    assert.ok(pricing, `expected pricing for ${model}`);
    assert.equal(pricing.id, expectedId, `${model} matched ${pricing.id}`);
  }

  for (const unpriced of ['auto', 'auto-pro', 'custom-model', UNKNOWN_MODEL_FILTER_KEY, 'unknown@codex', '<synthetic>']) {
    assert.equal(resolveModelPricing(unpriced, unpriced), null, `expected ${unpriced} to be unpriced`);
  }

  assert.equal(resolveModelPricing('muse-ember-1.1-free').isFreeAlias, true);
  assert.equal(resolveModelPricing('tencent/hy3-preview-20260421:free').isFreeAlias, true);
  assert.equal(resolveModelPricing('gpt-6.1-sol').isFreeAlias, false);
});

test('estimateModelRowValue computes input, cacheRead, cacheWrite, and output accurately', () => {
  // Claude Opus 5.5: $4 input, $0.2 cacheRead, $5 cacheWrite, $20 output per 1M tokens
  const estimate = estimateModelRowValue({
    modelKey: 'claude-opus-5-5',
    displayName: 'claude-opus-5-5',
    inputTokens: 1_000_000,
    cacheReadTokens: 10_000_000,
    cacheWriteTokens: 2_000_000,
    outputTokens: 500_000,
    totalTokens: 13_500_000,
  });
  assert.ok(estimate);
  // 4 + 2 + 10 + 10 = $26.00
  assert.ok(Math.abs(estimate.usd - 26) < 1e-9);

  // Unclassified positive total tokens return null instead of misleading $0.00
  assert.equal(estimateModelRowValue({
    modelKey: 'gpt-6.1-sol',
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 10_000,
  }), null);
});

test('summarizeModelsValue sums priced models and tracks unpriced coverage', () => {
  const summary = summarizeModelsValue([
    {
      modelKey: 'gpt-6.1-sol',
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
      totalTokens: 2_000_000,
    },
    {
      modelKey: 'glm-5.4',
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
      totalTokens: 2_000_000,
    },
    {
      modelKey: 'auto',
      inputTokens: 500_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500_000,
      totalTokens: 1_000_000,
    },
  ]);
  // gpt-6.1-sol: 2 + 10 = $12; glm-5.4: 1.4 + 4.4 = $5.8; total = $17.8
  assert.ok(Math.abs(summary.usd - 17.8) < 1e-9);
  assert.equal(summary.pricedCount, 2);
  assert.equal(summary.unpricedCount, 1);
  assert.equal(summary.pricedTokens, 4_000_000);
  assert.equal(summary.totalTokens, 5_000_000);
  assert.ok(Math.abs(summary.coverageRatio - 0.8) < 1e-9);

  const emptySummary = summarizeModelsValue([{ modelKey: 'auto', inputTokens: 100, outputTokens: 50, totalTokens: 150 }]);
  assert.equal(emptySummary.usd, null);
  assert.equal(emptySummary.unpricedCount, 1);
});

test('currency formatting defaults to USD and converts to CNY with configured rate', () => {
  assert.equal(formatLocalValueCompact(null), '—');
  assert.equal(formatLocalValueCompact(0), '$0.00');
  assert.equal(formatLocalValueCompact(0.003), '<$0.01');
  assert.equal(formatLocalValueCompact(1234.56), '$1,234.56');
  assert.equal(formatLocalValueCompact(12_345.67), '$1.23 万');
  assert.equal(formatLocalValueCompact(100, { currency: 'CNY', usdToCnyRate: 7.2 }), '¥720.00');
  assert.equal(formatLocalValueCompact(2000, { currency: 'CNY', usdToCnyRate: 7 }), '¥1.4 万');
  assert.equal(formatLocalValueExact(0.0045, { currency: 'USD' }), '$0.0045');
  assert.equal(formatLocalValueExact(100, { currency: 'CNY', usdToCnyRate: 6.68 }), '¥668.00');

  const tip = formatPricingUnitTooltip(resolveModelPricing('claude-opus-5-5'), {
    hasCacheWrite: true,
    currency: 'CNY',
    usdToCnyRate: 7.1,
  });
  assert.match(tip, /新输入 \$4\.00/);
  assert.match(tip, /缓存写 \$5\.00/);
  assert.match(tip, /1 USD = 7\.1 CNY/);
});

test('three-tier pricing resolves future models via online catalog and respects custom overrides', () => {
  const remoteCatalog = {
    source: 'models.dev',
    fetchedAt: '2026-12-30T06:00:00.000Z',
    modelCount: 3,
    models: {
      'gpt-7.2-nova': { label: 'GPT-7.2 Nova', input: 6, cacheRead: 0.3, output: 30 },
      'claude-opus-6.0': { label: 'Claude Opus 6.0', input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 },
      'kimi-k4-pro': { label: 'Kimi K4 Pro', input: 2.5, cacheRead: 0.25, output: 12 },
    },
  };

  // 内置表未知的未来新模型可通过在线价格库直接命中（支持档位/连字符/简称归一）
  const gpt7 = resolveModelPricing('wlbclub/gpt-7.2-nova-xhigh', 'gpt-7.2-nova-xhigh', { remoteCatalog });
  assert.equal(gpt7?.source, 'remote');
  assert.equal(gpt7?.input, 6);
  assert.equal(gpt7?.output, 30);

  const claude6 = resolveModelPricing('claude-opus-6-0-high', 'claude-opus-6-0-high', { remoteCatalog });
  assert.equal(claude6?.source, 'remote');
  assert.equal(claude6?.cacheWrite, 5);

  const kimi4 = resolveModelPricing('k4-pro-256k', 'k4-pro-256k', { remoteCatalog });
  assert.equal(kimi4?.source, 'remote');
  assert.equal(kimi4?.input, 2.5);

  // 用户自定义单价优先级高于在线价格库与内置价格表
  const customPricing = normalizeCustomModelPricing({
    'GPT-7.2-Nova': { input: 9.5, cacheRead: 0.95, output: 45 },
    'my-internal-llm': { input: 1.2, output: 4.8 },
    'invalid-neg': { input: -1, output: 2 },
  });
  assert.equal(customPricing['invalid-neg'], undefined);
  assert.equal(customPricing['my-internal-llm'].cacheRead, 1.2);

  const overridden = resolveModelPricing('gpt-7.2-nova-high', 'gpt-7.2-nova-high', { customPricing, remoteCatalog });
  assert.equal(overridden?.source, 'custom');
  assert.equal(overridden?.input, 9.5);
  assert.match(formatPricingUnitTooltip(overridden), /自定义单价/);

  const unpriced = findUnpricedModels(
    [
      { key: 'gpt-7.2-nova', displayName: 'gpt-7.2-nova' },
      { key: 'my-internal-llm', displayName: 'my-internal-llm' },
      { key: 'brand-new-private', displayName: 'brand-new-private' },
      { key: UNKNOWN_MODEL_FILTER_KEY, displayName: '未知模型' },
      { key: '<synthetic>', displayName: '<synthetic>' },
    ],
    { customPricing, remoteCatalog },
  );
  assert.deepEqual(unpriced, [{ key: 'brand-new-private', displayName: 'brand-new-private' }]);
});
