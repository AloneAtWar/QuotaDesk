const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const path = require('node:path');
const {
  ISLAND_WINDOW_WIDTH,
  ISLAND_WING_WIDTH,
  ISLAND_PILL_WIDTH,
  resolveWidgetPresentation,
  resolveHelperBinaryPath,
  parseNotchHelperOutput,
  fallbackNotchFromDisplay,
  matchDisplayGeometry,
  computeIslandLayout,
  isPointInCompactIsland,
  createDynamicIslandController,
} = require('../electron/dynamic-island.cjs');

test('resolveWidgetPresentation：macOS 默认灵动岛且可切换桌面浮窗，Windows / Linux 恒为桌面浮窗', () => {
  assert.equal(resolveWidgetPresentation(undefined, 'darwin'), 'island');
  assert.equal(resolveWidgetPresentation({}, 'darwin'), 'island');
  assert.equal(resolveWidgetPresentation({ widgetPresentation: 'island' }, 'darwin'), 'island');
  assert.equal(resolveWidgetPresentation({ widgetPresentation: 'floating' }, 'darwin'), 'floating');

  assert.equal(resolveWidgetPresentation(undefined, 'win32'), 'floating');
  assert.equal(resolveWidgetPresentation({ widgetPresentation: 'island' }, 'win32'), 'floating');
  assert.equal(resolveWidgetPresentation({ widgetPresentation: 'island' }, 'linux'), 'floating');
});

test('parseNotchHelperOutput 正确解析 Swift helper JSON 并过滤非法输出', () => {
  assert.equal(parseNotchHelperOutput(''), null);
  assert.equal(parseNotchHelperOutput('not json'), null);
  assert.equal(parseNotchHelperOutput('{"displays":[]}'), null);

  const parsed = parseNotchHelperOutput(JSON.stringify({
    displays: [
      {
        displayId: 1,
        isPrimary: true,
        bounds: { x: 0, y: 0, width: 1512, height: 982 },
        workArea: { x: 0, y: 38, width: 1512, height: 944 },
        hasNotch: true,
        safeAreaTop: 38,
        menuBarHeight: 38,
        notchWidth: 180,
        notchHeight: 38,
        notchX: 666,
        scaleFactor: 2,
      },
      {
        displayId: 2,
        isPrimary: false,
        bounds: { x: 1512, y: 0, width: 2560, height: 1440 },
        workArea: { x: 1512, y: 25, width: 2560, height: 1415 },
        hasNotch: false,
        safeAreaTop: 0,
        menuBarHeight: 25,
        notchWidth: 0,
        notchHeight: 0,
        notchX: 0,
        scaleFactor: 2,
      },
    ],
  }));

  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].hasNotch, true);
  assert.equal(parsed[0].notchWidth, 180);
  assert.equal(parsed[0].notchX, 666);
  assert.equal(parsed[0].source, 'swift-helper');
  assert.equal(parsed[1].hasNotch, false);
  assert.equal(parsed[1].notchWidth, 0);
});

test('fallbackNotchFromDisplay 与 matchDisplayGeometry 按 displayId / bounds / heuristic 逐级兜底', () => {
  const notchedDisplay = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1512, height: 982 },
    workArea: { x: 0, y: 38, width: 1512, height: 944 },
    scaleFactor: 2,
  };
  const externalDisplay = {
    id: 2,
    bounds: { x: 0, y: 0, width: 2560, height: 1440 },
    workArea: { x: 0, y: 25, width: 2560, height: 1415 },
    scaleFactor: 2,
  };

  const notchedFallback = fallbackNotchFromDisplay(notchedDisplay);
  assert.equal(notchedFallback.hasNotch, true);
  assert.equal(notchedFallback.notchHeight, 38);
  assert.equal(notchedFallback.source, 'heuristic');

  const externalFallback = fallbackNotchFromDisplay(externalDisplay);
  assert.equal(externalFallback.hasNotch, false);
  assert.equal(externalFallback.notchWidth, 0);

  const helperDisplays = [
    { displayId: 10, isPrimary: true, bounds: { x: 0, y: 0, width: 1512, height: 982 }, hasNotch: true, notchWidth: 182, notchHeight: 37, notchX: 665, source: 'swift-helper' },
    { displayId: 2, isPrimary: false, bounds: { x: 1512, y: 0, width: 2560, height: 1440 }, hasNotch: false, notchWidth: 0, notchHeight: 0, notchX: 0, source: 'swift-helper' },
  ];
  assert.equal(matchDisplayGeometry(externalDisplay, helperDisplays).displayId, 2);
  assert.equal(matchDisplayGeometry(notchedDisplay, helperDisplays).notchWidth, 182);
  assert.equal(matchDisplayGeometry(notchedDisplay, null).source, 'heuristic');
});

