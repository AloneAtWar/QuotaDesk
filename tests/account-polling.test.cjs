const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the main-process polling flow without starting Electron or accessing real accounts.
const source = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
const mergeSource = source.slice(source.indexOf('const mergePolledAccounts ='), source.indexOf('// MiMo 额度轮询'));
const pollSource = source.slice(source.indexOf('const pollFlights ='), source.indexOf('\nfunction schedulePolling('));

function harness(accounts, query) {
  let state = { accounts, providers: [{ id: 'provider' }], settings: {} };
  const history = [];
  const broadcasts = [];
  const progress = [];
  const batches = [];
  let clock = 0;
  const context = vm.createContext({
    performance: { now: () => clock },
    store: {
      loadState: () => state,
      saveState: (next) => { state = next; },
      getSecrets: () => ({}),
      recordPollBatch: (entries) => {
        batches.push(entries);
        for (const entry of entries) history.push(entry.accountId);
      },
    },
    migrateState: (value) => value,
    cleanState: (value) => value,
    sendState: (value) => broadcasts.push(value),
    sendPollProgress: (value) => progress.push(value),
    queryAccountWithSilentRenewal: query,
    cliIdentityPatch: () => null,
    historyRetentionDays: () => 30,
    resolveWasteWindows: () => [],
    notifyWaste: () => {},
    authStatusForPollError: () => 'reauth_required',
    refreshLiveIdentities: () => {},
    pollInProgress: false,
    // 重置对齐调度在此沙盒中不演练（有 reset-aligned.test.cjs 覆盖纯逻辑）
    nextResetAlignedAt: () => null,
    dueResetAlignedAccounts: () => [],
  });
  vm.runInContext(`${mergeSource}\n${pollSource}`, context);
  return { poll: context.pollState, history, broadcasts, progress, batches, store: context.store,
    checking: () => context.pollInProgress, tick: (ms) => { clock += ms; }, setState: (next) => { state = next; } };
}

const account = (id, extra = {}) => ({ id, providerId: 'provider', ...extra });

