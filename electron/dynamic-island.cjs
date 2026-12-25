const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

// macOS 灵动岛窗口与刘海几何管理（方案 B：Electron UI + 极简 Swift 原生探测助手）
// 纯计算函数独立导出，方便在非 macOS 环境执行单元测试。

const ISLAND_WINDOW_WIDTH = 560;
const ISLAND_WINDOW_HEIGHT = 380;
const ISLAND_EXPANDED_WIDTH = 468;
const ISLAND_WING_WIDTH = 104;
const ISLAND_PILL_WIDTH = 292;
const ISLAND_PILL_HEIGHT = 36;
const DEFAULT_NOTCH_WIDTH = 184;
const DEFAULT_NOTCH_HEIGHT = 34;
const HELPER_TIMEOUT_MS = 1500;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

// 仅 macOS 支持灵动岛展现形式，且默认开启时优先灵动岛；Windows / Linux 恒为桌面浮窗
const resolveWidgetPresentation = (settings, platform = process.platform) => {
  if (platform !== 'darwin') return 'floating';
  return settings?.widgetPresentation === 'floating' ? 'floating' : 'island';
};

const resolveHelperBinaryPath = ({ isPackaged = false, resourcesPath = '', projectRoot = path.resolve(__dirname, '..') } = {}) => (
  isPackaged
    ? path.join(resourcesPath || '', 'macos', 'notch-helper')
    : path.join(projectRoot, 'build', 'macos', 'notch-helper')
);

const normalizeRect = (rect) => {
  if (!rect || typeof rect !== 'object') return null;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const width = Number(rect.width);
  const height = Number(rect.height);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { x, y, width, height };
};

const parseNotchHelperOutput = (raw) => {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || !Array.isArray(parsed.displays) || !parsed.displays.length) return null;
  const displays = parsed.displays
    .map((item) => {
      const bounds = normalizeRect(item?.bounds);
      if (!bounds) return null;
      const workArea = normalizeRect(item?.workArea) || bounds;
      const hasNotch = Boolean(item?.hasNotch);
      const safeAreaTop = Math.max(0, Number(item?.safeAreaTop) || 0);
      const menuBarHeight = Math.max(0, Number(item?.menuBarHeight) || 0);
      const notchWidth = hasNotch ? Math.max(0, Number(item?.notchWidth) || 0) : 0;
      const notchHeight = hasNotch ? Math.max(0, Number(item?.notchHeight) || safeAreaTop) : 0;
      const notchX = hasNotch && Number.isFinite(Number(item?.notchX)) ? Number(item.notchX) : 0;
      return {
        displayId: Number(item?.displayId) || 0,
        isPrimary: Boolean(item?.isPrimary),
        bounds,
        workArea,
        hasNotch,
        safeAreaTop,
        menuBarHeight,
        notchWidth,
        notchHeight,
        notchX,
        scaleFactor: Number(item?.scaleFactor) > 0 ? Number(item.scaleFactor) : 1,
        source: 'swift-helper',
      };
    })
    .filter(Boolean);
  return displays.length ? displays : null;
};

// 当原生 Swift helper 不存在或执行失败时的兜底：通过 Electron workArea.y - bounds.y 启发式判断
// macOS 刘海屏菜单栏高度通常在 32–38pt，非刘海屏为 24–25pt
const fallbackNotchFromDisplay = (display) => {
  const bounds = normalizeRect(display?.bounds) || { x: 0, y: 0, width: 1440, height: 900 };
  const workArea = normalizeRect(display?.workArea) || bounds;
  const topInset = Math.max(0, Math.round(workArea.y - bounds.y));
  const hasNotch = topInset >= 32;
  const notchWidth = hasNotch ? DEFAULT_NOTCH_WIDTH : 0;
  const notchHeight = hasNotch ? topInset : 0;
  const notchX = hasNotch ? Math.max(0, Math.round((bounds.width - notchWidth) / 2)) : 0;
  return {
    displayId: Number(display?.id) || 0,
    isPrimary: true,
    bounds,
    workArea,
    hasNotch,
    safeAreaTop: notchHeight,
    menuBarHeight: topInset,
    notchWidth,
    notchHeight,
    notchX,
    scaleFactor: Number(display?.scaleFactor) > 0 ? Number(display.scaleFactor) : 1,
    source: 'heuristic',
  };
};

