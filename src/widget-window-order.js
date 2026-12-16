import { windowCatalog } from './data.js';

export const isBalanceWindowKey = (key) => {
  const text = String(key || '');
  return text === 'balance' || text.startsWith('balance_');
};

// 浮窗默认展示顺序（从左到右；空间不足时按逆序从右往左隐藏倒计时与收起芯片）：
// - Antigravity：Gemini 相关池子（5h / 7d 及动态 Gemini 特例池如 Argon）优先排最前面，
//   其次 Claude/GPT 池（5h / 7d），再其次其他动态池；
// - 普通厂商：短周期到长周期（5h → 1d → 7d → 1M → 1Y → 余额）。
const BASE_WIDGET_RANK = {
  agy_gemini_5h: 0.1,
  agy_gemini_7d: 0.2,
  agy_claudegpt_5h: 0.5,
  agy_claudegpt_7d: 0.6,
  five_hour: 1,
  daily: 2,
  weekly: 3,
  monthly: 4,
  mimo_plan: 4.5,
  yearly: 4.6,
  gemini_pro: 5.1,
  gemini_flash: 5.2,
  gemini_flash_lite: 5.3,
  balance: 6,
  balance_cny: 6.1,
  balance_usd: 6.2,
};

export const defaultWidgetWindowRank = (meter) => {
  const key = String(meter?.key || '');
  if (Object.prototype.hasOwnProperty.call(BASE_WIDGET_RANK, key)) return BASE_WIDGET_RANK[key];
  if (key.startsWith('agy_pool_')) {
    const label = String(meter?.label || '');
    const isGeminiRelated = /gemini/i.test(key) || /gemini/i.test(label);
    const cycleOffset = /_5h$/.test(key) ? 0 : /_7d$/.test(key) ? 0.05 : 0.08;
    return (isGeminiRelated ? 0.3 : 0.7) + cycleOffset;
  }
  if (key.startsWith('balance_')) return 6.3;
  return 99;
};

// 浮窗芯片短标签：优先目录 short；Antigravity 动态池（agy_pool_*）压缩为「池短名 + 周期」
// （如 "Gemini 4 Argon · 7 天" → "Argon 7d"）；动态币种余额（balance_eur）取大写币种码。
export const widgetMeterShort = (meter) => {
  const key = String(meter?.key || '');
  if (windowCatalog[key]?.short) return windowCatalog[key].short;
  if (key.startsWith('agy_pool_')) {
    const cycle = /_5h$/.test(key) ? '5h' : /_7d$/.test(key) ? '7d' : '';
    const rawPool = String(meter?.label || '')
      .replace(/ · (5 小时|7 天)$/, '')
      .trim();
    const cleaned = rawPool
      .replace(/^Gemini\s+\d+(?:\.\d+)?\s+/i, '')
      .trim() || rawPool || key.replace(/^agy_pool_/, '').replace(/_(5h|7d)$/, '');
    const compact = cleaned.length > 10 ? cleaned.slice(0, 10) : cleaned;
    return cycle ? `${compact} ${cycle}` : compact;
  }
  const balanceMatch = /^balance_([a-z0-9]+)$/i.exec(key);
  if (balanceMatch) return balanceMatch[1].toUpperCase();
  return meter?.label || key;
};

export const windowDisplayLabel = (meter) => {
  if (!meter) return '';
  const key = typeof meter === 'string' ? meter : String(meter.key || '');
  if (typeof meter !== 'string' && meter.label) return meter.label;
  if (windowCatalog[key]?.label) return windowCatalog[key].label;
  const balanceMatch = /^balance_([a-z0-9]+)$/i.exec(key);
  if (balanceMatch) return `余额 (${balanceMatch[1].toUpperCase()})`;
  return key;
};

