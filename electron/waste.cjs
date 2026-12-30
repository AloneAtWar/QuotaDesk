// 周期浪费档案：检测周期型窗口（周/月额度）的周期结束事件，把周期末状态归档。
// 归档永久保留、不受历史保留时长影响，供「浪费统计」视图使用。
// 这里是纯逻辑（不依赖 electron），方便单元测试；文件读写由 storage.cjs 负责。

const { realQuotaPair } = require('./history.cjs');

const RESET_JITTER_MS = 5 * 60_000; // resetAt 抖动容差：差值 5 分钟内视为同一周期
const RELIABLE_FACTOR = 2;          // 最后观测距重置 ≤ 2×轮询中位间隔 → 记录可信
const FALLBACK_POLL_MS = 5 * 60_000;
const REFILL_EPS = 5;               // 剩余率回升 ≥5 个百分点视为额度回补（重置的必要证据）
const MERGE_TOL_MS = 6 * 60 * 60_000; // 归档合并时「同一周期」的结束时间容差：不同批次扫描的锚点会差几分钟
// 改期后开启的新周期实际时长须达到标称周期的 80% 才算完整周期；被厂商往前改短的不计入统计
const MIN_FULL_CYCLE_RATIO = 0.8;
// 毛刺过滤参数：单/双点 resetAt 串号跳回、以及短时间内假 100% 平台一步精准回落原值
const EARLY_GLITCH_LOOKAHEAD = 2;
const REFILL_GLITCH_WINDOW_MS = 4 * 60 * 60_000;
// 周期档案允许的 kind：只有完整自然周期 natural（且 reliable）参与浪费统计；
// early（提前重置刷新时间的前段）、refill（未改刷新时间中途回满的前/中段）、
// refill_tail（中途回满后跑完原周期剩余时间的尾段）、short（改期后不满标称时长的短周期）均单独成柱、不计入统计
const CYCLE_KINDS = ['natural', 'early', 'refill', 'refill_tail', 'short'];
// Antigravity 的池窗口（含单模型特例池的动态 key）：带 _7d 后缀的都是 7 天周期额度
const AGY_POOL_7D_RE = /^agy_.+_7d$/;
// 周期型窗口（有自然到期边界、可归档浪费）：周 / 月 + Antigravity 的 7 天池
const isCycleWindowKey = (key) => key === 'weekly' || key === 'monthly' || AGY_POOL_7D_RE.test(key);
// 统一统计口径：只有可靠、完整自然结束且非旧版合并回补的记录计入平均与累计
const isCountedCycle = (record) => record?.reliable === true && record?.kind === 'natural' && !record?.refill;

// 兼容数值/纯数字字符串的 epoch 时间戳（如 Z.ai 直接返回毫秒数）：≥1e12 按毫秒，否则按秒
const ts = (value) => {
  if (typeof value === 'number' || (typeof value === 'string' && /^\d{10,13}$/.test(value.trim()))) {
    const n = Number(value);
    return Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : null;
  }
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
};

// 轮询中位间隔：判断记录可信度的基准；点太少时回退 5 分钟
const medianGapMs = (points) => {
  const times = (points || []).map((point) => ts(point.at)).filter(Boolean);
  const gaps = times.slice(1).map((at, index) => at - times[index]).filter((gap) => gap > 0).sort((a, b) => a - b);
  return gaps.length >= 3 ? gaps[Math.floor(gaps.length / 2)] : FALLBACK_POLL_MS;
};

