import {
  clearSession,
  getResourcesBySession,
  getSession,
  getSessionStats,
  hasResource,
  putResource,
  saveSession
} from "../core/db";
import { completeTilePyramids } from "../core/tile-completer";
import { isTrackerUrl } from "../core/tracker-filter";
import { classifyAsset, extractJsonAssetUrls, normalizeUrl } from "../core/url-mapper";
import {
  base64ToUint8Array,
  detectBrowserEngine,
  ext,
  getActiveTab,
  getMostRecentCapturableTab,
  getSessionStorageArea,
  hasAllUrlsPermission,
  isAndroidPlatform,
  isFirefox
} from "../shared/browser-api";
import {
  EMPTY_STATS,
  type AutoLoadResult,
  type BrowserCapabilities,
  type CapturedPage,
  type CaptureSession,
  type CaptureStats,
  type ContentAutoLoadResult,
  type DomSnapshot,
  type FetchedAssetPayload,
  type PickerState,
  type PortMessage,
  type PrepareExportPayload,
  type RuntimeRequest,
  type RuntimeResponse,
  type SessionStatePayload,
  type TargetTabInfo
} from "../shared/types";
import { CdpRecorder } from "./cdp-recorder";
import { FirefoxRecorder } from "./firefox-recorder";
import {
  shouldCaptureMethodAndMime,
  shouldCaptureStatus,
  shouldCaptureUrl,
  stripMimeParams,
  type NetworkRecorder
} from "./recorder-types";

const ACTIVE_SESSION_KEY = "localcopy_active_session_id";
const TARGET_TAB_KEY = "localcopy_target_tab_id";
const PANEL_PORT_NAME = "localcopy-panel";
const BACKFILL_CONCURRENCY = 8;
const BACKFILL_TIMEOUT_MS = 8000;
const MAX_BACKFILL_URLS = 1200;
const MAX_SAME_ORIGIN_FALLBACK = 80;
const MAX_CSS_SUB_URLS = 300;
const MAX_JSON_SUB_URLS = 300;

const engine = detectBrowserEngine();
const recorder: NetworkRecorder = engine === "cdp" ? new CdpRecorder() : new FirefoxRecorder();

const panelPorts = new Set<chrome.runtime.Port>();
const pendingBackfills = new Map<string, Promise<void>>();
const sessionAbortControllers = new Map<string, AbortController>();
const autoLoadControllers = new Map<number, AbortController>();
const filteredCounts = new Map<string, number>();
const navDebounceTimers = new Map<number, ReturnType<typeof setTimeout>>();
let activeSessionId: string | null = null;
let controlTargetTabId: number | null = null;
let broadcastTimer: ReturnType<typeof setTimeout> | null = null;
let lastErrorMessage: string | undefined;

async function getStoredTargetTabId(): Promise<number | null> {
  if (typeof controlTargetTabId === "number") return controlTargetTabId;
  const area = await getSessionStorageArea();
  if (!area?.get) return null;
  const result = await area.get(TARGET_TAB_KEY);
  const raw = result?.[TARGET_TAB_KEY];
  controlTargetTabId = typeof raw === "number" ? raw : null;
  return controlTargetTabId;
}

async function setStoredTargetTabId(tabId: number | null): Promise<void> {
  controlTargetTabId = tabId;
  const area = await getSessionStorageArea();
  if (!area) return;
  if (typeof tabId === "number") {
    await area.set({ [TARGET_TAB_KEY]: tabId });
  } else {
    await area.remove(TARGET_TAB_KEY);
  }
}

async function resolveCapturableTab(requestedTabId?: number): Promise<chrome.tabs.Tab | undefined> {
  if (requestedTabId) {
    const requested = await ext?.tabs?.get?.(requestedTabId).catch(() => undefined);
    if (requested?.id && requested.url && shouldCaptureUrl(requested.url)) {
      return requested;
    }
  }
  const active = await getActiveTab();
  if (active?.id && active.url && shouldCaptureUrl(active.url)) {
    return active;
  }
  const storedId = await getStoredTargetTabId();
  if (storedId) {
    const stored = await ext?.tabs?.get?.(storedId).catch(() => undefined);
    if (stored?.id && stored.url && shouldCaptureUrl(stored.url)) {
      return stored;
    }
  }
  return getMostRecentCapturableTab(shouldCaptureUrl);
}

async function getTargetTabInfo(requestedTabId?: number): Promise<TargetTabInfo | null> {
  const tab = await resolveCapturableTab(requestedTabId);
  if (!tab?.id || !tab.url) return null;
  return {
    tabId: tab.id,
    url: tab.url,
    title: tab.title || tab.url
  };
}

