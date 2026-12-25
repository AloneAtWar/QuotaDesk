// 全局本机用量的模型系列归类与聚合：仅在展示与界面级筛选中使用，
// 不修改底层扫描存储，也不影响单账号详情的模型匹配规则。
import { UNKNOWN_MODEL_FILTER_KEY, toModelFilterKey } from './local-cli-usage-format.js';

export const OTHER_SERIES_KEY = 'other';
export const OTHER_SERIES_LABEL = '其他';

export const MODEL_SERIES_RULES = [
  { key: 'gpt', label: 'GPT 系列', pattern: /^(?:gpt(?:[-_.\s\d@:]|$)|chatgpt(?:[-_.\s@:]|$)|codex(?:[-_.\s@:]|$)|o[134](?:[-_.\s@:]|$))/i },
  { key: 'claude', label: 'Claude 系列', pattern: /^claude(?:[-_.\s\d@:]|$)/i },
  { key: 'gemini', label: 'Gemini 系列', pattern: /^gemini(?:[-_.\s\d@:]|$)/i },
  { key: 'glm', label: 'GLM 系列', pattern: /^(?:chat)?glm(?:[-_.\s\d@:]|$)/i },
  { key: 'deepseek', label: 'DeepSeek 系列', pattern: /^deepseek(?:[-_.\s\d@:]|$)/i },
  { key: 'minimax', label: 'MiniMax 系列', pattern: /^(?:minimax(?:[-_.\s\d@:]|$)|abab\d)/i },
  { key: 'kimi', label: 'Kimi 系列', pattern: /^(?:kimi(?:[-_.\s\d@:]|$)|k\d+(?:\.\d+)?(?:[-_.\s@:]|$)|moonshot(?:[-_.\s@:]|$))/i },
  { key: 'grok', label: 'Grok 系列', pattern: /^grok(?:[-_.\s\d@:]|$)/i },
  { key: 'mimo', label: 'MiMo 系列', pattern: /^mimo(?:[-_.\s\d@:]|$)/i },
  { key: 'qwen', label: 'Qwen 系列', pattern: /^(?:qwen(?:[-_.\s\d@:]|$)|qwq(?:[-_.\s@:]|$))/i },
  { key: 'doubao', label: '豆包系列', pattern: /^(?:doubao(?:[-_.\s\d@:]|$)|seed(?:[-_.\s\d@:]|$)|ark-code(?:[-_.\s\d@:]|$))/i },
  { key: 'hunyuan', label: '混元系列', pattern: /^(?:hunyuan(?:[-_.\s\d@:]|$)|hy\d+(?:\.\d+)?(?:[-_.\s@:]|$))/i },
  { key: 'muse', label: 'Muse 系列', pattern: /^muse(?:[-_.\s\d@:]|$)/i },
  { key: 'llama', label: 'Llama 系列', pattern: /^llama(?:[-_.\s\d@:]|$)/i },
  { key: 'mistral', label: 'Mistral 系列', pattern: /^(?:mistral|mixtral|codestral|devstral|ministral)(?:[-_.\s\d@:]|$)/i },
];

const OTHER_SERIES = { key: OTHER_SERIES_KEY, label: OTHER_SERIES_LABEL, order: MODEL_SERIES_RULES.length };

const modelLeaf = (value) => {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return raw.slice(raw.lastIndexOf('/') + 1).trim() || raw;
};

export const classifyModelSeries = (modelKey, displayName = '') => {
  const normalizedKey = toModelFilterKey(modelKey);
  if (normalizedKey === UNKNOWN_MODEL_FILTER_KEY) return OTHER_SERIES;
  const candidates = [modelLeaf(normalizedKey), modelLeaf(displayName)].filter(Boolean);
  for (const candidate of candidates) {
    for (let index = 0; index < MODEL_SERIES_RULES.length; index += 1) {
      const rule = MODEL_SERIES_RULES[index];
      if (rule.pattern.test(candidate)) return { key: rule.key, label: rule.label, order: index };
    }
  }
  return OTHER_SERIES;
};

const compareUsageRows = (left, right) => ((Number(right.totalTokens) || 0) - (Number(left.totalTokens) || 0))
  || String(left.displayName || '').localeCompare(String(right.displayName || ''), 'zh-Hans-CN')
  || String(left.modelKey || left.seriesKey || '').localeCompare(String(right.modelKey || right.seriesKey || ''), 'zh-Hans-CN');

