// 本机用量模型参考单价与换算价值计算：
// 三层单价优先级：用户自定义单价 > 在线价格库（models.dev / OpenRouter 同步缓存）> 内置主流模型价格表。
// 按公开 API 标准单价（美元 / 百万 Token，区分新输入、缓存读取、缓存写入与输出）估算
// 等效 API 价值，仅用于展示换算参考，不修改底层扫描存储。
import { UNKNOWN_MODEL_FILTER_KEY } from './local-cli-usage-format.js';

export const DEFAULT_LOCAL_VALUE_CURRENCY = 'USD';
export const SUPPORTED_LOCAL_VALUE_CURRENCIES = ['USD', 'CNY'];
// 参考汇率（1 USD 兑 CNY）；用户可在设置中切换为人民币时按需微调
export const DEFAULT_USD_TO_CNY_RATE = 6.68;
export const MIN_USD_TO_CNY_RATE = 0.01;
export const MAX_USD_TO_CNY_RATE = 1000;
export const MAX_CUSTOM_MODEL_PRICING = 200;

export const normalizeLocalValueCurrency = (value) => (
  String(value || '').trim().toUpperCase() === 'CNY' ? 'CNY' : DEFAULT_LOCAL_VALUE_CURRENCY
);

export const normalizeUsdToCnyRate = (value) => {
  if (value === null || value === undefined || value === '') return DEFAULT_USD_TO_CNY_RATE;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_USD_TO_CNY_RATE;
  const clamped = Math.min(MAX_USD_TO_CNY_RATE, Math.max(MIN_USD_TO_CNY_RATE, parsed));
  return Math.round(clamped * 10000) / 10000;
};

export const localValueCurrencySymbol = (currency) => (
  normalizeLocalValueCurrency(currency) === 'CNY' ? '¥' : '$'
);

export const localValueCurrencyLabel = (currency) => (
  normalizeLocalValueCurrency(currency) === 'CNY' ? '人民币 (¥)' : '美元 ($)'
);

const TOKENS_PER_MILLION = 1_000_000;

const roundPrice = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 1_000_000) / 1_000_000;
};

const modelLeaf = (value) => {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return raw.slice(raw.lastIndexOf('/') + 1).trim() || raw;
};

export const normalizeCustomPricingKey = (raw) => {
  const leaf = modelLeaf(raw).toLowerCase().replace(/\s+/g, '-');
  if (!leaf || leaf === UNKNOWN_MODEL_FILTER_KEY || /^unknown@/i.test(leaf) || leaf === '<synthetic>') return '';
  return leaf.slice(0, 160);
};

export const normalizeCustomModelPricing = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result = {};
  let count = 0;
  for (const [rawKey, entry] of Object.entries(raw)) {
    if (count >= MAX_CUSTOM_MODEL_PRICING) break;
    const key = normalizeCustomPricingKey(rawKey);
    if (!key || !entry || typeof entry !== 'object') continue;
    const input = roundPrice(entry.input);
    const output = roundPrice(entry.output);
    if (input === null || output === null) continue;
    const cacheRead = roundPrice(entry.cacheRead);
    const cacheWrite = roundPrice(entry.cacheWrite);
    result[key] = {
      ...(typeof entry.label === 'string' && entry.label.trim() ? { label: entry.label.trim().slice(0, 80) } : {}),
      input,
      cacheRead: cacheRead !== null ? cacheRead : input,
      ...(cacheWrite !== null ? { cacheWrite } : {}),
      output,
    };
    count += 1;
  }
  return result;
};