const matchDisplayGeometry = (primaryDisplay, helperDisplays) => {
  if (!Array.isArray(helperDisplays) || !helperDisplays.length) {
    return fallbackNotchFromDisplay(primaryDisplay);
  }
  const targetId = Number(primaryDisplay?.id) || 0;
  if (targetId > 0) {
    const byId = helperDisplays.find((item) => item.displayId === targetId);
    if (byId) return byId;
  }
  const bounds = normalizeRect(primaryDisplay?.bounds);
  if (bounds) {
    const byBounds = helperDisplays.find((item) => (
      Math.abs(item.bounds.x - bounds.x) <= 2
      && Math.abs(item.bounds.y - bounds.y) <= 2
      && Math.abs(item.bounds.width - bounds.width) <= 2
    ));
    if (byBounds) return byBounds;
  }
  return helperDisplays.find((item) => item.isPrimary) || helperDisplays[0];
};

const computeIslandLayout = (display, geometry, { clampedToWorkArea = false } = {}) => {
  const bounds = normalizeRect(display?.bounds) || geometry?.bounds || { x: 0, y: 0, width: 1440, height: 900 };
  const workArea = normalizeRect(display?.workArea) || geometry?.workArea || bounds;
  const effectiveGeo = geometry || fallbackNotchFromDisplay(display);
  const windowWidth = Math.min(ISLAND_WINDOW_WIDTH, Math.max(340, Math.round(bounds.width)));
  const windowHeight = Math.min(ISLAND_WINDOW_HEIGHT, Math.max(280, Math.round(bounds.height - 24)));

  if (effectiveGeo.hasNotch && !clampedToWorkArea) {
    const notchWidth = clamp(Math.round(effectiveGeo.notchWidth || DEFAULT_NOTCH_WIDTH), 150, 260);
    const notchHeight = clamp(Math.round(effectiveGeo.notchHeight || effectiveGeo.safeAreaTop || DEFAULT_NOTCH_HEIGHT), 28, 48);
    // 展开宽度保证即使宽刘海（最高 260pt），顶栏双翼每侧也至少有 108px 安全空间放操作按钮
    const expandedWidth = Math.min(windowWidth - 48, Math.max(ISLAND_EXPANDED_WIDTH, notchWidth + 244));
    const relativeNotchX = Number.isFinite(effectiveGeo.notchX) && effectiveGeo.notchX > 0
      ? effectiveGeo.notchX
      : (bounds.width - notchWidth) / 2;
    const notchCenterX = bounds.x + relativeNotchX + notchWidth / 2;
    const rawX = Math.round(notchCenterX - windowWidth / 2);
    const minX = Math.round(bounds.x);
    const maxX = Math.round(bounds.x + Math.max(0, bounds.width - windowWidth));
    const windowX = clamp(rawX, minX, maxX);
    const compactWidth = Math.min(expandedWidth, notchWidth + ISLAND_WING_WIDTH * 2);
    const wingWidth = Math.max(76, Math.floor((compactWidth - notchWidth) / 2));

    return {
      mode: 'notched',
      hasNotch: true,
      clampedToWorkArea: false,
      notchWidth,
      notchHeight,
      compactWidth,
      wingWidth,
      expandedWidth,
      notchCenterInWindow: Math.round(notchCenterX - windowX),
      windowBounds: {
        x: windowX,
        y: Math.round(bounds.y),
        width: windowWidth,
        height: windowHeight,
      },
      source: effectiveGeo.source || 'heuristic',
    };
  }

  // 无刘海屏（外接显示器、Mac mini、Intel MacBook）或窗口被系统钳制到菜单栏下方时，
  // 自动降级为顶部居中的黑色悬浮胶囊，不保留无效的中间摄像头留白。
  const expandedWidth = Math.min(windowWidth - 48, ISLAND_EXPANDED_WIDTH);
  const topEdge = workArea.y > bounds.y ? workArea.y : bounds.y;
  const windowX = Math.round(bounds.x + Math.max(0, (bounds.width - windowWidth) / 2));
  const compactWidth = Math.min(ISLAND_PILL_WIDTH, expandedWidth);
  return {
    mode: 'pill',
    hasNotch: Boolean(effectiveGeo.hasNotch),
    clampedToWorkArea: Boolean(clampedToWorkArea),
    notchWidth: 0,
    notchHeight: ISLAND_PILL_HEIGHT,
    compactWidth,
    wingWidth: Math.floor(compactWidth / 2),
    expandedWidth,
    notchCenterInWindow: Math.round(windowWidth / 2),
    windowBounds: {
      x: windowX,
      y: Math.round(topEdge + 6),
      width: windowWidth,
      height: windowHeight,
    },
    source: effectiveGeo.source || 'heuristic',
  };
};