// 相邻两个快照间该窗口是否结束了旧周期；返回 null（同周期）或 { kind, end }
// 判据看 resetAt 的改期 + 剩余率是否回补（重置必然伴随回补）：
// - natural：旧 resetAt 已被两次轮询跨过（含电脑关机断档期间跨过的）且剩余率有回补（或旧值已接近满格，回补不可见）→ 旧周期自然到期，end = 旧 resetAt
// - early：旧 resetAt 还没到期就被改期且剩余率明显回升 → 厂商提前重置刷新时间；
//   真实清零时刻发生在两次轮询之间、观测不到，end ≈ 最后观测时间
// - resetAt 没变（抖动容差内）、或随轮询同步后移（滑动窗口，步长≈轮询间隔）→ 同一周期；
//   例外是「剩余率回补但 resetAt 没变」（Antigravity/Kimi 提前回满而不改刷新时间）——配对层面无法判定，
//   由 extractCycles 前瞻去毛刺后拆成 refill + refill_tail（均不计入统计）
// - 改期但剩余率没有回升：旧时刻已过 → 厂商推迟了重置；旧时刻未到 → 滑动窗口重新锚定。
//   两种情况都没有发生重置，同一周期（如整周没用、resetAt=now+7d 一直滑动的窗口）
// - resetAt 缺失 → 单点无法判定；由 extractCycles 记住最后一个带 resetAt 的快照，恢复后再比对
const detectCycleClose = (prev, curr, prevAt, currAt) => {
  if (!prev || !curr) return null;
  const prevReset = ts(prev.resetAt);
  const currReset = ts(curr.resetAt);
  if (!prevReset || !currReset) return null;
  const delta = currReset - prevReset;
  if (Math.abs(delta) <= RESET_JITTER_MS) return null;
  const prevRemaining = Number(prev.remaining);
  const currRemaining = Number(curr.remaining);
  // 剩余率不可得时无法判回补，退回只看 resetAt 的旧行为
  const refilled = Number.isFinite(prevRemaining) && Number.isFinite(currRemaining)
    ? currRemaining - prevRemaining >= REFILL_EPS : null;
  if (prevReset <= currAt + RESET_JITTER_MS) {
    if (refilled === false && prevRemaining < 100 - REFILL_EPS) return null;
    return { kind: 'natural', end: prevReset };
  }
  if (delta > 0 && delta <= (currAt - prevAt) + RESET_JITTER_MS) return null;
  if (refilled === false) return null;
  return { kind: 'early', end: prevAt };
};

// 归档一条周期记录：end/observedAt 的间隔即失真程度，reliable 在归档时按当时轮询节奏算好
const buildCycleRecord = (windowKey, prev, fromMs, close, medianMs, extra = null) => {
  const pair = realQuotaPair(prev.sample.amount, prev.sample.limit, prev.sample.unit);
  return {
    window: windowKey,
    from: new Date(fromMs).toISOString(),
    end: new Date(close.end).toISOString(),
    kind: close.kind,
    observedAt: new Date(prev.atMs).toISOString(),
    remaining: Number(prev.sample.remaining) || 0,
    amount: pair.amount,
    limit: pair.limit,
    gapMs: Math.max(0, close.end - prev.atMs),
    reliable: close.kind === 'natural' && (close.end - prev.atMs) <= RELIABLE_FACTOR * medianMs,
    ...(extra || {}),
  };
};

// 自然到期周期的起点：按窗口标称周期从结束时刻倒推（周=7天，月=一个日历月，
// Antigravity 的 7 天池与周同长）。不用链式推算（上个周期的 end / 首次观测时间）：
// 首条记录、观测跨过整个周期的跳跃都会让链式起点偏早，出现「21 天的周周期」这类错误区间
const naturalCycleStartMs = (windowKey, endMs) => {
  if (windowKey === 'weekly' || AGY_POOL_7D_RE.test(windowKey)) return endMs - 7 * 86_400_000;
  if (windowKey === 'monthly') {
    const date = new Date(endMs);
    date.setUTCMonth(date.getUTCMonth() - 1);
    return date.getTime();
  }
  return null;
};

// 套餐扩容判断：总量 limit 变大而绝对已用量未减少，剩余率上升并非额度回补
const isLimitUpgrade = (prevSample, currSample) => {
  const prevPair = realQuotaPair(prevSample.amount, prevSample.limit, prevSample.unit);
  const currPair = realQuotaPair(currSample.amount, currSample.limit, currSample.unit);
  if (prevPair.limit == null || currPair.limit == null || prevPair.amount == null || currPair.amount == null) return false;
  if (currPair.limit <= prevPair.limit) return false;
  const prevUsed = prevPair.limit - prevPair.amount;
  const currUsed = currPair.limit - currPair.amount;
  return currUsed >= prevUsed - 1;
};

