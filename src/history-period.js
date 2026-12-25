// 账号详情页统一的时间范围工具：供自定义选定时间范围与浪费视图「查看期间」共用。
// 区间统一采用本地墙钟毫秒时间戳的左闭右开语义 [fromMs, toMs)，与趋势点过滤、
// 官方用量逐日裁剪、本机用量 summary/between 查询保持同一口径。
// 时间默认 00:00 → 00:00（整天模式，包含结束日全天）；修改任一时刻后自动进入精确时间模式。
import { localDateStringOf } from './local-cli-usage/local-cli-usage-format.js';

export const MAX_PERIOD_DAYS = 800;

const pad2 = (value) => String(value).padStart(2, '0');

export const parseLocalDate = (dateStr) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(year, month - 1, day);
  if (check.getFullYear() !== year || check.getMonth() !== month - 1 || check.getDate() !== day) return null;
  return { year, month, day };
};

export const formatLocalDate = (year, month, day) => `${year}-${pad2(month)}-${pad2(day)}`;

export const addDaysToDateString = (dateStr, delta) => {
  const parsed = parseLocalDate(dateStr);
  if (!parsed) return null;
  const date = new Date(parsed.year, parsed.month - 1, parsed.day + delta);
  return formatLocalDate(date.getFullYear(), date.getMonth() + 1, date.getDate());
};

export const isValidTimeString = (timeStr) => {
  const match = /^(\d{2}):(\d{2})$/.exec(String(timeStr || '').trim());
  if (!match) return false;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
};

export const isPreciseTimeRange = (startTime = '00:00', endTime = '00:00') => (
  String(startTime || '00:00') !== '00:00' || String(endTime || '00:00') !== '00:00'
);

export const localDateTimeMs = (dateStr, timeStr = '00:00') => {
  const parsed = parseLocalDate(dateStr);
  if (!parsed || !isValidTimeString(timeStr)) return Number.NaN;
  const [hour, minute] = timeStr.split(':').map(Number);
  return new Date(parsed.year, parsed.month - 1, parsed.day, hour, minute, 0, 0).getTime();
};

export const formatTimeOfMs = (ms) => {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '00:00';
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
};

const isExactLocalMidnight = (ms) => {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return false;
  return date.getHours() === 0 && date.getMinutes() === 0 && date.getSeconds() === 0 && date.getMilliseconds() === 0;
};

// 按日历天求含两端天数（使用 UTC 零点差避免夏令时 ±1 小时漂移）
export const countInclusiveDays = (startDate, endDate) => {
  const start = parseLocalDate(startDate);
  const end = parseLocalDate(endDate);
  if (!start || !end) return null;
  const startUtc = Date.UTC(start.year, start.month - 1, start.day);
  const endUtc = Date.UTC(end.year, end.month - 1, end.day);
  return Math.round((endUtc - startUtc) / 86_400_000) + 1;
};

// 短标签（显示在 .history-period-chip 与趋势固定范围标签上）：
// 当年内省去四位年份（12/18→12/25），跨年或往年补全年份（2025/12/28→2026/01/04）
export const formatPeriodLabel = ({ startDate, endDate, startTime = '00:00', endTime = '00:00', precise = false, now = Date.now() }) => {
  const start = parseLocalDate(startDate);
  const end = parseLocalDate(endDate);
  if (!start || !end) return '';
  const currentYear = new Date(now).getFullYear();
  const showYear = start.year !== currentYear || end.year !== currentYear;
  const fmt = (part) => (showYear
    ? `${part.year}/${pad2(part.month)}/${pad2(part.day)}`
    : `${pad2(part.month)}/${pad2(part.day)}`);
  if (!precise) {
    return startDate === endDate ? fmt(start) : `${fmt(start)}→${fmt(end)}`;
  }
  if (startDate === endDate) return `${fmt(start)} ${startTime}→${endTime}`;
  return `${fmt(start)} ${startTime}→${fmt(end)} ${endTime}`;
};

// 构造自定义时间范围；返回 { period } 或 { error }
// 未显式传 precise 时：默认 00:00 → 00:00 按整天处理，改过任一时间即按精确时间处理
export const buildCustomPeriod = ({ startDate, endDate, startTime = '00:00', endTime = '00:00', precise, now = Date.now() }) => {
  if (!startDate || !endDate) return { error: '请选择开始与结束日期' };
  const start = parseLocalDate(startDate);
  const end = parseLocalDate(endDate);
  if (!start || !end) return { error: '日期格式无效' };
  if (startDate > endDate) return { error: '开始日期不能晚于结束日期' };
  const today = localDateStringOf(now);
  if (today && startDate > today) return { error: '开始日期不能晚于今天' };
  const days = countInclusiveDays(startDate, endDate);
  if (!days || days < 1) return { error: '日期区间无效' };
  if (days > MAX_PERIOD_DAYS) return { error: `单次最多选择 ${MAX_PERIOD_DAYS} 天` };

  const normalizedStartTime = startTime || '00:00';
  const normalizedEndTime = endTime || '00:00';
  const usePrecise = precise !== undefined
    ? Boolean(precise)
    : isPreciseTimeRange(normalizedStartTime, normalizedEndTime);

  let fromMs;
  let toMs;
  if (!usePrecise) {
    fromMs = localDateTimeMs(startDate, '00:00');
    const nextDay = addDaysToDateString(endDate, 1);
    toMs = localDateTimeMs(nextDay, '00:00');
  } else {
    if (!isValidTimeString(normalizedStartTime) || !isValidTimeString(normalizedEndTime)) return { error: '时间格式无效' };
    fromMs = localDateTimeMs(startDate, normalizedStartTime);
    toMs = normalizedEndTime === '23:59'
      ? localDateTimeMs(endDate, '23:59') + 59_999
      : localDateTimeMs(endDate, normalizedEndTime);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
      return { error: '开始时间需早于结束时间' };
    }
    if (fromMs > now) return { error: '开始时间不能晚于当前时间' };
  }

  if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs <= 0 || fromMs >= toMs) {
    return { error: '时间范围无效' };
  }

  const label = formatPeriodLabel({
    startDate,
    endDate,
    startTime: normalizedStartTime,
    endTime: normalizedEndTime,
    precise: usePrecise,
    now,
  });
  return {
    period: {
      fromMs,
      toMs,
      label,
      precise: usePrecise,
      source: 'custom',
    },
  };
};

