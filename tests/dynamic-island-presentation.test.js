import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isMacPlatform,
  resolveClientWidgetPresentation,
  pickIslandWindows,
  pickRingMeters,
  meterPercentage,
  formatIslandAmount,
  formatIslandResetCompact,
  formatIslandMeterSubtext,
  islandAccountSummary,
} from '../src/dynamic-island/presentation.js';

test('平台判断与展现形式解析：macOS 默认灵动岛并支持切换浮窗，Windows / Linux 恒为浮窗', () => {
  assert.equal(isMacPlatform('darwin'), true);
  assert.equal(isMacPlatform('win32'), false);
  assert.equal(isMacPlatform('linux'), false);

  assert.equal(resolveClientWidgetPresentation({}, 'darwin'), 'island');
  assert.equal(resolveClientWidgetPresentation({ widgetPresentation: 'island' }, 'darwin'), 'island');
  assert.equal(resolveClientWidgetPresentation({ widgetPresentation: 'floating' }, 'darwin'), 'floating');

  assert.equal(resolveClientWidgetPresentation({}, 'win32'), 'floating');
  assert.equal(resolveClientWidgetPresentation({ widgetPresentation: 'island' }, 'win32'), 'floating');
  assert.equal(resolveClientWidgetPresentation({ widgetPresentation: 'island' }, 'linux'), 'floating');
});

test('pickIslandWindows 遵循自定义浮窗顺序，pickRingMeters 保留核心前 4 环并按外长内短排列', () => {
  const account = {
    widgetWindowOrder: ['weekly', 'five_hour'],
    windows: [
      { key: 'five_hour', remaining: 68, unit: '%' },
      { key: 'weekly', remaining: 42, unit: '%' },
      { key: 'monthly', remaining: 63, unit: '%' },
    ],
  };
  assert.deepEqual(pickIslandWindows(account).map((m) => m.key), ['weekly', 'five_hour', 'monthly']);
  assert.deepEqual(pickRingMeters(account).map((m) => m.key), ['monthly', 'weekly', 'five_hour']);

  const summary = islandAccountSummary(account);
  assert.equal(summary.primary.key, 'weekly');
  assert.equal(summary.secondary.key, 'five_hour');
  assert.equal(summary.unavailable, null);

  // 5 窗口 Antigravity（含动态特例池）：绝不挤掉核心 agy_gemini_5h，外环 7d → 内环 5h
  const agyAccount = {
    windows: [
      { key: 'agy_claudegpt_7d', remaining: 90, unit: '%' },
      { key: 'agy_claudegpt_5h', remaining: 85, unit: '%' },
      { key: 'agy_pool_gemini-4-argon_7d', remaining: 65, unit: '%', label: 'Gemini 4 Argon · 7 天' },
      { key: 'agy_gemini_7d', remaining: 67, unit: '%' },
      { key: 'agy_gemini_5h', remaining: 43, unit: '%' },
    ],
  };
  const agyRings = pickRingMeters(agyAccount).map((m) => m.key);
  assert.equal(agyRings.length, 4);
  assert.equal(agyRings.includes('agy_gemini_5h'), true);
  assert.equal(agyRings.includes('agy_gemini_7d'), true);
  assert.equal(agyRings.at(-1), 'agy_gemini_5h');

  // MiMo 包月 + 包年排序：yearly 排在 monthly 外环
  const mimoAccount = {
    windows: [
      { key: 'monthly', remaining: 50, unit: '%' },
      { key: 'yearly', remaining: 80, unit: '%' },
    ],
  };
  assert.deepEqual(pickRingMeters(mimoAccount).map((m) => m.key), ['yearly', 'monthly']);
});

test('余额与百分比格式化、比例计算、重置倒计时与副文案区分不可用/余额/不刷新', () => {
  const pctMeter = { key: 'five_hour', remaining: 68.4, unit: '%', available: true };
  assert.equal(meterPercentage(pctMeter), 68.4);
  assert.equal(formatIslandAmount(pctMeter), '68%');

  const cnyMeter = { key: 'balance_cny', remaining: 78.2, amount: 78.2, limitAmount: 100, unit: 'CNY', available: true };
  assert.equal(meterPercentage(cnyMeter), 78.2);
  assert.equal(formatIslandAmount(cnyMeter), '¥78.20');

  const unlimBalance = { key: 'balance_usd', remaining: 15, amount: 15, unit: 'USD', available: true };
  assert.equal(meterPercentage(unlimBalance), 100);
  assert.equal(formatIslandAmount(unlimBalance), '$15.00');

  const offMeter = { key: 'five_hour', remaining: 0, unit: '%', available: false };
  assert.equal(meterPercentage(offMeter), 0);
  assert.equal(formatIslandAmount(offMeter), '不可用');

  const now = Date.parse('2026-12-25T10:00:00.000Z');
  assert.equal(formatIslandResetCompact(null, now), '');
  assert.equal(formatIslandResetCompact('2026-12-25T10:25:00.000Z', now), '25m');
  assert.equal(formatIslandResetCompact('2026-12-25T11:42:00.000Z', now), '1h42m');
  assert.equal(formatIslandResetCompact('2026-12-27T14:00:00.000Z', now), '2d4h');

  assert.equal(formatIslandMeterSubtext({ key: 'five_hour', resetAt: '2026-12-25T10:25:00.000Z', unit: '%', available: true }, now), '25m 后重置');
  assert.equal(formatIslandMeterSubtext(offMeter, now), '不可用');
  assert.equal(formatIslandMeterSubtext(cnyMeter, now), '可用余额');
  assert.equal(formatIslandMeterSubtext({ key: 'five_hour', resetAt: null, unit: '%', available: true }, now), '不刷新');
});
