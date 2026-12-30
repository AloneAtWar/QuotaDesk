// 模型拆分视图:不显示统计卡,标题下直接进入模型数据。
// 列为 模型 / Token 用量 / 换算价值 / 缓存命中率 / 占比;缓存命中率 = 缓存读取 /(新输入+缓存读取+缓存写入),
// 该渠道不提供缓存字段时显示 —;换算价值按各模型公开 API 单价估算,未收录单价时显示 —。
// 开启「按系列合并」时默认按系列折叠汇总,展开查看各系列下的明细。
import { Fragment, useEffect, useMemo, useState } from 'react';
import { ChevronRight, ChevronsDownUp, ChevronsUpDown, RotateCcw, X } from 'lucide-react';
import { formatLocalTokensCompact, formatLocalTokensExact, formatLocalPercent, localAgentsLine, modelNameTooltip, toModelFilterKey } from './local-cli-usage-format';
import { aggregateModelsBySeries } from './model-series';
import {
  DEFAULT_LOCAL_VALUE_CURRENCY,
  DEFAULT_USD_TO_CNY_RATE,
  estimateModelRowValue,
  formatLocalValueCompact,
  formatLocalValueExact,
  formatPricingUnitTooltip,
  localValueCurrencyLabel,
  normalizeLocalValueCurrency,
  normalizeUsdToCnyRate,
  summarizeModelsValue,
} from './model-pricing';
import MergeSameModelsToggle from './MergeSameModelsToggle';
import RangeSelect from './RangeSelect';

// 固定周期:id 为天数;days = 0 表示"全部"。周期视图(浪费 → 查看期间本机消耗)
// 用 fixedRangeLabel 固定为该周期,不再提供周期选择
const BASE_RANGES = [
  { id: 1, label: '1天' },
  { id: 7, label: '7天' },
  { id: 30, label: '30天' },
  { id: 90, label: '90天' },
  { id: 365, label: '1年' },
  { id: 0, label: '全部' },
];

const cacheHitRatio = (row) => {
  const base = (row.inputTokens || 0) + (row.cacheReadTokens || 0) + (row.cacheWriteTokens || 0);
  if (base <= 0) return null;
  return (row.cacheReadTokens || 0) / base;
};