async function openControlTab(sourceTab?: chrome.tabs.Tab): Promise<void> {
  const baseUrl: string = ext?.runtime?.getURL?.("sidepanel/index.html") ?? "";
  let targetTabId: number | null = await getStoredTargetTabId();
  if (
    sourceTab?.id &&
    sourceTab.url &&
    (!baseUrl || !sourceTab.url.startsWith(baseUrl)) &&
    shouldCaptureUrl(sourceTab.url)
  ) {
    targetTabId = sourceTab.id;
    await setStoredTargetTabId(sourceTab.id);
    broadcast({
      type: "TARGET_TAB_UPDATE",
      payload: {
        tabId: sourceTab.id,
        url: sourceTab.url,
        title: sourceTab.title || sourceTab.url
      }
    });
  }
  const allTabs: chrome.tabs.Tab[] = (await ext?.tabs?.query?.({})) ?? [];
  const existing = baseUrl
    ? allTabs.find((t) => Boolean(t.id && t.url && t.url.startsWith(baseUrl)))
    : undefined;
  if (existing?.id) {
    if (sourceTab?.id !== existing.id) {
      await ext.tabs.update(existing.id, { active: true });
    }
    return;
  }
  const query = targetTabId ? `?mode=tab&targetTabId=${targetTabId}` : "?mode=tab";
  await ext.tabs.create({ url: `${baseUrl}${query}` });
}

function configureActionBehavior(): void {
  if (ext?.sidePanel?.setPanelBehavior) {
    ext.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {
      // Fallback handled on click if needed.
    });
  } else if (ext?.sidebarAction?.toggle && ext?.action?.onClicked) {
    // Firefox requires sidebarAction.toggle() synchronously in the user gesture handler.
    ext.action.onClicked.addListener(() => {
      ext.sidebarAction.toggle();
    });
  } else if (ext?.action?.onClicked) {
    // Firefox for Android lacks sidebars; open or focus the extension control tab.
    ext.action.onClicked.addListener((tab: chrome.tabs.Tab) => {
      void openControlTab(tab);
    });
  }
}

configureActionBehavior();

async function getStoredSessionId(): Promise<string | null> {
  if (activeSessionId) return activeSessionId;
  const area = await getSessionStorageArea();
  if (!area?.get) return null;
  const result = await area.get(ACTIVE_SESSION_KEY);
  activeSessionId = result?.[ACTIVE_SESSION_KEY] ?? null;
  return activeSessionId;
}

async function setStoredSessionId(sessionId: string | null): Promise<void> {
  activeSessionId = sessionId;
  const area = await getSessionStorageArea();
  if (!area) return;
  if (sessionId) {
    await area.set({ [ACTIVE_SESSION_KEY]: sessionId });
  } else {
    await area.remove(ACTIVE_SESSION_KEY);
  }
}

async function buildSessionState(): Promise<SessionStatePayload> {
  const sessionId = await getStoredSessionId();
  if (!sessionId) {
    return { session: null, stats: { ...EMPTY_STATS }, lastError: lastErrorMessage };
  }
  const session = await getSession(sessionId);
  if (!session) {
    return { session: null, stats: { ...EMPTY_STATS }, lastError: lastErrorMessage };
  }
  const inMemFiltered = filteredCounts.get(sessionId);
  if (typeof inMemFiltered === "number" && inMemFiltered > (session.filteredCount ?? 0)) {
    session.filteredCount = inMemFiltered;
  }
  const stats = await getSessionStats(sessionId);
  return { session, stats, lastError: lastErrorMessage };
}

function scheduleBroadcast(): void {
  if (panelPorts.size === 0 || broadcastTimer) return;
  broadcastTimer = setTimeout(async () => {
    broadcastTimer = null;
    try {
      const payload = await buildSessionState();
      broadcast({ type: "STATE_UPDATE", payload });
    } catch {
      // Ignore transient broadcast failures when panel closes.
    }
  }, 220);
}

function broadcast(message: PortMessage): void {
  for (const port of panelPorts) {
    try {
      port.postMessage(message);
    } catch {
      panelPorts.delete(port);
    }
  }
}

ext?.runtime?.onConnect?.addListener((port: chrome.runtime.Port) => {
  if (port.name !== PANEL_PORT_NAME) return;
  panelPorts.add(port);
  void buildSessionState().then((payload) => {
    try {
      port.postMessage({ type: "STATE_UPDATE", payload } satisfies PortMessage);
    } catch {
      panelPorts.delete(port);
    }
  });
  port.onDisconnect.addListener(() => {
    panelPorts.delete(port);
  });
});

ext?.tabs?.onActivated?.addListener((activeInfo: { tabId: number }) => {
  void (async () => {
    const tab = await ext?.tabs?.get?.(activeInfo.tabId).catch(() => undefined);
    const baseUrl: string = ext?.runtime?.getURL?.("sidepanel/index.html") ?? "";
    if (!tab?.id || !tab.url || (baseUrl && tab.url.startsWith(baseUrl)) || !shouldCaptureUrl(tab.url)) {
      return;
    }
    await setStoredTargetTabId(tab.id);
    broadcast({
      type: "TARGET_TAB_UPDATE",
      payload: {
        tabId: tab.id,
        url: tab.url,
        title: tab.title || tab.url
      }
    });
  })();
});

async function injectDomCapturer(tabId: number): Promise<void> {
  await ext.scripting.executeScript({
    target: { tabId },
    files: ["content/dom-capturer.js"]
  });
}

async function sendTabMessage<T>(tabId: number, message: unknown): Promise<T> {
  return ext.tabs.sendMessage(tabId, message);
}

interface BackgroundFetchResult {
  url: string;
  mimeType: string;
  status: number;
  body: Uint8Array;
}