// 检测 early 跳变是否为短暂单/双点毛刺（如 Antigravity 串号或接口抖动：resetAt 跳走一两点后精准跳回原 resetAt）
const isTransientEarlyGlitch = (entries, index, prev) => {
  const prevReset = prev.resetMs;
  const prevRem = Number(prev.sample.remaining);
  const startAt = entries[index].atMs;
  let seenValid = 0;
  for (let j = index + 1; j < entries.length && seenValid < EARLY_GLITCH_LOOKAHEAD; j += 1) {
    const next = entries[j];
    if (next.atMs - startAt > REFILL_GLITCH_WINDOW_MS) break;
    if (next.resetMs == null) continue;
    seenValid += 1;
    if (Math.abs(next.resetMs - prevReset) <= RESET_JITTER_MS) {
      const nextRem = Number(next.sample.remaining);
      if (!Number.isFinite(prevRem) || !Number.isFinite(nextRem) || nextRem <= prevRem + REFILL_EPS) return true;
    }
  }
  return false;
};

// 前瞻裁决「resetAt 未变但剩余率跃升 ≥REFILL_EPS」的候选：
// - pending：位于历史末尾、尚无后续观测确认，暂不切周期（防实时单点毛刺误切）
// - glitch：单点毛刺（下一点跌回）或短时间假满平台（数小时内保持高位后一步精准跌回原值，如 Copilot 2h 假 100%）
// - confirmed：真回补，切开前段（refill）并标记后续直到原 resetAt 的尾段（refill_tail）
const inspectSameResetRefill = (entries, riseIdx, base) => {
  const rise = entries[riseIdx];
  const baseRem = Number(base.sample.remaining);
  const riseRem = Number(rise.sample.remaining);
  const jump = riseRem - baseRem;

  // 找第一个带有效 remaining 的后续点（1 点毛刺与末尾未决判据）
  let firstIdx = -1;
  for (let j = riseIdx + 1; j < entries.length; j += 1) {
    if (Number.isFinite(Number(entries[j].sample.remaining))) { firstIdx = j; break; }
  }
  if (firstIdx < 0) return { status: 'pending' };

  const first = entries[firstIdx];
  const firstRem = Number(first.sample.remaining);
  // 下一点仍同 resetAt 且跌回回补前附近 → 经典单点毛刺
  if (first.resetMs != null && Math.abs(first.resetMs - base.resetMs) <= RESET_JITTER_MS && firstRem - baseRem < REFILL_EPS) {
    return { status: 'glitch', skipUntil: riseIdx };
  }

  // 多点短暂假满平台检测（如连续 2 小时假 100%、随后一步精确跌回原值 87.4%）：
  // 期间保持在跃升后的平台高位（未逐步消费），并在短窗口内一步回落到原值 ±1 个百分点内
  let prevPlateauRem = riseRem;
  for (let k = riseIdx + 1; k < entries.length; k += 1) {
    const curr = entries[k];
    if (curr.atMs - rise.atMs > REFILL_GLITCH_WINDOW_MS) break;
    if (curr.resetMs != null && Math.abs(curr.resetMs - base.resetMs) > RESET_JITTER_MS) break;
    const remK = Number(curr.sample.remaining);
    if (!Number.isFinite(remK)) continue;
    if (Math.abs(remK - baseRem) <= 1 && prevPlateauRem - remK >= jump * 0.85) {
      return { status: 'glitch', skipUntil: k - 1 };
    }
    if (remK < riseRem - 1) break; // 已开始正常逐步消耗，非假满平台
    prevPlateauRem = remK;
  }

  return { status: 'confirmed' };
};

