import { getResourcesBySession } from "../core/db";
import {
  assembleExportFiles,
  buildExportFolderName,
  exportToDirectory,
  exportToZip,
  sanitizeExportName
} from "../core/exporter";
import { ext, requestAllUrlsPermission } from "../shared/browser-api";
import {
  DEFAULT_EXPORT_OPTIONS,
  EMPTY_STATS,
  type AutoLoadResult,
  type BrowserCapabilities,
  type CaptureMode,
  type CaptureSession,
  type CaptureStats,
  type ExportOptions,
  type PickerState,
  type PortMessage,
  type PrepareExportPayload,
  type RuntimeRequest,
  type RuntimeResponse,
  type SessionStatePayload,
  type TargetTabInfo
} from "../shared/types";

const OPTIONS_KEY = "localcopy_export_options";
const MODE_KEY = "localcopy_capture_mode";
const PANEL_PORT_NAME = "localcopy-panel";

const urlParams = new URLSearchParams(window.location.search);
const initialTargetTabId = Number(urlParams.get("targetTabId")) || undefined;
let isTabMode = urlParams.get("mode") === "tab";
let targetTab: TargetTabInfo | null = null;

let captureMode: CaptureMode = "interactive";
let exportOptions: ExportOptions = { ...DEFAULT_EXPORT_OPTIONS };
let currentSession: CaptureSession | null = null;
let currentStats: CaptureStats = { ...EMPTY_STATS };
let capabilities: BrowserCapabilities | null = null;
let busy = false;
let autoLoading = false;
let pickerState: PickerState = { active: false, removedCount: 0 };
let exportNameEditedSessionId: string | null = null;
let lastAutoNameKey = "";

const el = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
};

const engineLabel = el<HTMLElement>("engine-label");
const statusBadge = el<HTMLElement>("status-badge");
const targetTabBar = el<HTMLElement>("target-tab-bar");
const targetTabHost = el<HTMLElement>("target-tab-host");
const switchToPageBtn = el<HTMLButtonElement>("switch-to-page-btn");
const permissionBanner = el<HTMLElement>("permission-banner");
const grantPermissionBtn = el<HTMLButtonElement>("grant-permission-btn");

const modeInteractiveBtn = el<HTMLButtonElement>("mode-interactive-btn");
const modeSnapshotBtn = el<HTMLButtonElement>("mode-snapshot-btn");
const modeDescription = el<HTMLElement>("mode-description");
const interactiveActions = el<HTMLElement>("interactive-actions");
const snapshotActions = el<HTMLElement>("snapshot-actions");
const recordToggleBtn = el<HTMLButtonElement>("record-toggle-btn");
const recordToggleLabel = el<HTMLElement>("record-toggle-label");
const autoLoadBtn = el<HTMLButtonElement>("auto-load-btn");
const autoLoadLabel = el<HTMLElement>("auto-load-label");
const clearBtn = el<HTMLButtonElement>("clear-btn");
const snapshotBtn = el<HTMLButtonElement>("snapshot-btn");

const sessionUrlEl = el<HTMLElement>("session-url");
const statHtmlCss = el<HTMLElement>("stat-html-css");
const statJs = el<HTMLElement>("stat-js");
const statMediaImg = el<HTMLElement>("stat-media-img");
const statData = el<HTMLElement>("stat-data");
const statFontsMedia = el<HTMLElement>("stat-fonts-media");
const statSize = el<HTMLElement>("stat-size");
const tileHelper = el<HTMLElement>("tile-helper");
const tileCountLabel = el<HTMLElement>("tile-count-label");
const trackerHelper = el<HTMLElement>("tracker-helper");
const trackerCountLabel = el<HTMLElement>("tracker-count-label");

const htmlOriginalBtn = el<HTMLButtonElement>("html-original-btn");
const htmlRenderedBtn = el<HTMLButtonElement>("html-rendered-btn");
const htmlModeHint = el<HTMLElement>("html-mode-hint");

