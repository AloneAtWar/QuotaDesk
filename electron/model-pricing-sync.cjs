// 在线模型参考价格库同步服务：
// 主源走 models.dev（优先官方第一方厂商定价），备用源走 OpenRouter 公共接口，
// 解析提纯后持久化到 userData/model-pricing-cache.json。
// 新模型发布后无需等待软件发版即可自动或一键同步最新单价；离线或请求失败静默降级到缓存/内置价格表。
const { readJsonSafe, writeJsonDurable } = require('./json-file.cjs');

const MODELS_DEV_URL = 'https://models.dev/api.json';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models';
const AUTO_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const INITIAL_AUTO_REFRESH_DELAY_MS = 15_000;
const FETCH_TIMEOUT_MS = 20_000;
const CACHE_VERSION = 1;

// 第一方官方厂商优先顺序：先收录官方原价，避免第三方聚合/免费代理商覆盖标准单价
const MODELS_DEV_OFFICIAL_PROVIDERS = [
  'openai',
  'anthropic',
  'google',
  'zai',
  'deepseek',
  'moonshotai',
  'xai',
  'minimax',
  'xiaomi',
  'alibaba',
  'volcengine',
  'byteplus',
  'tencent-tokenhub',
  'meta',
  'mistral',
  'cohere',
];

const NON_STANDARD_SUFFIX_RE = /:(?:free|batch|tee|exacto|extended|nitro|floor|beta)$/i;
const DATE_SUFFIX_RE = /-(?:20\d{6}|\d{6}|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/;

const roundPrice = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 1_000_000) / 1_000_000;
};

const normalizeCatalogKey = (raw) => {
  const text = String(raw || '').trim();
  if (!text) return '';
  const leaf = text.slice(text.lastIndexOf('/') + 1).trim();
  return leaf.toLowerCase().replace(/\s+/g, '-');
};

const stripDateSuffix = (key) => {
  const stripped = String(key || '').replace(DATE_SUFFIX_RE, '');
  return stripped && stripped !== key ? stripped : '';
};

const registerCatalogEntry = (models, rawKey, entry, { overwrite = false } = {}) => {
  const key = normalizeCatalogKey(rawKey);
  if (!key) return;
  if (!overwrite && Object.prototype.hasOwnProperty.call(models, key)) return;
  models[key] = entry;
  // 若带日期快照后缀（如 deepseek-v4.1-flash-1214 / doubao-seed-2-1-pro-260915），
  // 同时登记不带日期的别名，便于不带日期的本地调用名直接命中
  const alias = stripDateSuffix(key);
  if (alias && !Object.prototype.hasOwnProperty.call(models, alias)) {
    models[alias] = entry;
  }
};

const parseModelsDevCost = (cost) => {
  if (!cost || typeof cost !== 'object') return null;
  const input = roundPrice(cost.input);
  const output = roundPrice(cost.output);
  if (input === null || output === null) return null;
  // 跳过 0 元占位（免费档/套餐占位）以及纯 embedding/无输出单价的非对话模型
  if (input <= 0 && output <= 0) return null;
  if (output <= 0) return null;
  const cacheRead = cost.cache_read !== undefined && cost.cache_read !== null ? roundPrice(cost.cache_read) : null;
  const cacheWrite = cost.cache_write !== undefined && cost.cache_write !== null ? roundPrice(cost.cache_write) : null;
  return {
    input,
    cacheRead: cacheRead !== null ? cacheRead : roundPrice(input * 0.1),
    ...(cacheWrite !== null ? { cacheWrite } : {}),
    output,
  };
};