// 从历史快照提取某账号的周期档案（回填与增量共用：每次全量扫描，靠 mergeCycles 去重）
// 规则：
// - 只有「完整跑满周期」才以 kind='natural' 计入浪费统计。
// - 提前回满 + resetAt 变了（重置刷新时间）：前一段归档为 early（不计入），后一段以新周期起算；
//   若后一段完整跑满（实际时长 ≥ 标称周期 80%）且自然到期则记 natural 正常计入，若被改短不足 80% 则记 short（不计入）。
// - 提前回满/回补 + resetAt 没变（未重置刷新时间）：每次回满各自切出一根 refill 柱，
//   最后跑到原定 resetAt 结束的剩余段记为 refill_tail 柱；这几根非完整段分开展示、均不计入统计。
// - resetAt 暂时缺失：记住最后一个带 resetAt 的快照，恢复后再比对；若直到末尾都未恢复则认定周期结束。
const extractCycles = (points, windowKeys) => {
  const median = medianGapMs(points);
  const records = [];
  for (const key of windowKeys || []) {
    const entries = [];
    for (const point of points || []) {
      const sample = point.windows?.[key];
      const atMs = ts(point.at);
      if (!sample || !atMs) continue;
      entries.push({ sample, atMs, resetMs: ts(sample.resetAt) });
    }
    if (!entries.length) continue;

    let prev = null;            // 最后一个带有效 resetAt 的快照
    let lastSeenAtMs = null;    // 该窗口最后一个有数据的快照时间（含 resetAt 缺失）
    let sawMissing = false;     // prev 之后是否出现过 resetAt 缺失的点
    let cycleFromMs = null;
    // 当前周期段的起点来源：initial（历史首段）/ natural（正常到期新开）/ early（resetAt 改期新开）/ refill（未改 resetAt 中途回满后余段）
    let cycleOrigin = 'initial';

    // 锚定自然/首段的真实起点：若空闲滑动期拉早了 cycleFromMs，收敛到标称起点
    const anchorStartMs = (endRefMs, lastAtMs) => {
      const fallback = cycleFromMs ?? lastAtMs;
      if (cycleOrigin !== 'initial' && cycleOrigin !== 'natural') return fallback;
      const nominal = endRefMs != null ? naturalCycleStartMs(key, endRefMs) : null;
      return nominal != null && nominal <= lastAtMs ? nominal : fallback;
    };

    const closeNatural = (last, endMs) => {
      const fallbackFromMs = cycleFromMs ?? last.atMs;
      if (cycleOrigin === 'refill') {
        records.push(buildCycleRecord(key, last, fallbackFromMs, { kind: 'refill_tail', end: endMs }, median));
        return;
      }
      const nominalStart = naturalCycleStartMs(key, endMs);
      if (cycleOrigin === 'early') {
        const nominalMs = nominalStart != null ? endMs - nominalStart : null;
        const actualMs = endMs - fallbackFromMs;
        if (nominalMs != null && actualMs < nominalMs * MIN_FULL_CYCLE_RATIO) {
          records.push(buildCycleRecord(key, last, fallbackFromMs, { kind: 'short', end: endMs }, median));
          return;
        }
        // 改期后开启了完整新周期（如 resetAt=now+7d）；若之后空闲滑动拉长了周期，起点收敛到标称起点
        const startMs = nominalStart != null && fallbackFromMs < nominalStart ? nominalStart : fallbackFromMs;
        records.push(buildCycleRecord(key, last, startMs, { kind: 'natural', end: endMs }, median));
        return;
      }
      const startMs = nominalStart ?? fallbackFromMs;
      records.push(buildCycleRecord(key, last, startMs, { kind: 'natural', end: endMs }, median));
    };

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const { sample, atMs, resetMs } = entry;
      lastSeenAtMs = atMs;
      if (resetMs == null) { if (prev) sawMissing = true; continue; }
      if (!prev) { prev = entry; cycleFromMs = atMs; cycleOrigin = 'initial'; continue; }

      const close = detectCycleClose(prev.sample, sample, prev.atMs, atMs);
      if (close) {
        if (close.kind === 'early' && isTransientEarlyGlitch(entries, i, prev)) {
          // 单/双点 resetAt 异常跳变后迅速跳回原周期，直接忽略该异常点
          continue;
        }
        if (close.kind === 'natural') {
          closeNatural(prev, close.end);
          cycleFromMs = close.end;
          cycleOrigin = 'natural';
        } else {
          // early：resetAt 变了，前一段记 early 不计入；新段以当前观测起算，后续完整自然到期即计入
          const startMs = cycleOrigin === 'initial' || cycleOrigin === 'natural'
            ? (() => {
              const nominal = naturalCycleStartMs(key, prev.resetMs);
              return nominal != null && nominal > (cycleFromMs ?? prev.atMs) && nominal <= prev.atMs
                ? nominal : (cycleFromMs ?? prev.atMs);
            })()
            : (cycleFromMs ?? prev.atMs);
          records.push(buildCycleRecord(key, prev, startMs, close, median));
          cycleFromMs = atMs;
          cycleOrigin = 'early';
        }
        sawMissing = false;
        prev = entry;
        continue;
      }

      // 同 resetAt 下的额度跃升（仅周期型窗口）：去毛刺后拆成 refill 前段，并标记后续为 refill_tail 余段
      if (isCycleWindowKey(key)
        && Math.abs(resetMs - prev.resetMs) <= RESET_JITTER_MS
        && Number.isFinite(Number(prev.sample.remaining)) && Number.isFinite(Number(sample.remaining))
        && Number(sample.remaining) - Number(prev.sample.remaining) >= REFILL_EPS
        && !isLimitUpgrade(prev.sample, sample)) {
        const verdict = inspectSameResetRefill(entries, i, prev);
        if (verdict.status === 'pending') {
          // 末尾尚无下一点确认：保持基线不动，等下一次轮询裁决
          sawMissing = false;
          continue;
        }
        if (verdict.status === 'glitch') {
          i = verdict.skipUntil;
          sawMissing = false;
          continue;
        }
        // 已确认真回补：切出当前段（refill，不计入），并以回补时刻开启同周期余段（refill_tail 候选）
        const startMs = anchorStartMs(prev.resetMs, prev.atMs);
        records.push(buildCycleRecord(key, prev, startMs, { kind: 'refill', end: prev.atMs }, median, {
          refillAt: new Date(atMs).toISOString(),
          refillTo: Number(sample.remaining) || 0,
          resetAt: new Date(prev.resetMs).toISOString(),
        }));
        cycleFromMs = atMs;
        cycleOrigin = 'refill';
        sawMissing = false;
        prev = entry;
        continue;
      }

      sawMissing = false;
      prev = entry;
    }

    // resetAt 消失后一直没恢复：归档一次周期结束。end 的取法与恢复后桥接判定一致，日后恢复不会重复归档
    if (prev && sawMissing) {
      if (prev.resetMs <= lastSeenAtMs + RESET_JITTER_MS) {
        closeNatural(prev, prev.resetMs);
      } else {
        records.push(buildCycleRecord(key, prev, cycleFromMs ?? prev.atMs, { kind: 'early', end: prev.atMs }, median));
      }
    }
  }
  return records.sort((a, b) => a.end.localeCompare(b.end));
};