test('starts all accounts before any finishes and preserves the latest saved order', async () => {
  const started = [];
  const pending = new Map();
  const accounts = [account('slow'), account('fast')];
  const h = harness(accounts, (item) => {
    started.push(item.id);
    return new Promise((resolve) => pending.set(item.id, resolve));
  });
  const result = h.poll();
  h.setState({ accounts: [accounts[1], { ...accounts[0], name: 'Renamed' }], providers: [{ id: 'provider' }] });
  try {
    assert.deepEqual(started, ['slow', 'fast']);
  } finally {
    // Release pending requests even if a sequential-refresh regression fails the assertion.
    h.tick(320);
    pending.get('fast')?.([{ key: 'weekly', remaining: 80 }]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(h.progress.map((item) => item.id), ['fast']);
    assert.equal(h.progress[0].lastQueryMs, 320);
    assert.equal(h.progress[0].windows[0].remaining, 80);
    assert.equal(h.batches.length, 0);
    h.tick(8000);
    pending.get('slow')?.([{ key: 'weekly', remaining: 20 }]);
  }
  const next = await result;
  assert.deepEqual(Array.from(next.accounts, (item) => item.id), ['fast', 'slow']);
  assert.equal(next.accounts[1].name, 'Renamed');
  assert.equal(next.accounts[0].windows[0].remaining, 80);
  assert.equal(next.accounts[1].windows[0].remaining, 20);
  assert.equal(h.broadcasts.length, 2);
  assert.equal(next.accounts[0].lastQueryMs, 320);
  assert.equal(next.accounts[1].lastQueryMs, 8320);
  assert.equal(h.batches.length, 1);
  assert.deepEqual(h.history.sort(), ['fast', 'slow']);
  assert.equal(h.batches[0].find((entry) => entry.accountId === 'fast').at, next.accounts[0].lastChecked);
});

test('a failed account or missing provider does not prevent successful results', async () => {
  const h = harness([account('bad'), account('good'), account('missing', { providerId: 'absent' })], async (item) => {
    if (item.id === 'bad') throw new Error('Credentials expired');
    return [{ key: 'weekly', remaining: 60 }];
  });
  const next = await h.poll();
  assert.equal(next.accounts[0].status, 'warning');
  assert.equal(next.accounts[0].lastError, 'Credentials expired');
  assert.equal(next.accounts[0].lastQueryMs, 0);
  assert.equal(next.accounts[0].authStatus, 'reauth_required');
  assert.equal(next.accounts[1].status, 'active');
  assert.equal(next.accounts[2].lastError, '找不到厂商配置');
  assert.deepEqual(h.history, ['good']);
});

test('full refresh skips disabled accounts while targeted refresh includes them', async () => {
  const queried = [];
  const h = harness([account('enabled'), account('disabled', { disabled: true })], async (item) => {
    queried.push(item.id);
    return [];
  });
  await h.poll();
  assert.deepEqual(queried, ['enabled']);
  queried.length = 0;
  await h.poll(['disabled']);
  assert.deepEqual(queried, ['disabled']);
});

test('定时和手动全量刷新重叠时，每个账号只查询、推送和记录一次', async () => {
  const calls = [];
  let finish;
  const h = harness([account('fast'), account('slow')], (item) => {
    calls.push(item.id);
    return item.id === 'fast' ? [{ key: 'weekly' }] : new Promise((resolve) => { finish = resolve; });
  });
  const scheduled = h.poll();
  await new Promise((resolve) => setImmediate(resolve));
  const manual = h.poll(null, { manual: true });
  finish([{ key: 'weekly' }]);
  const [first, second] = await Promise.all([scheduled, manual]);
  assert.deepEqual(calls, ['fast', 'slow']);
  assert.deepEqual(h.history, calls);
  assert.deepEqual(h.progress.map((a) => a.id), calls);
  assert.equal(h.batches.length, 1);
  assert.equal(first.lastSync, second.lastSync);
  assert.equal(h.checking(), false);
});

test('单账号测试复用正在运行的全量查询，先返回结果且不影响其他账号', async () => {
  const pending = new Map();
  let count = 0;
  const h = harness([account('a'), account('b')], (item) => {
    count++;
    return new Promise((resolve) => pending.set(item.id, resolve));
  });
  const batch = h.poll();
  const single = h.poll(['a'], { manual: true });
  pending.get('a')([{ key: 'weekly', remaining: 41 }]);
  const partial = await single;
  assert.equal(partial.accounts[0].windows[0].remaining, 41);
  assert.equal(h.checking(), true);
  pending.get('b')([{ key: 'weekly', remaining: 42 }]);
  const next = await batch;
  assert.equal(count, 2);
  assert.deepEqual(h.history, ['a', 'b']);
  assert.equal(next.accounts[0].windows[0].remaining, 41);
  assert.equal(h.checking(), false);
});

test('轮询期间重新登录、删除或停用后，迟到的旧结果不能覆盖新值或写入历史', async () => {
  const pending = [];
  const h = harness([account('a'), account('b'), account('c')], () => new Promise((resolve) => pending.push(resolve)));
  const first = h.poll();
  h.setState({ providers: [{ id: 'provider' }], accounts: [account('a', { endpoint: 'new' }), account('c', { disabled: true })] });
  const second = h.poll(['a']);
  pending[3]([{ key: 'weekly', remaining: 90 }]);
  await second;
  for (const resolve of pending.slice(0, 3)) resolve([{ key: 'weekly', remaining: 1 }]);
  const result = await first;
  assert.equal(result.accounts[0].windows[0].remaining, 90);
  assert.equal(result.accounts[1].lastChecked, undefined);
  assert.deepEqual(h.history, ['a']);
  assert.equal(h.progress.filter((item) => item.id === 'a').length, 1);
});

test('历史写入失败不丢失额度，状态保存异常后仍能重新查询', async () => {
  let count = 0;
  const h = harness([account('a')], async () => [{ key: 'weekly', remaining: ++count }]);
  const save = h.store.saveState;
  h.store.saveState = () => { throw new Error('write failed'); };
  await assert.rejects(h.poll(), /write failed/);
  assert.equal(h.checking(), false);
  h.store.saveState = save;
  h.store.recordPollBatch = () => { throw new Error('disk full'); };
  const next = await h.poll();
  assert.equal(next.accounts[0].windows[0].remaining, 2);
  assert.match(next.accounts[0].lastError, /disk full/);
});

test('同轮历史和周期各读写一次，保留各自的采样时间，打开详情只读历史', () => {
  const { DesktopStore } = require('../electron/storage.cjs');
  const store = Object.create(DesktopStore.prototype);
  const now = Date.now();
  const stamp = (delta) => new Date(now + delta).toISOString();
  const ids = ['a', 'b', 'c'];
  let history = Object.fromEntries(ids.map((id) => [id, [-900000, -600000, -300000].map((offset) => ({
    at: stamp(offset), windows: { weekly: { remaining: 35, resetAt: stamp(-60000) } },
  }))]));
  let cycles = {};
  const counts = [0, 0, 0, 0];
  store.loadHistory = () => { counts[0]++; return history; };
  store.saveHistory = (value) => { counts[1]++; history = value; };
  store.loadCycles = () => { counts[2]++; return cycles; };
  store.saveCycles = (value) => { counts[3]++; cycles = value; };
  const entries = ids.map((accountId, i) => ({
    accountId, at: stamp(-1000 * i), windowKeys: ['weekly'],
    windows: [{ key: 'weekly', remaining: 99, resetAt: stamp(7 * 86400000 - 60000) }],
  }));
  store.recordPollBatch(entries, 7);
  assert.deepEqual(counts, [1, 1, 1, 1]);
  for (const { accountId, at } of entries) {
    assert.equal(history[accountId].at(-1).at, at);
    assert.equal(cycles[accountId].length, 1);
  }
  assert.equal(store.getHistory('a', 7).length, 4);
  assert.deepEqual(counts, [2, 1, 1, 1]);
});
