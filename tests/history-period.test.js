import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCalendarMonth,
  buildCustomPeriod,
  countInclusiveDays,
  formatExactPeriodLabel,
  formatPeriodTooltip,
  isPreciseTimeRange,
  localDateTimeMs,
  periodToDraft,
  resolvePeriodDateBounds,
} from '../src/history-period.js';

const NOW = new Date(2026, 11, 25, 10, 30, 0, 0).getTime(); // 2026-12-25 10:30

test('default 00:00 -> 00:00 acts as whole-day range; modifying either time switches to precise mode automatically', () => {
  assert.equal(isPreciseTimeRange('00:00', '00:00'), false);
  assert.equal(isPreciseTimeRange('08:00', '00:00'), true);
  assert.equal(isPreciseTimeRange('00:00', '18:30'), true);

  // 单日整天
  const single = buildCustomPeriod({ startDate: '2026-12-25', endDate: '2026-12-25', now: NOW });
  assert.equal(single.period.precise, false);
  assert.equal(single.period.label, '12/25');
  assert.equal(single.period.fromMs, localDateTimeMs('2026-12-25', '00:00'));
  assert.equal(single.period.toMs, localDateTimeMs('2026-12-26', '00:00'));

  // 多日默认 00:00 -> 00:00：整天模式，含结束日全天
  const whole = buildCustomPeriod({ startDate: '2026-12-01', endDate: '2026-12-07', startTime: '00:00', endTime: '00:00', now: NOW });
  assert.equal(whole.period.precise, false);
  assert.equal(whole.period.label, '12/01→12/07');
  assert.equal(countInclusiveDays('2026-12-01', '2026-12-07'), 7);
  assert.equal(whole.period.toMs, localDateTimeMs('2026-12-08', '00:00'));

  // 仅修改开始时间：自动进入精确时间模式
  const startOnly = buildCustomPeriod({ startDate: '2026-12-18', endDate: '2026-12-25', startTime: '14:30', endTime: '00:00', now: NOW });
  assert.equal(startOnly.period.precise, true);
  assert.equal(startOnly.period.label, '12/18 14:30→12/25 00:00');
  assert.equal(startOnly.period.fromMs, localDateTimeMs('2026-12-18', '14:30'));
  assert.equal(startOnly.period.toMs, localDateTimeMs('2026-12-25', '00:00'));
  assert.deepEqual(periodToDraft(startOnly.period), {
    startDate: '2026-12-18',
    endDate: '2026-12-25',
    startTime: '14:30',
    endTime: '00:00',
    precise: true,
  });

  // 同日精确时间
  const sameDay = buildCustomPeriod({ startDate: '2026-12-25', endDate: '2026-12-25', startTime: '08:15', endTime: '10:00', now: NOW });
  assert.equal(sameDay.period.precise, true);
  assert.equal(sameDay.period.label, '12/25 08:15→10:00');
  assert.equal(sameDay.period.fromMs, localDateTimeMs('2026-12-25', '08:15'));
  assert.equal(sameDay.period.toMs, localDateTimeMs('2026-12-25', '10:00'));

  // 23:59 覆盖到当天最后一毫秒且回填仍为 23:59
  const end2359 = buildCustomPeriod({ startDate: '2026-12-24', endDate: '2026-12-24', startTime: '09:00', endTime: '23:59', now: NOW });
  assert.equal(end2359.period.toMs, localDateTimeMs('2026-12-24', '23:59') + 59_999);
  assert.deepEqual(periodToDraft(end2359.period), {
    startDate: '2026-12-24',
    endDate: '2026-12-24',
    startTime: '09:00',
    endTime: '23:59',
    precise: true,
  });
});

