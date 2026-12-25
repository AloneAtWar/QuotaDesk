import { Component, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronUp, CircleStop, ExternalLink, Pin, Plus, RefreshCw } from 'lucide-react';
import { initialAccounts, providerCatalog } from '../data';
import { getUpcomingRefreshItems } from '../upcoming-refresh';
import {
  ISLAND_RING_COLORS,
  formatIslandAmount,
  formatIslandMeterSubtext,
  formatIslandResetCompact,
  islandAccountSummary,
  islandMeterLabel,
  islandMeterShort,
  meterPercentage,
  pickRingMeters,
} from './presentation';
import './dynamic-island.css';

const DEFAULT_NOTCHED_LAYOUT = {
  mode: 'notched',
  hasNotch: true,
  notchWidth: 184,
  notchHeight: 34,
  compactWidth: 392,
  wingWidth: 104,
  expandedWidth: 468,
  notchCenterInWindow: 280,
};

const DEFAULT_PILL_LAYOUT = {
  mode: 'pill',
  hasNotch: false,
  notchWidth: 0,
  notchHeight: 36,
  compactWidth: 292,
  wingWidth: 146,
  expandedWidth: 468,
  notchCenterInWindow: 280,
};

// 灵动岛专属错误兜底：渲染异常时立刻释放穿透并保持全透明，绝不在 screen-saver 层留下无法点击的实色弹窗
export class IslandErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error) {
    console.error('[Quota Desk Island] render error:', error);
    window.quotaDesk?.setIslandMousePassthrough?.(true);
    window.quotaDesk?.setIslandExpanded?.(false, { pinned: false })?.catch?.(() => {});
  }
  render() {
    if (this.state.failed) return <div className="island-window-root" />;
    return this.props.children;
  }
}

function MiniLogo({ provider }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [provider?.logo]);
  return (
    <span className={`provider-logo ${provider?.tone || 'slate'} xs`} aria-hidden="true">
      {provider?.logo && !failed
        ? <img src={provider.logo} alt="" onError={() => setFailed(true)} />
        : (provider?.monogram || '?')}
    </span>
  );
}

function MiniProgressRing({ pct }) {
  const radius = 7.5;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const offset = circumference * (1 - clamped / 100);
  return (
    <svg className="island-mini-ring" viewBox="0 0 20 20" aria-hidden="true">
      <circle className="track" cx="10" cy="10" r={radius} />
      <circle
        className="fill"
        cx="10"
        cy="10"
        r={radius}
        strokeDasharray={circumference.toFixed(1)}
        strokeDashoffset={offset.toFixed(1)}
      />
    </svg>
  );
}

const formatCheckedShort = (iso, now) => {
  if (!iso) return '等待同步';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '等待同步';
  const minutes = Math.max(0, Math.floor((now - ts) / 60_000));
  if (minutes < 1) return '刚刚更新';
  if (minutes < 60) return `${minutes} 分钟前更新`;
  return `${Math.floor(minutes / 60)} 小时前更新`;
};

export function DynamicIslandSettingsPreview({ account, provider }) {
  const { primary } = islandAccountSummary(account);
  const pct = meterPercentage(primary);
  return (
    <div className="island-settings-preview" aria-label="灵动岛样式预览">
      <div className="island-settings-bar">
        <span className="island-settings-wing">
          <MiniLogo provider={provider} />
          <span className="island-account-name">{account?.name || 'Quota Desk'}</span>
        </span>
        <span className="island-settings-camera" aria-hidden="true"><i /></span>
        <span className="island-settings-wing right">
          {primary ? (
            <>
              <span className="island-cycle-label">{islandMeterShort(primary)}</span>
              <span className={`island-cycle-value ${primary.available === false ? 'off' : ''}`}>
                {formatIslandAmount(primary)}
              </span>
              <MiniProgressRing pct={pct} />
            </>
          ) : (
            <span className="island-cycle-label">待同步</span>
          )}
        </span>
      </div>
      <span className="island-settings-hint">贴合顶部刘海双翼 · 点击展开明细 · 滚轮切换账号</span>
    </div>
  );
}