const optAutoLoadLazy = el<HTMLInputElement>("opt-auto-load-lazy");
const optFilterTrackers = el<HTMLInputElement>("opt-filter-trackers");
const optDisableExternalLinks = el<HTMLInputElement>("opt-disable-external-links");
const optIncludeStorage = el<HTMLInputElement>("opt-include-storage");
const optBlockExternal = el<HTMLInputElement>("opt-block-external");
const optCustomEdits = el<HTMLInputElement>("opt-custom-edits");

const pickerToggleBtn = el<HTMLButtonElement>("picker-toggle-btn");
const pickerToggleLabel = el<HTMLElement>("picker-toggle-label");
const pickerControls = el<HTMLElement>("picker-controls");
const pickerCountEl = el<HTMLElement>("picker-count");
const pickerUndoBtn = el<HTMLButtonElement>("picker-undo-btn");
const pickerRestoreBtn = el<HTMLButtonElement>("picker-restore-btn");

const exportNameInput = el<HTMLInputElement>("export-name-input");
const exportFolderBtn = el<HTMLButtonElement>("export-folder-btn");
const exportZipBtn = el<HTMLButtonElement>("export-zip-btn");
const folderHint = el<HTMLElement>("folder-hint");
const progressWrap = el<HTMLElement>("progress-wrap");
const progressFill = el<HTMLElement>("progress-fill");
const progressLabel = el<HTMLElement>("progress-label");
const feedbackEl = el<HTMLElement>("feedback");

function hasDirectoryPicker(): boolean {
  return typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === "function";
}

async function sendRuntime<T>(message: RuntimeRequest): Promise<RuntimeResponse<T>> {
  return ext.runtime.sendMessage(message);
}

function setFeedback(text: string, isError = false): void {
  feedbackEl.textContent = text;
  feedbackEl.classList.toggle("is-error", isError);
}

function formatSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return `${kb.toFixed(0)} KB`;
}

function formatHost(urlStr: string): string {
  try {
    return new URL(urlStr).hostname;
  } catch {
    return urlStr;
  }
}

async function savePreferences(): Promise<void> {
  if (!ext?.storage?.local) return;
  await ext.storage.local.set({
    [OPTIONS_KEY]: exportOptions,
    [MODE_KEY]: captureMode
  });
}

async function loadPreferences(): Promise<void> {
  if (!ext?.storage?.local) return;
  const saved = await ext.storage.local.get([OPTIONS_KEY, MODE_KEY]);
  if (saved?.[MODE_KEY] === "interactive" || saved?.[MODE_KEY] === "snapshot") {
    captureMode = saved[MODE_KEY];
  }
  if (saved?.[OPTIONS_KEY] && typeof saved[OPTIONS_KEY] === "object") {
    exportOptions = { ...DEFAULT_EXPORT_OPTIONS, ...saved[OPTIONS_KEY] };
  }
}

function renderMode(): void {
  const interactive = captureMode === "interactive";
  modeInteractiveBtn.classList.toggle("is-active", interactive);
  modeInteractiveBtn.setAttribute("aria-checked", String(interactive));
  modeSnapshotBtn.classList.toggle("is-active", !interactive);
  modeSnapshotBtn.setAttribute("aria-checked", String(!interactive));
  interactiveActions.hidden = !interactive;
  snapshotActions.hidden = interactive;
  modeDescription.textContent = interactive
    ? "Record while browsing, scrolling, or interacting with the page to capture lazy-loaded media, scripts, and data."
    : "Reloads the active tab with cache bypass and waits for network idle before saving the page.";
}

