import { adapterRegistry } from './data';

const numeric = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const percentage = (remaining, total) => total > 0 ? Number(((remaining / total) * 100).toFixed(2)) : 0;
const windowResult = (key, remaining, total, unit = '%', resetAt = null, extra = {}) => ({
  key,
  remaining: numeric(remaining),
  used: Math.max(0, numeric(total) - numeric(remaining)),
  total: numeric(total),
  unit,
  resetAt,
  available: extra.available ?? true,
  ...extra,
});

export const adapterDefinitions = {
  zai: {
    ...adapterRegistry.zai,
    normalize(payload) {
      const source = payload?.data || payload?.quota || payload || {};
      const candidates = [source.five_hour, source.fiveHour, source.weekly, source.seven_day, source.sevenDay].filter(Boolean);
      return candidates.map((item, index) => {
        const total = numeric(item.limit ?? item.total);
        const remaining = numeric(item.remaining ?? (total - numeric(item.used)));
        return windowResult(index === 0 ? 'five_hour' : 'weekly', remaining, total, '%', item.resetTime ?? item.resetAt);
      });
    },
  },
  deepseek: {
    ...adapterRegistry.deepseek,
    normalize(payload) {
      const rank = { CNY: 0, USD: 1 };
      const byCur = new Map();
      for (const item of Array.isArray(payload?.balance_infos) ? payload.balance_infos : []) {
        if (!item || typeof item !== 'object') continue;
        const raw = String(item.currency || 'CNY').trim().toUpperCase();
        const cur = raw === 'RMB' || raw === '¥' || raw === '￥' ? 'CNY' : raw === '$' ? 'USD' : (raw || 'CNY');
        const amount = numeric(item.total_balance);
        const prev = byCur.get(cur);
        if (!prev || amount > prev.amount) byCur.set(cur, { cur, amount });
      }
      return [...byCur.values()]
        .sort((a, b) => (rank[a.cur] ?? 9) - (rank[b.cur] ?? 9) || a.cur.localeCompare(b.cur))
        .map(({ cur, amount }) => windowResult(`balance_${cur.toLowerCase()}`, 100, 100, cur, null, {
          amount,
          limitAmount: amount,
          available: payload?.is_available !== false,
          error: payload?.is_available === false ? '余额不可用' : undefined,
          ...(cur !== 'CNY' && cur !== 'USD' ? { label: `余额 (${cur})` } : {}),
        }));
    },
  },
  wlb: {
    ...adapterRegistry.wlb,
    normalize(payload) {
      const quota = payload?.rate_limits?.find((item) => item.window === '7d') || {};
      const total = numeric(quota.limit);
      const used = numeric(quota.used);
      const remaining = numeric(quota.remaining, Math.max(0, total - used));
      return [windowResult('weekly', percentage(remaining, total), 100, '%', quota.resetAt, { available: payload?.isValid ?? payload?.status === 'active' })];
    },
  },
  // Grok 订阅额度由主进程专属适配（读取本机 grok CLI 凭据）提供，网页演示模式无数据
  grok: {
    ...adapterRegistry.grok,
    normalize() { return []; },
  },
  // Grok Bot（AI 队友客户端）同样由主进程专属适配（读取导入的 Grok Bot 登录快照）提供
  grokbot: {
    ...adapterRegistry.grokbot,
    normalize() { return []; },
  },
  // 以下厂商同样由主进程专属适配（官方 CLI 登录态 / 官方 Coding Plan 接口），网页演示模式无数据
  minimax: { ...adapterRegistry.minimax, normalize() { return []; } },
  // Xiaomi MiMo Token Plan：主进程专属适配（官方账号 Cookie 查控制台内部接口）
  mimo: { ...adapterRegistry.mimo, normalize() { return []; } },
  claude: { ...adapterRegistry.claude, normalize() { return []; } },
  codex: { ...adapterRegistry.codex, normalize() { return []; } },
  gemini: { ...adapterRegistry.gemini, normalize() { return []; } },
};

export const normalizeUsage = (adapterId, payload) => adapterDefinitions[adapterId]?.normalize(payload) || [];

export const buildRequest = (adapterId, baseUrl, credential) => {
  const definition = adapterDefinitions[adapterId];
  if (!definition) throw new Error(`Unknown adapter: ${adapterId}`);
  const headers = { Accept: 'application/json' };
  if (definition.auth === 'bearer') headers.Authorization = `Bearer ${credential}`;
  if (definition.auth === 'token') headers.Authorization = credential;
  if (definition.auth === 'cookie') headers.Cookie = credential;
  return { url: definition.endpoint.startsWith('/') ? `${baseUrl.replace(/\/$/, '')}${definition.endpoint}` : definition.endpoint, headers, timeoutMs: 15_000 };
};
