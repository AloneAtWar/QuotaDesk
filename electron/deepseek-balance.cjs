// DeepSeek 多币种余额归一化与防混杂工具：
// - DeepSeek /user/balance 的 balance_infos 可能同时返回 CNY / USD（或顺序/币种随网络变化）；
// - 按币种拆成独立窗口键（balance_cny / balance_usd / balance_<cur>），避免同写 'balance'
//   导致 React 键冲突、history 相互覆盖、趋势图把人民币和美元画在同一条折线上。

const CURRENCY_ORDER = { CNY: 0, USD: 1 };

const normalizeCurrencyCode = (value, fallback = 'CNY') => {
  const raw = String(value ?? '').trim().toUpperCase();
  if (!raw) return fallback;
  if (raw === '¥' || raw === '￥' || raw === 'RMB') return 'CNY';
  if (raw === '$') return 'USD';
  if (raw === '€') return 'EUR';
  if (raw === '£') return 'GBP';
  return /^[A-Z]{3,8}$/.test(raw) ? raw : fallback;
};

const isBalanceKey = (key) => {
  const text = String(key || '');
  return text === 'balance' || text.startsWith('balance_');
};

const balanceKeyForCurrency = (currency) => `balance_${normalizeCurrencyCode(currency).toLowerCase()}`;

const currencyFromBalanceKey = (key, unit = null) => {
  const match = /^balance_([a-z0-9]+)$/i.exec(String(key || ''));
  if (match) return normalizeCurrencyCode(match[1]);
  if (key === 'balance' && unit && unit !== '%') return normalizeCurrencyCode(unit);
  return null;
};

const currencyRank = (code) => (Object.prototype.hasOwnProperty.call(CURRENCY_ORDER, code) ? CURRENCY_ORDER[code] : 9);

// 从 DeepSeek /user/balance 响应提取按币种隔离且顺序稳定的原始余额行：
// 同一币种若出现多条，保留余额更大（或第一条有效）项；按 CNY → USD → 字母序稳定排序。
const extractDeepSeekBalanceRows = (payload) => {
  const rows = Array.isArray(payload?.balance_infos) ? payload.balance_infos : [];
  const byCurrency = new Map();
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue;
    const currency = normalizeCurrencyCode(item.currency, 'CNY');
    const parsed = Number(item.total_balance);
    const amount = Number.isFinite(parsed) ? parsed : 0;
    const prev = byCurrency.get(currency);
    if (!prev || amount > prev.amount) {
      byCurrency.set(currency, { currency, amount });
    }
  }
  const available = payload?.is_available !== false;
  const error = payload?.is_available === false ? '余额不可用' : undefined;
  return [...byCurrency.values()]
    .sort((a, b) => currencyRank(a.currency) - currencyRank(b.currency) || a.currency.localeCompare(b.currency))
    .map(({ currency, amount }) => ({
      key: balanceKeyForCurrency(currency),
      remaining: 100,
      total: 100,
      unit: currency,
      amount,
      limitAmount: amount,
      available,
      error,
      ...(currency !== 'CNY' && currency !== 'USD' ? { label: `余额 (${currency})` } : {}),
    }));
};