// 按自定义浮窗顺序（account.widgetWindowOrder）排列窗口；未出现在自定义列表里的新窗口
// （例如新出现的动态池、升级后新增的周期）按默认优先级追加到末尾。
export const orderWidgetWindows = (windows = [], customOrder = null) => {
  const seen = new Set();
  const unique = [];
  for (const meter of windows || []) {
    if (!meter?.key || seen.has(meter.key)) continue;
    seen.add(meter.key);
    unique.push(meter);
  }
  const customKeys = Array.isArray(customOrder) ? customOrder.filter((key) => typeof key === 'string' && key) : [];
  if (!customKeys.length) {
    return unique
      .map((meter, index) => ({ meter, index, rank: defaultWidgetWindowRank(meter) }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((item) => item.meter);
  }
  const orderMap = new Map();
  customKeys.forEach((key, idx) => { if (!orderMap.has(key)) orderMap.set(key, idx); });
  return unique
    .map((meter, index) => ({
      meter,
      index,
      customIdx: orderMap.has(meter.key) ? orderMap.get(meter.key) : Infinity,
      rank: defaultWidgetWindowRank(meter),
    }))
    .sort((a, b) => (a.customIdx - b.customIdx) || (a.rank - b.rank) || (a.index - b.index))
    .map((item) => item.meter);
};

// 匹配 account.windowKeys 是否允许某个窗口键（兼容旧账号 windowKeys=['balance'] 命中 balance_*）
export const matchesSelectedWindowKey = (key, selectedKeys) => {
  if (!Array.isArray(selectedKeys) || !selectedKeys.length) return true;
  if (selectedKeys.includes(key)) return true;
  if (isBalanceWindowKey(key) && selectedKeys.includes('balance') && !selectedKeys.some((item) => String(item).startsWith('balance_'))) {
    return true;
  }
  return false;
};

// 解析某个账号当前可供「浮窗额度顺序」排序的实际窗口条目列表（根据现在一共有几个窗口）：
// - 账号已拉取到实时窗口（account.windows）：以实际窗口为准（CLI 账号直接全量，含动态池；
//   非 CLI 账号结合编辑表单里当前勾选的 selectedKeys 过滤），反映浮窗里真实会出现的条目；
// - 账号尚未同步（account.windows 为空）：退回 selectedKeys / account.windowKeys / fallbackKeys。
export const resolveAccountWidgetOrderItems = (account, { customOrder, selectedKeys = null, cliProvider = false, fallbackKeys = [] } = {}) => {
  const effectiveOrder = customOrder !== undefined ? customOrder : account?.widgetWindowOrder;
  const live = Array.isArray(account?.windows) ? account.windows.filter((meter) => meter?.key) : [];
  if (live.length > 0) {
    const filtered = !cliProvider && Array.isArray(selectedKeys) && selectedKeys.length
      ? live.filter((meter) => matchesSelectedWindowKey(meter.key, selectedKeys))
      : live;
    if (filtered.length > 0) return orderWidgetWindows(filtered, effectiveOrder);
  }
  const keys = Array.isArray(selectedKeys) && selectedKeys.length
    ? selectedKeys
    : Array.isArray(account?.windowKeys) && account.windowKeys.length
      ? account.windowKeys
      : Array.isArray(fallbackKeys) ? fallbackKeys : [];
  const placeholderMeters = [...new Set(keys.filter(Boolean))].map((key) => ({ key }));
  return orderWidgetWindows(placeholderMeters, effectiveOrder);
};

export const moveOrderIndex = (keys = [], fromIndex, toIndex) => {
  if (!Array.isArray(keys) || fromIndex === toIndex) return keys;
  if (fromIndex < 0 || fromIndex >= keys.length || toIndex < 0 || toIndex >= keys.length) return keys;
  const next = [...keys];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
};

export const isDefaultWidgetOrder = (windows = [], orderKeys = null) => {
  if (!Array.isArray(orderKeys) || !orderKeys.length) return true;
  const defaultKeys = orderWidgetWindows(windows, null).map((item) => item.key);
  const currentKeys = orderWidgetWindows(windows, orderKeys).map((item) => item.key);
  return defaultKeys.length === currentKeys.length && defaultKeys.every((key, idx) => key === currentKeys[idx]);
};
