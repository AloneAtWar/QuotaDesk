// 在线模型价格库前端订阅 hook：模块级共享最新缓存状态，
// 桌面端通过 IPC 自动接收主进程后台/手动更新，远程页通过只读接口拉取同一份缓存。
import { useCallback, useEffect, useState } from 'react';

const EMPTY_CATALOG = { source: null, fetchedAt: null, modelCount: 0, models: {}, refreshing: false, error: '' };
let sharedCatalog = EMPTY_CATALOG;
let initialized = false;
let unsubBridge = null;
const listeners = new Set();

const notify = (next) => {
  sharedCatalog = next && typeof next === 'object' ? { ...EMPTY_CATALOG, ...next } : EMPTY_CATALOG;
  for (const listener of listeners) listener(sharedCatalog);
};

const ensureSubscribed = () => {
  const bridge = window.quotaDesk;
  if (!bridge?.getModelPricingCatalog || initialized) return;
  initialized = true;
  bridge.getModelPricingCatalog().then((result) => {
    if (result) notify(result);
  }).catch(() => {});
  if (typeof bridge.onModelPricingCatalogChanged === 'function') {
    unsubBridge = bridge.onModelPricingCatalogChanged((catalog) => {
      if (catalog) notify(catalog);
    });
  }
};

export default function useModelPricingCatalog() {
  const [catalog, setCatalog] = useState(sharedCatalog);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    listeners.add(setCatalog);
    ensureSubscribed();
    if (sharedCatalog !== catalog) setCatalog(sharedCatalog);
    return () => {
      listeners.delete(setCatalog);
      if (listeners.size === 0 && unsubBridge) {
        unsubBridge();
        unsubBridge = null;
        initialized = false;
      }
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = useCallback(async () => {
    const bridge = window.quotaDesk;
    if (!bridge?.refreshModelPricingCatalog) return null;
    setBusy(true);
    try {
      const next = await bridge.refreshModelPricingCatalog();
      if (next) notify(next);
      return next;
    } finally {
      setBusy(false);
    }
  }, []);

  return {
    catalog,
    refreshing: busy || Boolean(catalog?.refreshing),
    canRefresh: Boolean(window.quotaDesk?.refreshModelPricingCatalog),
    refresh,
  };
}