function getSessionAbortController(sessionId: string): AbortController {
  let controller = sessionAbortControllers.get(sessionId);
  if (!controller || controller.signal.aborted) {
    controller = new AbortController();
    sessionAbortControllers.set(sessionId, controller);
  }
  return controller;
}

async function fetchResourceInBackground(
  url: string,
  pageOrigin: string,
  callerSignal?: AbortSignal,
  filterTrackers = true
): Promise<BackgroundFetchResult | null> {
  if (!shouldCaptureUrl(url) || callerSignal?.aborted) return null;
  if (filterTrackers && isTrackerUrl(url, pageOrigin)) return null;

  const isSameOrigin = (() => {
    try {
      return new URL(url).origin === pageOrigin;
    } catch {
      return false;
    }
  })();

  const attempt = async (credentials: RequestCredentials): Promise<Response | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BACKFILL_TIMEOUT_MS);
    const onCallerAbort = () => controller.abort();
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    try {
      return await fetch(url, {
        method: "GET",
        credentials,
        signal: controller.signal
      });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  };

  let response = await attempt(isSameOrigin ? "include" : "omit");
  if (response && !isSameOrigin && (response.status === 401 || response.status === 403)) {
    response = await attempt("include");
  }
  if (!response || !shouldCaptureStatus(response.status)) return null;

  const mimeType = stripMimeParams(response.headers.get("content-type") ?? "");
  if (!shouldCaptureMethodAndMime("GET", mimeType)) return null;

  try {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength === 0) return null;
    return {
      url: response.url || url,
      mimeType,
      status: response.status,
      body: new Uint8Array(buffer)
    };
  } catch {
    return null;
  }
}