function renderOptions(): void {
  const isOriginal = exportOptions.htmlMode === "original";
  htmlOriginalBtn.classList.toggle("is-active", isOriginal);
  htmlOriginalBtn.setAttribute("aria-checked", String(isOriginal));
  htmlRenderedBtn.classList.toggle("is-active", !isOriginal);
  htmlRenderedBtn.setAttribute("aria-checked", String(!isOriginal));
  htmlModeHint.textContent = isOriginal
    ? "Best for dynamic web apps and SPAs so scripts initialize cleanly on localhost."
    : "Best for static, documentation, or auth-gated pages with rendered DOM nodes.";

  optAutoLoadLazy.checked = exportOptions.autoLoadLazy;
  optFilterTrackers.checked = exportOptions.filterTrackers;
  optDisableExternalLinks.checked = exportOptions.disableExternalLinks;
  optIncludeStorage.checked = exportOptions.includeStorage;
  optBlockExternal.checked = exportOptions.blockExternalRequests;
  optCustomEdits.checked = exportOptions.includeCustomEdits;
}

function renderPickerState(next: PickerState): void {
  pickerState = {
    active: Boolean(next.active),
    removedCount: Math.max(0, Number(next.removedCount) || 0)
  };
  pickerToggleLabel.textContent = pickerState.active ? "Stop Cleaning" : "Clean Page";
  pickerToggleBtn.classList.toggle("btn-danger", pickerState.active);
  pickerToggleBtn.classList.toggle("btn-secondary", !pickerState.active);
  pickerControls.hidden = pickerState.removedCount === 0;
  pickerCountEl.textContent = `${pickerState.removedCount} removed`;
  pickerUndoBtn.disabled = busy || pickerState.removedCount === 0;
  pickerRestoreBtn.disabled = busy || pickerState.removedCount === 0;
}

function getPreferredTabId(): number | undefined {
  return currentSession?.tabId ?? targetTab?.tabId ?? initialTargetTabId;
}

function renderTargetTab(): void {
  targetTabBar.hidden = !isTabMode;
  if (!isTabMode) return;
  if (targetTab?.url) {
    targetTabHost.textContent = formatHost(targetTab.url);
    targetTabHost.title = targetTab.url;
    switchToPageBtn.disabled = false;
  } else if (currentSession?.url) {
    targetTabHost.textContent = formatHost(currentSession.url);
    targetTabHost.title = currentSession.url;
    switchToPageBtn.disabled = false;
  } else {
    targetTabHost.textContent = "No web page tab open";
    targetTabHost.title = "";
    switchToPageBtn.disabled = true;
  }
}

function renderCapabilities(): void {
  const dirPickerAvailable = hasDirectoryPicker();
  if (capabilities) {
    if (capabilities.isAndroid) {
      isTabMode = true;
      engineLabel.textContent = "Firefox Android";
    } else {
      if (capabilities.uiMode === "tab") isTabMode = true;
      engineLabel.textContent =
        capabilities.browser === "firefox" ? "Firefox WebRequest" : "Chromium CDP";
    }
    permissionBanner.hidden =
      capabilities.browser !== "firefox" || capabilities.hasAllUrlsPermission;
  }

  renderTargetTab();
  exportFolderBtn.disabled = !dirPickerAvailable || busy;
  folderHint.hidden = dirPickerAvailable;
  if (!dirPickerAvailable) {
    folderHint.textContent = capabilities?.isAndroid
      ? "Direct folder picking is unavailable on Android. Download the ZIP archive and extract it locally."
      : "Direct folder picking is unavailable in Firefox. Download the ZIP archive and extract it locally.";
    exportFolderBtn.classList.remove("btn-primary");
    exportFolderBtn.classList.add("btn-secondary");
    exportZipBtn.classList.remove("btn-secondary");
    exportZipBtn.classList.add("btn-primary");
  }
}