test('computeIslandLayout 与 isPointInCompactIsland：刘海双翼、宽刘海净空、外接屏与钳制降级', () => {
  const mbp14 = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1512, height: 982 },
    workArea: { x: 0, y: 38, width: 1512, height: 944 },
  };
  const mbpGeo = {
    hasNotch: true,
    notchWidth: 180,
    notchHeight: 38,
    notchX: 666,
    safeAreaTop: 38,
    source: 'swift-helper',
  };

  const notchedLayout = computeIslandLayout(mbp14, mbpGeo);
  assert.equal(notchedLayout.mode, 'notched');
  assert.equal(notchedLayout.notchWidth, 180);
  assert.equal(notchedLayout.notchHeight, 38);
  assert.equal(notchedLayout.compactWidth, 180 + ISLAND_WING_WIDTH * 2);
  assert.equal(notchedLayout.windowBounds.y, 0);
  assert.equal(notchedLayout.windowBounds.x, Math.round(666 + 90 - ISLAND_WINDOW_WIDTH / 2));
  assert.equal(notchedLayout.notchCenterInWindow, ISLAND_WINDOW_WIDTH / 2);

  // 指针命中收起态矩形判断
  assert.equal(isPointInCompactIsland({ x: 756, y: 18 }, notchedLayout), true);
  assert.equal(isPointInCompactIsland({ x: 756, y: 200 }, notchedLayout), false);

  // 宽刘海（260pt）下展开面板每侧仍保留足够安全宽度放 4 个操作按钮
  const wideNotchLayout = computeIslandLayout(mbp14, { ...mbpGeo, notchWidth: 260, notchX: 626 });
  assert.ok((wideNotchLayout.expandedWidth - wideNotchLayout.notchWidth) / 2 >= 110);

  // 系统钳制到菜单栏下方时自动降级为 pill
  const clampedLayout = computeIslandLayout(mbp14, mbpGeo, { clampedToWorkArea: true });
  assert.equal(clampedLayout.mode, 'pill');
  assert.equal(clampedLayout.notchWidth, 0);
  assert.equal(clampedLayout.compactWidth, ISLAND_PILL_WIDTH);
  assert.equal(clampedLayout.windowBounds.y, 44);

  // 无刘海外接屏
  const ext = {
    id: 2,
    bounds: { x: 0, y: 0, width: 2560, height: 1440 },
    workArea: { x: 0, y: 25, width: 2560, height: 1415 },
  };
  const pillLayout = computeIslandLayout(ext, { hasNotch: false, notchWidth: 0, notchHeight: 0, source: 'swift-helper' });
  assert.equal(pillLayout.mode, 'pill');
  assert.equal(pillLayout.windowBounds.x, Math.round((2560 - ISLAND_WINDOW_WIDTH) / 2));
  assert.equal(pillLayout.windowBounds.y, 31);
});

test('resolveHelperBinaryPath 区分打包与开发环境路径', () => {
  const packaged = resolveHelperBinaryPath({ isPackaged: true, resourcesPath: '/Applications/Quota Desk.app/Contents/Resources' });
  assert.equal(packaged, path.join('/Applications/Quota Desk.app/Contents/Resources', 'macos', 'notch-helper'));

  const dev = resolveHelperBinaryPath({ isPackaged: false, projectRoot: '/repo' });
  assert.equal(dev, path.join('/repo', 'build', 'macos', 'notch-helper'));
});