// 根据账号勾选的 windowKeys 过滤窗口：
// 1. 兼容旧账号 windowKeys=['balance']：自动放行全部 balance_* 币种窗口；
// 2. 若账号只勾选了单一币种（例如仅 balance_cny）但接口只返回另一币种（例如代理切换导致仅返回 USD），
//    抛出明确的币种不匹配错误，由主进程保留旧窗口并跳过本次历史写入，防止数据混杂；
// 3. 若同时放行了多个币种且存在非零钱包，自动过滤掉 0.00 的空占位钱包（两者皆 0 时保留），
//    避免主卡片/浮窗同时挂出无意义的 $0.00。
const filterAccountWindows = (windows, accountWindowKeys) => {
  const list = Array.isArray(windows) ? windows : [];
  const selectedList = Array.isArray(accountWindowKeys) ? accountWindowKeys.filter(Boolean) : [];
  const selected = selectedList.length ? new Set(selectedList) : null;
  const hasExplicitCurrencyBalance = selectedList.some((key) => String(key).startsWith('balance_'));
  const legacyAllBalance = Boolean(selected && selected.has('balance') && !hasExplicitCurrencyBalance);

  let visible = selected
    ? list.filter((item) => selected.has(item.key) || (legacyAllBalance && isBalanceKey(item.key)))
    : list;

  if (!visible.length) {
    const returnedCurs = [...new Set(list.map((item) => currencyFromBalanceKey(item.key, item.unit)).filter(Boolean))];
    const lockedCurs = [...new Set(selectedList.map((key) => currencyFromBalanceKey(key)).filter(Boolean))];
    if (returnedCurs.length && lockedCurs.length) {
      throw new Error(`接口仅返回 ${returnedCurs.join('/')} 余额，与账号已选币种（${lockedCurs.join('/')}）不一致，已跳过本次更新以免数据混杂（请检查网络/代理或账号币种设置）`);
    }
    throw new Error('接口已返回额度，但没有包含该账号选择的窗口');
  }

  // 多币种余额去空占位：同时返回多个币种（如 CNY: 50.00 + USD: 0.00）时隐藏 0.00 的未充值币种；
  // 只有当用户把两个币种都允许（未锁定单一币种）且确实存在正余额钱包时才精简。
  if (visible.length > 1 && visible.every((item) => String(item.key || '').startsWith('balance_'))) {
    const funded = visible.filter((item) => Number(item.amount ?? 0) > 0);
    if (funded.length > 0) visible = funded;
  }

  return visible;
};

// 从账号的 windowKeys 推导是否显式锁定了 DeepSeek 单一币种（用于官方用量与摘要对齐口径）
const lockedDeepSeekCurrency = (account) => {
  if (!account || account.providerId !== 'deepseek') return null;
  const keys = Array.isArray(account.windowKeys) ? account.windowKeys : [];
  if (keys.includes('balance') && !keys.some((key) => String(key).startsWith('balance_'))) return null;
  const currencies = [...new Set(keys.map((key) => currencyFromBalanceKey(key)).filter(Boolean))];
  return currencies.length === 1 ? currencies[0] : null;
};

// 迁移存量 DeepSeek 账号缓存的 balance 窗口到 balance_<cur> 并按币种去重
const migrateBalanceMeters = (meters = []) => {
  const byKey = new Map();
  for (const item of meters || []) {
    if (!item || typeof item !== 'object') continue;
    const nextKey = item.key === 'balance' && item.unit && item.unit !== '%'
      ? balanceKeyForCurrency(item.unit)
      : item.key;
    const nextUnit = isBalanceKey(nextKey) && item.unit && item.unit !== '%'
      ? normalizeCurrencyCode(item.unit)
      : item.unit;
    const normalized = { ...item, key: nextKey, unit: nextUnit };
    const existing = byKey.get(nextKey);
    if (!existing || Number(normalized.amount ?? 0) > Number(existing.amount ?? 0)) {
      byKey.set(nextKey, normalized);
    }
  }
  return [...byKey.values()];
};

// 识别旧版未改动的内置 DeepSeek 脚本，便于无缝升级到多币种隔离脚本而不覆盖用户手写脚本
const isLegacyBuiltinDeepseekScript = (script) => {
  const compact = String(script || '').replace(/\s+/g, ' ').trim();
  return compact.includes('response?.balance_infos')
    && /key\s*:\s*["']balance["']/.test(compact)
    && !/["']balance_/.test(compact);
};

module.exports = {
  normalizeCurrencyCode,
  isBalanceKey,
  balanceKeyForCurrency,
  currencyFromBalanceKey,
  extractDeepSeekBalanceRows,
  filterAccountWindows,
  lockedDeepSeekCurrency,
  migrateBalanceMeters,
  isLegacyBuiltinDeepseekScript,
};