// 精确时间戳区间短标签（供浪费视图「查看期间」等带精确起止时刻的入口共用）
export const formatExactPeriodLabel = (fromMs, toMs, { ongoing = false, now = Date.now() } = {}) => {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) return '';
  const startDate = localDateStringOf(fromMs);
  const startTime = formatTimeOfMs(fromMs);
  if (ongoing) {
    const start = parseLocalDate(startDate);
    if (!start) return '';
    const currentYear = new Date(now).getFullYear();
    const dateText = start.year !== currentYear
      ? `${start.year}/${pad2(start.month)}/${pad2(start.day)}`
      : `${pad2(start.month)}/${pad2(start.day)}`;
    return `${dateText} ${startTime}→至今`;
  }
  const endDate = localDateStringOf(toMs);
  const endTime = formatTimeOfMs(toMs);
  return formatPeriodLabel({ startDate, endDate, startTime, endTime, precise: true, now });
};

// 把任意已选期间（自定义或浪费周期）反解为弹窗草稿，方便二次微调
export const periodToDraft = (period) => {
  if (!period || !Number.isFinite(period.fromMs) || !Number.isFinite(period.toMs) || period.fromMs >= period.toMs) {
    return { startDate: '', endDate: '', startTime: '00:00', endTime: '00:00', precise: false };
  }
  const startDate = localDateStringOf(period.fromMs) || '';
  const isWholeDayBoundary = isExactLocalMidnight(period.fromMs) && isExactLocalMidnight(period.toMs);
  const precise = period.precise === true ? true : period.precise === false ? false : !isWholeDayBoundary;
  if (!precise) {
    const endDate = localDateStringOf(Math.max(period.fromMs, period.toMs - 1)) || startDate;
    return { startDate, endDate, startTime: '00:00', endTime: '00:00', precise: false };
  }
  const startTime = formatTimeOfMs(period.fromMs);
  const endDate = localDateStringOf(period.toMs) || startDate;
  const endTime = formatTimeOfMs(period.toMs);
  return { startDate, endDate, startTime, endTime, precise: true };
};

// 把左闭右开期间 [fromMs, toMs) 解析为逐日查询边界 { startDate, endDate, fromMs, toMs }：
// - 上界不超过当前时刻（避免未来时间戳触发后端校验拒绝，也不会多出次日空列）
// - endDate 取 clampedToMs - 1 所在本地日期，整天区间的次日 00:00 上界不会多算一天
export const resolvePeriodDateBounds = (period, now = Date.now()) => {
  if (!period || !Number.isFinite(period.fromMs) || !Number.isFinite(period.toMs) || period.fromMs >= period.toMs) {
    return null;
  }
  const fromMs = Math.trunc(period.fromMs);
  if (fromMs <= 0 || fromMs > now) return null;
  const toMs = Math.max(fromMs + 1, Math.min(Math.trunc(period.toMs), Math.trunc(now)));
  const startDate = localDateStringOf(fromMs);
  const endDate = localDateStringOf(Math.max(fromMs, toMs - 1));
  if (!startDate || !endDate || startDate > endDate) return null;
  return { startDate, endDate, fromMs, toMs };
};

// 悬停提示用的完整人类可读区间
export const formatPeriodTooltip = (period) => {
  const draft = periodToDraft(period);
  if (!draft.startDate || !draft.endDate) return period?.label || '';
  if (!draft.precise) {
    return draft.startDate === draft.endDate ? draft.startDate : `${draft.startDate} → ${draft.endDate}`;
  }
  return `${draft.startDate} ${draft.startTime} → ${draft.endDate} ${draft.endTime}`;
};

// 仅生成当月实际日期格（周一至周日对齐）：月首用 null 补位，月末直接结束，不展示上下月多余日期
export const buildCalendarMonth = (year, month) => {
  const firstDay = new Date(year, month - 1, 1);
  const leading = (firstDay.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month, 0).getDate();
  const cells = Array(leading).fill(null);
  for (let day = 1; day <= daysInMonth; day += 1) {
    cells.push({
      date: formatLocalDate(year, month, day),
      day,
    });
  }
  return cells;
};
