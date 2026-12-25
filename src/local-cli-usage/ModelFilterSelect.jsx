// 相关模型筛选下拉面板:供全局本机用量与单账号本机用量共用。
// 全局页按模型系列以文件夹形态分组，支持单系列全选/全不选，并在右上角提供「按系列合并」开关；
// 单账号详情页维持平铺筛选。只在当前界面临时排除/恢复模型,不修改底层扫描数据。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, ChevronRight, Folder, FolderOpen, HelpCircle, Minus, Search, SlidersHorizontal } from 'lucide-react';
import { UNKNOWN_MODEL_FILTER_KEY } from './local-cli-usage-format';
import { groupFilterModelsBySeries } from './model-series';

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
  groupBySeriesFolder = false,
  mergeBySeries = false,
  onToggleMergeBySeries,
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [menuStyle, setMenuStyle] = useState(null);
  const [helpAnchor, setHelpAnchor] = useState(null);
  const [expandedFolders, setExpandedFolders] = useState(() => new Set());
  const buttonRef = useRef(null);
  const menuRef = useRef(null);
  const searchRef = useRef(null);
  const helpRef = useRef(null);

  const [draft, setDraft] = useState(() => new Set());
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

  const keyword = query.trim().toLowerCase();

  const filtered = useMemo(() => {
    if (!keyword) return allItems;
    return allItems.filter((item) => item.displayName.toLowerCase().includes(keyword) || item.key.toLowerCase().includes(keyword));
  }, [allItems, keyword]);

  const seriesGroups = useMemo(() => (groupBySeriesFolder ? groupFilterModelsBySeries(allItems) : []), [allItems, groupBySeriesFolder]);

  const filteredSeriesGroups = useMemo(() => {
    if (!groupBySeriesFolder) return [];
    if (!keyword) return seriesGroups;
    const result = [];
    for (const group of seriesGroups) {
      if (group.label.toLowerCase().includes(keyword) || group.key.toLowerCase().includes(keyword)) {
        result.push(group);
        continue;
      }
      const matchedItems = group.items.filter((item) => item.displayName.toLowerCase().includes(keyword) || item.key.toLowerCase().includes(keyword));
      if (matchedItems.length) result.push({ ...group, items: matchedItems });
    }
    return result;
  }, [groupBySeriesFolder, seriesGroups, keyword]);

  const totalCount = allItems.length;
  const excludedCount = excludedKeys.length;
  const visibleCount = Math.max(0, totalCount - excludedCount);

  const selectedCount = allItems.filter((item) => !draft.has(item.key)).length;
  const allFoldersExpanded = groupBySeriesFolder
    && seriesGroups.length > 0
    && seriesGroups.every((group) => expandedFolders.has(group.key));

  const changeDraft = (next) => {
    setDraft(next);
    setShowError(false);
  };

  const toggleFolder = (seriesKey) => {
    setExpandedFolders((old) => {
      const next = new Set(old);
      if (next.has(seriesKey)) next.delete(seriesKey);
      else next.add(seriesKey);
      return next;
    });
  };

  const toggleAllFolders = () => {
    if (allFoldersExpanded) setExpandedFolders(new Set());
    else setExpandedFolders(new Set(seriesGroups.map((group) => group.key)));
  };

  const toggleSeriesSelection = (items, allSelected) => {
    const next = new Set(draft);
    for (const item of items) {
      if (allSelected) next.add(item.key);
      else next.delete(item.key);
    }
    changeDraft(next);
  };

  const toggleMenu = () => {
    if (!open) {
      changeDraft(new Set(excludedKeys));
      setExpandedFolders(new Set());
    }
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
      const estimatedHeight = groupBySeriesFolder ? 430 : 390;
      const preferredWidth = groupBySeriesFolder
        ? (window.innerWidth >= 1900 ? 344 : window.innerWidth >= 1360 ? 316 : 284)
        : (window.innerWidth >= 1900 ? 310 : window.innerWidth >= 1360 ? 286 : 256);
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
  }, [open, align, groupBySeriesFolder]);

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

  const mergeHint = groupBySeriesFolder && mergeBySeries ? '，已开启按系列合并' : '';
  const buttonTitle = excludedCount > 0
    ? `当前界面显示 ${visibleCount}/${totalCount} 个相关模型${mergeHint}，未选中：${excludedNames}（仅本次查看生效，不影响全局）`
    : `当前界面共匹配 ${totalCount} 个相关模型${mergeHint}，点击筛选（仅当前界面生效，不影响全局）`;

  const renderFlatItem = (item, nested = false) => {
    const excluded = draft.has(item.key);
    return <button
      key={item.key}
      type="button"
      className={`local-cli-model-filter-item${nested ? ' child' : ''}${excluded ? ' excluded' : ''}`}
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
  };

  const menu = open && menuStyle ? createPortal(
    <div className={`local-cli-model-filter-menu${groupBySeriesFolder ? ' grouped' : ''}`} style={menuStyle} ref={menuRef} role="dialog" aria-label="相关模型筛选">
      <div className="local-cli-model-filter-head">
        <div>
          <b>相关模型</b>
          <small>仅当前界面生效</small>
        </div>
        {groupBySeriesFolder && typeof onToggleMergeBySeries === 'function'
          ? <button
            type="button"
            className={`local-cli-merge-toggle local-cli-series-merge-toggle${mergeBySeries ? ' on' : ''}`}
            role="switch"
            aria-checked={mergeBySeries}
            aria-label="按系列合并"
            title="开启后，热力图当日模型与模型拆分按系列聚合显示"
            onClick={() => onToggleMergeBySeries(!mergeBySeries)}
          >
            <span className="local-cli-merge-track"><i className="local-cli-merge-knob" /></span>
            <span className="local-cli-merge-label">按系列合并</span>
          </button>
          : <span className="local-cli-model-filter-actions">
            <button type="button" className="local-cli-model-filter-reset" onClick={() => changeDraft(new Set())}>全选</button>
            <button type="button" className="local-cli-model-filter-reset" onClick={() => changeDraft(new Set(allItems.map((item) => item.key)))}>全不选</button>
          </span>}
      </div>
      {totalCount > SEARCH_THRESHOLD && <div className="local-cli-channel-search">
        <Search size={11} />
        <input
          ref={searchRef}
          value={query}
          placeholder={groupBySeriesFolder ? '搜索系列或模型' : '搜索模型'}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>}
      {groupBySeriesFolder && totalCount > 0 && <div className="local-cli-model-filter-subbar">
        <button
          type="button"
          className="local-cli-model-filter-fold"
          disabled={Boolean(keyword) || !seriesGroups.length}
          onClick={toggleAllFolders}
        >
          {allFoldersExpanded ? '全部收起' : '全部展开'}
        </button>
        <span className="local-cli-model-filter-actions">
          <button type="button" className="local-cli-model-filter-reset" onClick={() => changeDraft(new Set())}>全选</button>
          <button type="button" className="local-cli-model-filter-reset" onClick={() => changeDraft(new Set(allItems.map((item) => item.key)))}>全不选</button>
        </span>
      </div>}
      <div className={`local-cli-model-filter-list${groupBySeriesFolder ? ' grouped' : ''}`}>
        {groupBySeriesFolder
          ? (filteredSeriesGroups.length
            ? filteredSeriesGroups.map((group) => {
              const totalInGroup = group.items.length;
              const selectedInGroup = group.items.filter((item) => !draft.has(item.key)).length;
              const allSelected = selectedInGroup === totalInGroup && totalInGroup > 0;
              const noneSelected = selectedInGroup === 0;
              const partial = !allSelected && !noneSelected;
              const isExpanded = Boolean(keyword) || expandedFolders.has(group.key);
              const folderLabel = allSelected ? `取消全选 ${group.label}` : `全选 ${group.label}`;
              return <div
                key={group.key}
                className={`local-cli-series-folder${isExpanded ? ' open' : ''}${noneSelected ? ' excluded' : ''}`}
              >
                <div className="local-cli-series-folder-head">
                  <button
                    type="button"
                    className="local-cli-series-folder-chevron-btn"
                    aria-label={isExpanded ? `收起 ${group.label}` : `展开 ${group.label}`}
                    aria-expanded={isExpanded}
                    onClick={() => toggleFolder(group.key)}
                  >
                    <ChevronRight size={12} className="local-cli-series-folder-chevron" />
                  </button>
                  <button
                    type="button"
                    className="local-cli-series-folder-checkbox"
                    role="checkbox"
                    aria-checked={allSelected ? 'true' : partial ? 'mixed' : 'false'}
                    aria-label={folderLabel}
                    title={folderLabel}
                    onClick={() => toggleSeriesSelection(group.items, allSelected)}
                  >
                    <span className={`local-cli-model-filter-check${partial ? ' partial' : ''}${noneSelected ? ' unchecked' : ''}`} aria-hidden="true">
                      {allSelected && <Check size={10} />}
                      {partial && <Minus size={10} />}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="local-cli-series-folder-toggle"
                    aria-expanded={isExpanded}
                    title={`${group.label}（已选 ${selectedInGroup}/${totalInGroup}）`}
                    onClick={() => toggleFolder(group.key)}
                  >
                    {isExpanded
                      ? <FolderOpen size={13} className="local-cli-series-folder-icon" />
                      : <Folder size={13} className="local-cli-series-folder-icon" />}
                    <span className="local-cli-series-folder-name">{group.label}</span>
                    <span className="local-cli-series-folder-count">{selectedInGroup}/{totalInGroup}</span>
                  </button>
                </div>
                {isExpanded && <div className="local-cli-series-folder-items" role="group" aria-label={group.label}>
                  {group.items.map((item) => renderFlatItem(item, true))}
                </div>}
              </div>;
            })
            : <div className="local-cli-channel-empty">{totalCount ? '没有匹配的系列或模型' : '当前暂无可筛选模型'}</div>)
          : (filtered.length
            ? filtered.map((item) => renderFlatItem(item, false))
            : <div className="local-cli-channel-empty">{totalCount ? '没有匹配的模型' : '当前暂无可筛选模型'}</div>)}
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
      className={`local-cli-model-filter-select${groupBySeriesFolder && mergeBySeries ? ' series-merged' : ''}`}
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
