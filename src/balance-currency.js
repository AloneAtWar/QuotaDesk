// 前端币种格式化与历史数据防混杂工具（与 electron/deepseek-balance.cjs 口径一致）

export const normalizeCurrencyCode = (value, fallback = 'CNY') => {
  const raw = String(value ?? '').trim().toUpperCase();
  if (!raw) return fallback;
  if (raw === '¥' || raw === '￥' || raw === 'RMB') return 'CNY';
  if (raw === '$') return 'USD';
  if (raw === '€') return 'EUR';
  if (raw === '£') return 'GBP';
  return /^[A-Z]{3,8}$/.test(raw) ? raw : fallback;
};

export const currencySymbol = (unit) => {
  const raw = String(unit ?? '').trim();
  if (!raw) return '';
  const upper = raw.toUpperCase();
  if (upper === 'CNY' || upper === 'RMB' || raw === '¥' || raw === '￥') return '¥';
  if (upper === 'USD' || raw === '$') return '$';
  if (upper === 'EUR' || raw === '€') return '€';
  if (upper === 'GBP' || raw === '£') return '£';
  if (upper === 'JPY') return '¥';
  return `${raw} `;
};

export const isBalanceKey = (key) => {
  const text = String(key || '');
  return text === 'balance' || text.startsWith('balance_');
};

export const balanceKeyForCurrency = (unit) => `balance_${normalizeCurrencyCode(unit).toLowerCase()}`;

// 规范化历史折线图数据点：
// - 若历史里同时出现旧版 `balance` 与新版 `balance_cny` / `balance_usd`，
// - 或旧版 `balance` 本身混杂了多种币种（例如切换代理前后的 CNY 与 USD），
// - 或调用方显式要求按币种拆分（DeepSeek 账号），
// 把旧版 `balance` 点按各自的 `sample.unit` 归位到 `balance_cny` / `balance_usd` 等独立曲线，
// 使历史数据无缝接续、绝不把人民币与美元连成一条锯齿线。
export const normalizeBalanceHistoryPoints = (points = [], { splitBalanceByCurrency = false } = {}) => {
  if (!Array.isArray(points) || !points.length) return points || [];
  let hasLegacyBalance = false;
  let hasCurrencyBalance = false;
  const legacyUnits = new Set();
  for (const point of points) {
    const win = point?.windows;
    if (!win || typeof win !== 'object') continue;
    for (const [key, sample] of Object.entries(win)) {
      if (key === 'balance') {
        hasLegacyBalance = true;
        if (sample?.unit && sample.unit !== '%') legacyUnits.add(normalizeCurrencyCode(sample.unit));
      } else if (key.startsWith('balance_')) {
        hasCurrencyBalance = true;
      }
    }
  }
  const shouldSplit = hasLegacyBalance && (splitBalanceByCurrency || hasCurrencyBalance || legacyUnits.size > 1);
  if (!shouldSplit) return points;
  return points.map((point) => {
    const win = point?.windows;
    if (!win || !Object.prototype.hasOwnProperty.call(win, 'balance')) return point;
    const sample = win.balance;
    if (!sample || sample.unit === '%') return point;
    const currency = normalizeCurrencyCode(sample.unit);
    const targetKey = `balance_${currency.toLowerCase()}`;
    const { balance: _legacy, ...rest } = win;
    return {
      ...point,
      windows: {
        ...rest,
        [targetKey]: rest[targetKey] || { ...sample, unit: currency },
      },
    };
  });
};