// 合并已有档案与新提取的记录（每次全量扫描调用）：
// - 旧记录按 窗口+类型+相近结束时间 匹配新记录，匹配到就用新记录覆盖——
//   全量历史算出的 from/reliable 更准，且不同批次扫描的 end 锚点会差几分钟，按精确值去重会留下重复
// - 例外：旧记录可靠（且非旧版合并回补口径）而新提取失真时不覆盖。永久保留模式下超过 30 天的历史已降采样为
//   每小时一点，重提取的观测点只能落在整点附近，gap 被拉长到接近一小时，reliable 判据
//   （≤2×当前轮询中位间隔）必然不满足；可靠档案只应被同样可靠的重算更新，否则当时按
//   全分辨率归档的记录会在越过降采样线后被改写成失真记录
// - 落在本次历史覆盖范围内的旧记录若新链条里没有对应 → 旧算法的误报或旧版合并回补记录，丢弃；
//   覆盖范围之前的历史已裁剪或来自导入，无法重算，原样保留
const mergeCycles = (existing, extracted, coveredFromMs = null) => {
  const fresh = extracted || [];
  const nearMatch = (record) => {
    const end = Date.parse(record.end);
    if (!Number.isFinite(end)) return null;
    return fresh.find((item) => item.window === record.window && item.kind === record.kind
      && Math.abs(Date.parse(item.end) - end) <= MERGE_TOL_MS) || null;
  };
  const downgraded = new Set(); // 被旧可靠记录压制的新提取记录，不再进入档案
  const kept = (existing || []).filter((record) => {
    const match = nearMatch(record);
    if (match) {
      // 旧版带 refill 合并口径的记录（如多点毛刺误判）一律允许被新提取覆盖，不做防降级锁死
      const keepOld = record.reliable === true && !record.refill && match.reliable !== true;
      if (keepOld) downgraded.add(match);
      return keepOld;
    }
    const observed = Date.parse(record.observedAt);
    return !(coveredFromMs != null && Number.isFinite(observed) && observed >= coveredFromMs);
  });
  return [...kept, ...fresh.filter((record) => !downgraded.has(record))]
    .sort((a, b) => a.end.localeCompare(b.end));
};