function renderSessionState(state: SessionStatePayload): void {
  currentSession = state.session;
  currentStats = state.stats ?? { ...EMPTY_STATS };

  const status = currentSession?.status ?? "idle";
  statusBadge.dataset.status = status;
  statusBadge.textContent = status.charAt(0).toUpperCase() + status.slice(1);

  const recording = status === "recording";
  recordToggleLabel.textContent = recording ? "Stop Recording" : "Start Recording";
  recordToggleBtn.classList.toggle("btn-danger", recording);
  recordToggleBtn.classList.toggle("btn-primary", !recording);

  const pageCount = currentSession?.pages?.length ?? 0;
  sessionUrlEl.textContent = currentSession
    ? `${formatHost(currentSession.url)}${pageCount > 1 ? ` · ${pageCount} pages` : ""}`
    : "No session";
  sessionUrlEl.title = currentSession?.url ?? "";

  statHtmlCss.textContent = String(currentStats.htmlCssCount);
  statJs.textContent = String(currentStats.jsCount);
  statMediaImg.textContent = String(currentStats.tileCount + currentStats.imageCount);
  statData.textContent = String(currentStats.dataCount);
  statFontsMedia.textContent = String(currentStats.fontCount + currentStats.mediaCount);
  statSize.textContent = formatSize(currentStats.totalBytes);

  tileHelper.hidden = currentStats.tileCount === 0;
  if (currentStats.tileCount > 0) {
    tileCountLabel.textContent = `${currentStats.tileCount} tiled images captured.`;
  }

  const filteredCount = currentSession?.filteredCount ?? 0;
  trackerHelper.hidden = filteredCount === 0;
  if (filteredCount > 0) {
    trackerCountLabel.textContent = `${filteredCount} ad/tracker ${filteredCount === 1 ? "request" : "requests"} filtered.`;
  }

  const hasAssets = currentStats.totalCount > 0 || Boolean(currentSession);
  clearBtn.disabled = busy || !hasAssets;
  snapshotBtn.disabled = busy;
  recordToggleBtn.disabled = busy;
  autoLoadLabel.textContent = autoLoading ? "Stop Auto-Load" : "Auto-Load Lazy Content";
  autoLoadBtn.classList.toggle("btn-danger", autoLoading);
  autoLoadBtn.classList.toggle("btn-secondary", !autoLoading);
  autoLoadBtn.disabled = autoLoading ? false : busy || !recording;
  exportZipBtn.disabled = busy || !currentSession;
  exportFolderBtn.disabled = busy || !hasDirectoryPicker() || !currentSession;
  if (!currentSession) {
    exportNameEditedSessionId = null;
    lastAutoNameKey = "";
    exportNameInput.value = "";
    exportNameInput.disabled = true;
  } else {
    exportNameInput.disabled = busy;
    const autoKey = `${currentSession.sessionId}|${currentSession.url}|${currentSession.title}`;
    if (exportNameEditedSessionId !== currentSession.sessionId && autoKey !== lastAutoNameKey) {
      lastAutoNameKey = autoKey;
      exportNameInput.value = buildExportFolderName(
        currentSession.url,
        currentSession.title,
        currentSession.startedAt
      );
    }
  }
  renderTargetTab();

  if (state.lastError) {
    setFeedback(state.lastError, true);
  }
}

function setProgress(percent: number | null, label = ""): void {
  if (percent === null) {
    progressWrap.hidden = true;
    progressFill.style.width = "0%";
    return;
  }
  progressWrap.hidden = false;
  progressFill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  progressLabel.textContent = label;
}

