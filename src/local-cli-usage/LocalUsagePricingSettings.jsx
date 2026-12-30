// 设置抽屉「本机用量」内的换算价值与价格库配置块：
// 包含币种切换（默认美元 / 可选人民币）、人民币汇率微调、在线价格库一键更新以及自定义单价入口。
import { useEffect, useState } from 'react';
import { RefreshCw, SlidersHorizontal } from 'lucide-react';
import { formatLocalDateTime } from './local-cli-usage-format';
import {
  DEFAULT_USD_TO_CNY_RATE,
  normalizeCustomModelPricing,
  normalizeLocalValueCurrency,
  normalizeUsdToCnyRate,
} from './model-pricing';
import useModelPricingCatalog from './useModelPricingCatalog';
import ModelPricingModal from './ModelPricingModal';

function LocalUsageRateField({ rate, onChange }) {
  const [draft, setDraft] = useState(String(rate));
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setDraft(String(rate));
  }, [rate, focused]);

  const commit = (raw) => {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) {
      setDraft(String(DEFAULT_USD_TO_CNY_RATE));
      onChange(DEFAULT_USD_TO_CNY_RATE);
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setDraft(String(rate));
      return;
    }
    const next = normalizeUsdToCnyRate(parsed);
    setDraft(String(next));
    onChange(next);
  };

  return <label className="field drawer-rate-field">
    <span>美元兑人民币汇率 <small>1 USD 折合人民币（默认 {DEFAULT_USD_TO_CNY_RATE}）</small></span>
    <div className="drawer-rate-row">
      <input
        type="text"
        inputMode="decimal"
        aria-label="美元兑人民币汇率"
        value={draft}
        placeholder={String(DEFAULT_USD_TO_CNY_RATE)}
        spellCheck="false"
        autoComplete="off"
        onFocus={() => setFocused(true)}
        onChange={(event) => {
          const nextRaw = event.target.value;
          setDraft(nextRaw);
          const parsed = Number(nextRaw.trim());
          if (nextRaw.trim() && Number.isFinite(parsed) && parsed > 0) {
            onChange(normalizeUsdToCnyRate(parsed));
          }
        }}
        onBlur={(event) => { setFocused(false); commit(event.target.value); }}
        onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }}
      />
      {rate !== DEFAULT_USD_TO_CNY_RATE && <button
        type="button"
        className="text-button drawer-rate-reset"
        onClick={() => { setDraft(String(DEFAULT_USD_TO_CNY_RATE)); onChange(DEFAULT_USD_TO_CNY_RATE); }}
      >恢复默认</button>}
    </div>
  </label>;
}

export default function LocalUsagePricingSettings({ localCliUsage, onUpdate }) {
  const { catalog, refreshing, canRefresh, refresh } = useModelPricingCatalog();
  const [modalOpen, setModalOpen] = useState(false);
  const [syncError, setSyncError] = useState('');

  const currency = normalizeLocalValueCurrency(localCliUsage?.valueCurrency);
  const rate = normalizeUsdToCnyRate(localCliUsage?.usdToCnyRate);
  const customPricing = normalizeCustomModelPricing(localCliUsage?.customModelPricing);
  const customCount = Object.keys(customPricing).length;

  const handleRefreshCatalog = async () => {
    setSyncError('');
    try {
      await refresh();
    } catch (error) {
      const msg = String(error?.message || '在线价格库更新失败').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
      setSyncError(msg);
    }
  };

  const catalogSummary = catalog?.modelCount > 0 && catalog?.fetchedAt
    ? `已同步 ${catalog.modelCount} 个模型（${catalog.source || '在线'}）· ${formatLocalDateTime(catalog.fetchedAt)}`
    : '每日自动同步新模型单价（离线时使用内置表）';

  return <>
    <div className="setting-select">
      <span><b>换算价值币种</b><small>本机用量统计与模型拆分的参考币种</small></span>
      <select
        aria-label="换算价值币种"
        value={currency}
        onChange={(event) => onUpdate({ valueCurrency: normalizeLocalValueCurrency(event.target.value) })}
      >
        <option value="USD">美元 ($)</option>
        <option value="CNY">人民币 (¥)</option>
      </select>
    </div>
    {currency === 'CNY' && <LocalUsageRateField rate={rate} onChange={(nextRate) => onUpdate({ usdToCnyRate: nextRate })} />}
    {canRefresh && <div className="setting-select">
      <span><b>在线模型价格库</b><small>{catalogSummary}</small></span>
      <button
        type="button"
        className="outline-button local-pricing-action-btn"
        disabled={refreshing}
        onClick={handleRefreshCatalog}
      >
        <RefreshCw size={12} className={refreshing ? 'spinning' : ''} />
        {refreshing ? '更新中…' : '更新价格库'}
      </button>
    </div>}
    {syncError && <div className="usage-archive-notice is-error" role="alert">{syncError}</div>}
    <div className="setting-select">
      <span>
        <b>自定义模型单价</b>
        <small>{customCount > 0 ? `已自定义 ${customCount} 个模型（优先于在线/内置）` : '为新发布或私有模型手动补充单价'}</small>
      </span>
      <button type="button" className="outline-button local-pricing-action-btn" onClick={() => setModalOpen(true)}>
        <SlidersHorizontal size={12} />
        {customCount > 0 ? `管理 (${customCount})` : '管理单价'}
      </button>
    </div>
    {modalOpen && <ModelPricingModal
      customPricing={customPricing}
      remoteCatalog={catalog}
      onChange={(nextCustomPricing) => onUpdate({ customModelPricing: normalizeCustomModelPricing(nextCustomPricing) })}
      onClose={() => setModalOpen(false)}
    />}
  </>;
}