function createFakeEnvironment({ clampY = null, cursorPoint = { x: 756, y: 220 }, queryGeometry } = {}) {
  const sentMessages = [];
  const createdWindows = [];
  const calls = { alwaysOnTop: [], workspaces: [], ignoreMouse: [], focused: 0, blurred: 0, popupCallbacks: [] };
  let queryCount = 0;

  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this._visible = false;
      this._destroyed = false;
      this._focusable = Boolean(opts.focusable);
      this._bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this.webContents = new EventEmitter();
      this.webContents.send = (channel, payload) => { sentMessages.push({ channel, payload }); };
      createdWindows.push(this);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return this._visible; }
    showInactive() { this._visible = true; this.emit('show'); }
    hide() { this._visible = false; }
    destroy() { this._visible = false; this._destroyed = true; this.emit('closed'); }
    setAlwaysOnTop(flag, level, relative) { calls.alwaysOnTop.push([flag, level, relative]); }
    setVisibleOnAllWorkspaces(flag, opts) { calls.workspaces.push([flag, opts]); }
    moveTop() {}
    setIgnoreMouseEvents(ignore, opts) { calls.ignoreMouse.push([ignore, opts]); }
    setFocusable(flag) { this._focusable = flag; }
    focus() { calls.focused += 1; }
    blur() { calls.blurred += 1; }
    setBounds(bounds) {
      const y = clampY !== null && bounds.y < clampY ? clampY : bounds.y;
      this._bounds = { ...bounds, y };
    }
    getBounds() { return { ...this._bounds }; }
  }

  const fakeScreen = new EventEmitter();
  fakeScreen.getPrimaryDisplay = () => ({
    id: 1,
    bounds: { x: 0, y: 0, width: 1512, height: 982 },
    workArea: { x: 0, y: 38, width: 1512, height: 944 },
    scaleFactor: 2,
  });
  fakeScreen.getCursorScreenPoint = () => cursorPoint;

  const wrappedQuery = async () => {
    queryCount += 1;
    return queryGeometry ? queryGeometry() : null;
  };

  const controller = createDynamicIslandController({
    BrowserWindow: FakeBrowserWindow,
    screen: fakeScreen,
    app: { isPackaged: false },
    preloadPath: '/preload.cjs',
    loadAppPage: () => {},
    enableDevToolsShortcut: () => {},
    buildTrayMenu: () => ({
      popup: ({ callback }) => { calls.popupCallbacks.push(callback); },
    }),
    queryGeometry: wrappedQuery,
  });

  return {
    controller,
    fakeScreen,
    createdWindows,
    sentMessages,
    calls,
    getQueryCount: () => queryCount,
  };
}