function extractCssSubUrls(cssText: string, baseUrl: string): string[] {
  const urls: string[] = [];
  const importRe = /@import\s+(?:url\(\s*)?(['"])([^'"]+)\1(?:\s*\))?/gi;
  const urlRe = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;

  let match: RegExpExecArray | null;
  while ((match = importRe.exec(cssText)) !== null) {
    const norm = normalizeUrl(match[2], baseUrl);
    if (norm && shouldCaptureUrl(norm)) urls.push(norm);
  }
  while ((match = urlRe.exec(cssText)) !== null) {
    const norm = normalizeUrl(match[2], baseUrl);
    if (norm && shouldCaptureUrl(norm)) urls.push(norm);
  }
  return urls;
}

async function persistFetchedResource(
  sessionId: string,
  pageUrl: string,
  item: BackgroundFetchResult,
  pageOrigin?: string,
  filterTrackers = true
): Promise<boolean> {
  const normalized = normalizeUrl(item.url, pageUrl);
  if (!normalized) return false;
  if (filterTrackers && isTrackerUrl(normalized, pageOrigin)) return false;
  const category = classifyAsset(item.url, item.mimeType);
  await putResource({
    sessionId,
    url: item.url,
    normalizedUrl: normalized,
    method: "GET",
    status: item.status || 200,
    mimeType: item.mimeType,
    resourceType: category,
    category,
    body: item.body,
    headers: item.mimeType ? { "content-type": item.mimeType } : {},
    timestamp: Date.now(),
    size: item.body.byteLength
  });
  return true;
}

async function upsertSessionPage(
  sessionId: string,
  patch: {
    url: string;
    title?: string;
    originalHtml?: string;
    renderedHtml?: string;
    adoptedStyles?: CapturedPage["adoptedStyles"];
    removedSelectors?: string[];
  }
): Promise<void> {
  const session = await getSession(sessionId);
  if (!session || !patch.url) return;
  const normalized = normalizeUrl(patch.url, session.url);
  if (!normalized) return;

  try {
    const parsed = new URL(normalized);
    if (session.origin && parsed.origin !== session.origin) return;
  } catch {
    return;
  }

  const pages = Array.isArray(session.pages) ? [...session.pages] : [];
  const existingIdx = pages.findIndex((p) => p.normalizedUrl === normalized);
  const now = Date.now();

  if (existingIdx >= 0) {
    const current = pages[existingIdx];
    pages[existingIdx] = {
      ...current,
      url: patch.url || current.url,
      title: patch.title || current.title,
      originalHtml: patch.originalHtml?.trim() ? patch.originalHtml : current.originalHtml,
      renderedHtml: patch.renderedHtml?.trim() ? patch.renderedHtml : current.renderedHtml,
      adoptedStyles: patch.adoptedStyles ?? current.adoptedStyles,
      removedSelectors: patch.removedSelectors ?? current.removedSelectors,
      capturedAt: now
    };
  } else {
    const isEntry = pages.length === 0;
    pages.push({
      url: patch.url,
      normalizedUrl: normalized,
      title: patch.title || session.title,
      originalHtml: patch.originalHtml?.trim() ? patch.originalHtml : undefined,
      renderedHtml: patch.renderedHtml?.trim() ? patch.renderedHtml : undefined,
      adoptedStyles: patch.adoptedStyles,
      removedSelectors: patch.removedSelectors,
      capturedAt: now,
      isEntry
    });
    if (isEntry) {
      session.url = patch.url;
      if (patch.originalHtml?.trim() && !session.originalDocumentHtml?.trim()) {
        session.originalDocumentHtml = patch.originalHtml;
      }
    }
  }

  const entryNorm = normalizeUrl(session.url, session.url);
  if (normalized === entryNorm && patch.originalHtml?.trim() && !session.originalDocumentHtml?.trim()) {
    session.originalDocumentHtml = patch.originalHtml;
  }

  const inMemFiltered = filteredCounts.get(sessionId);
  if (typeof inMemFiltered === "number") {
    session.filteredCount = Math.max(session.filteredCount ?? 0, inMemFiltered);
  }
  session.pages = pages;
  await saveSession(session);
  scheduleBroadcast();
}

async function ensureOriginalDocumentHtml(
  session: CaptureSession,
  signal?: AbortSignal
): Promise<void> {
  if (session.originalDocumentHtml?.trim() || signal?.aborted) return;
  const fetched = await fetchResourceInBackground(
    session.url,
    session.origin,
    signal,
    session.filterTrackers !== false
  );
  if (!fetched || !fetched.mimeType.includes("html") || fetched.body.byteLength === 0) return;
  const htmlText = new TextDecoder("utf-8", { fatal: false }).decode(fetched.body);
  if (!htmlText.trim()) return;
  const current = (await getSession(session.sessionId)) ?? session;
  if (!current.originalDocumentHtml?.trim()) {
    current.originalDocumentHtml = htmlText;
    await saveSession(current);
  }
  await upsertSessionPage(session.sessionId, {
    url: session.url,
    originalHtml: htmlText
  });
}

async function fetchMissingBatchInBackground(
  urls: string[],
  sessionId: string,
  pageUrl: string,
  pageOrigin: string,
  signal?: AbortSignal,
  filterTrackers = true
): Promise<{ saved: number; failedSameOrigin: string[] }> {
  let cursor = 0;
  let saved = 0;
  const failedSameOrigin: string[] = [];

  async function worker(): Promise<void> {
    while (cursor < urls.length && !signal?.aborted) {
      const idx = cursor++;
      const targetUrl = urls[idx];
      if (filterTrackers && isTrackerUrl(targetUrl, pageOrigin)) continue;
      if (await hasResource(sessionId, targetUrl)) continue;
      const fetched = await fetchResourceInBackground(targetUrl, pageOrigin, signal, filterTrackers);
      if (fetched) {
        if (await persistFetchedResource(sessionId, pageUrl, fetched, pageOrigin, filterTrackers)) {
          saved += 1;
          if (saved % 8 === 0) scheduleBroadcast();
        }
      } else {
        try {
          if (new URL(targetUrl).origin === pageOrigin) {
            failedSameOrigin.push(targetUrl);
          }
        } catch {
          // Ignore invalid URL.
        }
      }
    }
  }

  const pool = Array.from({ length: Math.min(BACKFILL_CONCURRENCY, urls.length) }, () => worker());
  await Promise.all(pool);
  return { saved, failedSameOrigin };
}

async function captureDomAndBackfill(
  tabId: number,
  sessionId: string,
  signal?: AbortSignal
): Promise<{ domSnapshot: DomSnapshot; recoveredCount: number }> {
  await injectDomCapturer(tabId);
  const domSnapshot = await sendTabMessage<DomSnapshot>(tabId, { type: "CAPTURE_DOM" });
  const session = await getSession(sessionId);
  const pageUrl = session?.url || domSnapshot.url;
  const filterTrackers = session?.filterTrackers !== false;
  const pageOrigin = (() => {
    try {
      return session?.origin || new URL(pageUrl).origin;
    } catch {
      return "";
    }
  })();

  if (session && domSnapshot.url) {
    await upsertSessionPage(sessionId, {
      url: domSnapshot.url,
      title: domSnapshot.title,
      renderedHtml: domSnapshot.renderedHtml,
      adoptedStyles: domSnapshot.adoptedStyles,
      removedSelectors: domSnapshot.removedSelectors
    });
  }

  const missingUrls: string[] = [];
  const seen = new Set<string>();
  for (const rawUrl of domSnapshot.discoveredUrls ?? []) {
    if (!shouldCaptureUrl(rawUrl)) continue;
    const normalized = normalizeUrl(rawUrl, domSnapshot.url);
    if (!normalized || seen.has(normalized)) continue;
    if (filterTrackers && isTrackerUrl(normalized, pageOrigin)) continue;
    seen.add(normalized);
    if (!(await hasResource(sessionId, normalized))) {
      missingUrls.push(normalized);
    }
  }

  let recoveredCount = 0;
  if (missingUrls.length > 0 && !signal?.aborted) {
    const batch = missingUrls.slice(0, MAX_BACKFILL_URLS);
    const { saved, failedSameOrigin } = await fetchMissingBatchInBackground(
      batch,
      sessionId,
      pageUrl,
      pageOrigin,
      signal,
      filterTrackers
    );
    recoveredCount += saved;

    // Same-origin fallback inside page context (preserves Firefox container/partitioned cookies).
    if (failedSameOrigin.length > 0 && !signal?.aborted) {
      try {
        const fetched = await sendTabMessage<FetchedAssetPayload[]>(tabId, {
          type: "FETCH_MISSING_ASSETS",
          urls: failedSameOrigin.slice(0, MAX_SAME_ORIGIN_FALLBACK)
        });
        for (const item of fetched ?? []) {
          if (!item.base64Body) continue;
          const body = base64ToUint8Array(item.base64Body);
          if (
            await persistFetchedResource(
              sessionId,
              domSnapshot.url,
              {
                url: item.url,
                mimeType: item.mimeType,
                status: item.status || 200,
                body
              },
              pageOrigin,
              filterTrackers
            )
          ) {
            recoveredCount += 1;
          }
        }
      } catch {
        // Best-effort fallback.
      }
    }
  }

  // Second pass: crawl @import and url(...) inside captured CSS for fonts, sprites, and icons.
  if (!signal?.aborted) {
    try {
      const resources = await getResourcesBySession(sessionId);
      const decoder = new TextDecoder("utf-8", { fatal: false });
      const cssSubUrls: string[] = [];
      const seenCss = new Set<string>();
      for (const res of resources) {
        if (cssSubUrls.length >= MAX_CSS_SUB_URLS) break;
        if (res.category !== "css") continue;
        const cssText = decoder.decode(res.body);
        for (const subUrl of extractCssSubUrls(cssText, res.url)) {
          if (cssSubUrls.length >= MAX_CSS_SUB_URLS) break;
          if (filterTrackers && isTrackerUrl(subUrl, pageOrigin)) continue;
          if (seenCss.has(subUrl)) continue;
          seenCss.add(subUrl);
          if (!(await hasResource(sessionId, subUrl))) {
            cssSubUrls.push(subUrl);
          }
        }
      }
      if (cssSubUrls.length > 0) {
        const { saved } = await fetchMissingBatchInBackground(
          cssSubUrls,
          sessionId,
          pageUrl,
          pageOrigin,
          signal,
          filterTrackers
        );
        recoveredCount += saved;
      }
    } catch {
      // Best-effort CSS sub-asset crawl.
    }
  }

  // Third pass: crawl captured JSON payloads for embedded media/sprite/asset URLs.
  if (!signal?.aborted) {
    try {
      const resources = await getResourcesBySession(sessionId);
      const decoder = new TextDecoder("utf-8", { fatal: false });
      const jsonSubUrls: string[] = [];
      const seenJson = new Set<string>();
      for (const res of resources) {
        if (jsonSubUrls.length >= MAX_JSON_SUB_URLS) break;
        if (res.category !== "data") continue;
        if (res.body.byteLength === 0 || res.body.byteLength > 2_000_000) continue;
        const isJson =
          res.mimeType.toLowerCase().includes("json") || /\.json(?:[?#]|$)/i.test(res.url);
        if (!isJson) continue;
        const jsonText = decoder.decode(res.body);
        const remaining = MAX_JSON_SUB_URLS - jsonSubUrls.length;
        for (const subUrl of extractJsonAssetUrls(jsonText, res.url, remaining, pageOrigin)) {
          if (jsonSubUrls.length >= MAX_JSON_SUB_URLS) break;
          if (!shouldCaptureUrl(subUrl) || seenJson.has(subUrl)) continue;
          if (filterTrackers && isTrackerUrl(subUrl, pageOrigin)) continue;
          seenJson.add(subUrl);
          if (!(await hasResource(sessionId, subUrl))) {
            jsonSubUrls.push(subUrl);
          }
        }
      }
      if (jsonSubUrls.length > 0) {
        const { saved } = await fetchMissingBatchInBackground(
          jsonSubUrls,
          sessionId,
          pageUrl,
          pageOrigin,
          signal,
          filterTrackers
        );
        recoveredCount += saved;
      }
    } catch {
      // Best-effort JSON sub-asset crawl.
    }
  }

  if (session && !signal?.aborted) {
    await ensureOriginalDocumentHtml(session, signal);
  }

  scheduleBroadcast();
  return { domSnapshot, recoveredCount };
}

async function abortAutoLoadOnTab(tabId: number): Promise<void> {
  const controller = autoLoadControllers.get(tabId);
  if (controller) {
    controller.abort();
  }
  try {
    await sendTabMessage(tabId, { type: "ABORT_AUTO_LOAD" });
  } catch {
    // Best-effort abort when tab or content script is unavailable.
  }
}

async function runAutoLoadOnTab(
  tabId: number,
  sessionId: string,
  maxDurationMs?: number
): Promise<AutoLoadResult> {
  const prevController = autoLoadControllers.get(tabId);
  if (prevController) prevController.abort();
  const controller = new AbortController();
  autoLoadControllers.set(tabId, controller);

  let completedTiles = 0;
  let backfilledAssets = 0;

  try {
    await injectDomCapturer(tabId);
    const contentResult = await sendTabMessage<ContentAutoLoadResult>(tabId, {
      type: "AUTO_LOAD_LAZY",
      maxDurationMs
    });

    if (!contentResult.aborted && !controller.signal.aborted) {
      await recorder.waitForIdle(tabId, 1200, 8000);
    }

    const session = await getSession(sessionId);
    if (session && !contentResult.aborted && !controller.signal.aborted) {
      const resources = await getResourcesBySession(sessionId);
      const existingNormalized = new Set(resources.map((r) => r.normalizedUrl));

      completedTiles = await completeTilePyramids({
        capturedUrls: resources.map((r) => r.url),
        hasUrl: (norm) => existingNormalized.has(norm),
        fetchTile: (url, sig) =>
          fetchResourceInBackground(url, session.origin, sig, session.filterTrackers !== false),
        onTile: async (tile) => {
          const norm = normalizeUrl(tile.url, session.url);
          if (norm) existingNormalized.add(norm);
          await persistFetchedResource(
            sessionId,
            session.url,
            tile,
            session.origin,
            session.filterTrackers !== false
          );
          if (completedTiles % 10 === 0) scheduleBroadcast();
        },
        signal: controller.signal
      });
    }

    if (!contentResult.aborted && !controller.signal.aborted) {
      const { recoveredCount } = await captureDomAndBackfill(tabId, sessionId, controller.signal);
      backfilledAssets = recoveredCount;
    }

    scheduleBroadcast();
    return {
      steps: contentResult.steps,
      lazyAttrsActivated: contentResult.lazyAttrsActivated,
      panZoomSteps: contentResult.panZoomSteps ?? 0,
      completedTiles,
      backfilledAssets,
      aborted: contentResult.aborted || controller.signal.aborted
    };
  } finally {
    if (autoLoadControllers.get(tabId) === controller) {
      autoLoadControllers.delete(tabId);
    }
  }
}

async function createAndStartSession(tabId?: number, filterTrackers = true): Promise<CaptureSession> {
  lastErrorMessage = undefined;
  const tab = await resolveCapturableTab(tabId);
  if (!tab?.id || !tab.url || !shouldCaptureUrl(tab.url)) {
    throw new Error("Open an http:// or https:// web page before recording.");
  }

  const prevId = await getStoredSessionId();
  if (prevId) {
    const prev = await getSession(prevId);
    if (prev && recorder.isRecording(prev.tabId)) {
      await recorder.stop(prev.tabId);
    }
  }

  const parsed = new URL(tab.url);
  const entryNormalized = normalizeUrl(tab.url, tab.url) ?? tab.url;
  const sessionId = `session_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const session: CaptureSession = {
    sessionId,
    tabId: tab.id,
    url: tab.url,
    origin: parsed.origin,
    title: tab.title || parsed.hostname,
    startedAt: Date.now(),
    status: "recording",
    engine,
    filterTrackers,
    filteredCount: 0,
    pages: [
      {
        url: tab.url,
        normalizedUrl: entryNormalized,
        title: tab.title || parsed.hostname,
        capturedAt: Date.now(),
        isEntry: true
      }
    ]
  };

  filteredCounts.set(sessionId, 0);
  await saveSession(session);
  await setStoredSessionId(sessionId);

  await recorder.start(tab.id, sessionId, {
    sessionOrigin: parsed.origin,
    filterTrackers,
    onFiltered: () => {
      const next = (filteredCounts.get(sessionId) ?? 0) + 1;
      filteredCounts.set(sessionId, next);
      if (next % 5 === 1) scheduleBroadcast();
    },
    onResource: async (resource) => {
      await putResource(resource);
      scheduleBroadcast();
    },
    onDocumentHtml: (html, url) => {
      void upsertSessionPage(sessionId, {
        url,
        originalHtml: html
      });
    },
    onDetached: (reason) => {
      void (async () => {
        const current = await getSession(sessionId);
        if (!current) return;
        current.status = "idle";
        current.filteredCount = filteredCounts.get(sessionId) ?? current.filteredCount ?? 0;
        await saveSession(current);
        lastErrorMessage =
          reason === "canceled_by_user"
            ? "Recording stopped because the browser debugger banner was closed."
            : undefined;
        scheduleBroadcast();
      })();
    }
  });

  scheduleBroadcast();
  return session;
}

async function resolvePickerTabId(requestedTabId?: number): Promise<number> {
  if (requestedTabId) return requestedTabId;
  const sessionId = await getStoredSessionId();
  if (sessionId) {
    const session = await getSession(sessionId);
    if (session?.tabId) {
      const tab = await ext.tabs.get(session.tabId).catch(() => undefined);
      if (tab?.id) return tab.id;
    }
  }
  const targetTab = await resolveCapturableTab();
  if (!targetTab?.id) {
    throw new Error("No web page tab available for page cleaning.");
  }
  return targetTab.id;
}

// Track same-origin multi-page navigations and SPA pushState route changes while recording.
ext?.tabs?.onUpdated?.addListener((tabId: number, changeInfo: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => {
  if (changeInfo.status !== "complete" && !changeInfo.url) return;
  if (!recorder.isRecording(tabId)) return;
  const navUrl = changeInfo.url || tab.url;
  if (!navUrl || !shouldCaptureUrl(navUrl)) return;

  const prevTimer = navDebounceTimers.get(tabId);
  if (prevTimer) clearTimeout(prevTimer);
  const timer = setTimeout(() => {
    navDebounceTimers.delete(tabId);
    void (async () => {
      const sessionId = await getStoredSessionId();
      if (!sessionId) return;
      const session = await getSession(sessionId);
      if (!session || session.tabId !== tabId || !recorder.isRecording(tabId)) return;
      try {
        if (new URL(navUrl).origin !== session.origin) return;
      } catch {
        return;
      }
      const controller = getSessionAbortController(sessionId);
      await captureDomAndBackfill(tabId, sessionId, controller.signal).catch(() => undefined);
    })();
  }, 500);
  navDebounceTimers.set(tabId, timer);
});

async function handleMessage(request: RuntimeRequest): Promise<RuntimeResponse> {
  try {
    switch (request.type) {
      case "GET_CAPABILITIES": {
        const android = await isAndroidPlatform();
        const uiMode: BrowserCapabilities["uiMode"] = ext?.sidePanel?.setPanelBehavior
          ? "sidepanel"
          : ext?.sidebarAction?.toggle
            ? "sidebar"
            : "tab";
        const capabilities: BrowserCapabilities = {
          browser: isFirefox() ? "firefox" : "chromium",
          engine,
          hasDirectoryPicker: false, // Evaluated directly inside side panel window.
          hasAllUrlsPermission: await hasAllUrlsPermission(),
          isAndroid: android,
          uiMode
        };
        return { ok: true, data: capabilities };
      }

      case "GET_TARGET_TAB": {
        return { ok: true, data: await getTargetTabInfo() };
      }

      case "SWITCH_TO_TARGET_TAB": {
        let tabId = request.tabId;
        if (!tabId) {
          const sessionId = await getStoredSessionId();
          if (sessionId) {
            const session = await getSession(sessionId);
            if (session?.tabId) tabId = session.tabId;
          }
        }
        const target = await resolveCapturableTab(tabId);
        if (!target?.id) {
          return {
            ok: false,
            error: "No http:// or https:// tab is open.",
            code: "NO_ACTIVE_TAB"
          };
        }
        await ext.tabs.update(target.id, { active: true });
        return { ok: true, data: { tabId: target.id } };
      }

      case "GET_SESSION_STATE": {
        return { ok: true, data: await buildSessionState() };
      }

      case "START_RECORDING": {
        if (isFirefox() && !(await hasAllUrlsPermission())) {
          return {
            ok: false,
            error: "Grant site access permission before recording on Firefox.",
            code: "MISSING_HOST_PERMISSION"
          };
        }
        const session = await createAndStartSession(request.tabId, request.filterTrackers !== false);
        // Kick off non-blocking initial backfill so assets loaded before Start Recording are captured.
        const controller = getSessionAbortController(session.sessionId);
        const task = captureDomAndBackfill(session.tabId, session.sessionId, controller.signal)
          .then(() => undefined)
          .catch(() => undefined)
          .finally(() => {
            if (pendingBackfills.get(session.sessionId) === task) {
              pendingBackfills.delete(session.sessionId);
            }
          });
        pendingBackfills.set(session.sessionId, task);
        return { ok: true, data: await buildSessionState() };
      }

      case "STOP_RECORDING": {
        const sessionId = await getStoredSessionId();
        if (!sessionId) {
          return { ok: true, data: await buildSessionState() };
        }
        const session = await getSession(sessionId);
        if (session) {
          await abortAutoLoadOnTab(session.tabId);
          await recorder.stop(session.tabId);
          session.status = "idle";
          await saveSession(session);
        }
        scheduleBroadcast();
        return { ok: true, data: await buildSessionState() };
      }

      case "QUICK_SNAPSHOT": {
        if (isFirefox() && !(await hasAllUrlsPermission())) {
          return {
            ok: false,
            error: "Grant site access permission before capturing on Firefox.",
            code: "MISSING_HOST_PERMISSION"
          };
        }
        const session = await createAndStartSession(request.tabId, request.filterTrackers !== false);
        session.status = "capturing";
        await saveSession(session);
        scheduleBroadcast();

        await recorder.reloadAndWaitForIdle(session.tabId, 1500, 15000);
        if (request.autoLoadLazy !== false) {
          await runAutoLoadOnTab(session.tabId, session.sessionId, 25_000);
        } else {
          await captureDomAndBackfill(session.tabId, session.sessionId);
        }
        await recorder.stop(session.tabId);

        const refreshed = (await getSession(session.sessionId)) ?? session;
        refreshed.status = "idle";
        await saveSession(refreshed);
        scheduleBroadcast();
        return { ok: true, data: await buildSessionState() };
      }

      case "AUTO_LOAD_LAZY": {
        const sessionId = await getStoredSessionId();
        if (!sessionId) {
          return {
            ok: false,
            error: "Start recording before running Auto-Load.",
            code: "NO_SESSION"
          };
        }
        const session = await getSession(sessionId);
        if (!session || !recorder.isRecording(session.tabId)) {
          return {
            ok: false,
            error: "Start recording before running Auto-Load.",
            code: "NO_SESSION"
          };
        }
        const result = await runAutoLoadOnTab(session.tabId, session.sessionId);
        return { ok: true, data: { state: await buildSessionState(), result } };
      }

      case "ABORT_AUTO_LOAD": {
        const sessionId = await getStoredSessionId();
        if (sessionId) {
          const session = await getSession(sessionId);
          if (session) await abortAutoLoadOnTab(session.tabId);
        }
        return { ok: true, data: { aborted: true } };
      }

      case "PREPARE_EXPORT": {
        const sessionId = await getStoredSessionId();
        if (!sessionId) {
          return {
            ok: false,
            error: "No active capture session. Record or snapshot a page first.",
            code: "NO_SESSION"
          };
        }
        const session = await getSession(sessionId);
        if (!session) {
          return {
            ok: false,
            error: "Capture session metadata was not found.",
            code: "NO_SESSION"
          };
        }

        if (recorder.isRecording(session.tabId)) {
          await recorder.stop(session.tabId);
        }
        session.status = "packaging";
        await saveSession(session);
        scheduleBroadcast();

        const targetTab = (await ext.tabs.get(session.tabId).catch(() => undefined)) ?? (await resolveCapturableTab());
        if (!targetTab?.id) {
          session.status = "idle";
          await saveSession(session);
          return {
            ok: false,
            error: "The captured tab is no longer open. Re-open the page to export DOM state.",
            code: "NO_ACTIVE_TAB"
          };
        }

        const pending = pendingBackfills.get(session.sessionId);
        if (pending) {
          await pending;
        }

        // Close picker overlay HUD cleanly before capturing final DOM while keeping removals intact.
        try {
          await sendTabMessage(targetTab.id, { type: "TOGGLE_ELEMENT_PICKER", active: false });
        } catch {
          // Best-effort cleanup if content script is not injected yet.
        }

        const { domSnapshot, recoveredCount } = await captureDomAndBackfill(
          targetTab.id,
          session.sessionId
        );
        const latest = (await getSession(session.sessionId)) ?? session;
        latest.title = domSnapshot.title || latest.title;
        latest.filteredCount = filteredCounts.get(session.sessionId) ?? latest.filteredCount ?? 0;
        latest.status = "idle";
        await saveSession(latest);

        const stats: CaptureStats = await getSessionStats(session.sessionId);
        scheduleBroadcast();

        const payload: PrepareExportPayload = {
          session: latest,
          domSnapshot,
          stats,
          recoveredCount
        };
        return { ok: true, data: payload };
      }

      case "TOGGLE_ELEMENT_PICKER": {
        const tabId = await resolvePickerTabId(request.tabId);
        await injectDomCapturer(tabId);
        const state = await sendTabMessage<PickerState>(tabId, {
          type: "TOGGLE_ELEMENT_PICKER",
          active: request.active
        });
        broadcast({ type: "PICKER_UPDATE", payload: state });
        return { ok: true, data: state };
      }

      case "UNDO_PICKED_ELEMENT": {
        const tabId = await resolvePickerTabId(request.tabId);
        await injectDomCapturer(tabId);
        const state = await sendTabMessage<PickerState>(tabId, { type: "UNDO_PICKED_ELEMENT" });
        broadcast({ type: "PICKER_UPDATE", payload: state });
        return { ok: true, data: state };
      }

      case "RESTORE_PICKED_ELEMENTS": {
        const tabId = await resolvePickerTabId(request.tabId);
        await injectDomCapturer(tabId);
        const state = await sendTabMessage<PickerState>(tabId, { type: "RESTORE_PICKED_ELEMENTS" });
        broadcast({ type: "PICKER_UPDATE", payload: state });
        return { ok: true, data: state };
      }

      case "GET_PICKER_STATE": {
        try {
          const tabId = await resolvePickerTabId(request.tabId);
          const state = await sendTabMessage<PickerState>(tabId, { type: "GET_PICKER_STATE" });
          return { ok: true, data: state ?? { active: false, removedCount: 0 } };
        } catch {
          return { ok: true, data: { active: false, removedCount: 0 } };
        }
      }

      case "PICKER_STATE_CHANGED": {
        const payload: PickerState = {
          active: Boolean(request.active),
          removedCount: Math.max(0, Number(request.removedCount) || 0)
        };
        broadcast({ type: "PICKER_UPDATE", payload });
        return { ok: true, data: payload };
      }

      case "CLEAR_SESSION": {
        const sessionId = await getStoredSessionId();
        if (sessionId) {
          sessionAbortControllers.get(sessionId)?.abort();
          sessionAbortControllers.delete(sessionId);
          pendingBackfills.delete(sessionId);
          filteredCounts.delete(sessionId);
          const session = await getSession(sessionId);
          if (session) {
            const navTimer = navDebounceTimers.get(session.tabId);
            if (navTimer) {
              clearTimeout(navTimer);
              navDebounceTimers.delete(session.tabId);
            }
            await abortAutoLoadOnTab(session.tabId);
            if (recorder.isRecording(session.tabId)) {
              await recorder.stop(session.tabId);
            }
          }
          await clearSession(sessionId);
          await setStoredSessionId(null);
        }
        lastErrorMessage = undefined;
        scheduleBroadcast();
        return { ok: true, data: await buildSessionState() };
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    lastErrorMessage = message;
    scheduleBroadcast();
    return { ok: false, error: message, code: "INTERNAL" };
  }
}

ext?.runtime?.onMessage?.addListener(
  (message: RuntimeRequest, _sender: chrome.runtime.MessageSender, sendResponse: (res: RuntimeResponse) => void) => {
    if (!message || typeof message !== "object" || !("type" in message)) return false;
    void handleMessage(message).then(sendResponse);
    return true;
  }
);