// 内置主流模型参考单价（离线兜底）：
// 单价单位：USD / 1M Tokens（input: 新输入, cacheRead: 缓存读取, cacheWrite: 缓存写入(缺省同 input), output: 输出）
// 规则按从精确到通用排列，优先命中细分版本或高速/轻量档位。
export const MODEL_PRICING_RULES = [
  // ---- OpenAI / GPT ----
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 / 6.3 Astra', pattern: /^gpt-6\.[23]-astra(?:[-.]|$)/, input: 8.0, cacheRead: 0.4, output: 40.0 },
  { id: 'gpt-6-astra', label: 'GPT-6 Astra', pattern: /^gpt-6(?:\.0|\.1)?-astra(?:[-.]|$)/, input: 10.0, cacheRead: 1.0, output: 50.0 },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 / 6.2 Sol', pattern: /^gpt-6\.[123]-sol(?:[-.]|$)/, input: 2.0, cacheRead: 0.1, output: 10.0 },
  { id: 'gpt-6-sol', label: 'GPT-6 Sol', pattern: /^gpt-6(?:\.0)?-sol(?:[-.]|$)/, input: 2.0, cacheRead: 0.2, output: 10.0 },
  { id: 'gpt-6-terra', label: 'GPT-6 Terra', pattern: /^gpt-6(?:\.\d+)?-terra(?:[-.]|$)/, input: 1.0, cacheRead: 0.05, output: 5.0 },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', pattern: /^gpt-6(?:\.\d+)?-luna(?:[-.]|$)/, input: 0.1, cacheRead: 0.01, output: 0.5 },
  { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', pattern: /^gpt-5\.6-sol(?:[-.]|$)/, input: 5.0, cacheRead: 0.5, output: 30.0 },
  { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', pattern: /^gpt-5\.6-terra(?:[-.]|$)/, input: 2.0, cacheRead: 0.2, output: 12.0 },
  { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna', pattern: /^gpt-5\.6-luna(?:[-.]|$)/, input: 0.2, cacheRead: 0.02, output: 1.2 },
  { id: 'gpt-5-nano', label: 'GPT-5 Nano', pattern: /^gpt-5(?:\.\d+)?-nano(?:[-.]|$)/, input: 0.05, cacheRead: 0.005, output: 0.4 },
  { id: 'gpt-5-mini', label: 'GPT-5 Mini', pattern: /^gpt-5(?:\.\d+)?-mini(?:[-.]|$)/, input: 0.25, cacheRead: 0.025, output: 2.0 },
  { id: 'gpt-5.5-pro', label: 'GPT-5.5 Pro', pattern: /^gpt-5\.5-pro(?:[-.]|$)/, input: 30.0, cacheRead: 3.0, output: 180.0 },
  { id: 'gpt-5.5', label: 'GPT-5.5', pattern: /^gpt-5\.5(?:[-.]|$)/, input: 5.0, cacheRead: 0.5, output: 30.0 },
  { id: 'gpt-5.4-pro', label: 'GPT-5.4 Pro', pattern: /^gpt-5\.4-pro(?:[-.]|$)/, input: 30.0, cacheRead: 3.0, output: 180.0 },
  { id: 'gpt-5.4', label: 'GPT-5.4', pattern: /^gpt-5\.4(?:[-.]|$)/, input: 2.5, cacheRead: 0.25, output: 15.0 },
  { id: 'gpt-5-pro', label: 'GPT-5 Pro', pattern: /^gpt-5(?:\.[123])?-pro(?:[-.]|$)/, input: 15.0, cacheRead: 1.5, output: 120.0 },
  { id: 'gpt-5.2', label: 'GPT-5.1–5.3', pattern: /^gpt-5\.[123](?:[-.]|$)/, input: 1.75, cacheRead: 0.175, output: 14.0 },
  { id: 'gpt-5', label: 'GPT-5', pattern: /^gpt-5(?:[-.]|$)/, input: 1.25, cacheRead: 0.125, output: 10.0 },
  { id: 'codex-mini', label: 'Codex Mini', pattern: /^codex-mini(?:[-.]|$)/, input: 1.5, cacheRead: 0.375, output: 6.0 },
  { id: 'gpt-4.1-nano', label: 'GPT-4.1 Nano', pattern: /^gpt-4\.1-nano(?:[-.]|$)/, input: 0.1, cacheRead: 0.025, output: 0.4 },
  { id: 'gpt-4.1-mini', label: 'GPT-4.1 Mini', pattern: /^gpt-4\.1-mini(?:[-.]|$)/, input: 0.4, cacheRead: 0.1, output: 1.6 },
  { id: 'gpt-4.1', label: 'GPT-4.1', pattern: /^gpt-4\.1(?:[-.]|$)/, input: 2.0, cacheRead: 0.5, output: 8.0 },
  { id: 'gpt-4o-mini', label: 'GPT-4o Mini', pattern: /^gpt-4o-mini(?:[-.]|$)/, input: 0.15, cacheRead: 0.075, output: 0.6 },
  { id: 'gpt-4o', label: 'GPT-4o', pattern: /^gpt-4o(?:[-.]|$)/, input: 2.5, cacheRead: 1.25, output: 10.0 },
  { id: 'o4-mini', label: 'o3 / o4-mini', pattern: /^(?:o4-mini|o3-mini)(?:[-.]|$)/, input: 1.1, cacheRead: 0.275, output: 4.4 },
  { id: 'o3', label: 'o3', pattern: /^o3(?:[-.]|$)/, input: 2.0, cacheRead: 0.5, output: 8.0 },
  { id: 'o1', label: 'o1', pattern: /^o1(?:[-.]|$)/, input: 15.0, cacheRead: 7.5, output: 60.0 },

  // ---- Anthropic / Claude ----
  { id: 'claude-opus-5.5', label: 'Claude Opus 5.5', pattern: /^claude-opus-5[.-](?:5|6)(?:[-.]|$)/, input: 4.0, cacheRead: 0.2, cacheWrite: 5.0, output: 20.0 },
  { id: 'claude-opus-5', label: 'Claude Opus 5', pattern: /^claude-opus-5(?:[-.]|$)/, input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0 },
  { id: 'claude-sonnet-5.5', label: 'Claude Sonnet 5.5', pattern: /^claude-sonnet-5(?:[.-](?:5|6))?(?:[-.]|$)/, input: 2.0, cacheRead: 0.1, cacheWrite: 2.5, output: 10.0 },
  { id: 'claude-haiku-5.5', label: 'Claude Haiku 5.5', pattern: /^claude-haiku-5(?:[.-](?:5|6))?(?:[-.]|$)/, input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 },
  { id: 'claude-opus-4.5', label: 'Claude Opus 4.5 / 4.6', pattern: /^claude-(?:opus-4[.-](?:5|6)|4[.-](?:5|6)-opus)(?:[-.]|$)/, input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0 },
  { id: 'claude-opus-4', label: 'Claude Opus 4', pattern: /^claude-(?:opus-4(?:[.-][01])?|4(?:[.-][01])?-opus)(?:[-.]|$)/, input: 15.0, cacheRead: 1.5, cacheWrite: 18.75, output: 75.0 },
  { id: 'claude-sonnet-4', label: 'Claude Sonnet 4.x', pattern: /^claude-(?:sonnet-4|4(?:[.-]\d)?-sonnet|3[.-][57]-sonnet)(?:[-.]|$)/, input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 },
  { id: 'claude-haiku-4.5', label: 'Claude Haiku 4.5', pattern: /^claude-(?:haiku-4(?:[.-]5)?|4(?:[.-]5)?-haiku)(?:[-.]|$)/, input: 1.0, cacheRead: 0.1, cacheWrite: 1.25, output: 5.0 },
  { id: 'claude-3.5-haiku', label: 'Claude 3.5 Haiku', pattern: /^claude-3[.-]5-haiku(?:[-.]|$)/, input: 0.8, cacheRead: 0.08, cacheWrite: 1.0, output: 4.0 },

  // ---- Google / Gemini ----
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon / Argon', pattern: /^gemini-4(?:\.\d+)?-(?:carbon|argon)(?:[-.]|$)/, input: 4.0, cacheRead: 0.2, output: 20.0 },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', pattern: /^gemini-4(?:\.\d+)?-neon(?:[-.]|$)/, input: 3.0, cacheRead: 0.15, output: 15.0 },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', pattern: /^gemini-4(?:\.\d+)?-hydrogen(?:[-.]|$)/, input: 1.5, cacheRead: 0.075, output: 7.5 },
  { id: 'gemini-4-helium', label: 'Gemini 4 Helium', pattern: /^gemini-4(?:\.\d+)?-helium(?:[-.]|$)/, input: 1.5, cacheRead: 0.075, output: 7.5 },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.x Flash-Lite', pattern: /^gemini-3(?:\.\d+)?-flash-lite(?:[-.]|$)/, input: 0.25, cacheRead: 0.025, output: 1.5 },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', pattern: /^gemini-3\.8-flash(?:[-.]|$)/, input: 1.5, cacheRead: 0.15, output: 7.5 },
  { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', pattern: /^gemini-3\.5-flash(?:[-.]|$)/, input: 1.5, cacheRead: 0.15, output: 9.0 },
  { id: 'gemini-3-flash', label: 'Gemini 3 Flash', pattern: /^gemini-3(?:\.[01])?-flash(?:[-.]|$)/, input: 0.5, cacheRead: 0.05, output: 3.0 },
  { id: 'gemini-3-pro', label: 'Gemini 3 Pro', pattern: /^gemini-3(?:\.\d+)?-pro(?:[-.]|$)/, input: 2.0, cacheRead: 0.2, output: 12.0 },
  { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite', pattern: /^gemini-2\.5-flash-lite(?:[-.]|$)/, input: 0.1, cacheRead: 0.01, output: 0.4 },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', pattern: /^gemini-2\.5-flash(?:[-.]|$)/, input: 0.3, cacheRead: 0.03, output: 2.5 },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', pattern: /^gemini-2\.5-pro(?:[-.]|$)/, input: 1.25, cacheRead: 0.125, output: 10.0 },

  // ---- Zhipu / GLM ----
  { id: 'glm-5.3-flashx', label: 'GLM-5.3-FlashX', pattern: /^glm-5(?:\.\d+)?-flashx(?:[-.]|$)/, input: 0.37, cacheRead: 0.075, output: 1.25 },
  { id: 'glm-5.3-flash', label: 'GLM-5.3-Flash', pattern: /^glm-5(?:\.\d+)?-flash(?:[-.]|$)/, input: 0.15, cacheRead: 0.03, output: 0.5 },
  { id: 'glm-5-turbo', label: 'GLM-5-Turbo', pattern: /^glm-5(?:\.\d+)?-turbo(?:[-.]|$)/, input: 1.2, cacheRead: 0.24, output: 4.0 },
  { id: 'glm-5.1-5.4', label: 'GLM-5.1–5.4', pattern: /^glm-5\.[1-9](?:[-.]|$)/, input: 1.4, cacheRead: 0.26, output: 4.4 },
  { id: 'glm-5', label: 'GLM-5', pattern: /^glm-5(?:[-.]|$)/, input: 1.0, cacheRead: 0.2, output: 3.2 },
  { id: 'glm-4.5-air', label: 'GLM-4.5-Air', pattern: /^glm-4\.[567]-air(?:[-.]|$)/, input: 0.2, cacheRead: 0.03, output: 1.1 },
  { id: 'glm-4.5-4.7', label: 'GLM-4.5–4.7', pattern: /^glm-4\.[567](?:[-.]|$)/, input: 0.6, cacheRead: 0.11, output: 2.2 },

  // ---- Moonshot / Kimi ----
  { id: 'kimi-k3.2-flash', label: 'Kimi K3.2 Flash', pattern: /^(?:kimi-)?k3\.2-flash(?:[-.]|$)/, input: 0.3, cacheRead: 0.006, output: 1.2 },
  { id: 'kimi-k3.1-pro-highspeed', label: 'Kimi K3.1 Pro Highspeed', pattern: /^(?:kimi-)?k3\.1-pro-highspeed(?:[-.]|$)/, input: 4.0, cacheRead: 0.2, output: 20.0 },
  { id: 'kimi-k3.1-pro', label: 'Kimi K3.1 Pro', pattern: /^(?:kimi-)?k3\.1(?:-pro)?(?:[-.]|$)/, input: 2.0, cacheRead: 0.2, output: 10.0 },
  { id: 'kimi-k3', label: 'Kimi K3', pattern: /^(?:kimi-)?k3(?:[-.]|$)/, input: 3.0, cacheRead: 0.3, output: 15.0 },
  { id: 'kimi-for-coding', label: 'Kimi Coding / K2.7', pattern: /^(?:kimi-for-coding|(?:kimi-)?k2\.[67](?:[-.]|$))/, input: 0.95, cacheRead: 0.16, output: 4.0 },
  { id: 'kimi-k2', label: 'Kimi K2 / K2.5', pattern: /^(?:kimi-)?k2(?:\.5)?(?:[-.]|$)/, input: 0.6, cacheRead: 0.1, output: 3.0 },

  // ---- xAI / Grok ----
  { id: 'grok-4.7-fast', label: 'Grok 4.7 Fast', pattern: /^grok-4\.[67]-fast(?:[-.]|$)/, input: 4.0, cacheRead: 1.0, output: 12.0 },
  { id: 'grok-4.6-4.7', label: 'Grok 4.6 / 4.7', pattern: /^grok-4\.[67](?:[-.]|$)/, input: 2.0, cacheRead: 0.5, output: 6.0 },
  { id: 'grok-4-fast', label: 'Grok 4 Fast / Code', pattern: /^grok-(?:code-fast|4-fast)(?:[-.]|$)/, input: 0.2, cacheRead: 0.05, output: 1.5 },
  { id: 'grok-4', label: 'Grok 3 / 4', pattern: /^grok-[34](?:[-.]|$)/, input: 3.0, cacheRead: 0.75, output: 15.0 },

  // ---- Xiaomi / MiMo ----
  { id: 'mimo-v2.6-pro-ultraspeed', label: 'MiMo V2.6 Pro UltraSpeed', pattern: /^mimo-v2(?:\.\d+)?-pro-ultraspeed(?:[-.]|$)/, input: 4.35, cacheRead: 0.036, output: 8.7 },
  { id: 'mimo-v2-pro', label: 'MiMo V2 / V2.5 / V2.6 Pro', pattern: /^mimo-v2(?:\.\d+)?-pro(?:[-.]|$)/, input: 0.435, cacheRead: 0.0036, output: 0.87 },
  { id: 'mimo-v2-flash', label: 'MiMo V2.5 / V2.6 Flash', pattern: /^mimo-v2(?:\.\d+)?(?:-flash)?(?:[-.]|$)/, input: 0.14, cacheRead: 0.0028, output: 0.28 },

  // ---- DeepSeek ----
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', pattern: /^deepseek-v4(?:\.\d+)?-pro(?:[-.]|$)/, input: 1.32, cacheRead: 0.044, output: 3.96 },
  { id: 'deepseek-v4-flash', label: 'DeepSeek V4 / 4.1 Flash', pattern: /^deepseek-(?:v4(?:\.\d+)?-)?flash(?:[-.]|$)/, input: 0.3, cacheRead: 0.006, output: 1.2 },
  { id: 'deepseek-v4', label: 'DeepSeek V4', pattern: /^deepseek-v4(?:\.\d+)?(?:[-.]|$)/, input: 1.32, cacheRead: 0.044, output: 3.96 },
  { id: 'deepseek-v3.2', label: 'DeepSeek V3.2 / Chat', pattern: /^deepseek-(?:v3(?:\.\d+)?|chat|reasoner|r1)(?:[-.]|$)/, input: 0.28, cacheRead: 0.028, output: 0.42 },

  // ---- MiniMax ----
  { id: 'minimax-m4-highspeed', label: 'MiniMax M4 Highspeed', pattern: /^minimax-m4(?:\.\d+)?-highspeed(?:[-.]|$)/, input: 1.6, cacheRead: 0.1, output: 6.2 },
  { id: 'minimax-m4', label: 'MiniMax M4', pattern: /^minimax-m4(?:[-.]|$)/, input: 0.8, cacheRead: 0.05, output: 3.1 },
  { id: 'minimax-m3', label: 'MiniMax M3', pattern: /^minimax-m3(?:[-.]|$)/, input: 0.6, cacheRead: 0.12, output: 2.4 },
  { id: 'minimax-m2.7-highspeed', label: 'MiniMax M2.7 Highspeed', pattern: /^minimax-m2(?:\.\d+)?-highspeed(?:[-.]|$)/, input: 0.6, cacheRead: 0.06, output: 2.4 },
  { id: 'minimax-m2.7', label: 'MiniMax M2.7', pattern: /^minimax-m2(?:\.\d+)?(?:[-.]|$)/, input: 0.3, cacheRead: 0.06, output: 1.2 },

  // ---- ByteDance / Doubao ----
  { id: 'doubao-seed-2.0-pro', label: 'Doubao Seed 2.0 Pro / Ark Code', pattern: /^(?:doubao-seed-2(?:\.0)?-(?:pro|code)|ark-code)(?:[-.]|$)/, input: 0.46, cacheRead: 0.092, output: 2.3 },
  { id: 'doubao-seed-2.0-lite', label: 'Doubao Seed 2.0 Lite', pattern: /^doubao-seed-2(?:\.0)?-lite(?:[-.]|$)/, input: 0.09, cacheRead: 0.018, output: 0.52 },
  { id: 'doubao-seed-2.0-mini', label: 'Doubao Seed 2.0 Mini', pattern: /^doubao-seed-2(?:\.0)?-mini(?:[-.]|$)/, input: 0.03, cacheRead: 0.006, output: 0.31 },

  // ---- Tencent / Hunyuan ----
  { id: 'hunyuan-hy3', label: 'Tencent Hy3', pattern: /^(?:hy3|hunyuan-3)(?:[-.]|$)/, input: 0.132, cacheRead: 0.033, output: 0.528 },

  // ---- Meta / Muse ----
  { id: 'muse-ember-1.1', label: 'Muse Ember 1.1', pattern: /^muse-ember-1\.1(?:[-.]|$)/, input: 0.07, cacheRead: 0.002, output: 0.35 },
  { id: 'muse-ember-1.0', label: 'Muse Ember 1.0', pattern: /^muse-ember(?:[-.]|$)/, input: 0.1, cacheRead: 0.004, output: 0.5 },

  // ---- Alibaba / Qwen ----
  { id: 'qwen4-max', label: 'Qwen4-Max', pattern: /^qwen4(?:\.\d+)?-max(?:[-.]|$)/, input: 1.5, cacheRead: 0.15, output: 4.5 },
  { id: 'qwen3.8-max', label: 'Qwen3.8-Max', pattern: /^qwen3\.8-max(?:[-.]|$)/, input: 2.0, cacheRead: 0.2, output: 6.0 },
  { id: 'qwen3-max', label: 'Qwen3-Max', pattern: /^qwen(?:3(?:\.\d+)?)?-max(?:[-.]|$)/, input: 2.5, cacheRead: 0.25, output: 7.5 },
  { id: 'qwen3-coder', label: 'Qwen3-Coder', pattern: /^qwen(?:3(?:\.\d+)?)?-coder(?:[-.]|$)/, input: 0.3, cacheRead: 0.06, output: 1.5 },
  { id: 'qwen3-plus', label: 'Qwen3-Plus', pattern: /^qwen(?:3(?:\.\d+)?)?-plus(?:[-.]|$)/, input: 0.4, cacheRead: 0.08, output: 1.6 },
  { id: 'qwen3-flash', label: 'Qwen3-Flash', pattern: /^qwen(?:3(?:\.\d+)?)?-(?:flash|turbo)(?:[-.]|$)/, input: 0.15, cacheRead: 0.03, output: 0.47 },
];

const DATE_SUFFIX_RE = /-(?:20\d{6}|\d{6}|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/;

const normalizePricingCandidate = (raw) => {
  const leaf = modelLeaf(raw).toLowerCase().replace(/\s+/g, '-');
  if (!leaf || leaf === UNKNOWN_MODEL_FILTER_KEY || /^unknown@/i.test(leaf) || leaf === '<synthetic>') {
    return { exact: '', normalized: '', isFreeAlias: false };
  }
  let name = leaf;
  let isFreeAlias = false;
  if (/(?::free|-free)$/.test(name)) {
    isFreeAlias = true;
    name = name.replace(/(?::free|-free)$/, '');
  }
  // 去掉上下文标签（@500k / -256k）、推理强度档位（-xhigh / -high / -medium / -low / -minimal）
  name = name
    .replace(/@\d+[km]?$/i, '')
    .replace(/-(?:xhigh|high|medium|low|minimal)$/i, '')
    .replace(/-(?:128|200|256|500|1000)k$/i, '');
  return { exact: leaf, normalized: name, isFreeAlias };
};

// 生成在线价格库查询候选键（由精确到宽松）：
// 覆盖点号/横线版本互换（claude-opus-5-5 ↔ claude-opus-5.5）、Kimi 简称（k3.1-pro ↔ kimi-k3.1-pro）、
// CLI 变体后缀（-build / -thinking）与日期快照后缀。
const buildCatalogLookupKeys = (exact, normalized) => {
  const keys = [];
  const push = (value) => {
    if (value && !keys.includes(value)) keys.push(value);
  };
  push(exact);
  push(normalized);
  const withoutBuild = normalized.replace(/-(?:build|thinking)$/i, '');
  push(withoutBuild);
  const withoutDate = withoutBuild.replace(DATE_SUFFIX_RE, '');
  push(withoutDate);

  const snapshot = [...keys];
  for (const key of snapshot) {
    // 仅在数字之间互换 - 与 .（如 5-5 ↔ 5.5、v4-1 ↔ v4.1）
    push(key.replace(/(\d)-(\d)/g, '$1.$2'));
    push(key.replace(/(\d)\.(\d)/g, '$1-$2'));
    // Kimi 短名（k3 / k3.1-pro）补全 kimi- 前缀
    if (/^k\d/.test(key)) push(`kimi-${key}`);
    // 去掉 kimi- 前缀
    if (key.startsWith('kimi-')) push(key.slice(5));
  }
  return keys;
};

const lookupCustomPricing = (customPricing, exact, normalized, isFreeAlias) => {
  if (!customPricing || typeof customPricing !== 'object') return null;
  for (const key of [exact, normalized]) {
    if (!key || !Object.prototype.hasOwnProperty.call(customPricing, key)) continue;
    const entry = customPricing[key];
    if (!entry || typeof entry !== 'object') continue;
    const input = roundPrice(entry.input);
    const output = roundPrice(entry.output);
    if (input === null || output === null) continue;
    const cacheRead = roundPrice(entry.cacheRead);
    const cacheWrite = roundPrice(entry.cacheWrite);
    return {
      id: key,
      label: entry.label || key,
      input,
      cacheRead: cacheRead !== null ? cacheRead : input,
      cacheWrite: cacheWrite !== null ? cacheWrite : input,
      output,
      isFreeAlias,
      source: 'custom',
    };
  }
  return null;
};

const lookupRemoteCatalog = (remoteCatalog, exact, normalized, isFreeAlias) => {
  const models = remoteCatalog?.models;
  if (!models || typeof models !== 'object') return null;
  for (const key of buildCatalogLookupKeys(exact, normalized)) {
    if (!Object.prototype.hasOwnProperty.call(models, key)) continue;
    const entry = models[key];
    if (!entry || typeof entry !== 'object') continue;
    const input = roundPrice(entry.input);
    const output = roundPrice(entry.output);
    if (input === null || output === null) continue;
    const cacheRead = roundPrice(entry.cacheRead);
    const cacheWrite = roundPrice(entry.cacheWrite);
    return {
      id: key,
      label: entry.label || key,
      input,
      cacheRead: cacheRead !== null ? cacheRead : roundPrice(input * 0.1),
      cacheWrite: cacheWrite !== null ? cacheWrite : input,
      output,
      isFreeAlias,
      source: 'remote',
      catalogSource: remoteCatalog.source || 'online',
    };
  }
  return null;
};

export const resolveModelPricing = (modelKey, displayName = '', pricingContext = null) => {
  const customPricing = pricingContext?.customPricing || null;
  const remoteCatalog = pricingContext?.remoteCatalog || null;
  const candidates = [modelKey, displayName].filter(Boolean);
  const parsedCandidates = candidates
    .map((raw) => normalizePricingCandidate(raw))
    .filter((item) => item.normalized);
  if (!parsedCandidates.length) return null;

  // 1. 用户自定义单价（最高优先级）
  if (customPricing) {
    for (const { exact, normalized, isFreeAlias } of parsedCandidates) {
      const hit = lookupCustomPricing(customPricing, exact, normalized, isFreeAlias);
      if (hit) return hit;
    }
  }

  // 2. 在线价格库同步缓存（新模型无需发版自动覆盖）
  if (remoteCatalog) {
    for (const { exact, normalized, isFreeAlias } of parsedCandidates) {
      const hit = lookupRemoteCatalog(remoteCatalog, exact, normalized, isFreeAlias);
      if (hit) return hit;
    }
  }

  // 3. 内置主流模型参考表（离线兜底 + CLI 别名）
  for (const { normalized, isFreeAlias } of parsedCandidates) {
    for (const rule of MODEL_PRICING_RULES) {
      if (rule.pattern.test(normalized)) {
        return {
          id: rule.id,
          label: rule.label,
          input: rule.input,
          cacheRead: rule.cacheRead,
          cacheWrite: rule.cacheWrite ?? rule.input,
          output: rule.output,
          isFreeAlias,
          source: 'builtin',
        };
      }
    }
  }
  return null;
};

export const estimateModelRowValue = (row, pricingContext = null) => {
  if (!row) return null;
  const pricing = resolveModelPricing(row.modelKey, row.displayName, pricingContext);
  if (!pricing) return null;
  const inputTokens = Math.max(0, Number(row.inputTokens) || 0);
  const cacheReadTokens = Math.max(0, Number(row.cacheReadTokens) || 0);
  const cacheWriteTokens = Math.max(0, Number(row.cacheWriteTokens) || 0);
  const outputTokens = Math.max(0, Number(row.outputTokens) || 0);
  const totalTokens = Math.max(0, Number(row.totalTokens) || 0);
  const classified = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  if (classified <= 0 && totalTokens > 0) return null;
  const usd = (
    inputTokens * pricing.input
    + cacheReadTokens * pricing.cacheRead
    + cacheWriteTokens * pricing.cacheWrite
    + outputTokens * pricing.output
  ) / TOKENS_PER_MILLION;
  return { usd, pricing };
};

export const summarizeModelsValue = (rows = [], pricingContext = null) => {
  let usdSum = 0;
  let pricedCount = 0;
  let unpricedCount = 0;
  let pricedTokens = 0;
  let totalTokens = 0;
  for (const row of rows || []) {
    if (!row) continue;
    const tokens = Math.max(0, Number(row.totalTokens) || 0);
    totalTokens += tokens;
    const estimate = estimateModelRowValue(row, pricingContext);
    if (estimate) {
      usdSum += estimate.usd;
      pricedCount += 1;
      pricedTokens += tokens;
    } else if (tokens > 0) {
      unpricedCount += 1;
    }
  }
  return {
    usd: pricedCount > 0 ? usdSum : null,
    pricedCount,
    unpricedCount,
    pricedTokens,
    totalTokens,
    coverageRatio: totalTokens > 0 ? pricedTokens / totalTokens : 1,
  };
};

// 从可用模型列表中筛选尚未匹配到参考单价的模型（排除未知模型与合成占位），便于在设置中快速补充
export const findUnpricedModels = (availableModels = [], pricingContext = null) => {
  const seen = new Set();
  const list = [];
  for (const item of availableModels || []) {
    const key = normalizeCustomPricingKey(item?.key || item?.modelKey);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (!resolveModelPricing(item?.key || item?.modelKey, item?.displayName, pricingContext)) {
      list.push({ key, displayName: item?.displayName || key });
    }
  }
  return list;
};

export const convertUsdValue = (usd, { currency = DEFAULT_LOCAL_VALUE_CURRENCY, usdToCnyRate = DEFAULT_USD_TO_CNY_RATE } = {}) => {
  if (usd === null || usd === undefined || !Number.isFinite(Number(usd))) return null;
  const normalizedCurrency = normalizeLocalValueCurrency(currency);
  const rate = normalizeUsdToCnyRate(usdToCnyRate);
  const value = Number(usd) * (normalizedCurrency === 'CNY' ? rate : 1);
  return { amount: value, currency: normalizedCurrency, rate, symbol: localValueCurrencySymbol(normalizedCurrency) };
};

const formatCommaNumber = (value, { minimumFractionDigits = 2, maximumFractionDigits = 2 } = {}) => {
  try {
    return new Intl.NumberFormat('zh-CN', { minimumFractionDigits, maximumFractionDigits }).format(value);
  } catch {
    return value.toFixed(maximumFractionDigits);
  }
};

// 紧凑展示：用于表格单元格与工具栏周期总计；万元以上使用中文大数单位（万/亿），与 Token 口径一致
export const formatLocalValueCompact = (usd, options = {}) => {
  const converted = convertUsdValue(usd, options);
  if (!converted) return '—';
  const { amount, symbol } = converted;
  const abs = Math.abs(amount);
  const sign = amount < 0 ? '-' : '';
  if (abs === 0) return `${symbol}0.00`;
  if (abs < 0.01) return `<${symbol}0.01`;
  if (abs < 10_000) return `${sign}${symbol}${formatCommaNumber(abs, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (abs < 100_000_000) {
    const wan = abs / 10_000;
    const digits = wan >= 100 ? 1 : 2;
    return `${sign}${symbol}${formatCommaNumber(wan, { minimumFractionDigits: 0, maximumFractionDigits: digits })} 万`;
  }
  const yi = abs / 100_000_000;
  return `${sign}${symbol}${formatCommaNumber(yi, { minimumFractionDigits: 0, maximumFractionDigits: 2 })} 亿`;
};

// 精确展示：用于悬停提示，小于 1 时最多保留 4 位小数
export const formatLocalValueExact = (usd, options = {}) => {
  const converted = convertUsdValue(usd, options);
  if (!converted) return '—';
  const { amount, symbol } = converted;
  const abs = Math.abs(amount);
  const sign = amount < 0 ? '-' : '';
  const maxDigits = abs > 0 && abs < 1 ? 4 : 2;
  return `${sign}${symbol}${formatCommaNumber(abs, { minimumFractionDigits: 2, maximumFractionDigits: maxDigits })}`;
};

const formatRateNumber = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  if (num === 0) return '0';
  if (num < 0.01) return String(Number(num.toFixed(4)));
  if (num < 1) return String(Number(num.toFixed(3)));
  return Number.isInteger(num) ? num.toFixed(2) : String(Number(num.toFixed(2)));
};

export const formatPricingUnitTooltip = (pricing, { hasCacheWrite = false, currency = DEFAULT_LOCAL_VALUE_CURRENCY, usdToCnyRate = DEFAULT_USD_TO_CNY_RATE } = {}) => {
  if (!pricing) return '暂无公开参考单价，可在「设置 → 本机用量」更新价格库或手动补充';
  const parts = [
    `新输入 $${formatRateNumber(pricing.input)}`,
    `缓存读 $${formatRateNumber(pricing.cacheRead)}`,
    hasCacheWrite ? `缓存写 $${formatRateNumber(pricing.cacheWrite)}` : null,
    `输出 $${formatRateNumber(pricing.output)}`,
  ].filter(Boolean);
  const sourceTitle = pricing.source === 'custom'
    ? `自定义单价（${pricing.label}，每百万 Token）`
    : pricing.source === 'remote'
      ? `在线参考单价（${pricing.label}，每百万 Token）`
      : `参考单价（${pricing.label}，每百万 Token）`;
  const lines = [`${sourceTitle}：${parts.join(' / ')}`];
  if (pricing.isFreeAlias) lines.push('免费渠道按同模型公开 API 单价估算等效价值');
  if (normalizeLocalValueCurrency(currency) === 'CNY') {
    lines.push(`按汇率 1 USD = ${normalizeUsdToCnyRate(usdToCnyRate)} CNY 换算`);
  }
  return lines.join('\n');
};
