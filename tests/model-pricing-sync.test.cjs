const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  ModelPricingSyncService,
  MODELS_DEV_URL,
  OPENROUTER_URL,
  AUTO_REFRESH_INTERVAL_MS,
  parseModelsDevCatalog,
  parseOpenRouterCatalog,
} = require('../electron/model-pricing-sync.cjs');

test('parseModelsDevCatalog prioritizes official providers, skips zero-cost wrappers, and adds date-stripped aliases', () => {
  const models = parseModelsDevCatalog({
    nvidia: {
      models: {
        'z-ai/glm-5.4': { name: 'Free wrapper', cost: { input: 0, output: 0 } },
      },
    },
    zai: {
      models: {
        'glm-5.4': { name: 'GLM-5.4', cost: { input: 1.4, cache_read: 0.26, output: 4.4 } },
      },
    },
    openai: {
      models: {
        'gpt-7.0-nova': { name: 'GPT-7.0 Nova', cost: { input: 6, cache_read: 0.3, output: 30 } },
        'text-embedding-ada-002': { name: 'Embedding', cost: { input: 0.1, output: 0 } },
      },
    },
    deepseek: {
      models: {
        'deepseek-v5-pro-20270315': { name: 'DeepSeek V5 Pro', cost: { input: 1.2, cache_read: 0.04, output: 3.6 } },
      },
    },
    openrouter: {
      models: {
        'z-ai/glm-5.4': { name: 'Cheap host GLM-5.4', cost: { input: 0.08, output: 1.5 } },
        'stepfun/step-4-pro': { name: 'Step 4 Pro', cost: { input: 0.9, cache_read: 0.09, output: 2.7 } },
        'stepfun/step-4-pro:free': { name: 'Step 4 Free', cost: { input: 0.5, output: 1.5 } },
        '~experimental/preview': { name: 'Experimental', cost: { input: 1, output: 2 } },
      },
    },
  });

  // 官方 zai 单价不被 openrouter 廉价节点或 nvidia 0 元占位覆盖
  assert.equal(models['glm-5.4'].input, 1.4);
  assert.equal(models['glm-5.4'].provider, 'zai');
  // 跳过无输出单价的 embedding
  assert.equal(models['text-embedding-ada-002'], undefined);
  // 未来新模型 & 日期快照自动生成无日期别名
  assert.equal(models['gpt-7.0-nova'].output, 30);
  assert.equal(models['deepseek-v5-pro-20270315'].input, 1.2);
  assert.equal(models['deepseek-v5-pro'].input, 1.2);
  // openrouter 仅补全官方未收录的模型，且过滤 :free 和 ~ 变体
  assert.equal(models['step-4-pro'].input, 0.9);
  assert.equal(models['step-4-pro:free'], undefined);
  assert.equal(models['preview'], undefined);
});

test('parseOpenRouterCatalog converts per-token decimal strings to USD per 1M tokens', () => {
  const models = parseOpenRouterCatalog({
    data: [
      {
        id: 'anthropic/claude-opus-6.0',
        name: 'Claude Opus 6.0',
        pricing: {
          prompt: '0.000004',
          completion: '0.00002',
          input_cache_read: '0.0000002',
          input_cache_write: '0.000005',
        },
      },
      {
        id: 'anthropic/claude-opus-6.0:batch',
        name: 'Batch variant',
        pricing: { prompt: '0.000002', completion: '0.00001' },
      },
      {
        id: 'google/lyria-4',
        name: 'Zero price',
        pricing: { prompt: '0', completion: '0' },
      },
    ],
  });

  assert.equal(models['claude-opus-6.0'].input, 4);
  assert.equal(models['claude-opus-6.0'].cacheRead, 0.2);
  assert.equal(models['claude-opus-6.0'].cacheWrite, 5);
  assert.equal(models['claude-opus-6.0'].output, 20);
  assert.equal(models['claude-opus-6.0:batch'], undefined);
  assert.equal(models['lyria-4'], undefined);
});

test('ModelPricingSyncService persists cache, falls back to OpenRouter, and tracks staleness', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-desk-pricing-sync-'));
  const cachePath = path.join(dir, 'model-pricing-cache.json');
  const calls = [];
  const updates = [];

  const service = new ModelPricingSyncService({
    cachePath,
    onChanged: (catalog) => updates.push(catalog),
    fetcher: async (url) => {
      calls.push(url);
      if (url === MODELS_DEV_URL) throw new Error('network timeout');
      if (url === OPENROUTER_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{
              id: 'openai/gpt-7.1-astra',
              name: 'GPT-7.1 Astra',
              pricing: { prompt: '0.000008', completion: '0.00004', input_cache_read: '0.0000004' },
            }],
          }),
        };
      }
      throw new Error(`unexpected url ${url}`);
    },
  });

  assert.equal(service.isStale(), true);
  const synced = await service.refresh();
  assert.deepEqual(calls, [MODELS_DEV_URL, OPENROUTER_URL]);
  assert.equal(synced.source, 'openrouter');
  assert.equal(synced.modelCount, 1);
  assert.equal(synced.models['gpt-7.1-astra'].input, 8);
  assert.equal(updates.length, 1);
  assert.equal(service.isStale(), false);
  assert.equal(service.isStale(Date.now() + AUTO_REFRESH_INTERVAL_MS + 1000), true);

  // 新实例从磁盘缓存恢复，无需联网；静默刷新失败时保留原有缓存
  const reloaded = new ModelPricingSyncService({
    cachePath,
    fetcher: async () => { throw new Error('offline'); },
  });
  const cached = reloaded.getCatalog();
  assert.equal(cached.source, 'openrouter');
  assert.equal(cached.modelCount, 1);
  assert.equal(cached.models['gpt-7.1-astra'].output, 40);

  const afterSilentFail = await reloaded.refresh({ silent: true });
  assert.equal(afterSilentFail.modelCount, 1);
  assert.match(afterSilentFail.error, /同步失败/);
});