async function runExport(target: "folder" | "zip"): Promise<void> {
  if (busy) return;
  busy = true;
  renderSessionState({ session: currentSession, stats: currentStats });
  setFeedback("");
  setProgress(10, "Capturing DOM and missing assets...");

  try {
    const prep = await sendRuntime<PrepareExportPayload>({ type: "PREPARE_EXPORT" });
    if (!prep.ok) {
      setFeedback(prep.error, true);
      setProgress(null);
      return;
    }

    const { session, domSnapshot, recoveredCount } = prep.data;
    setProgress(35, "Reading captured assets from IndexedDB...");
    const resources = await getResourcesBySession(session.sessionId);

    setProgress(55, "Rewriting HTML, CSS, and offline bridge...");
    const assembled = await assembleExportFiles({
      session,
      resources,
      domSnapshot,
      options: exportOptions,
      customFolderName: sanitizeExportName(exportNameInput.value) || undefined
    });

    if (target === "folder") {
      setProgress(70, "Writing files to folder...");
      const folderName = await exportToDirectory(
        assembled.files,
        assembled.folderName,
        (done, total) => {
          const pct = 70 + Math.round((done / Math.max(1, total)) * 30);
          setProgress(pct, `Writing ${done}/${total} files...`);
        }
      );
      setProgress(100, "Export complete");
      setFeedback(
        `Saved ${assembled.fileCount} files to ${folderName}/` +
          (recoveredCount > 0 ? ` (${recoveredCount} cached assets recovered).` : ".")
      );
    } else {
      const zipName = await exportToZip(
        assembled.files,
        assembled.folderName,
        (done, total, label) => {
          const pct = 70 + Math.round((done / Math.max(1, total)) * 28);
          setProgress(pct, label);
        }
      );
      setProgress(100, "Download started");
      setFeedback(
        `Downloaded ${zipName} (${assembled.fileCount} files` +
          (recoveredCount > 0 ? `, ${recoveredCount} cached assets recovered).` : ").")
      );
    }

    setTimeout(() => setProgress(null), 1500);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const lower = message.toLowerCase();
    if (lower.includes("abort") || lower.includes("cancel")) {
      setFeedback("Export canceled.");
    } else {
      setFeedback(message, true);
    }
    setProgress(null);
  } finally {
    busy = false;
    const stateRes = await sendRuntime<SessionStatePayload>({ type: "GET_SESSION_STATE" });
    if (stateRes.ok) renderSessionState(stateRes.data);
  }
}

