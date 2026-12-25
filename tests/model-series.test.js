import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OTHER_SERIES_KEY,
  OTHER_SERIES_LABEL,
  classifyModelSeries,
  groupFilterModelsBySeries,
  aggregateModelsBySeries,
  seriesModelKeysInScope,
} from '../src/local-cli-usage/model-series.js';
import { UNKNOWN_MODEL_FILTER_KEY } from '../src/local-cli-usage/local-cli-usage-format.js';

test('classifyModelSeries categorizes common and real machine models accurately', () => {
  const cases = [
    ['gpt-5.6-sol', 'gpt', 'GPT 系列'],
    ['gpt-6.3-astra', 'gpt', 'GPT 系列'],
    ['gateway/codex/gpt-6.1-sol', 'gpt', 'GPT 系列'],
    ['codex-auto-review', 'gpt', 'GPT 系列'],
    ['o3-mini', 'gpt', 'GPT 系列'],
    ['claude-opus-5-5-high', 'claude', 'Claude 系列'],
    ['claude-sonnet-5.5', 'claude', 'Claude 系列'],
    ['gemini-4-neon-xhigh', 'gemini', 'Gemini 系列'],
    ['gemini-3.5-flash', 'gemini', 'Gemini 系列'],
    ['glm-5.3', 'glm', 'GLM 系列'],
    ['GLM-5.3-Flash', 'glm', 'GLM 系列'],
    ['glm-5-turbo', 'glm', 'GLM 系列'],
    ['deepseek-flash', 'deepseek', 'DeepSeek 系列'],
    ['deepseek-v4-flash-vision-exp', 'deepseek', 'DeepSeek 系列'],
    ['deepseek-v3.2', 'deepseek', 'DeepSeek 系列'],
    ['minimax-m2.7-highspeed', 'minimax', 'MiniMax 系列'],
    ['minimax m2.7-highspeed', 'minimax', 'MiniMax 系列'],
    ['minimax-m3-free', 'minimax', 'MiniMax 系列'],
    ['k3-256k', 'kimi', 'Kimi 系列'],
    ['k3.1-pro', 'kimi', 'Kimi 系列'],
    ['k3', 'kimi', 'Kimi 系列'],
    ['kimi-for-coding', 'kimi', 'Kimi 系列'],
    ['grok-4.7-build', 'grok', 'Grok 系列'],
    ['grok-4.6@500k', 'grok', 'Grok 系列'],
    ['mimo-v2.5-pro', 'mimo', 'MiMo 系列'],
    ['mimo-v2.6-flash', 'mimo', 'MiMo 系列'],
    ['qwen3-coder', 'qwen', 'Qwen 系列'],
    ['doubao-seed-2.0-pro', 'doubao', '豆包系列'],
    ['ark-code-latest', 'doubao', '豆包系列'],
    ['hy3-preview-20260421:free', 'hunyuan', '混元系列'],
    ['hy3-preview-agent', 'hunyuan', '混元系列'],
    ['muse-ember-1.1-free', 'muse', 'Muse 系列'],
    ['auto', OTHER_SERIES_KEY, OTHER_SERIES_LABEL],
    ['auto-pro+auto', OTHER_SERIES_KEY, OTHER_SERIES_LABEL],
    ['<synthetic>', OTHER_SERIES_KEY, OTHER_SERIES_LABEL],
    [UNKNOWN_MODEL_FILTER_KEY, OTHER_SERIES_KEY, OTHER_SERIES_LABEL],
    ['unknown@codex', OTHER_SERIES_KEY, OTHER_SERIES_LABEL],
  ];
  for (const [model, expectedKey, expectedLabel] of cases) {
    const series = classifyModelSeries(model, model);
    assert.equal(series.key, expectedKey, model);
    assert.equal(series.label, expectedLabel, model);
  }
});

test('groupFilterModelsBySeries groups non-empty folders with Other last and unknown last inside Other', () => {
  const groups = groupFilterModelsBySeries([
    { key: UNKNOWN_MODEL_FILTER_KEY, displayName: '未知模型' },
    { key: 'auto', displayName: 'auto' },
    { key: 'glm-5.4', displayName: 'glm-5.4' },
    { key: 'glm-5.3', displayName: 'GLM-5.3' },
    { key: 'gpt-5.6-sol', displayName: 'gpt-5.6-sol' },
    { key: 'minimax m2.7-highspeed', displayName: 'MiniMax M2.7-highspeed' },
    { key: 'minimax-m3', displayName: 'MiniMax-M3' },
    { key: 'deepseek-v4-pro', displayName: 'deepseek-v4-pro' },
  ]);

  assert.deepEqual(groups.map((g) => g.key), ['gpt', 'glm', 'deepseek', 'minimax', OTHER_SERIES_KEY]);
  const other = groups.at(-1);
  assert.deepEqual(other.items.map((item) => item.key), ['auto', UNKNOWN_MODEL_FILTER_KEY]);
  const minimax = groups.find((g) => g.key === 'minimax');
  assert.equal(minimax.items.length, 2);
});

