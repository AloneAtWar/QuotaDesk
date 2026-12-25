import { currencySymbol, isBalanceKey } from '../balance-currency.js';
import { windowCatalog } from '../data.js';
import { orderWidgetWindows, widgetMeterShort, windowDisplayLabel } from '../widget-window-order.js';

// 同心圆外到内周期序（数值越大越靠外环），覆盖全部内置周期、MiMo 包年、Gemini CLI 与 Antigravity 动态池
const RING_DURATION_ORDER = {
  five_hour: 1,
  agy_gemini_5h: 1.1,
  agy_claudegpt_5h: 1.2,
  daily: 2,
  gemini_pro: 2.1,
  gemini_flash: 2.2,
  gemini_flash_lite: 2.3,
  weekly: 3,
  agy_gemini_7d: 3.1,
  agy_claudegpt_7d: 3.2,
  monthly: 4,
  mimo_plan: 4.5,
  yearly: 4.6,
  balance: 5,
  balance_cny: 5.1,
  balance_usd: 5.2,
};

export const ringDurationRank = (key) => {
  const text = String(key || '');
  if (Object.prototype.hasOwnProperty.call(RING_DURATION_ORDER, text)) return RING_DURATION_ORDER[text];
  if (text.startsWith('agy_pool_')) {
    if (/_5h$/.test(text)) return 1.3;
    if (/_7d$/.test(text)) return 3.3;
    return 3.4;
  }
  if (text.startsWith('balance_')) return 5.3;
  return 0.5;
};

export const ISLAND_RING_COLORS = ['#55b8c1', '#8370df', '#e47b62', '#68aa7c'];

export const isMacPlatform = (platform) => platform === 'darwin';

// macOS 默认使用灵动岛，设置中可切回桌面浮窗；Windows / Linux 恒为桌面浮窗且不显示展现形式选项
export const resolveClientWidgetPresentation = (settings, platform) => {
  if (!isMacPlatform(platform)) return 'floating';
  return settings?.widgetPresentation === 'floating' ? 'floating' : 'island';
};

export const pickIslandWindows = (account) => orderWidgetWindows(account?.windows || [], account?.widgetWindowOrder);

// 先按浮窗优先级取前 4 个核心窗口（确保 5 窗口 Antigravity 不会挤掉 agy_gemini_5h），
// 再按长周期到短周期排列为同心圆（外环长周期 → 内环短周期）
export const pickRingMeters = (account) => pickIslandWindows(account)
  .slice(0, 4)
  .sort((a, b) => (ringDurationRank(b.key) - ringDurationRank(a.key)));

export const meterPercentage = (meter) => {
  if (!meter || meter.available === false) return 0;
  if (isBalanceKey(meter.key) || meter.unit !== '%') {
    const amount = Number(meter.amount ?? meter.remaining);
    const limit = Number(meter.limitAmount ?? meter.limit);
    if (Number.isFinite(amount) && Number.isFinite(limit) && limit > 0) {
      return Math.max(0, Math.min(100, (amount / limit) * 100));
    }
    return Number.isFinite(amount) && amount > 0 ? 100 : 0;
  }
  const remaining = Number(meter.remaining);
  return Number.isFinite(remaining) ? Math.max(0, Math.min(100, remaining)) : 0;
};

export const formatIslandAmount = (meter) => {
  if (!meter) return '—';
  if (meter.available === false) return '不可用';
  if (isBalanceKey(meter.key) || meter.unit !== '%') {
    const value = Number(meter.amount ?? meter.remaining);
    return Number.isFinite(value) ? `${currencySymbol(meter.unit)}${value.toFixed(2)}` : '—';
  }
  const value = Number(meter.remaining);
  return Number.isFinite(value) ? `${Math.round(value)}%` : '—';
};

export const formatIslandResetCompact = (resetAt, now = Date.now()) => {
  if (!resetAt) return '';
  const target = new Date(resetAt).getTime();
  if (!Number.isFinite(target)) return '';
  const diff = Math.max(0, target - now);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
  return `${Math.floor(minutes / (24 * 60))}d${Math.floor((minutes % (24 * 60)) / 60)}h`;
};

export const formatIslandMeterSubtext = (meter, now = Date.now()) => {
  if (!meter) return '';
  if (meter.available === false) return '不可用';
  const resetCompact = formatIslandResetCompact(meter.resetAt, now);
  if (resetCompact) return `${resetCompact} 后重置`;
  return isBalanceKey(meter.key) || meter.unit !== '%' ? '可用余额' : '不刷新';
};

export const islandMeterLabel = (meter) => {
  if (!meter) return '';
  return meter.label || windowCatalog[meter.key]?.label || windowDisplayLabel(meter);
};

export const islandMeterShort = (meter) => widgetMeterShort(meter);

export const islandAccountSummary = (account) => {
  const ordered = pickIslandWindows(account);
  const unavailable = ordered.find((item) => item.available === false) || null;
  return {
    ordered,
    primary: ordered[0] || null,
    secondary: ordered[1] || null,
    unavailable,
  };
};