function bindEvents(): void {
  modeInteractiveBtn.addEventListener("click", () => {
    captureMode = "interactive";
    renderMode();
    void savePreferences();
  });

  modeSnapshotBtn.addEventListener("click", () => {
    captureMode = "snapshot";
    renderMode();
    void savePreferences();
  });

  htmlOriginalBtn.addEventListener("click", () => {
    exportOptions.htmlMode = "original";
    renderOptions();
    void savePreferences();
  });

  htmlRenderedBtn.addEventListener("click", () => {
    exportOptions.htmlMode = "rendered";
    renderOptions();
    void savePreferences();
  });

  optAutoLoadLazy.addEventListener("change", () => {
    exportOptions.autoLoadLazy = optAutoLoadLazy.checked;
    void savePreferences();
  });

  optFilterTrackers.addEventListener("change", () => {
    exportOptions.filterTrackers = optFilterTrackers.checked;
    void savePreferences();
  });

  optDisableExternalLinks.addEventListener("change", () => {
    exportOptions.disableExternalLinks = optDisableExternalLinks.checked;
    void savePreferences();
  });

  optIncludeStorage.addEventListener("change", () => {
    exportOptions.includeStorage = optIncludeStorage.checked;
    void savePreferences();
  });

  optBlockExternal.addEventListener("change", () => {
    exportOptions.blockExternalRequests = optBlockExternal.checked;
    void savePreferences();
  });

  optCustomEdits.addEventListener("change", () => {
    exportOptions.includeCustomEdits = optCustomEdits.checked;
    void savePreferences();
  });

  switchToPageBtn.addEventListener("click", async () => {
    const res = await sendRuntime<{ tabId: number }>({
      type: "SWITCH_TO_TARGET_TAB",
      tabId: getPreferredTabId()
    });
    if (!res.ok) {
      setFeedback(res.error, true);
    }
  });

  grantPermissionBtn.addEventListener("click", async () => {
    const granted = await requestAllUrlsPermission();
    if (capabilities) capabilities.hasAllUrlsPermission = granted;
    renderCapabilities();
    setFeedback(
      granted ? "Site access granted." : "Site access was denied. Enable it in Add-ons Manager.",
      !granted
    );
  });

  recordToggleBtn.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    setFeedback("");
    try {
      const isRecording = currentSession?.status === "recording";
      const targetTabId = getPreferredTabId();
      const res = await sendRuntime<SessionStatePayload>({
        type: isRecording ? "STOP_RECORDING" : "START_RECORDING",
        ...(isRecording
          ? {}
          : {
              tabId: targetTabId,
              filterTrackers: exportOptions.filterTrackers
            })
      });
      if (!res.ok) {
        if (res.code === "MISSING_HOST_PERMISSION" && capabilities) {
          capabilities.hasAllUrlsPermission = false;
          renderCapabilities();
        }
        setFeedback(res.error, true);
      } else {
        renderSessionState(res.data);
        setFeedback(
          isRecording
            ? "Recording stopped. Ready to export."
            : isTabMode
              ? "Recording active. Tap View Page to browse, then return here to export."
              : "Recording active. Loading current page assets; browse or run Auto-Load to capture more."
        );
      }
    } finally {
      busy = false;
      renderSessionState({ session: currentSession, stats: currentStats });
    }
  });

  autoLoadBtn.addEventListener("click", async () => {
    if (autoLoading) {
      await sendRuntime({ type: "ABORT_AUTO_LOAD" });
      setFeedback("Stopping auto-load...");
      return;
    }
    if (busy || currentSession?.status !== "recording") return;
    autoLoading = true;
    renderSessionState({ session: currentSession, stats: currentStats });
    setFeedback("Auto-loading lazy content, interactive viewports, and missing assets...");
    try {
      const res = await sendRuntime<{ state: SessionStatePayload; result: AutoLoadResult }>({
        type: "AUTO_LOAD_LAZY"
      });
      if (!res.ok) {
        setFeedback(res.error, true);
      } else {
        renderSessionState(res.data.state);
        const { steps, lazyAttrsActivated, panZoomSteps, completedTiles, backfilledAssets, aborted } =
          res.data.result;
        const parts: string[] = [];
        if (steps > 0) parts.push(`${steps} scroll steps`);
        if (panZoomSteps > 0) parts.push(`${panZoomSteps} pan/zoom steps`);
        if (completedTiles > 0) parts.push(`${completedTiles} completed tiles`);
        if (backfilledAssets > 0) parts.push(`${backfilledAssets} recovered assets`);
        if (lazyAttrsActivated > 0) parts.push(`${lazyAttrsActivated} lazy items`);
        const summary = parts.length > 0 ? ` (${parts.join(", ")})` : "";
        setFeedback(aborted ? `Auto-load stopped${summary}.` : `Auto-load finished${summary}.`);
      }
    } finally {
      autoLoading = false;
      renderSessionState({ session: currentSession, stats: currentStats });
    }
  });

  snapshotBtn.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    setFeedback(
      exportOptions.autoLoadLazy
        ? "Reloading page and auto-loading lazy content..."
        : "Reloading page and waiting for network idle..."
    );
    setProgress(30, "Capturing snapshot...");
    try {
      const res = await sendRuntime<SessionStatePayload>({
        type: "QUICK_SNAPSHOT",
        tabId: getPreferredTabId(),
        autoLoadLazy: exportOptions.autoLoadLazy,
        filterTrackers: exportOptions.filterTrackers
      });
      if (!res.ok) {
        if (res.code === "MISSING_HOST_PERMISSION" && capabilities) {
          capabilities.hasAllUrlsPermission = false;
          renderCapabilities();
        }
        setFeedback(res.error, true);
      } else {
        renderSessionState(res.data);
        setFeedback("Snapshot complete. Ready to export.");
      }
    } finally {
      busy = false;
      setProgress(null);
      renderSessionState({ session: currentSession, stats: currentStats });
    }
  });

  clearBtn.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    try {
      const res = await sendRuntime<SessionStatePayload>({ type: "CLEAR_SESSION" });
      if (res.ok) {
        renderSessionState(res.data);
        setFeedback("Session cleared.");
      } else {
        setFeedback(res.error, true);
      }
    } finally {
      busy = false;
      renderSessionState({ session: currentSession, stats: currentStats });
    }
  });

  pickerToggleBtn.addEventListener("click", async () => {
    if (busy) return;
    const tabId = getPreferredTabId();
    const res = await sendRuntime<PickerState>({
      type: "TOGGLE_ELEMENT_PICKER",
      active: !pickerState.active,
      tabId
    });
    if (!res.ok) {
      setFeedback(res.error, true);
      return;
    }
    renderPickerState(res.data);
    if (isTabMode && res.data.active) {
      await sendRuntime({ type: "SWITCH_TO_TARGET_TAB", tabId });
      setFeedback("Picker active on page. Tap to highlight, tap again or use Remove, then return here.");
      return;
    }
    setFeedback(
      res.data.active
        ? "Picker active. Click any banner or overlay to remove it (Esc to finish)."
        : res.data.removedCount > 0
          ? `Picker closed (${res.data.removedCount} removed).`
          : "Picker closed."
    );
  });

  pickerUndoBtn.addEventListener("click", async () => {
    const res = await sendRuntime<PickerState>({
      type: "UNDO_PICKED_ELEMENT",
      tabId: getPreferredTabId()
    });
    if (res.ok) renderPickerState(res.data);
    else setFeedback(res.error, true);
  });

  pickerRestoreBtn.addEventListener("click", async () => {
    const res = await sendRuntime<PickerState>({
      type: "RESTORE_PICKED_ELEMENTS",
      tabId: getPreferredTabId()
    });
    if (res.ok) {
      renderPickerState(res.data);
      setFeedback("Restored all removed elements.");
    } else {
      setFeedback(res.error, true);
    }
  });

  exportNameInput.addEventListener("input", () => {
    exportNameEditedSessionId = currentSession?.sessionId ?? "__manual__";
  });

  exportFolderBtn.addEventListener("click", () => void runExport("folder"));
  exportZipBtn.addEventListener("click", () => void runExport("zip"));
}