test('createDynamicIslandController：并发 show 去重、setVisibleOnAllWorkspaces 仅调一次、右键菜单与 Esc 收起穿透', async () => {
  let resolveGeo;
  const geoPromise = new Promise((resolve) => { resolveGeo = resolve; });
  const env = createFakeEnvironment({
    queryGeometry: () => geoPromise,
    cursorPoint: { x: 756, y: 220 },
  });

  // 并发调用两次 show()，只会创建一个窗口
  const p1 = env.controller.show();
  const p2 = env.controller.show();
  assert.equal(env.controller.isVisible(), true);
  resolveGeo(null);
  const [w1, w2] = await Promise.all([p1, p2]);
  assert.equal(env.createdWindows.length, 1);
  assert.equal(w1, w2);

  // panel 配置与 skipTransformProcessType 只在创建时调用一次
  assert.equal(w1.opts.type, 'panel');
  assert.equal(w1.opts.acceptFirstMouse, true);
  assert.equal(w1.opts.enableLargerThanScreen, true);
  assert.equal(w1.opts.focusable, false);
  assert.equal(env.calls.workspaces.length, 1);
  assert.deepEqual(env.calls.workspaces[0], [true, { visibleOnFullScreen: true, skipTransformProcessType: true }]);

  w1.emit('ready-to-show');
  env.controller.ensureOnTop();
  env.controller.setExpandedState({ expanded: true, pinned: false });
  assert.equal(env.calls.workspaces.length, 1); // ensureOnTop / expand 绝不重复调 setVisibleOnAllWorkspaces

  // 右键菜单弹出导致的 blur 不收起展开面板
  w1.webContents.emit('context-menu', { preventDefault: () => {} });
  await new Promise((resolve) => setTimeout(resolve, 160));
  w1.emit('blur');
  assert.equal(env.sentMessages.some((m) => m.channel === 'island:collapse'), false);
  env.calls.popupCallbacks[0]?.();

  // Esc / 按钮收起调用 blur() + setFocusable(false) + 按指针位置恢复穿透
  env.calls.ignoreMouse.length = 0;
  env.controller.setExpandedState({ expanded: false, pinned: false });
  assert.equal(w1._focusable, false);
  assert.equal(env.calls.blurred, 1);
  assert.deepEqual(env.calls.ignoreMouse.at(-1), [true, { forward: true }]);

  // 渲染进程异常崩溃时强制恢复穿透并销毁坏窗口，随后再次 show() 可正常重建新窗口
  env.calls.ignoreMouse.length = 0;
  w1.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(w1.isDestroyed(), true);
  assert.equal(env.controller.getWindow(), null);
  assert.deepEqual(env.calls.ignoreMouse.at(-1), [true, { forward: true }]);

  const wRecovered = await env.controller.show();
  assert.ok(wRecovered);
  assert.notEqual(wRecovered, w1);
  assert.equal(env.createdWindows.length, 2);

  env.controller.destroy();
  assert.equal(env.fakeScreen.listenerCount('display-metrics-changed'), 0);
});

test('createDynamicIslandController：启动中 hide 不弹幽灵窗口，钳制 y 自动降级胶囊，隐藏后不响应屏幕事件', async () => {
  // 场景 A：异步探测尚未完成就被 hide()，中止窗口创建；若随后再次 show() 应正常创建新窗口
  const resolvers = [];
  const envA = createFakeEnvironment({
    queryGeometry: () => new Promise((resolve) => { resolvers.push(resolve); }),
  });
  const pendingShow1 = envA.controller.show();
  envA.controller.hide();
  const pendingShow2 = envA.controller.show();
  resolvers[0](null);
  resolvers[1](null);
  const [created1, created2] = await Promise.all([pendingShow1, pendingShow2]);
  assert.equal(created1, null);
  assert.ok(created2);
  assert.equal(envA.createdWindows.length, 1);
  envA.controller.destroy();

  // 场景 B：窗口已创建但 ready-to-show 前被 hide()，ready-to-show 不弹出
  const envB = createFakeEnvironment();
  const winB = await envB.controller.show();
  envB.controller.hide();
  winB.emit('ready-to-show');
  assert.equal(winB.isVisible(), false);
  assert.equal(envB.fakeScreen.listenerCount('display-metrics-changed'), 0);

  // 场景 C：macOS 将 y=0 钳制到 workArea.y=38 时，自动降级为 pill 布局
  const envC = createFakeEnvironment({ clampY: 38 });
  const winC = await envC.controller.show();
  winC.emit('ready-to-show');
  const lastLayout = envC.sentMessages.filter((m) => m.channel === 'island:layout').at(-1);
  assert.equal(lastLayout.payload.mode, 'pill');
  assert.equal(lastLayout.payload.clampedToWorkArea, true);

  // 隐藏后触发 display-metrics-changed 不再重复调 Swift helper
  const countBeforeHide = envC.getQueryCount();
  envC.controller.hide();
  envC.fakeScreen.emit('display-metrics-changed');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(envC.getQueryCount(), countBeforeHide);

  envC.controller.destroy();
});