// 将「相关模型」可选项按系列折成文件夹结构；已知系列按固定顺序排，其他置底，不返回空系列
export const groupFilterModelsBySeries = (items = []) => {
  const groups = new Map();
  for (const item of items) {
    if (!item?.key) continue;
    const series = classifyModelSeries(item.key, item.displayName);
    let group = groups.get(series.key);
    if (!group) {
      group = { key: series.key, label: series.label, order: series.order, items: [] };
      groups.set(series.key, group);
    }
    group.items.push(item);
  }
  return [...groups.values()]
    .sort((left, right) => (left.order - right.order) || left.label.localeCompare(right.label, 'zh-Hans-CN'))
    .map((group) => ({
      ...group,
      items: [...group.items].sort((left, right) => {
        if (left.key === UNKNOWN_MODEL_FILTER_KEY) return 1;
        if (right.key === UNKNOWN_MODEL_FILTER_KEY) return -1;
        return String(left.displayName || left.key).localeCompare(String(right.displayName || right.key), 'zh-Hans-CN');
      }),
    }));
};

// 将热力图当日模型或模型拆分明细按系列聚合；系列间与系列内均沿用 totalTokens 降序排序
export const aggregateModelsBySeries = (rows = [], { agentOrder = [] } = {}) => {
  const agentRank = new Map(agentOrder.map((id, index) => [id, index]));
  const groups = new Map();
  let allTotal = 0;

  for (const row of rows) {
    if (!row) continue;
    const series = classifyModelSeries(row.modelKey, row.displayName);
    let group = groups.get(series.key);
    if (!group) {
      group = {
        seriesKey: series.key,
        displayName: series.label,
        agents: new Set(),
        modelKeys: new Set(),
        items: [],
        totalTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        extraTokens: 0,
        requests: 0,
      };
      groups.set(series.key, group);
    }
    const total = Number(row.totalTokens) || 0;
    allTotal += total;
    group.items.push(row);
    group.modelKeys.add(toModelFilterKey(row.modelKey));
    for (const agent of row.agents || []) group.agents.add(agent);
    group.totalTokens += total;
    group.inputTokens += Number(row.inputTokens) || 0;
    group.cacheReadTokens += Number(row.cacheReadTokens) || 0;
    group.cacheWriteTokens += Number(row.cacheWriteTokens) || 0;
    group.outputTokens += Number(row.outputTokens) || 0;
    group.extraTokens += Number(row.extraTokens) || 0;
    group.requests += Number(row.requests) || 0;
  }

  return [...groups.values()].map((group) => {
    const items = [...group.items].sort(compareUsageRows);
    const agents = [...group.agents].sort((left, right) => {
      const leftRank = agentRank.has(left) ? agentRank.get(left) : Number.MAX_SAFE_INTEGER;
      const rightRank = agentRank.has(right) ? agentRank.get(right) : Number.MAX_SAFE_INTEGER;
      return (leftRank - rightRank) || String(left).localeCompare(String(right));
    });
    const modelKeys = [...group.modelKeys];
    return {
      seriesKey: group.seriesKey,
      displayName: group.displayName,
      agents,
      modelKeys,
      modelCount: modelKeys.length,
      items,
      totalTokens: group.totalTokens,
      inputTokens: group.inputTokens,
      cacheReadTokens: group.cacheReadTokens,
      cacheWriteTokens: group.cacheWriteTokens,
      outputTokens: group.outputTokens,
      extraTokens: group.extraTokens,
      requests: group.requests,
      share: allTotal > 0 ? group.totalTokens / allTotal : 0,
    };
  }).sort(compareUsageRows);
};

// 收集当前视图下归属指定系列的全部筛选 key（含当前 availableModels 与明细行），用于整系列一键排除
export const seriesModelKeysInScope = (seriesKey, availableModels = [], fallbackRows = []) => {
  const keys = new Set();
  for (const model of availableModels || []) {
    if (!model?.key) continue;
    if (classifyModelSeries(model.key, model.displayName).key === seriesKey) {
      keys.add(toModelFilterKey(model.key));
    }
  }
  for (const row of fallbackRows || []) {
    if (!row?.modelKey) continue;
    if (classifyModelSeries(row.modelKey, row.displayName).key === seriesKey) {
      keys.add(toModelFilterKey(row.modelKey));
    }
  }
  return [...keys];
};