function connectKeepAlivePort(): void {
  if (!ext?.runtime?.connect) return;
  try {
    const port = ext.runtime.connect({ name: PANEL_PORT_NAME });
    port.onMessage.addListener((message: PortMessage) => {
      if (message?.type === "STATE_UPDATE" && !busy) {
        renderSessionState(message.payload);
      } else if (message?.type === "PICKER_UPDATE") {
        renderPickerState(message.payload);
      } else if (message?.type === "TARGET_TAB_UPDATE") {
        targetTab = message.payload;
        renderTargetTab();
      } else if (message?.type === "ERROR") {
        setFeedback(message.error, true);
      }
    });
    port.onDisconnect.addListener(() => {
      setTimeout(connectKeepAlivePort, 500);
    });
  } catch {
    // Ignore transient connect failures during extension reload.
  }
}

async function init(): Promise<void> {
  await loadPreferences();
  renderMode();
  renderOptions();
  bindEvents();

  const capRes = await sendRuntime<BrowserCapabilities>({ type: "GET_CAPABILITIES" });
  if (capRes.ok) {
    capabilities = capRes.data;
    renderCapabilities();
  }

  const targetRes = await sendRuntime<TargetTabInfo | null>({ type: "GET_TARGET_TAB" });
  if (targetRes.ok) {
    targetTab = targetRes.data;
    renderTargetTab();
  }

  const stateRes = await sendRuntime<SessionStatePayload>({ type: "GET_SESSION_STATE" });
  if (stateRes.ok) {
    renderSessionState(stateRes.data);
  }

  const pickerRes = await sendRuntime<PickerState>({
    type: "GET_PICKER_STATE",
    tabId: getPreferredTabId()
  });
  if (pickerRes.ok) {
    renderPickerState(pickerRes.data);
  }

  connectKeepAlivePort();
}

void init();