export default function DynamicIslandApp() {
  const bridge = window.quotaDesk;
  const initialPreviewLayout = useMemo(() => {
    const notchParam = new URLSearchParams(window.location.search).get('notch');
    return notchParam === '0' ? DEFAULT_PILL_LAYOUT : DEFAULT_NOTCHED_LAYOUT;
  }, []);

  const [accounts, setAccounts] = useState(bridge ? null : initialAccounts);
  const [providers, setProviders] = useState(providerCatalog);
  const [settings, setSettings] = useState({});
  const [lastSync, setLastSync] = useState(null);
  const [layout, setLayout] = useState(initialPreviewLayout);
  const [selectedAccountId, setSelectedAccountId] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [windowVisible, setWindowVisible] = useState(true);
  const [view, setView] = useState('focus');
  const [hoveredKey, setHoveredKey] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [rollAnim, setRollAnim] = useState({ seq: 0, dir: 1 });
  const [now, setNow] = useState(() => Date.now());

  const shellRef = useRef(null);
  const lastWheelAtRef = useRef(0);
  const wheelAccumRef = useRef({ delta: 0, lastEventAt: 0, lastSwitchAt: 0 });
  const lastPointerRef = useRef(null);
  const passthroughRef = useRef(true);

  const syncPassthrough = useCallback((nextPassthrough) => {
    const value = Boolean(nextPassthrough);
    if (passthroughRef.current === value) return;
    passthroughRef.current = value;
    bridge?.setIslandMousePassthrough?.(value);
  }, [bridge]);

  const hitTestPointer = useCallback((point) => {
    const el = shellRef.current;
    if (!el || !point) return false;
    const rect = el.getBoundingClientRect();
    const pad = 2;
    return point.x >= rect.left - pad
      && point.x <= rect.right + pad
      && point.y >= rect.top - pad
      && point.y <= rect.bottom + pad;
  }, []);

  useEffect(() => {
    if (!bridge) return undefined;
    let active = true;
    bridge.loadState().then((state) => {
      if (!active || !state) return;
      setAccounts(state.accounts || []);
      if (state.providers?.length) setProviders(state.providers);
      if (state.settings) setSettings(state.settings);
      if (state.lastSync) setLastSync(state.lastSync);
    }).catch(() => {});

    bridge.getIslandLayout?.().then((nextLayout) => {
      if (active && nextLayout) setLayout(nextLayout);
    }).catch(() => {});

    const unsubState = bridge.onStateUpdated?.((state) => {
      setAccounts(state.accounts || []);
      if (state.providers?.length) setProviders(state.providers);
      if (state.settings) setSettings(state.settings);
      if (state.lastSync) setLastSync(state.lastSync);
    });
    const unsubLayout = bridge.onIslandLayout?.((nextLayout) => {
      if (nextLayout) setLayout(nextLayout);
    });
    const unsubCollapse = bridge.onIslandCollapse?.(() => {
      setExpanded(false);
      setPinned(false);
      setHoveredKey(null);
      syncPassthrough(true);
    });
    const unsubVisibility = bridge.onIslandVisibility?.((visible) => {
      setWindowVisible(Boolean(visible));
    });
    return () => {
      active = false;
      unsubState?.();
      unsubLayout?.();
      unsubCollapse?.();
      unsubVisibility?.();
    };
  }, [bridge, syncPassthrough]);

  // 定时刷新倒计时显示（隐藏时暂停以省电）
  useEffect(() => {
    if (!windowVisible) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [windowVisible]);

  // 透明窗口鼠标穿透控制：仅指针落在实体灵动岛边界内时接收点击/滚轮，其余区域穿透到底层菜单栏和应用
  useEffect(() => {
    if (!bridge?.setIslandMousePassthrough) return undefined;
    bridge.setIslandMousePassthrough(true);
    passthroughRef.current = true;

    const handleMouseMove = (event) => {
      const point = { x: event.clientX, y: event.clientY };
      lastPointerRef.current = point;
      syncPassthrough(!hitTestPointer(point));
    };
    const handleMouseLeave = () => {
      lastPointerRef.current = null;
      syncPassthrough(true);
    };

    window.addEventListener('mousemove', handleMouseMove, { passive: true });
    document.addEventListener('mouseleave', handleMouseLeave);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseleave', handleMouseLeave);
      bridge.setIslandMousePassthrough(true);
    };
  }, [bridge, hitTestPointer, syncPassthrough]);

  const activeAccounts = useMemo(
    () => (accounts || []).filter((item) => !item.disabled),
    [accounts],
  );
  const activeCount = activeAccounts.length;
  const currentIndex = useMemo(() => {
    if (activeCount === 0) return -1;
    if (selectedAccountId) {
      const found = activeAccounts.findIndex((item) => item.id === selectedAccountId);
      if (found >= 0) return found;
    }
    return 0;
  }, [activeAccounts, activeCount, selectedAccountId]);
  const currentAccount = currentIndex >= 0 ? activeAccounts[currentIndex] : null;
  const currentProvider = providers.find((item) => item.id === currentAccount?.providerId);

  const cycleAccount = useCallback((direction) => {
    if (activeCount <= 1) return;
    lastWheelAtRef.current = Date.now();
    if (settings.widgetSwitchAnimation !== false) {
      setRollAnim((prev) => ({ seq: prev.seq + 1, dir: direction }));
    }
    const baseIdx = currentIndex >= 0 ? currentIndex : 0;
    const nextAccount = activeAccounts[(baseIdx + direction + activeCount) % activeCount];
    if (nextAccount) setSelectedAccountId(nextAccount.id);
  }, [activeAccounts, activeCount, currentIndex, settings.widgetSwitchAnimation]);

  // 自动轮换账号：展开阅读或窗口隐藏时暂停，收起可见后恢复
  useEffect(() => {
    if (!windowVisible || expanded || settings.widgetAutoScroll === false || activeCount <= 1) return undefined;
    const timer = setInterval(() => {
      if (document.hidden || Date.now() - lastWheelAtRef.current < 10_000) return;
      if (settings.widgetSwitchAnimation !== false) {
        setRollAnim((prev) => ({ seq: prev.seq + 1, dir: 1 }));
      }
      setSelectedAccountId((prevId) => {
        const idx = prevId ? activeAccounts.findIndex((item) => item.id === prevId) : 0;
        const safeIdx = idx >= 0 ? idx : 0;
        return activeAccounts[(safeIdx + 1) % activeCount]?.id ?? null;
      });
    }, 6000);
    return () => clearInterval(timer);
  }, [windowVisible, expanded, settings.widgetAutoScroll, settings.widgetSwitchAnimation, activeAccounts, activeCount]);

  // 原生非 passive 滚轮监听：对 MacBook 触控板惯性滚轮做位移累加与 260ms 节流，避免一次轻扫狂切十几个账号
  useEffect(() => {
    const el = shellRef.current;
    if (!el) return undefined;
    const onWheel = (event) => {
      if (expanded || activeCount <= 1) return;
      if (Math.abs(event.deltaY) < 1) return;
      event.preventDefault();
      const nowMs = Date.now();
      const state = wheelAccumRef.current;
      if (nowMs - state.lastEventAt > 180) state.delta = 0;
      state.lastEventAt = nowMs;
      if (nowMs - state.lastSwitchAt < 260) return;
      state.delta += event.deltaY;
      if (Math.abs(state.delta) >= 36) {
        const dir = state.delta > 0 ? 1 : -1;
        state.delta = 0;
        state.lastSwitchAt = nowMs;
        cycleAccount(dir);
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [expanded, activeCount, cycleAccount]);

  const setExpandedRemote = useCallback((nextExpanded, nextPinned = false) => {
    setExpanded(nextExpanded);
    setPinned(nextExpanded && nextPinned);
    if (!nextExpanded) {
      setHoveredKey(null);
      // 收起瞬间按收起态实体矩形（含 X/Y 边界）与主进程同步判断，避免外侧双翼上按 Esc 导致 passthroughRef 失同步
      const centerX = layout.notchCenterInWindow || 280;
      const compactHalfW = (layout.compactWidth || (layout.mode === 'pill' ? 292 : 392)) / 2 + 2;
      const compactH = (layout.mode === 'pill' ? 36 : (layout.notchHeight || 34)) + 2;
      const pointer = lastPointerRef.current;
      const insideCompact = Boolean(
        pointer
        && pointer.x >= centerX - compactHalfW
        && pointer.x <= centerX + compactHalfW
        && pointer.y >= -2
        && pointer.y <= compactH,
      );
      if (!insideCompact) syncPassthrough(true);
    }
    bridge?.setIslandExpanded?.(nextExpanded, { pinned: nextExpanded && nextPinned })?.catch?.(() => {});
  }, [bridge, layout.compactWidth, layout.mode, layout.notchCenterInWindow, layout.notchHeight, syncPassthrough]);

  // 展开状态下支持 Esc 收起
  useEffect(() => {
    if (!expanded) return undefined;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setExpandedRemote(false, false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [expanded, setExpandedRemote]);

  const handleShellTransitionEnd = (event) => {
    if (event.target !== shellRef.current) return;
    if (!expanded && lastPointerRef.current) {
      syncPassthrough(!hitTestPointer(lastPointerRef.current));
    }
  };

  const handleCompactClick = () => {
    // 严格遵守“点击才展开”
    if (!expanded) {
      if (activeCount === 0) {
        bridge?.openMainWindow?.();
        return;
      }
      setExpandedRemote(true, false);
    }
  };

  const handleRefresh = async (event) => {
    event.stopPropagation();
    if (refreshing) return;
    setRefreshing(true);
    try {
      const next = await bridge?.pollAll?.();
      if (next?.accounts) setAccounts(next.accounts);
      if (next?.lastSync) setLastSync(next.lastSync);
    } catch {
      /* 错误状态会经 state:updated 反映在账号上 */
    } finally {
      setRefreshing(false);
    }
  };

  const handleTogglePin = (event) => {
    event.stopPropagation();
    setExpandedRemote(true, !pinned);
  };

  const handleCollapse = (event) => {
    event.stopPropagation();
    setExpandedRemote(false, false);
  };

  const handleOpenMain = (event) => {
    event.stopPropagation();
    bridge?.openMainWindow?.();
  };

  const isPill = layout.mode === 'pill';
  const summary = useMemo(() => islandAccountSummary(currentAccount), [currentAccount]);
  const ringMeters = useMemo(() => pickRingMeters(currentAccount), [currentAccount]);
  const ringColorByKey = useMemo(() => {
    const map = new Map();
    ringMeters.forEach((meter, idx) => {
      map.set(meter.key, ISLAND_RING_COLORS[idx % ISLAND_RING_COLORS.length]);
    });
    return map;
  }, [ringMeters]);

  // 悬停任何窗口优先显示该窗口读数，即使同账号存在其它不可用窗口也不阻断交互
  const activeRingMeter = (hoveredKey && summary.ordered.find((meter) => meter.key === hoveredKey))
    || summary.unavailable
    || summary.primary
    || ringMeters.at(-1)
    || null;

  const nextUpcoming = useMemo(() => {
    const items = getUpcomingRefreshItems(activeAccounts);
    return items[0] || null;
  }, [activeAccounts]);

  const shellVars = {
    '--island-center-x': `${layout.notchCenterInWindow || 280}px`,
    '--island-notch-w': `${layout.notchWidth || 0}px`,
    '--island-notch-h': `${layout.notchHeight || 34}px`,
    '--island-compact-w': `${layout.compactWidth || (isPill ? 292 : 392)}px`,
    '--island-wing-w': `${layout.wingWidth || 104}px`,
    '--island-expanded-w': `${layout.expandedWidth || 468}px`,
  };

  const rollClass = settings.widgetSwitchAnimation !== false && rollAnim.seq > 0
    ? (rollAnim.dir > 0 ? 'rolling-down' : 'rolling-up')
    : '';

  const shellClasses = [
    'island-shell',
    isPill && 'is-pill',
    expanded && 'is-expanded',
    expanded && view === 'all' && 'is-all-view',
  ].filter(Boolean).join(' ');

  // 桌面状态尚未首帧水合时保持透明空壳，避免闪占位文案
  if (accounts === null) {
    return <div className="island-window-root" />;
  }

  return (
    <div className="island-window-root" style={shellVars}>
      <div className="island-stage-anchor">
        <div
          ref={shellRef}
          className={shellClasses}
          role="region"
          aria-label="Quota Desk 灵动岛"
          onClick={handleCompactClick}
          onTransitionEnd={handleShellTransitionEnd}
        >
          {!isPill && (
            <>
              <svg className="island-ear left" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M0,0 L12,0 L12,12 C12,5.37 6.63,0 0,0 Z" fill="#050708" />
              </svg>
              <svg className="island-ear right" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M0,0 L12,0 L12,12 C12,5.37 6.63,0 0,0 Z" fill="#050708" />
              </svg>
            </>
          )}

          <div className="island-clip">
            {/* 顶部双翼（避开物理摄像头死区） */}
            <div
              className="island-wings"
              onClick={expanded ? handleCollapse : undefined}
              title={expanded ? '点击顶栏收起灵动岛' : '点击展开额度明细，滚轮切换账号'}
            >
              <div className="island-wing island-wing-left">
                {currentAccount ? (
                  <span key={`l-${currentAccount.id}-${rollAnim.seq}`} className={`island-wing-roll ${rollClass}`}>
                    <MiniLogo provider={currentProvider} />
                    <span className="island-account-name">{currentAccount.name}</span>
                    {expanded && currentAccount.tags?.[0] && (
                      <span className="island-tag">{currentAccount.tags[0]}</span>
                    )}
                  </span>
                ) : accounts.length === 0 ? (
                  <span className="island-wing-roll">
                    <Plus size={12} />
                    <span className="island-account-name">添加账号</span>
                  </span>
                ) : (
                  <span className="island-wing-roll">
                    <CircleStop size={12} />
                    <span className="island-account-name">均已停用</span>
                  </span>
                )}
              </div>

              <div className="island-wing island-wing-right">
                {expanded ? (
                  <div className="island-top-actions">
                    <button
                      type="button"
                      className="island-icon-btn"
                      onClick={handleRefresh}
                      disabled={refreshing}
                      title="立即刷新额度"
                      aria-label="立即刷新额度"
                    >
                      <RefreshCw size={12} className={refreshing ? 'spinning' : ''} />
                    </button>
                    <button
                      type="button"
                      className={`island-icon-btn ${pinned ? 'active' : ''}`}
                      onClick={handleTogglePin}
                      title={pinned ? '取消固定展开' : '固定展开'}
                      aria-label={pinned ? '取消固定展开' : '固定展开'}
                    >
                      <Pin size={12} />
                    </button>
                    <button
                      type="button"
                      className="island-icon-btn"
                      onClick={handleOpenMain}
                      title="打开主窗口"
                      aria-label="打开主窗口"
                    >
                      <ExternalLink size={12} />
                    </button>
                    <button
                      type="button"
                      className="island-icon-btn"
                      onClick={handleCollapse}
                      title="收起灵动岛"
                      aria-label="收起灵动岛"
                    >
                      <ChevronUp size={13} />
                    </button>
                  </div>
                ) : currentAccount && summary.primary ? (
                  <span key={`r-${currentAccount.id}-${rollAnim.seq}`} className={`island-wing-roll ${rollClass}`}>
                    {isPill ? (
                      <span className="island-pill-chip">
                        <span className="island-cycle-label">{islandMeterShort(summary.primary)}</span>
                        <span className={`island-cycle-value ${summary.primary.available === false ? 'off' : ''}`}>
                          {formatIslandAmount(summary.primary)}
                        </span>
                      </span>
                    ) : (
                      <>
                        <span className="island-cycle-label">{islandMeterShort(summary.primary)}</span>
                        <span className={`island-cycle-value ${summary.primary.available === false ? 'off' : ''}`}>
                          {formatIslandAmount(summary.primary)}
                        </span>
                      </>
                    )}
                    <MiniProgressRing pct={meterPercentage(summary.primary)} />
                  </span>
                ) : (
                  <span className="island-cycle-label">{activeCount === 0 ? '点击打开' : '等待同步'}</span>
                )}
              </div>
            </div>

            {/* 展开后的明细面板 */}
            {expanded && (
              <div className="island-body" onClick={(event) => event.stopPropagation()}>
                <div className="island-subbar">
                  <div className="island-tabs" role="tablist" aria-label="灵动岛视图">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={view === 'focus'}
                      className={`island-tab ${view === 'focus' ? 'active' : ''}`}
                      onClick={() => setView('focus')}
                    >
                      焦点账号
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={view === 'all'}
                      className={`island-tab ${view === 'all' ? 'active' : ''}`}
                      onClick={() => setView('all')}
                    >
                      全部总览 ({activeCount})
                    </button>
                  </div>
                  <span className="island-sync-meta">
                    <i />
                    <span>{formatCheckedShort(lastSync || currentAccount?.lastChecked, now)}</span>
                  </span>
                </div>

                {activeCount === 0 ? (
                  <div className="island-empty-card">
                    <span>{accounts.length === 0 ? '还没有监控中的账号' : '所有账号均已停用'}</span>
                    <button type="button" className="island-tab active" onClick={handleOpenMain}>
                      打开 Quota Desk
                    </button>
                  </div>
                ) : view === 'focus' && currentAccount ? (
                  <>
                    <div className="island-focus-card">
                      <div className={`island-rings ${ringMeters.length >= 4 ? 'is-dense' : ''}`} aria-label={`${ringMeters.length} 个额度窗口`}>
                        {ringMeters.map((meter, ringIdx) => {
                          const pct = meterPercentage(meter);
                          const color = ISLAND_RING_COLORS[ringIdx % ISLAND_RING_COLORS.length];
                          const isAct = activeRingMeter?.key === meter.key;
                          return (
                            <div
                              key={meter.key}
                              className={`island-ring ${isAct ? 'is-active' : ''}`}
                              style={{
                                '--ring-index': ringIdx,
                                '--ring-color': color,
                                '--progress': `${(pct * 3.6).toFixed(1)}deg`,
                              }}
                              onMouseEnter={() => setHoveredKey(meter.key)}
                              onMouseLeave={() => setHoveredKey(null)}
                            >
                              <span />
                            </div>
                          );
                        })}
                        <div className="island-ring-core">
                          <strong className={activeRingMeter?.available === false ? 'off' : ''}>
                            {activeRingMeter ? formatIslandAmount(activeRingMeter) : '—'}
                          </strong>
                          <small>{activeRingMeter ? islandMeterLabel(activeRingMeter) : '暂无窗口'}</small>
                        </div>
                      </div>

                      <div className="island-meters">
                        {summary.ordered.length ? summary.ordered.map((meter) => {
                          const pct = meterPercentage(meter);
                          const color = meter.available === false ? '#6b7d78' : (ringColorByKey.get(meter.key) || '#3fb384');
                          return (
                            <div
                              key={meter.key}
                              className="island-meter-row"
                              onMouseEnter={() => setHoveredKey(meter.key)}
                              onMouseLeave={() => setHoveredKey(null)}
                            >
                              <div className="island-meter-head">
                                <span className="island-meter-label">
                                  <i style={{ background: color }} />
                                  <span>{islandMeterLabel(meter)}</span>
                                </span>
                                <span className="island-meter-vals">
                                  <b className={meter.available === false ? 'off' : ''}>{formatIslandAmount(meter)}</b>
                                  <small>{formatIslandMeterSubtext(meter, now)}</small>
                                </span>
                              </div>
                              <div className="island-meter-track">
                                <div className="island-meter-fill" style={{ width: `${pct}%`, background: color }} />
                              </div>
                            </div>
                          );
                        }) : (
                          <div className="island-cycle-label">等待首次同步额度</div>
                        )}
                      </div>
                    </div>

                    <div className="island-switcher" role="list" aria-label="切换关注账号">
                      {activeAccounts.map((item) => {
                        const itemProvider = providers.find((p) => p.id === item.providerId);
                        const itemPrimary = islandAccountSummary(item).primary;
                        const isSelected = item.id === currentAccount.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            className={`island-acct-pill ${isSelected ? 'active' : ''}`}
                            onClick={() => {
                              setSelectedAccountId(item.id);
                              setHoveredKey(null);
                            }}
                          >
                            <MiniLogo provider={itemProvider} />
                            <span>{item.name}</span>
                            {itemPrimary && <em>{formatIslandAmount(itemPrimary)}</em>}
                          </button>
                        );
                      })}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="island-all-list">
                      {activeAccounts.map((item) => {
                        const itemProvider = providers.find((p) => p.id === item.providerId);
                        const itemSummary = islandAccountSummary(item);
                        const visibleMeters = itemSummary.ordered.slice(0, 2);
                        return (
                          <button
                            key={item.id}
                            type="button"
                            className="island-all-row"
                            onClick={() => {
                              setSelectedAccountId(item.id);
                              setHoveredKey(null);
                              setView('focus');
                            }}
                          >
                            <span className="island-all-id">
                              <MiniLogo provider={itemProvider} />
                              <span>{item.name}</span>
                            </span>
                            <span className="island-all-chips">
                              {visibleMeters.length ? visibleMeters.map((meter) => {
                                const resetCompact = formatIslandResetCompact(meter.resetAt, now);
                                return (
                                  <span key={meter.key} className="island-q-chip">
                                    <b>{islandMeterShort(meter)}</b>
                                    <em className={meter.available === false ? 'off' : ''}>{formatIslandAmount(meter)}</em>
                                    {resetCompact && <small>{resetCompact}</small>}
                                  </span>
                                );
                              }) : <span className="island-cycle-label">等待同步</span>}
                            </span>
                            <span className={`island-dot ${itemSummary.unavailable ? 'muted' : ''}`} />
                          </button>
                        );
                      })}
                    </div>

                    {nextUpcoming && (
                      <div className="island-upcoming-bar">
                        <span>
                          最近刷新：<strong>{nextUpcoming.account.name} · {islandMeterShort(nextUpcoming.meter)}</strong>
                          （{formatIslandResetCompact(nextUpcoming.meter.resetAt, now) || '即将'} 后重置）
                        </span>
                        <span>点击账号看明细</span>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
