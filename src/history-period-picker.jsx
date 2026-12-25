// 账号详情头部的统一时间范围选择器：与浪费视图「查看期间」共用同一套期间状态与展示形态。
// 未选定期间时只呈现一个小图标按钮；选定后展开为绿色 chip，点标签可修改、点 × 恢复全部。
// 浮层尺寸完全固定：起止日期与时间同行排布、月历固定预留 6 周高度（仅展示当月日期），切换月份不跳动；
// 起止时间默认 00:00 → 00:00（整天），改过任一时刻即自动按精确时间匹配。
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CalendarDays, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { localDateStringOf } from './local-cli-usage/local-cli-usage-format';
import {
  buildCalendarMonth,
  buildCustomPeriod,
  countInclusiveDays,
  formatPeriodTooltip,
  isPreciseTimeRange,
  parseLocalDate,
  periodToDraft,
} from './history-period';

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const POPOVER_WIDTH = 296;
const POPOVER_ESTIMATED_HEIGHT = 329;

const pad2 = (value) => String(value).padStart(2, '0');

const monthTupleOf = (dateStr, fallbackNow) => {
  const parsed = parseLocalDate(dateStr);
  if (parsed) return { year: parsed.year, month: parsed.month };
  const date = new Date(fallbackNow);
  return { year: date.getFullYear(), month: date.getMonth() + 1 };
};