test('resolvePeriodDateBounds maps half-open midnight end to exact inclusive date without leaking next day', () => {
  const { period } = buildCustomPeriod({ startDate: '2026-12-01', endDate: '2026-12-07', now: NOW });
  const bounds = resolvePeriodDateBounds(period, NOW);
  assert.deepEqual(bounds, {
    startDate: '2026-12-01',
    endDate: '2026-12-07',
    fromMs: localDateTimeMs('2026-12-01', '00:00'),
    toMs: localDateTimeMs('2026-12-08', '00:00'),
  });

  // 今天选定全天时，toMs 自动收敛到当前时刻，不会伸向未来
  const { period: today } = buildCustomPeriod({ startDate: '2026-12-25', endDate: '2026-12-25', now: NOW });
  const todayBounds = resolvePeriodDateBounds(today, NOW);
  assert.equal(todayBounds.startDate, '2026-12-25');
  assert.equal(todayBounds.endDate, '2026-12-25');
  assert.equal(todayBounds.toMs, NOW);
});

test('cross-year labels and waste-cycle periods round-trip cleanly', () => {
  const crossYear = buildCustomPeriod({ startDate: '2025-12-28', endDate: '2026-01-03', now: NOW });
  assert.equal(crossYear.period.label, '2025/12/28→2026/01/03');
  assert.equal(formatPeriodTooltip(crossYear.period), '2025-12-28 → 2026-01-03');

  const { period } = buildCustomPeriod({ startDate: '2026-12-10', endDate: '2026-12-15', now: NOW });
  assert.deepEqual(periodToDraft(period), {
    startDate: '2026-12-10',
    endDate: '2026-12-15',
    startTime: '00:00',
    endTime: '00:00',
    precise: false,
  });

  // 浪费视图右键产生的精确时间戳周期
  const wastePeriod = {
    fromMs: localDateTimeMs('2026-12-11', '14:30'),
    toMs: localDateTimeMs('2026-12-18', '14:30'),
    precise: true,
    source: 'waste',
    label: formatExactPeriodLabel(localDateTimeMs('2026-12-11', '14:30'), localDateTimeMs('2026-12-18', '14:30'), { now: NOW }),
  };
  assert.equal(wastePeriod.label, '12/11 14:30→12/18 14:30');
  assert.deepEqual(periodToDraft(wastePeriod), {
    startDate: '2026-12-11',
    endDate: '2026-12-18',
    startTime: '14:30',
    endTime: '14:30',
    precise: true,
  });
  assert.equal(formatPeriodTooltip(wastePeriod), '2026-12-11 14:30 → 2026-12-18 14:30');

  assert.equal(
    formatExactPeriodLabel(localDateTimeMs('2026-12-18', '18:00'), NOW, { ongoing: true, now: NOW }),
    '12/18 18:00→至今',
  );
});

test('validation rejects reversed times, future starts, and overly long spans', () => {
  assert.match(buildCustomPeriod({
    startDate: '2026-12-25', endDate: '2026-12-25', startTime: '10:00', endTime: '09:00', now: NOW,
  }).error, /开始时间需早于结束时间/);

  assert.match(buildCustomPeriod({
    startDate: '2026-12-26', endDate: '2026-12-27', now: NOW,
  }).error, /不能晚于今天/);

  assert.match(buildCustomPeriod({
    startDate: '2024-01-01', endDate: '2026-12-25', now: NOW,
  }).error, /最多选择 800 天/);
});

test('buildCalendarMonth renders only current-month days with leading Monday-aligned blanks', () => {
  // 2026-12-01 是星期二，首格 1 个空位 + 31 天，末尾不含次月日期
  const dec = buildCalendarMonth(2026, 12);
  assert.equal(dec.length, 32);
  assert.equal(dec[0], null);
  assert.deepEqual(dec[1], { date: '2026-12-01', day: 1 });
  assert.deepEqual(dec.at(-1), { date: '2026-12-31', day: 31 });

  // 2026-11-01 是星期日，首格 6 个空位 + 30 天，末尾不含 12 月
  const nov = buildCalendarMonth(2026, 11);
  assert.equal(nov.length, 36);
  assert.equal(nov.slice(0, 6).every((item) => item === null), true);
  assert.deepEqual(nov[6], { date: '2026-11-01', day: 1 });
  assert.deepEqual(nov.at(-1), { date: '2026-11-30', day: 30 });
});