// 读取档案时清洗：同一 窗口+类型 结束时间相近的重复记录（早期只增不覆盖的合并留下的）
// 合并为一条，保留更可信的（reliable 优先，观测点更晚的 end 锚点更准），
// natural 记录的起点只把早于标称周期的链式漂移修正回来——紧跟提前重置的新周期
// from 晚于标称起点时保留不动
const dedupeCycles = (cycles) => {
  const list = (cycles || []).slice().sort((a, b) => a.end.localeCompare(b.end) || a.kind.localeCompare(b.kind));
  const out = [];
  for (const record of list) {
    const end = Date.parse(record.end);
    const last = out[out.length - 1];
    if (last && last.window === record.window && last.kind === record.kind && Number.isFinite(end)
      && Math.abs(end - Date.parse(last.end)) <= MERGE_TOL_MS) {
      if (preferCycle(record, last)) out[out.length - 1] = record;
      continue;
    }
    out.push(record);
  }
  return out.map((record) => {
    if (record.kind !== 'natural') return record;
    const end = Date.parse(record.end);
    const start = Number.isFinite(end) ? naturalCycleStartMs(record.window, end) : null;
    if (start == null) return record;
    const fromMs = Date.parse(record.from);
    return Number.isFinite(fromMs) && fromMs >= start ? record : { ...record, from: new Date(start).toISOString() };
  });
};

const preferCycle = (candidate, current) => {
  // 新口径无合并 refill 附注的记录优先于同时间旧版合并记录
  if (Boolean(candidate.refill) !== Boolean(current.refill)) return !candidate.refill;
  if (candidate.reliable === true && current.reliable !== true) return true;
  if (current.reliable === true && candidate.reliable !== true) return false;
  return (Date.parse(candidate.observedAt || '') || 0) >= (Date.parse(current.observedAt || '') || 0);
};

// 幽灵档案清理：旧版算法的「剩余率突升兜底」给同一次重置重复归档 early+natural 两条记录，
// 二者共享同一个 observedAt（周期最后一次观测点）。这种 early 是误报，删除只留 natural；
// 真实的提前重置不会与 natural 共享观测点（改期后的旧 resetAt 永远不会被跨过），不受影响。
const purgeGhostCycles = (cycles) => {
  const list = cycles || [];
  const naturalObserved = new Set(list.filter((record) => record.kind === 'natural').map((record) => record.observedAt));
  if (!naturalObserved.size) return list;
  return list.filter((record) => !(record.kind === 'early' && naturalObserved.has(record.observedAt)));
};

