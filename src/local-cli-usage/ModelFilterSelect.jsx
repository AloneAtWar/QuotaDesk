// 相关模型筛选下拉面板:供全局本机用量与单账号本机用量共用。
// 只在当前界面临时排除/恢复模型,不修改底层扫描数据,也不影响其他界面或持久化配置。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, HelpCircle, Search, SlidersHorizontal } from 'lucide-react';
import { UNKNOWN_MODEL_FILTER_KEY } from './local-cli-usage-format';

const SEARCH_THRESHOLD = 6;

export default function ModelFilterSelect({
  models = [],
  excludedKeys = [],
  onApply,
  disabled = false,
  loading = false,
  align = 'right',
  helpText = '',
  onHelpClick,
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [menuStyle, setMenuStyle] = useState(null);
  const [helpAnchor, setHelpAnchor] = useState(null);
  const buttonRef = useRef(null);
  const menuRef = useRef(null);
  const searchRef = useRef(null);
  const helpRef = useRef(null);

  const [draft, setDraft] = useState(new Set());
  const [showError, setShowError] = useState(false);

  // 合并当前可用模型与已排除但暂未出现在当前列表里的 key,保证任何已排除模型都能恢复
  const allItems = useMemo(() => {
    const map = new Map();
    for (const model of models || []) {
      if (!model?.key) continue;
      map.set(model.key, { key: model.key, displayName: model.displayName || model.key });
    }
    for (const key of excludedKeys || []) {
      if (!key || map.has(key)) continue;
      map.set(key, { key, displayName: key === UNKNOWN_MODEL_FILTER_KEY ? '未知模型' : key });
    }
    return [...map.values()];
  }, [models, excludedKeys]);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return allItems;
    return allItems.filter((item) => item.displayName.toLowerCase().includes(keyword) || item.key.toLowerCase().includes(keyword));
  }, [allItems, query]);

  const totalCount = allItems.length;
  const excludedCount = excludedKeys.length;
  const visibleCount = Math.max(0, totalCount - excludedCount);

  const selectedCount = allItems.filter((item) => !draft.has(item.key)).length;

  const changeDraft = (next) => {
    setDraft(next);
    setShowError(false);
  };

  const toggleMenu = () => {
    if (!open) changeDraft(new Set(excludedKeys));
    setOpen(!open);
  };

  const applySelection = () => {
    if (!selectedCount) {
      setShowError(true);
      return;
    }
    if (draft.size !== excludedCount || excludedKeys.some((key) => !draft.has(key))) {
      onApply([...draft]);
    }
    setOpen(false);
    buttonRef.current?.focus();
  };

  useLayoutEffect(() => {
    if (!open) return undefined;
    const position = () => {
      const rect = buttonRef.current?.getBoundingClientRect();
      if (!rect) return;
      const estimatedHeight = 390;
      const preferredWidth = window.innerWidth >= 1900 ? 310 : window.innerWidth >= 1360 ? 286 : 256;
      const width = Math.min(preferredWidth, Math.max(216, window.innerWidth - 16));
      const spaceBelow = window.innerHeight - rect.bottom - 8;
      const openUpward = spaceBelow < 180 && rect.top > spaceBelow;
      const top = Math.min(rect.bottom + 4, Math.max(8, window.innerHeight - estimatedHeight));
      setMenuStyle({
        position: 'fixed',
        ...(align === 'left'
          ? { left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)) }
          : { right: Math.max(8, window.innerWidth - rect.right) }),
        ...(openUpward
          ? { bottom: Math.max(8, window.innerHeight - rect.top + 4) }
          : { top }),
        maxHeight: openUpward ? rect.top - 12 : window.innerHeight - top - 8,
        width,
      });
    };
    position();
    const closeOnOutside = (event) => {
      if (buttonRef.current?.contains(event.target)) return;
      if (menuRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    const closeOnEscape = (event) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    window.addEventListener('mousedown', closeOnOutside);
    window.addEventListener('resize', position);
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      window.removeEventListener('mousedown', closeOnOutside);
      window.removeEventListener('resize', position);
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [open, align]);

  useEffect(() => {
    if (open) {
      setQuery('');
      requestAnimationFrame(() => searchRef.current?.focus());
    }
  }, [open]);

  const showHelp = () => {
    const box = helpRef.current?.getBoundingClientRect();
    if (!box) return;
    const tooltipWidth = 236;
    const tooltipHeight = 76;
    const below = box.bottom + 7;
    const top = below + tooltipHeight <= window.innerHeight - 8
      ? below
      : Math.max(8, box.top - tooltipHeight - 7);
    setHelpAnchor({ left: Math.max(8, Math.min(box.left, window.innerWidth - tooltipWidth - 8)), top });
  };

  const hideHelp = () => setHelpAnchor(null);

  const handleHelpClick = () => {
    hideHelp();
    onHelpClick?.(helpText);
  };

  const excludedNames = useMemo(() => {
    if (!excludedCount) return '';
    const nameMap = new Map(allItems.map((item) => [item.key, item.displayName]));
    return excludedKeys.map((key) => nameMap.get(key) || (key === UNKNOWN_MODEL_FILTER_KEY ? '未知模型' : key)).join('、');
  }, [allItems, excludedKeys, excludedCount]);

  const countText = loading && totalCount === 0
    ? '…'
    : `${visibleCount}/${totalCount}`;

  const buttonTitle = excludedCount > 0
    ? `当前界面显示 ${visibleCount}/${totalCount} 个相关模型，未选中：${excludedNames}（仅本次查看生效，不影响全局）`
    : `当前界面共匹配 ${totalCount} 个相关模型，点击筛选（仅当前界面生效，不影响全局）`;

  const menu = open && menuStyle ? createPortal(
    <div className="local-cli-model-filter-menu" style={menuStyle} ref={menuRef} role="dialog" aria-label="相关模型筛选">
      <div className="local-cli-model-filter-head">
        <div>
          <b>相关模型</b>
          <small>仅当前界面生效</small>
        </div>
        <span className="local-cli-model-filter-actions">
          <button type="button" className="local-cli-model-filter-reset" onClick={() => changeDraft(new Set())}>全选</button>
          <button type="button" className="local-cli-model-filter-reset" onClick={() => changeDraft(new Set(allItems.map((item) => item.key)))}>全不选</button>
        </span>
      </div>
      {totalCount > SEARCH_THRESHOLD && <div className="local-cli-channel-search">
        <Search size={11} />
        <input
          ref={searchRef}
          value={query}
          placeholder="搜索模型"
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>}
      <div className="local-cli-model-filter-list">
        {filtered.map((item) => {
          const excluded = draft.has(item.key);
          return <button
            key={item.key}
            type="button"
            className={`local-cli-model-filter-item${excluded ? ' excluded' : ''}`}
            aria-pressed={!excluded}
            title={item.displayName}
            onClick={() => {
              const next = new Set(draft);
              if (excluded) next.delete(item.key);
              else next.add(item.key);
              changeDraft(next);
            }}
          >
            <span className="local-cli-model-filter-check" aria-hidden="true">
              {!excluded && <Check size={10} />}
            </span>
            <span className="local-cli-model-filter-name">{item.displayName}</span>
          </button>;
        })}
        {!filtered.length && <div className="local-cli-channel-empty">{totalCount ? '没有匹配的模型' : '当前暂无可筛选模型'}</div>}
      </div>
      {totalCount > 0 && <div className="local-cli-model-filter-foot">
        {showError
          ? <span role="alert">请至少选择一个模型</span>
          : <span>已选 {selectedCount} / {totalCount} 个模型</span>}
        <button type="button" className="primary-button" onClick={applySelection}>确定</button>
      </div>}
    </div>, document.body) : null;

  return <span className="local-cli-model-filter-wrap">
    <button
      type="button"
      ref={buttonRef}
      className="local-cli-model-filter-select"
      disabled={disabled}
      title={buttonTitle}
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={toggleMenu}
    >
      <SlidersHorizontal size={11} />
      <span className="local-cli-model-filter-label">相关模型</span>
      <span className="local-cli-model-filter-count">{countText}</span>
      <ChevronDown size={11} className={open ? 'flip' : ''} />
    </button>
    {helpText && <button
      type="button"
      ref={helpRef}
      className="local-cli-model-help"
      aria-label={helpText}
      onMouseEnter={showHelp}
      onMouseLeave={hideHelp}
      onFocus={showHelp}
      onBlur={hideHelp}
      onClick={handleHelpClick}
    ><HelpCircle size={13} /></button>}
    {helpText && helpAnchor && createPortal(<span className="title-help-pop local-cli-model-help-pop" style={helpAnchor}>{helpText}</span>, document.body)}
    {menu}
  </span>;
}
