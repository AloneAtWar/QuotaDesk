// 自定义模型单价管理弹窗：允许用户为新发布模型或私有模型补充/覆盖参考单价（美元 / 百万 Token），
// 自动检测本机用量中尚未匹配到单价的模型供一键填入。
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Pencil, Plus, Trash2, X } from 'lucide-react';
import { localTimeZone } from './local-cli-usage-format';
import {
  MAX_CUSTOM_MODEL_PRICING,
  findUnpricedModels,
  normalizeCustomModelPricing,
  normalizeCustomPricingKey,
} from './model-pricing';

const formatPrice = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  if (num === 0) return '0';
  if (num < 0.01) return String(Number(num.toFixed(4)));
  if (num < 1) return String(Number(num.toFixed(3)));
  return Number.isInteger(num) ? num.toFixed(2) : String(Number(num.toFixed(2)));
};

const parseOptionalNonNegative = (raw) => {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { empty: true, value: null };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return { empty: false, value: null };
  return { empty: false, value: Math.round(num * 1_000_000) / 1_000_000 };
};

export default function ModelPricingModal({ customPricing = {}, remoteCatalog = null, onChange, onClose }) {
  const titleId = useId();
  const dialogRef = useRef(null);
  const inputFieldRef = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const normalizedMap = useMemo(() => normalizeCustomModelPricing(customPricing), [customPricing]);
  const entries = useMemo(
    () => Object.entries(normalizedMap).sort(([left], [right]) => left.localeCompare(right, 'zh-Hans-CN')),
    [normalizedMap],
  );

  const [availableModels, setAvailableModels] = useState([]);
  const [modelName, setModelName] = useState('');
  const [inputPrice, setInputPrice] = useState('');
  const [cacheReadPrice, setCacheReadPrice] = useState('');
  const [cacheWritePrice, setCacheWritePrice] = useState('');
  const [outputPrice, setOutputPrice] = useState('');
  const [editingKey, setEditingKey] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const previous = document.activeElement;
    dialogRef.current?.querySelector('input:not(:disabled)')?.focus();
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeRef.current?.();
      } else if (event.key === 'Tab') {
        const controls = [...(dialogRef.current?.querySelectorAll('button, input, select, a[href], [tabindex="0"]') || [])]
          .filter((el) => !el.disabled && el.getClientRects().length);
        const first = controls[0];
        const last = controls.at(-1);
        if (event.shiftKey && (document.activeElement === first || !dialogRef.current?.contains(document.activeElement))) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  useEffect(() => {
    let active = true;
    const bridge = window.quotaDesk;
    if (!bridge?.getLocalCliUsageSummary) return undefined;
    bridge.getLocalCliUsageSummary({ agent: 'all', timezone: localTimeZone() })
      .then((result) => {
        if (!active) return;
        setAvailableModels(Array.isArray(result?.availableModels) ? result.availableModels : []);
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const unpricedModels = useMemo(
    () => findUnpricedModels(availableModels, { customPricing: normalizedMap, remoteCatalog }),
    [availableModels, normalizedMap, remoteCatalog],
  );

  const resetForm = () => {
    setModelName('');
    setInputPrice('');
    setCacheReadPrice('');
    setCacheWritePrice('');
    setOutputPrice('');
    setEditingKey('');
    setError('');
  };

  const startEdit = (key, item) => {
    setEditingKey(key);
    setModelName(key);
    setInputPrice(String(item.input));
    setCacheReadPrice(String(item.cacheRead));
    setCacheWritePrice(item.cacheWrite !== undefined ? String(item.cacheWrite) : '');
    setOutputPrice(String(item.output));
    setError('');
    inputFieldRef.current?.focus();
  };

  const pickUnpriced = (item) => {
    setEditingKey('');
    setModelName(item.key);
    setError('');
    inputFieldRef.current?.focus();
  };

  const handleSubmit = (event) => {
    event.preventDefault();
    const key = normalizeCustomPricingKey(modelName);
    if (!key) { setError('请填写有效的模型名称（如 gpt-7-pro）'); return; }
    if (!editingKey && !Object.prototype.hasOwnProperty.call(normalizedMap, key) && entries.length >= MAX_CUSTOM_MODEL_PRICING) {
      setError(`最多自定义 ${MAX_CUSTOM_MODEL_PRICING} 条模型单价`);
      return;
    }
    const parsedInput = parseOptionalNonNegative(inputPrice);
    const parsedOutput = parseOptionalNonNegative(outputPrice);
    const parsedCacheRead = parseOptionalNonNegative(cacheReadPrice);
    const parsedCacheWrite = parseOptionalNonNegative(cacheWritePrice);
    if (parsedInput.empty || parsedInput.value === null) { setError('请填写有效的新输入单价（非负数字）'); return; }
    if (parsedOutput.empty || parsedOutput.value === null) { setError('请填写有效的输出单价（非负数字）'); return; }
    if (!parsedCacheRead.empty && parsedCacheRead.value === null) { setError('缓存读取单价需为非负数字'); return; }
    if (!parsedCacheWrite.empty && parsedCacheWrite.value === null) { setError('缓存写入单价需为非负数字'); return; }

    const next = { ...normalizedMap };
    if (editingKey && editingKey !== key) delete next[editingKey];
    next[key] = {
      input: parsedInput.value,
      cacheRead: parsedCacheRead.empty ? parsedInput.value : parsedCacheRead.value,
      ...(parsedCacheWrite.empty ? {} : { cacheWrite: parsedCacheWrite.value }),
      output: parsedOutput.value,
    };
    onChange(next);
    resetForm();
  };

  const removeEntry = (key) => {
    const next = { ...normalizedMap };
    delete next[key];
    onChange(next);
    if (editingKey === key) resetForm();
  };

  return createPortal(
    <div className="modal-backdrop model-pricing-backdrop" onClick={onClose}>
      <div
        className="modal model-pricing-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <h2 id={titleId}>自定义模型单价</h2>
            <small>优先级：自定义单价 &gt; 在线价格库 &gt; 内置价格表（单位：美元 / 百万 Token）</small>
          </div>
          <button type="button" className="icon-button" title="关闭（Esc）" aria-label="关闭自定义模型单价" onClick={onClose}><X size={16} /></button>
        </div>

        {unpricedModels.length > 0 && <div className="model-pricing-unpriced">
          <span>本机未收录单价的模型（点击快速填入）：</span>
          <div className="model-pricing-chips">
            {unpricedModels.slice(0, 12).map((item) => <button
              key={item.key}
              type="button"
              className="model-pricing-chip"
              title={`为 ${item.displayName} 补充单价`}
              onClick={() => pickUnpriced(item)}
            >{item.displayName}</button>)}
          </div>
        </div>}

        <form className="model-pricing-form" onSubmit={handleSubmit}>
          <label className="field">
            <span>模型名 <small>不含渠道前缀，大小写不敏感</small></span>
            <input
              type="text"
              aria-label="模型名"
              value={modelName}
              placeholder="例如 gpt-7-pro、claude-opus-6-0"
              spellCheck="false"
              autoComplete="off"
              onChange={(event) => { setModelName(event.target.value); setError(''); }}
            />
          </label>
          <div className="model-pricing-grid">
            <label className="field">
              <span>新输入 ($/1M)</span>
              <input
                ref={inputFieldRef}
                type="text"
                inputMode="decimal"
                aria-label="新输入单价"
                value={inputPrice}
                placeholder="例如 2.00"
                spellCheck="false"
                autoComplete="off"
                onChange={(event) => { setInputPrice(event.target.value); setError(''); }}
              />
            </label>
            <label className="field">
              <span>输出 ($/1M)</span>
              <input
                type="text"
                inputMode="decimal"
                aria-label="输出单价"
                value={outputPrice}
                placeholder="例如 10.00"
                spellCheck="false"
                autoComplete="off"
                onChange={(event) => { setOutputPrice(event.target.value); setError(''); }}
              />
            </label>
            <label className="field">
              <span>缓存读取 ($/1M)</span>
              <input
                type="text"
                inputMode="decimal"
                aria-label="缓存读取单价"
                value={cacheReadPrice}
                placeholder="留空同新输入"
                spellCheck="false"
                autoComplete="off"
                onChange={(event) => { setCacheReadPrice(event.target.value); setError(''); }}
              />
            </label>
            <label className="field">
              <span>缓存写入 ($/1M)</span>
              <input
                type="text"
                inputMode="decimal"
                aria-label="缓存写入单价"
                value={cacheWritePrice}
                placeholder="留空同新输入"
                spellCheck="false"
                autoComplete="off"
                onChange={(event) => { setCacheWritePrice(event.target.value); setError(''); }}
              />
            </label>
          </div>
          {error && <div className="usage-archive-notice is-error" role="alert">{error}</div>}
          <div className="model-pricing-form-actions">
            {editingKey && <button type="button" className="text-button" onClick={resetForm}>取消编辑</button>}
            <button type="submit" className="primary-button">
              <Plus size={13} /> {editingKey ? '保存修改' : '添加单价'}
            </button>
          </div>
        </form>

        <div className="model-pricing-list" role="region" aria-label="已自定义模型单价列表">
          {entries.length === 0 ? <p className="model-pricing-empty">尚未添加自定义单价。遇到尚未收录的新模型或私有模型时，可在此补充。</p>
            : entries.map(([key, item]) => <div className={`model-pricing-row${editingKey === key ? ' editing' : ''}`} key={key}>
              <div className="model-pricing-row-copy">
                <b title={key}>{key}</b>
                <small>
                  输入 ${formatPrice(item.input)} · 缓存读 ${formatPrice(item.cacheRead)}
                  {item.cacheWrite !== undefined ? ` · 缓存写 $${formatPrice(item.cacheWrite)}` : ''} · 输出 ${formatPrice(item.output)} / 1M
                </small>
              </div>
              <button type="button" className="row-icon-button" title={`编辑 ${key}`} aria-label={`编辑 ${key}`} onClick={() => startEdit(key, item)}><Pencil size={13} /></button>
              <button type="button" className="row-icon-button danger" title={`删除 ${key}`} aria-label={`删除 ${key}`} onClick={() => removeEntry(key)}><Trash2 size={13} /></button>
            </div>)}
        </div>

        <div className="modal-actions">
          <button type="button" className="outline-button" onClick={onClose}>完成</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