// 判断屏幕全局鼠标坐标是否落在收起态灵动岛实体矩形内（用于收起瞬间立即精准恢复穿透）
const isPointInCompactIsland = (point, layout) => {
  if (!point || !layout?.windowBounds) return false;
  const x = Number(point.x);
  const y = Number(point.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const centerX = layout.windowBounds.x + (layout.notchCenterInWindow ?? layout.windowBounds.width / 2);
  const halfW = (layout.compactWidth || ISLAND_PILL_WIDTH) / 2 + 2;
  const top = layout.windowBounds.y - 2;
  const bottom = layout.windowBounds.y + (layout.notchHeight || ISLAND_PILL_HEIGHT) + 2;
  return x >= centerX - halfW && x <= centerX + halfW && y >= top && y <= bottom;
};

const queryMacNotchGeometry = ({ helperPath, platform = process.platform, timeoutMs = HELPER_TIMEOUT_MS } = {}) => new Promise((resolve) => {
  if (platform !== 'darwin' || !helperPath || !fs.existsSync(helperPath)) {
    resolve(null);
    return;
  }
  execFile(helperPath, [], { timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true }, (error, stdout) => {
    if (error) {
      resolve(null);
      return;
    }
    resolve(parseNotchHelperOutput(stdout));
  });
});

function createDynamicIslandController({
  BrowserWindow,
  screen,
  app,
  preloadPath,
  loadAppPage,
  enableDevToolsShortcut,
  buildTrayMenu,
  queryGeometry,
  projectRoot = path.resolve(__dirname, '..'),
  log = () => {},
}) {
  let islandWindow = null;
  let currentLayout = null;
  let currentGeometry = null;
  let desiredVisible = false;
  let createPromise = null;
  let lifecycleSeq = 0;
  let expandedState = { expanded: false, pinned: false, expandedAt: 0 };
  let contextMenuOpen = false;
  let lastCollapseAt = 0;
  let repositionTimer = null;
  let clampCheckTimer = null;
  let screenListenersBound = false;
  let layoutRevision = 0;

  const helperPath = () => resolveHelperBinaryPath({
    isPackaged: Boolean(app?.isPackaged),
    resourcesPath: process.resourcesPath || '',
    projectRoot,
  });

  const probeHelper = () => (
    typeof queryGeometry === 'function'
      ? Promise.resolve(queryGeometry())
      : queryMacNotchGeometry({ helperPath: helperPath() })
  );

  // 注意：setVisibleOnAllWorkspaces 只在窗口创建时带 skipTransformProcessType 调一次，
  // 切勿在 ensureOnTop 里反复调用，否则会反复触发 macOS ActivationPolicy 切换导致 Dock/菜单栏闪烁。
  const ensureOnTop = () => {
    if (!islandWindow || islandWindow.isDestroyed() || !islandWindow.isVisible()) return;
    islandWindow.setAlwaysOnTop(true, 'screen-saver', 1);
    islandWindow.moveTop();
  };

  const pushLayoutToRenderer = () => {
    if (islandWindow && !islandWindow.isDestroyed() && currentLayout) {
      islandWindow.webContents.send('island:layout', currentLayout);
    }
  };

  const pushVisibilityToRenderer = (visible) => {
    if (islandWindow && !islandWindow.isDestroyed()) {
      islandWindow.webContents.send('island:visibility', Boolean(visible));
    }
  };

  const cursorInsideCompact = () => {
    if (typeof screen?.getCursorScreenPoint !== 'function' || !currentLayout) return false;
    try {
      return isPointInCompactIsland(screen.getCursorScreenPoint(), currentLayout);
    } catch {
      return false;
    }
  };

  const applyPassthrough = (passthrough, { fromRenderer = false } = {}) => {
    if (!islandWindow || islandWindow.isDestroyed()) return;
    const nextIgnore = Boolean(passthrough);
    // 收起后的 80ms 窗口内，拦截来自渲染进程的旧 mousemove(false) 避免留下点击黑洞
    if (fromRenderer && !nextIgnore && !expandedState.expanded && Date.now() - lastCollapseAt < 80 && !cursorInsideCompact()) {
      islandWindow.setIgnoreMouseEvents(true, { forward: true });
      return;
    }
    if (nextIgnore) {
      islandWindow.setIgnoreMouseEvents(true, { forward: true });
    } else {
      islandWindow.setIgnoreMouseEvents(false);
    }
  };

  const clearTimers = () => {
    if (repositionTimer) {
      clearTimeout(repositionTimer);
      repositionTimer = null;
    }
    if (clampCheckTimer) {
      clearTimeout(clampCheckTimer);
      clampCheckTimer = null;
    }
  };

  const verifyNotchClamp = () => {
    if (!islandWindow || islandWindow.isDestroyed() || !currentLayout || currentLayout.mode !== 'notched') return;
    const actual = islandWindow.getBounds();
    if (actual.y > currentLayout.windowBounds.y + 4) {
      currentLayout = computeIslandLayout(screen.getPrimaryDisplay(), currentGeometry, { clampedToWorkArea: true });
      islandWindow.setBounds(currentLayout.windowBounds);
      log('dynamic-island: 检测到系统钳制 y 坐标，自动降级为悬浮胶囊模式', `actualY=${actual.y}`);
      pushLayoutToRenderer();
    }
  };

  const scheduleClampVerify = () => {
    if (clampCheckTimer) clearTimeout(clampCheckTimer);
    clampCheckTimer = setTimeout(() => {
      clampCheckTimer = null;
      if (desiredVisible) verifyNotchClamp();
    }, 80);
  };

  const setExpandedState = ({ expanded, pinned = false } = {}) => {
    const nextExpanded = Boolean(expanded);
    const nextPinned = nextExpanded && Boolean(pinned);
    expandedState = {
      expanded: nextExpanded,
      pinned: nextPinned,
      expandedAt: nextExpanded ? Date.now() : 0,
    };
    if (!nextExpanded) lastCollapseAt = Date.now();
    if (!islandWindow || islandWindow.isDestroyed()) return expandedState;
    try {
      if (nextExpanded) {
        // 展开时允许面板成为 key window，从而支持点外部失焦自动收起与 Esc 关闭；
        // type: 'panel' 保证不会把主窗口所在桌面强行拉到前台。
        islandWindow.setFocusable(true);
        islandWindow.focus();
      } else {
        islandWindow.blur?.();
        islandWindow.setFocusable(false);
        // 收起时（例如 Esc / 按钮）立刻按当前指针位置决定是否恢复穿透，避免透明面板继续吞点击
        applyPassthrough(!cursorInsideCompact());
      }
    } catch { /* ignore */ }
    ensureOnTop();
    return expandedState;
  };

  const refreshLayout = async () => {
    const rev = ++layoutRevision;
    const display = screen.getPrimaryDisplay();
    const helperDisplays = await probeHelper();
    if (rev !== layoutRevision) return currentLayout;
    const geometry = matchDisplayGeometry(display, helperDisplays);
    currentGeometry = geometry;
    currentLayout = computeIslandLayout(display, geometry);
    if (islandWindow && !islandWindow.isDestroyed()) {
      ensureOnTop();
      islandWindow.setBounds(currentLayout.windowBounds);
      if (desiredVisible && islandWindow.isVisible()) {
        verifyNotchClamp();
        scheduleClampVerify();
      }
    }
    pushLayoutToRenderer();
    return currentLayout;
  };

  const scheduleReposition = () => {
    if (!desiredVisible || !islandWindow || islandWindow.isDestroyed() || !islandWindow.isVisible()) return;
    if (repositionTimer) clearTimeout(repositionTimer);
    repositionTimer = setTimeout(() => {
      repositionTimer = null;
      if (desiredVisible && islandWindow && !islandWindow.isDestroyed() && islandWindow.isVisible()) {
        refreshLayout().catch(() => {});
      }
    }, 150);
  };

  const bindScreenListeners = () => {
    if (screenListenersBound) return;
    screenListenersBound = true;
    screen.on('display-added', scheduleReposition);
    screen.on('display-removed', scheduleReposition);
    screen.on('display-metrics-changed', scheduleReposition);
  };

  const unbindScreenListeners = () => {
    if (!screenListenersBound) return;
    screenListenersBound = false;
    screen.removeListener('display-added', scheduleReposition);
    screen.removeListener('display-removed', scheduleReposition);
    screen.removeListener('display-metrics-changed', scheduleReposition);
  };

  const createWindowInternal = async (seq) => {
    const display = screen.getPrimaryDisplay();
    const helperDisplays = await probeHelper();
    // 异步探测期间如果已被 hide() 或 destroy()，立刻中止，绝不创建孤儿窗口
    if (!desiredVisible || seq !== lifecycleSeq) return null;

    const geometry = matchDisplayGeometry(display, helperDisplays);
    const initialLayout = computeIslandLayout(display, geometry);
    currentGeometry = geometry;
    currentLayout = initialLayout;

    const win = new BrowserWindow({
      x: initialLayout.windowBounds.x,
      y: initialLayout.windowBounds.y,
      width: initialLayout.windowBounds.width,
      height: initialLayout.windowBounds.height,
      type: 'panel',
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hiddenInMissionControl: true,
      enableLargerThanScreen: true,
      acceptFirstMouse: true,
      focusable: false,
      show: false,
      backgroundColor: '#00000000',
      title: 'Quota Desk 灵动岛',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: preloadPath,
      },
    });
    islandWindow = win;

    try {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    } catch { /* ignore */ }
    win.setAlwaysOnTop(true, 'screen-saver', 1);
    applyPassthrough(true);
    bindScreenListeners();

    loadAppPage(win, { island: '1' });
    enableDevToolsShortcut(win);

    win.once('ready-to-show', () => {
      if (!desiredVisible || seq !== lifecycleSeq || win.isDestroyed()) return;
      win.showInactive();
      ensureOnTop();
      win.setBounds(currentLayout.windowBounds);
      verifyNotchClamp();
      scheduleClampVerify();
      pushLayoutToRenderer();
      pushVisibilityToRenderer(true);
    });

    win.on('show', ensureOnTop);
    win.on('restore', ensureOnTop);
    win.on('blur', () => {
      // 右键菜单弹出导致的临时失焦不收起；刚展开瞬间忽略瞬态 blur；固定模式不自动收起
      if (contextMenuOpen || !expandedState.expanded || expandedState.pinned) return;
      if (Date.now() - expandedState.expandedAt < 140) return;
      expandedState = { expanded: false, pinned: false, expandedAt: 0 };
      lastCollapseAt = Date.now();
      try { win.setFocusable(false); } catch { /* ignore */ }
      applyPassthrough(true);
      if (!win.isDestroyed()) {
        win.webContents.send('island:collapse');
      }
    });
    win.webContents.on('context-menu', (event) => {
      event.preventDefault();
      contextMenuOpen = true;
      buildTrayMenu().popup({
        window: win,
        callback: () => { contextMenuOpen = false; },
      });
    });
    // 渲染进程异常崩溃或加载失败时，立即恢复穿透并销毁坏窗口，防止残留吞点击黑洞且保证下次 show() 可重建
    win.webContents.on('render-process-gone', (_event, details) => {
      log('dynamic-island: render-process-gone', String(details?.reason || 'unknown'));
      expandedState = { expanded: false, pinned: false, expandedAt: 0 };
      applyPassthrough(true);
      try { win.setFocusable(false); } catch { /* ignore */ }
      if (!win.isDestroyed()) win.destroy();
    });
    win.webContents.on('did-fail-load', (_event, code, description) => {
      log('dynamic-island: did-fail-load', `${code} ${description}`);
      applyPassthrough(true);
    });
    win.on('closed', () => {
      clearTimers();
      unbindScreenListeners();
      if (islandWindow === win) islandWindow = null;
      desiredVisible = false;
      contextMenuOpen = false;
      expandedState = { expanded: false, pinned: false, expandedAt: 0 };
    });

    return win;
  };

  const show = async () => {
    desiredVisible = true;
    if (islandWindow && !islandWindow.isDestroyed()) {
      bindScreenListeners();
      islandWindow.showInactive();
      ensureOnTop();
      pushVisibilityToRenderer(true);
      await refreshLayout();
      return islandWindow;
    }
    if (createPromise) return createPromise;
    const seq = ++lifecycleSeq;
    const pending = createWindowInternal(seq).finally(() => {
      if (createPromise === pending) createPromise = null;
    });
    createPromise = pending;
    return pending;
  };

  const hide = () => {
    desiredVisible = false;
    lifecycleSeq += 1;
    createPromise = null;
    clearTimers();
    unbindScreenListeners();
    contextMenuOpen = false;
    expandedState = { expanded: false, pinned: false, expandedAt: 0 };
    lastCollapseAt = Date.now();
    if (!islandWindow || islandWindow.isDestroyed()) return false;
    try {
      islandWindow.blur?.();
      islandWindow.setFocusable(false);
    } catch { /* ignore */ }
    applyPassthrough(true);
    islandWindow.webContents.send('island:collapse');
    pushVisibilityToRenderer(false);
    islandWindow.hide();
    return false;
  };

  const destroy = () => {
    desiredVisible = false;
    lifecycleSeq += 1;
    createPromise = null;
    clearTimers();
    unbindScreenListeners();
    contextMenuOpen = false;
    if (islandWindow && !islandWindow.isDestroyed()) {
      islandWindow.destroy();
    }
    islandWindow = null;
    expandedState = { expanded: false, pinned: false, expandedAt: 0 };
  };

  const getLayout = async () => {
    if (!currentLayout) await refreshLayout();
    return currentLayout;
  };

  return {
    getWindow: () => (islandWindow && !islandWindow.isDestroyed() ? islandWindow : null),
    isVisible: () => Boolean(
      desiredVisible && (createPromise || (islandWindow && !islandWindow.isDestroyed() && islandWindow.isVisible())),
    ),
    show,
    hide,
    destroy,
    ensureOnTop,
    refreshLayout,
    getLayout,
    applyPassthrough,
    setExpandedState,
  };
}

module.exports = {
  ISLAND_WINDOW_WIDTH,
  ISLAND_WINDOW_HEIGHT,
  ISLAND_EXPANDED_WIDTH,
  ISLAND_WING_WIDTH,
  ISLAND_PILL_WIDTH,
  ISLAND_PILL_HEIGHT,
  DEFAULT_NOTCH_WIDTH,
  DEFAULT_NOTCH_HEIGHT,
  resolveWidgetPresentation,
  resolveHelperBinaryPath,
  parseNotchHelperOutput,
  fallbackNotchFromDisplay,
  matchDisplayGeometry,
  computeIslandLayout,
  isPointInCompactIsland,
  queryMacNotchGeometry,
  createDynamicIslandController,
};