// 解析 models.dev/api.json：优先官方第一方厂商，再用 openrouter 通道补全小众/最新实验模型
const parseModelsDevCatalog = (payload) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('models.dev 数据格式无效');
  }
  const models = {};
  const addProvider = (providerId, { skipVariant = false } = {}) => {
    const provider = payload[providerId];
    if (!provider || typeof provider !== 'object' || !provider.models || typeof provider.models !== 'object') return;
    for (const [modelId, item] of Object.entries(provider.models)) {
      if (!item || typeof item !== 'object') continue;
      if (skipVariant && (String(modelId).startsWith('~') || NON_STANDARD_SUFFIX_RE.test(String(modelId)))) continue;
      const parsed = parseModelsDevCost(item.cost);
      if (!parsed) continue;
      const label = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : modelId;
      registerCatalogEntry(models, modelId, {
        label,
        ...parsed,
        provider: providerId,
      });
    }
  };
  for (const providerId of MODELS_DEV_OFFICIAL_PROVIDERS) {
    addProvider(providerId);
  }
  addProvider('openrouter', { skipVariant: true });
  return models;
};

// 解析 OpenRouter /api/v1/models（备用源）：字段为美元/单 Token，换算成美元/百万 Token
const parseOpenRouterCatalog = (payload) => {
  const list = Array.isArray(payload?.data) ? payload.data : null;
  if (!list) throw new Error('OpenRouter 数据格式无效');
  const models = {};
  for (const item of list) {
    const rawId = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!rawId || rawId.startsWith('~') || NON_STANDARD_SUFFIX_RE.test(rawId)) continue;
    const pricing = item?.pricing;
    if (!pricing || typeof pricing !== 'object') continue;
    const input = roundPrice(Number(pricing.prompt) * 1_000_000);
    const output = roundPrice(Number(pricing.completion) * 1_000_000);
    if (input === null || output === null || (input <= 0 && output <= 0) || output <= 0) continue;
    const rawCacheRead = pricing.input_cache_read ?? pricing.cache_read;
    const rawCacheWrite = pricing.input_cache_write ?? pricing.cache_write;
    const cacheRead = rawCacheRead !== undefined && rawCacheRead !== null && rawCacheRead !== ''
      ? roundPrice(Number(rawCacheRead) * 1_000_000)
      : null;
    const cacheWrite = rawCacheWrite !== undefined && rawCacheWrite !== null && rawCacheWrite !== ''
      ? roundPrice(Number(rawCacheWrite) * 1_000_000)
      : null;
    const label = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : rawId;
    const provider = rawId.includes('/') ? rawId.slice(0, rawId.indexOf('/')) : 'openrouter';
    registerCatalogEntry(models, rawId, {
      label,
      input,
      cacheRead: cacheRead !== null ? cacheRead : roundPrice(input * 0.1),
      ...(cacheWrite !== null ? { cacheWrite } : {}),
      output,
      provider,
    });
  }
  return models;
};

const fetchJsonWithTimeout = async (fetcher, url, timeoutMs = FETCH_TIMEOUT_MS) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetcher(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'QuotaDesk/1.0' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
};

const sanitizeCachedCatalog = (raw) => {
  if (!raw || typeof raw !== 'object' || !raw.models || typeof raw.models !== 'object') {
    return { version: CACHE_VERSION, source: null, fetchedAt: null, modelCount: 0, models: {} };
  }
  const models = {};
  for (const [key, item] of Object.entries(raw.models)) {
    const normalized = normalizeCatalogKey(key);
    if (!normalized || !item || typeof item !== 'object') continue;
    const input = roundPrice(item.input);
    const output = roundPrice(item.output);
    if (input === null || output === null) continue;
    const cacheRead = roundPrice(item.cacheRead);
    const cacheWrite = item.cacheWrite !== undefined && item.cacheWrite !== null ? roundPrice(item.cacheWrite) : null;
    models[normalized] = {
      label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : normalized,
      input,
      cacheRead: cacheRead !== null ? cacheRead : roundPrice(input * 0.1),
      ...(cacheWrite !== null ? { cacheWrite } : {}),
      output,
      ...(typeof item.provider === 'string' && item.provider ? { provider: item.provider } : {}),
    };
  }
  return {
    version: CACHE_VERSION,
    source: typeof raw.source === 'string' ? raw.source : null,
    fetchedAt: typeof raw.fetchedAt === 'string' ? raw.fetchedAt : null,
    modelCount: Object.keys(models).length,
    models,
  };
};