export default function LocalUsageModelBreakdown({
  report,
  loading,
  error,
  rangeValue,
  onRangeChange,
  fixedRangeLabel = null,
  canMergeModels,
  mergeSameModels,
  onToggleMerge,
  sources,
  selectedAgent,
  onExcludeModel,
  excludedCount = 0,
  onResetExcluded,
  groupBySeries = false,
  onExcludeSeries,
  valueCurrency = DEFAULT_LOCAL_VALUE_CURRENCY,
  usdToCnyRate = DEFAULT_USD_TO_CNY_RATE,
  pricingContext = null,
}) {
  const [expandedSeries, setExpandedSeries] = useState(() => new Set());
  // 开启或切换「按系列合并」时回到默认折叠态
  useEffect(() => {
    setExpandedSeries(new Set());
  }, [groupBySeries]);

  const normalizedCurrency = normalizeLocalValueCurrency(valueCurrency);
  const normalizedRate = normalizeUsdToCnyRate(usdToCnyRate);
  const valueOptions = useMemo(() => ({ currency: normalizedCurrency, usdToCnyRate: normalizedRate }), [normalizedCurrency, normalizedRate]);

  const agentNames = useMemo(() => Object.fromEntries((sources || []).map((source) => [source.agent, source.displayName])), [sources]);
  const agentOrder = useMemo(() => (sources || []).map((source) => source.agent), [sources]);
  const models = useMemo(() => report?.models || [], [report]);
  const seriesGroups = useMemo(() => (groupBySeries ? aggregateModelsBySeries(models, { agentOrder }) : []), [groupBySeries, models, agentOrder]);
  // 全部渠道 + 开启合并,或已指定单个渠道时,行内不再标注 CLI 来源
  const hideAgentLabel = (canMergeModels && mergeSameModels) || selectedAgent !== 'all';
  // 合并开关只改变分组,不改变每行数值;条宽按各行自身 total,不按合并后归一化
  const maxTotal = useMemo(() => models.reduce((max, row) => Math.max(max, row.totalTokens), 0), [models]);
  const maxSeriesTotal = useMemo(() => seriesGroups.reduce((max, group) => Math.max(max, group.totalTokens), 0), [seriesGroups]);
  const periodTotal = useMemo(() => models.reduce((sum, row) => sum + (Number(row.totalTokens) || 0), 0), [models]);
  const valueSummary = useMemo(() => summarizeModelsValue(models, pricingContext), [models, pricingContext]);
  const rangeTitle = useMemo(() => {
    if (!models.length) return undefined;
    const lines = [
      report?.range?.start
        ? `周期总计 ${formatLocalTokensExact(periodTotal)} Token · ${report.range.start} 至 ${report.range.end}`
        : `周期总计 ${formatLocalTokensExact(periodTotal)} Token`,
    ];
    if (valueSummary.usd !== null) {
      const exact = formatLocalValueExact(valueSummary.usd, valueOptions);
      const detail = normalizedCurrency === 'CNY'
        ? `${exact}（${formatLocalValueExact(valueSummary.usd, { currency: 'USD' })}，汇率 1 USD = ${normalizedRate} CNY）`
        : exact;
      lines.push(`换算价值约 ${detail}（按公开 API 标准单价估算）`);
      if (valueSummary.unpricedCount > 0) {
        lines.push(`另有 ${valueSummary.unpricedCount} 个未收录单价模型未计入（已覆盖 ${formatLocalPercent(valueSummary.coverageRatio)} Token）`);
      }
    } else {
      lines.push('当前范围内模型暂无公开参考单价');
    }
    return lines.join('\n');
  }, [models.length, normalizedCurrency, normalizedRate, periodTotal, report?.range?.end, report?.range?.start, valueOptions, valueSummary]);
  const valueHeaderTip = normalizedCurrency === 'CNY'
    ? `按各模型公开 API 标准单价估算等效价值（当前币种：${localValueCurrencyLabel(normalizedCurrency)}，汇率 1 USD = ${normalizedRate} CNY；可在「设置 → 本机用量」调整）`
    : `按各模型公开 API 标准单价估算等效价值（当前币种：${localValueCurrencyLabel(normalizedCurrency)}；可在「设置 → 本机用量」切换为人民币）`;
  const removable = typeof onExcludeModel === 'function';
  const allExpanded = groupBySeries && seriesGroups.length > 0 && seriesGroups.every((group) => expandedSeries.has(group.seriesKey));

  const toggleSeries = (seriesKey) => {
    setExpandedSeries((old) => {
      const next = new Set(old);
      if (next.has(seriesKey)) next.delete(seriesKey);
      else next.add(seriesKey);
      return next;
    });
  };

  const toggleAllSeries = () => {
    if (allExpanded) setExpandedSeries(new Set());
    else setExpandedSeries(new Set(seriesGroups.map((group) => group.seriesKey)));
  };

  const renderModelRow = (row, { nested = false, barMax = maxTotal } = {}) => {
    const agentsLine = localAgentsLine(row.agents, agentNames);
    const fullAgents = row.agents.map((id) => agentNames[id] || id).join(' + ');
    const ratio = cacheHitRatio(row);
    const valueEstimate = estimateModelRowValue(row, pricingContext);
    const valueLabel = valueEstimate ? formatLocalValueCompact(valueEstimate.usd, valueOptions) : '—';
    const valueTipLine = valueEstimate
      ? (normalizedCurrency === 'CNY'
        ? `换算价值 约 ${formatLocalValueExact(valueEstimate.usd, valueOptions)}（${formatLocalValueExact(valueEstimate.usd, { currency: 'USD' })}）`
        : `换算价值 约 ${formatLocalValueExact(valueEstimate.usd, valueOptions)}`)
      : '换算价值 暂无公开参考单价（可在「设置 → 本机用量」更新价格库或手动补充）';
    const pricingTipLine = valueEstimate
      ? formatPricingUnitTooltip(valueEstimate.pricing, {
        hasCacheWrite: (row.cacheWriteTokens || 0) > 0,
        currency: normalizedCurrency,
        usdToCnyRate: normalizedRate,
      })
      : null;
    const tip = [
      modelNameTooltip(row),
      fullAgents,
      `新输入 ${formatLocalTokensExact(row.inputTokens)}`,
      `缓存读取 ${formatLocalTokensExact(row.cacheReadTokens)}`,
      `缓存写入 ${formatLocalTokensExact(row.cacheWriteTokens)}`,
      `输出 ${formatLocalTokensExact(row.outputTokens)}`,
      row.extraTokens > 0 ? `其他 ${formatLocalTokensExact(row.extraTokens)}` : null,
      `合计 ${formatLocalTokensExact(row.totalTokens)} Token · ${formatLocalTokensExact(row.requests)} 次请求 · ${row.sessions} 个会话`,
      valueTipLine,
      pricingTipLine,
    ].filter(Boolean).join('\n');
    const barWidth = row.totalTokens > 0 && barMax > 0 ? Math.max(2, Math.round((row.totalTokens / barMax) * 100)) : 0;
    return <div key={`${nested ? 'child-' : ''}${row.modelKey}-${row.agents.join('-')}`} className={`local-cli-model-row${nested ? ' series-child-row' : ''}`} title={tip}>
      <div className="col-model">
        <b>{row.displayName}</b>
        {!hideAgentLabel && <small>{agentsLine}{!canMergeModels ? '' : row.agents.length > 1 ? ` · ${row.agents.length} 个渠道` : ''}</small>}
      </div>
      <div className="col-usage">
        <div className="col-bar"><span className={`local-cli-total-bar${nested ? ' child' : ''}`} style={{ width: `${barWidth}%` }} /></div>
        <div className="col-total">{formatLocalTokensCompact(row.totalTokens)}</div>
      </div>
      <div className={`col-value${valueEstimate ? '' : ' unpriced'}`}>{valueLabel}</div>
      <div className="col-cache">{ratio === null ? '—' : formatLocalPercent(ratio)}</div>
      <div className="col-share">{formatLocalPercent(row.share)}</div>
      {removable && <div className="col-action">
        <button
          type="button"
          className="local-cli-model-row-remove"
          title={`从当前界面移除 ${row.displayName}（仅本次查看生效）`}
          aria-label={`从当前界面移除 ${row.displayName}`}
          onClick={(event) => { event.stopPropagation(); onExcludeModel(toModelFilterKey(row.modelKey)); }}
        ><X size={11} /></button>
      </div>}
    </div>;
  };

  return <div className={`local-cli-models-view${removable ? ' removable' : ''}`}>
    <div className="local-cli-model-toolbar">
      <span className="local-cli-range-total" title={rangeTitle}>
        周期总计： <b>{models.length ? formatLocalTokensCompact(periodTotal) : '—'}</b> Token
        {models.length > 0 && valueSummary.usd !== null && <>
          <span className="local-cli-range-sep" aria-hidden="true"> · </span>
          <span className="local-cli-range-value">约 <b>{formatLocalValueCompact(valueSummary.usd, valueOptions)}</b></span>
        </>}
      </span>
      {groupBySeries && seriesGroups.length > 0 && <button
        type="button"
        className="local-cli-series-expand-all"
        title={allExpanded ? '收起全部系列' : '展开全部系列'}
        aria-label={allExpanded ? '收起全部系列' : '展开全部系列'}
        onClick={toggleAllSeries}
      >
        {allExpanded ? <ChevronsDownUp size={12} /> : <ChevronsUpDown size={12} />}
      </button>}
      {canMergeModels && <MergeSameModelsToggle checked={mergeSameModels} onChange={onToggleMerge} />}
      {fixedRangeLabel
        ? <span className="local-cli-range-select fixed" title="已按所选期间统计该期间的全部用量">{fixedRangeLabel}</span>
        : <RangeSelect value={rangeValue} options={BASE_RANGES} onChange={onRangeChange} ariaLabel="模型统计周期" />}
    </div>
    <div className="local-cli-model-table">
      <div className="local-cli-model-header" aria-hidden="true">
        <span className="col-model">{groupBySeries ? (hideAgentLabel ? '模型系列' : '模型系列 / 渠道') : (hideAgentLabel ? '模型' : '模型 / 渠道')}</span>
        <span className="col-usage">Token 用量</span>
        <span className="col-value" title={valueHeaderTip}>换算价值</span>
        <span className="col-cache">缓存命中率</span>
        <span className="col-share">占比</span>
        {removable && <span className="col-action" />}
      </div>
      <div className="local-cli-model-list" tabIndex={0} aria-label="模型列表,纵向滚动">
        {loading && !models.length ? <div className="local-cli-models-hint block">正在读取模型数据…</div>
          : error && !models.length ? <div className="local-cli-models-hint block error">{error}</div>
            : !models.length ? <div className="local-cli-models-hint block">
              <div>
                <div>{excludedCount > 0 ? `当前范围没有剩余模型记录（已临时排除 ${excludedCount} 个模型）` : '这个范围没有本机用量记录'}</div>
                {excludedCount > 0 && onResetExcluded && <button type="button" className="outline-button local-cli-restore-inline" onClick={onResetExcluded}><RotateCcw size={12} /> 恢复全部模型</button>}
              </div>
            </div>
              : groupBySeries
                ? seriesGroups.map((series) => {
                  const isExpanded = expandedSeries.has(series.seriesKey);
                  const agentsLine = localAgentsLine(series.agents, agentNames);
                  const fullAgents = series.agents.map((id) => agentNames[id] || id).join(' + ');
                  const ratio = cacheHitRatio(series);
                  const seriesValue = summarizeModelsValue(series.items, pricingContext);
                  const seriesValueLabel = seriesValue.usd !== null ? formatLocalValueCompact(seriesValue.usd, valueOptions) : '—';
                  const seriesValueTip = seriesValue.usd !== null
                    ? [
                      normalizedCurrency === 'CNY'
                        ? `换算价值 约 ${formatLocalValueExact(seriesValue.usd, valueOptions)}（${formatLocalValueExact(seriesValue.usd, { currency: 'USD' })}）`
                        : `换算价值 约 ${formatLocalValueExact(seriesValue.usd, valueOptions)}`,
                      seriesValue.unpricedCount > 0 ? `另有 ${seriesValue.unpricedCount} 个模型暂无参考单价未计入` : null,
                    ].filter(Boolean).join(' · ')
                    : '换算价值 暂无公开参考单价';
                  const tip = [
                    `${series.displayName} · ${series.modelCount} 个模型`,
                    fullAgents,
                    `新输入 ${formatLocalTokensExact(series.inputTokens)}`,
                    `缓存读取 ${formatLocalTokensExact(series.cacheReadTokens)}`,
                    `缓存写入 ${formatLocalTokensExact(series.cacheWriteTokens)}`,
                    `输出 ${formatLocalTokensExact(series.outputTokens)}`,
                    series.extraTokens > 0 ? `其他 ${formatLocalTokensExact(series.extraTokens)}` : null,
                    `合计 ${formatLocalTokensExact(series.totalTokens)} Token · ${formatLocalTokensExact(series.requests)} 次请求`,
                    seriesValueTip,
                  ].filter(Boolean).join('\n');
                  const barWidth = series.totalTokens > 0 && maxSeriesTotal > 0
                    ? Math.max(2, Math.round((series.totalTokens / maxSeriesTotal) * 100))
                    : 0;
                  return <Fragment key={series.seriesKey}>
                    <div
                      className={`local-cli-model-row series-row${isExpanded ? ' expanded' : ''}`}
                      title={tip}
                      onClick={() => toggleSeries(series.seriesKey)}
                    >
                      <div className="col-model">
                        <button
                          type="button"
                          className="local-cli-series-row-toggle"
                          aria-expanded={isExpanded}
                          onClick={(event) => { event.stopPropagation(); toggleSeries(series.seriesKey); }}
                        >
                          <ChevronRight size={13} className="local-cli-series-chevron" aria-hidden="true" />
                          <span className="local-cli-series-row-copy">
                            <b>{series.displayName}</b>
                            <small>{series.modelCount} 个模型{!hideAgentLabel && agentsLine ? ` · ${agentsLine}` : ''}</small>
                          </span>
                        </button>
                      </div>
                      <div className="col-usage">
                        <div className="col-bar"><span className="local-cli-total-bar" style={{ width: `${barWidth}%` }} /></div>
                        <div className="col-total">{formatLocalTokensCompact(series.totalTokens)}</div>
                      </div>
                      <div className={`col-value${seriesValue.usd !== null ? '' : ' unpriced'}`}>{seriesValueLabel}</div>
                      <div className="col-cache">{ratio === null ? '—' : formatLocalPercent(ratio)}</div>
                      <div className="col-share">{formatLocalPercent(series.share)}</div>
                      {removable && <div className="col-action">
                        {onExcludeSeries && <button
                          type="button"
                          className="local-cli-model-row-remove"
                          title={`从当前界面移除 ${series.displayName}（仅本次查看生效）`}
                          aria-label={`从当前界面移除 ${series.displayName}`}
                          onClick={(event) => { event.stopPropagation(); onExcludeSeries(series.seriesKey, series.items); }}
                        ><X size={11} /></button>}
                      </div>}
                    </div>
                    {isExpanded && series.items.map((child) => renderModelRow(child, { nested: true, barMax: maxSeriesTotal }))}
                  </Fragment>;
                })
                : models.map((row) => renderModelRow(row))}
      </div>
    </div>
  </div>;
}