// 浪费统计聚合：只有「可靠 + 完整自然到期」的周期计入平均与累计；失真/提前重置/中途回满及余段只展示不统计
const computeWasteStats = (cycles, windowKey) => {
  const list = (cycles || []).filter((record) => record.window === windowKey);
  const good = list.filter(isCountedCycle);
  const sum = good.reduce((total, record) => total + record.remaining, 0);
  return {
    cycles: list.length,
    reliable: good.length,
    excluded: list.length - good.length,
    avgWaste: good.length ? sum / good.length : null,
    totalWaste: sum / 100, // 折算成「几倍单周期总额度」
  };
};

// 统计口径匹配：weekly 过滤档把所有 7 天池周期一并计入（它们本质是周额度），
// monthly 精确匹配。渲染端 src/waste-statistics.js 的同名函数保持一致
const matchesWasteWindowKey = (cycleWindow, filterKey) => (filterKey === 'weekly'
  ? cycleWindow === 'weekly' || AGY_POOL_7D_RE.test(cycleWindow)
  : cycleWindow === filterKey);

// 厂商可统计窗口：预设了 wasteWindows 用预设（用户显式选择，含空数组=不做统计）；
// 否则默认取周期类型的窗口 = 配置窗口 ∪ 账号实际出现的周期键。trackedKeys 让
// Antigravity 的动态特例池（agy_pool_*_7d，不在静态配置里）也自动纳入统计
const resolveWasteWindows = (requestConfig, trackedKeys = null) => {
  if (Array.isArray(requestConfig?.wasteWindows)) return requestConfig.wasteWindows;
  const configured = (requestConfig?.windows || []).filter(isCycleWindowKey);
  const tracked = (trackedKeys || []).filter(isCycleWindowKey);
  return [...new Set([...configured, ...tracked])];
};

// v0.6.18–0.7.0 的一次性修复（纯逻辑）：当时的 mergeCycles 把越过降采样线（30 天）的
// 可靠档案改写成了失真记录——历史降采样为每小时一点后重提取，观测点只能落在整点附近，
// gap 被拉长到约一小时。每个每日快照 / 滚动 .bak 都是改写前的完好档案：用其中
// 「同窗口 + 同类型 + 相近结束时间」的可靠记录替换当前失真的记录，恢复当时的观测点、
// 剩余率与 reliable。只升不降：当前可靠的记录不动；快照里没有可靠对照的失真记录
// （如重置前长期断档观测到的）本来就失真，保持原样。候选多条时取 gap 最小的一条。
const repairDowngradedCycles = (current, backups) => {
  const next = {};
  const repaired = [];
  for (const [accountId, records] of Object.entries(current || {})) {
    const candidates = [];
    for (const source of backups || []) candidates.push(...(source?.[accountId] || []));
    next[accountId] = (records || []).map((record) => {
      if (record.reliable === true) return record;
      const end = Date.parse(record.end);
      if (!Number.isFinite(end)) return record;
      const match = candidates
        .filter((item) => item.reliable === true && item.window === record.window && item.kind === record.kind
          && Number.isFinite(Date.parse(item.end)) && Math.abs(Date.parse(item.end) - end) <= MERGE_TOL_MS)
        .sort((a, b) => (Number(a.gapMs) || Infinity) - (Number(b.gapMs) || Infinity)
          || (Date.parse(b.observedAt) || 0) - (Date.parse(a.observedAt) || 0))[0];
      if (!match) return record;
      repaired.push({ accountId, window: record.window, kind: record.kind, end: record.end, observedAt: match.observedAt });
      return { ...match };
    });
  }
  return { cycles: next, repaired };
};

module.exports = { medianGapMs, detectCycleClose, extractCycles, mergeCycles, dedupeCycles, purgeGhostCycles, computeWasteStats, resolveWasteWindows, matchesWasteWindowKey, naturalCycleStartMs, repairDowngradedCycles, isCycleWindowKey, isCountedCycle, CYCLE_KINDS, AGY_POOL_7D_RE, RESET_JITTER_MS, RELIABLE_FACTOR, REFILL_EPS, MERGE_TOL_MS, MIN_FULL_CYCLE_RATIO };