export default function HistoryPeriodPicker({ period = null, onChange }) {
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState(null);
  const [draft, setDraft] = useState(() => periodToDraft(period));
  const [selectingEnd, setSelectingEnd] = useState(false);
  const [hoverDate, setHoverDate] = useState('');
  const [viewMonth, setViewMonth] = useState(() => monthTupleOf('', Date.now()));
  const [error, setError] = useState('');

  const anchorRef = useRef(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);

  const today = localDateStringOf(Date.now());
  const todayMonth = useMemo(() => monthTupleOf(today, Date.now()), [today]);

  const openPopover = useCallback(() => {
    const nextDraft = periodToDraft(period);
    setDraft(nextDraft);
    setSelectingEnd(false);
    setHoverDate('');
    setError('');
    setViewMonth(monthTupleOf(nextDraft.endDate || nextDraft.startDate || today, Date.now()));
    setOpen(true);
  }, [period, today]);

  const closePopover = useCallback((restoreFocus = false) => {
    setOpen(false);
    setHoverDate('');
    setSelectingEnd(false);
    setError('');
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const toggleOpen = () => {
    if (open) closePopover(false);
    else openPopover();
  };

  // 定位：portal 挂在 document.body，避免被 .surface-section 的 overflow:hidden 裁剪
  useLayoutEffect(() => {
    if (!open) return undefined;
    const position = () => {
      const rect = (anchorRef.current || triggerRef.current)?.getBoundingClientRect();
      if (!rect) return;
      const pad = window.innerWidth >= 420 ? 16 : 8;
      const width = Math.min(POPOVER_WIDTH, Math.max(264, window.innerWidth - pad * 2));
      const spaceBelow = window.innerHeight - rect.bottom - 8;
      const openUpward = spaceBelow < 220 && rect.top > spaceBelow;
      const left = Math.max(pad, Math.min(rect.right - width, window.innerWidth - width - pad));
      const top = Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - Math.min(POPOVER_ESTIMATED_HEIGHT, window.innerHeight - 16) - 8));
      setMenuStyle({
        position: 'fixed',
        left,
        ...(openUpward
          ? { bottom: Math.max(8, window.innerHeight - rect.top + 6), maxHeight: Math.max(180, rect.top - 14) }
          : { top, maxHeight: Math.max(180, window.innerHeight - top - 8) }),
        width,
      });
    };
    position();
    const closeOnOutside = (event) => {
      if (anchorRef.current?.contains(event.target)) return;
      if (triggerRef.current?.contains(event.target)) return;
      if (menuRef.current?.contains(event.target)) return;
      closePopover(false);
    };
    // 捕获阶段截停 Esc，避免 HistoryView 的全局 Esc 监听把整页退回看板
    const closeOnEscape = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closePopover(true);
    };
    window.addEventListener('pointerdown', closeOnOutside);
    window.addEventListener('resize', position);
    document.addEventListener('keydown', closeOnEscape, true);
    return () => {
      window.removeEventListener('pointerdown', closeOnOutside);
      window.removeEventListener('resize', position);
      document.removeEventListener('keydown', closeOnEscape, true);
    };
  }, [open, closePopover]);

  const cells = useMemo(() => buildCalendarMonth(viewMonth.year, viewMonth.month), [viewMonth]);
  const atLatestMonth = viewMonth.year > todayMonth.year || (viewMonth.year === todayMonth.year && viewMonth.month >= todayMonth.month);

  const shiftMonth = (delta) => {
    const next = new Date(viewMonth.year, viewMonth.month - 1 + delta, 1);
    const nextYear = next.getFullYear();
    const nextMonth = next.getMonth() + 1;
    if (nextYear > todayMonth.year || (nextYear === todayMonth.year && nextMonth > todayMonth.month)) return;
    setViewMonth({ year: nextYear, month: nextMonth });
  };

  const handleDayClick = (dateStr) => {
    if (!dateStr || (today && dateStr > today)) return;
    setError('');
    if (!selectingEnd || !draft.startDate) {
      setDraft((old) => ({ ...old, startDate: dateStr, endDate: dateStr }));
      setSelectingEnd(true);
      setHoverDate(dateStr);
      return;
    }
    const [startDate, endDate] = dateStr < draft.startDate ? [dateStr, draft.startDate] : [draft.startDate, dateStr];
    setDraft((old) => ({ ...old, startDate, endDate }));
    setSelectingEnd(false);
    setHoverDate('');
  };

  const applyDraft = () => {
    const result = buildCustomPeriod({
      startDate: draft.startDate,
      endDate: draft.endDate || draft.startDate,
      startTime: draft.startTime || '00:00',
      endTime: draft.endTime || '00:00',
      now: Date.now(),
    });
    if (result.error) {
      setError(result.error);
      return;
    }
    onChange?.(result.period);
    closePopover(true);
  };

  const clearPeriod = () => {
    onChange?.(null);
    closePopover(true);
  };

  const jumpToDateMonth = (dateStr) => {
    const parsed = parseLocalDate(dateStr);
    if (parsed) setViewMonth({ year: parsed.year, month: parsed.month });
  };

  // 预览区间：已选定起点的第二次点击前，随悬停日实时高亮跨度
  const [visualStart, visualEnd] = useMemo(() => {
    if (selectingEnd && draft.startDate && hoverDate && (!today || hoverDate <= today)) {
      return hoverDate < draft.startDate ? [hoverDate, draft.startDate] : [draft.startDate, hoverDate];
    }
    if (draft.startDate && draft.endDate) {
      return draft.startDate <= draft.endDate ? [draft.startDate, draft.endDate] : [draft.endDate, draft.startDate];
    }
    return ['', ''];
  }, [selectingEnd, draft.startDate, draft.endDate, hoverDate, today]);

  const preciseActive = isPreciseTimeRange(draft.startTime, draft.endTime);
  const spanDays = draft.startDate && (draft.endDate || draft.startDate)
    ? countInclusiveDays(draft.startDate, draft.endDate || draft.startDate)
    : null;
  const canApply = Boolean(draft.startDate && (draft.endDate || draft.startDate));
  const displayedEndDate = selectingEnd ? (hoverDate || draft.endDate) : draft.endDate;

  const popover = open && menuStyle ? createPortal(
    <div
      className="history-period-popover"
      style={menuStyle}
      ref={menuRef}
      role="dialog"
      aria-label="选定时间范围"
    >
      <div className="history-period-popover-body">
        {/* 单行起止：开始日期+时间 → 结束日期+时间；默认 00:00 → 00:00（整天），修改任一时刻自动精确匹配 */}
        <div className="history-period-range">
          <div className={`history-period-endpoint${draft.startDate ? ' filled' : ' waiting'}${preciseActive ? ' precise' : ''}`}>
            <button
              type="button"
              className="history-period-date"
              onClick={() => jumpToDateMonth(draft.startDate)}
            >
              {draft.startDate || '开始'}
            </button>
            <input
              type="time"
              className="history-period-time"
              aria-label="开始时间"
              value={draft.startTime || '00:00'}
              onChange={(event) => {
                setError('');
                setDraft((old) => ({ ...old, startTime: event.target.value || '00:00' }));
              }}
            />
          </div>
          <span className="history-period-arrow" aria-hidden="true">→</span>
          <div className={`history-period-endpoint${selectingEnd ? ' waiting' : displayedEndDate ? ' filled' : ''}${preciseActive ? ' precise' : ''}`}>
            <button
              type="button"
              className="history-period-date"
              onClick={() => jumpToDateMonth(displayedEndDate)}
            >
              {displayedEndDate || '结束'}
            </button>
            <input
              type="time"
              className="history-period-time"
              aria-label="结束时间"
              value={draft.endTime || '00:00'}
              onChange={(event) => {
                setError('');
                setDraft((old) => ({ ...old, endTime: event.target.value || '00:00' }));
              }}
            />
          </div>
        </div>

        <div className="history-period-cal">
          <div className="history-period-cal-nav">
            <button type="button" aria-label="上个月" onClick={() => shiftMonth(-1)}><ChevronLeft size={14} /></button>
            <button
              type="button"
              className="history-period-cal-title"
              title={atLatestMonth ? undefined : '回到本月'}
              disabled={atLatestMonth}
              onClick={() => setViewMonth(todayMonth)}
            >
              {viewMonth.year}年 {pad2(viewMonth.month)}月
            </button>
            <button type="button" aria-label="下个月" disabled={atLatestMonth} onClick={() => shiftMonth(1)}><ChevronRight size={14} /></button>
          </div>
          <div className="history-period-cal-weekdays" aria-hidden="true">
            {WEEKDAYS.map((label) => <span key={label}>{label}</span>)}
          </div>
          <div className="history-period-cal-grid" onMouseLeave={() => setHoverDate('')}>
            {cells.map((cell, index) => {
              if (!cell) return <span key={`blank-${index}`} className="history-period-day-blank" aria-hidden="true" />;
              const future = Boolean(today && cell.date > today);
              const isToday = cell.date === today;
              const isStart = Boolean(visualStart && cell.date === visualStart);
              const isEnd = Boolean(visualEnd && cell.date === visualEnd);
              const inRange = Boolean(visualStart && visualEnd && cell.date > visualStart && cell.date < visualEnd);
              const classes = [
                'history-period-day',
                future && 'future',
                isToday && 'today',
                inRange && (selectingEnd ? 'preview-range' : 'in-range'),
                isStart && 'range-start',
                isEnd && 'range-end',
              ].filter(Boolean).join(' ');
              return (
                <button
                  type="button"
                  key={cell.date}
                  className={classes}
                  disabled={future}
                  aria-label={cell.date}
                  aria-pressed={isStart || isEnd}
                  onMouseEnter={() => { if (selectingEnd && !future) setHoverDate(cell.date); }}
                  onClick={() => handleDayClick(cell.date)}
                >
                  {cell.day}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="history-period-popover-foot">
        <span className={`history-period-foot-info${error ? ' error' : ''}`} role={error ? 'alert' : undefined}>
          {error || (spanDays ? `${spanDays}天` : '')}
        </span>
        <span className="history-period-foot-actions">
          {period && <button type="button" className="text-button history-period-clear" onClick={clearPeriod}>清除</button>}
          <button type="button" className="primary-button" disabled={!canApply} onClick={applyDraft}>确定</button>
        </span>
      </div>
    </div>,
    document.body,
  ) : null;

  return <span className={`history-period-picker${open ? ' open' : ''}`} ref={anchorRef}>
    {period ? (
      <span className={`history-period-chip${open ? ' open' : ''}`}>
        <button
          type="button"
          ref={triggerRef}
          className="history-period-chip-main"
          aria-haspopup="dialog"
          aria-expanded={open}
          title={formatPeriodTooltip(period)}
          onClick={toggleOpen}
        >
          <CalendarDays size={11} />
          <b>{period.label}</b>
        </button>
        <button
          type="button"
          className="history-period-chip-clear"
          onClick={() => { setOpen(false); onChange?.(null); }}
          title="清除时间过滤"
          aria-label="清除时间过滤"
        >
          <X size={10} />
        </button>
      </span>
    ) : (
      <button
        type="button"
        ref={triggerRef}
        className={`history-period-trigger${open ? ' open' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="选定时间范围"
        title="选定时间范围"
        onClick={toggleOpen}
      >
        <CalendarDays size={13} />
      </button>
    )}
    {popover}
  </span>;
}