test('aggregateModelsBySeries conserves totals, share, cache metrics, and sorts series and children descending', () => {
  const rows = [
    {
      modelKey: 'glm-5.3', displayName: 'GLM-5.3', agents: ['zcode'],
      totalTokens: 500, inputTokens: 200, cacheReadTokens: 200, cacheWriteTokens: 50, outputTokens: 50, extraTokens: 0, requests: 5, sessions: 2, share: 500 / 1500,
    },
    {
      modelKey: 'gpt-5.6-sol', displayName: 'gpt-5.6-sol', agents: ['codex'],
      totalTokens: 400, inputTokens: 100, cacheReadTokens: 150, cacheWriteTokens: 50, outputTokens: 100, extraTokens: 0, requests: 4, sessions: 1, share: 400 / 1500,
    },
    {
      modelKey: 'gpt-6.1-sol', displayName: 'gpt-6.1-sol', agents: ['hermes', 'codex'],
      totalTokens: 350, inputTokens: 150, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 90, extraTokens: 10, requests: 3, sessions: 1, share: 350 / 1500,
    },
    {
      modelKey: 'auto', displayName: 'auto', agents: ['workbuddy'],
      totalTokens: 250, inputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50, extraTokens: 0, requests: 2, sessions: 1, share: 250 / 1500,
    },
  ];

  const series = aggregateModelsBySeries(rows, { agentOrder: ['zcode', 'codex', 'hermes', 'workbuddy'] });
  // GPT (750) > GLM (500) > 其他 (250)
  assert.deepEqual(series.map((s) => s.seriesKey), ['gpt', 'glm', OTHER_SERIES_KEY]);
  const gpt = series[0];
  assert.equal(gpt.displayName, 'GPT 系列');
  assert.equal(gpt.modelCount, 2);
  assert.equal(gpt.totalTokens, 750);
  assert.equal(gpt.inputTokens, 250);
  assert.equal(gpt.cacheReadTokens, 250);
  assert.equal(gpt.cacheWriteTokens, 50);
  assert.equal(gpt.outputTokens, 190);
  assert.equal(gpt.extraTokens, 10);
  assert.equal(gpt.requests, 7);
  assert.deepEqual(gpt.agents, ['codex', 'hermes']);
  assert.deepEqual(gpt.items.map((item) => item.modelKey), ['gpt-5.6-sol', 'gpt-6.1-sol']);

  const totalTokens = series.reduce((sum, item) => sum + item.totalTokens, 0);
  assert.equal(totalTokens, 1500);
  const shareSum = series.reduce((sum, item) => sum + item.share, 0);
  assert.ok(Math.abs(shareSum - 1) < 1e-10);
});

test('aggregateModelsBySeries counts distinct models when channel rows are unmerged', () => {
  const rows = [
    { modelKey: 'gpt-5.6-sol', displayName: 'gpt-5.6-sol', agents: ['codex'], totalTokens: 300 },
    { modelKey: 'gpt-5.6-sol', displayName: 'gpt-5.6-sol', agents: ['hermes'], totalTokens: 100 },
  ];
  const [gpt] = aggregateModelsBySeries(rows);
  assert.equal(gpt.items.length, 2);
  assert.equal(gpt.modelCount, 1);
  assert.equal(gpt.totalTokens, 400);
});

test('seriesModelKeysInScope gathers deduplicated filter keys from availableModels and fallback rows', () => {
  const keys = seriesModelKeysInScope(
    'gpt',
    [
      { key: 'gpt-5.4', displayName: 'gpt-5.4' },
      { key: 'gpt-6.1-sol', displayName: 'gpt-6.1-sol' },
      { key: 'glm-5.3', displayName: 'GLM-5.3' },
    ],
    [
      { modelKey: 'gpt-6.1-sol', displayName: 'gpt-6.1-sol' },
      { modelKey: 'codex-auto-review', displayName: 'codex-auto-review' },
    ],
  );
  assert.deepEqual(new Set(keys), new Set(['gpt-5.4', 'gpt-6.1-sol', 'codex-auto-review']));

  const otherKeys = seriesModelKeysInScope(
    OTHER_SERIES_KEY,
    [{ key: UNKNOWN_MODEL_FILTER_KEY, displayName: '未知模型' }, { key: 'auto', displayName: 'auto' }],
    [{ modelKey: 'unknown@codex', displayName: '未知模型' }],
  );
  assert.deepEqual(new Set(otherKeys), new Set([UNKNOWN_MODEL_FILTER_KEY, 'auto']));
});