class ModelPricingSyncService {
  constructor({ cachePath, fetcher, onChanged, log } = {}) {
    this.cachePath = cachePath;
    this.fetcher = fetcher;
    this.onChanged = onChanged;
    this.log = log;
    this.cache = null;
    this.inflight = null;
    this.lastError = '';
    this.initialTimer = null;
    this.periodicTimer = null;
  }

  loadCache() {
    if (this.cache) return this.cache;
    const loaded = this.cachePath ? readJsonSafe(this.cachePath, null).value : null;
    this.cache = sanitizeCachedCatalog(loaded);
    return this.cache;
  }

  getCatalog() {
    const cached = this.loadCache();
    return {
      source: cached.source,
      fetchedAt: cached.fetchedAt,
      modelCount: cached.modelCount,
      models: cached.models,
      refreshing: Boolean(this.inflight),
      error: this.lastError || '',
    };
  }

  isStale(nowMs = Date.now()) {
    const cached = this.loadCache();
    if (!cached.fetchedAt || cached.modelCount <= 0) return true;
    const fetchedMs = Date.parse(cached.fetchedAt);
    if (!Number.isFinite(fetchedMs)) return true;
    return (nowMs - fetchedMs) >= AUTO_REFRESH_INTERVAL_MS;
  }

  async refresh({ silent = false } = {}) {
    if (this.inflight) return this.inflight;
    if (typeof this.fetcher !== 'function') throw new Error('网络客户端不可用');
    this.inflight = (async () => {
      const errors = [];
      const sources = [
        { name: 'models.dev', url: MODELS_DEV_URL, parse: parseModelsDevCatalog },
        { name: 'openrouter', url: OPENROUTER_URL, parse: parseOpenRouterCatalog },
      ];
      for (const source of sources) {
        try {
          const payload = await fetchJsonWithTimeout(this.fetcher, source.url, FETCH_TIMEOUT_MS);
          const models = source.parse(payload);
          const modelCount = Object.keys(models).length;
          if (modelCount <= 0) throw new Error('解析结果为空');
          const next = {
            version: CACHE_VERSION,
            source: source.name,
            fetchedAt: new Date().toISOString(),
            modelCount,
            models,
          };
          this.cache = next;
          this.lastError = '';
          if (this.cachePath) writeJsonDurable(this.cachePath, next);
          this.log?.(`model-pricing: 已从 ${source.name} 同步 ${modelCount} 个模型参考单价`);
          const snapshot = this.getCatalog();
          this.onChanged?.(snapshot);
          return snapshot;
        } catch (error) {
          errors.push(`${source.name}: ${error?.message || String(error)}`);
        }
      }
      const message = `在线价格库同步失败（${errors.join('；')}）`;
      this.lastError = message;
      this.log?.(`model-pricing: ${message}`);
      if (!silent) throw new Error(message);
      return this.getCatalog();
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  startAutoRefresh() {
    this.stopAutoRefresh();
    this.initialTimer = setTimeout(() => {
      if (this.isStale()) this.refresh({ silent: true }).catch(() => {});
    }, INITIAL_AUTO_REFRESH_DELAY_MS);
    this.initialTimer.unref?.();
    this.periodicTimer = setInterval(() => {
      if (this.isStale()) this.refresh({ silent: true }).catch(() => {});
    }, AUTO_REFRESH_INTERVAL_MS);
    this.periodicTimer.unref?.();
  }

  stopAutoRefresh() {
    if (this.initialTimer) { clearTimeout(this.initialTimer); this.initialTimer = null; }
    if (this.periodicTimer) { clearInterval(this.periodicTimer); this.periodicTimer = null; }
  }
}

module.exports = {
  ModelPricingSyncService,
  MODELS_DEV_URL,
  OPENROUTER_URL,
  AUTO_REFRESH_INTERVAL_MS,
  parseModelsDevCatalog,
  parseOpenRouterCatalog,
  sanitizeCachedCatalog,
  normalizeCatalogKey,
};
