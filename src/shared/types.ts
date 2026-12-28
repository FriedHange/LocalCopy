export type CaptureMode = "interactive" | "snapshot";
export type HtmlCaptureMode = "original" | "rendered";
export type CaptureStatus = "idle" | "recording" | "capturing" | "packaging";
export type CaptureEngine = "cdp" | "webRequest";

export type AssetCategory =
  | "html"
  | "css"
  | "js"
  | "tile"
  | "image"
  | "data"
  | "font"
  | "media"
  | "other";

export interface CapturedPage {
  url: string;
  normalizedUrl: string;
  title: string;
  originalHtml?: string;
  renderedHtml?: string;
  adoptedStyles?: AdoptedStyleEntry[];
  removedSelectors?: string[];
  capturedAt: number;
  isEntry?: boolean;
}

export interface IframeSnapshot {
  url: string;
  renderedHtml: string;
  adoptedStyles: AdoptedStyleEntry[];
}

export interface PickerState {
  active: boolean;
  removedCount: number;
}

export interface CaptureSession {
  sessionId: string;
  tabId: number;
  url: string;
  origin: string;
  title: string;
  startedAt: number;
  status: CaptureStatus;
  engine: CaptureEngine;
  originalDocumentHtml?: string;
  filterTrackers?: boolean;
  filteredCount?: number;
  pages?: CapturedPage[];
}

export interface CapturedResource {
  sessionId: string;
  url: string;
  normalizedUrl: string;
  method: string;
  status: number;
  mimeType: string;
  resourceType: string;
  category: AssetCategory;
  body: Uint8Array;
  headers: Record<string, string>;
  timestamp: number;
  size: number;
  requestBodyHash?: string;
}

export interface CaptureStats {
  totalCount: number;
  totalBytes: number;
  htmlCssCount: number;
  jsCount: number;
  tileCount: number;
  imageCount: number;
  dataCount: number;
  fontCount: number;
  mediaCount: number;
  otherCount: number;
}

export const EMPTY_STATS: CaptureStats = {
  totalCount: 0,
  totalBytes: 0,
  htmlCssCount: 0,
  jsCount: 0,
  tileCount: 0,
  imageCount: 0,
  dataCount: 0,
  fontCount: 0,
  mediaCount: 0,
  otherCount: 0
};

export interface ExportOptions {
  htmlMode: HtmlCaptureMode;
  includeStorage: boolean;
  blockExternalRequests: boolean;
  disableExternalLinks: boolean;
  includeCustomEdits: boolean;
  autoLoadLazy: boolean;
  filterTrackers: boolean;
}

export const DEFAULT_EXPORT_OPTIONS: ExportOptions = {
  htmlMode: "original",
  includeStorage: true,
  blockExternalRequests: true,
  disableExternalLinks: true,
  includeCustomEdits: true,
  autoLoadLazy: true,
  filterTrackers: true
};

export interface ContentAutoLoadResult {
  steps: number;
  lazyAttrsActivated: number;
  panZoomSteps: number;
  aborted: boolean;
}

export interface AutoLoadResult extends ContentAutoLoadResult {
  completedTiles: number;
  backfilledAssets: number;
}

export interface AdoptedStyleEntry {
  cssText: string;
  source: "adopted" | "cssom";
}

export interface DomSnapshot {
  url: string;
  title: string;
  renderedHtml: string;
  adoptedStyles: AdoptedStyleEntry[];
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
  discoveredUrls: string[];
  iframeSnapshots?: IframeSnapshot[];
  removedSelectors?: string[];
}

export interface FetchedAssetPayload {
  url: string;
  mimeType: string;
  status: number;
  base64Body: string;
}

export interface TargetTabInfo {
  tabId: number;
  url: string;
  title: string;
}

export interface BrowserCapabilities {
  browser: "chromium" | "firefox";
  engine: CaptureEngine;
  hasDirectoryPicker: boolean;
  hasAllUrlsPermission: boolean;
  isAndroid?: boolean;
  uiMode?: "sidepanel" | "sidebar" | "tab";
}

export interface SessionStatePayload {
  session: CaptureSession | null;
  stats: CaptureStats;
  lastError?: string;
}

export interface PrepareExportPayload {
  session: CaptureSession;
  domSnapshot: DomSnapshot;
  stats: CaptureStats;
  recoveredCount: number;
}

export type RuntimeRequest =
  | { type: "GET_CAPABILITIES" }
  | { type: "GET_SESSION_STATE" }
  | { type: "START_RECORDING"; tabId?: number; filterTrackers?: boolean }
  | { type: "STOP_RECORDING" }
  | { type: "QUICK_SNAPSHOT"; tabId?: number; autoLoadLazy?: boolean; filterTrackers?: boolean }
  | { type: "AUTO_LOAD_LAZY"; tabId?: number }
  | { type: "ABORT_AUTO_LOAD" }
  | { type: "PREPARE_EXPORT" }
  | { type: "CLEAR_SESSION" }
  | { type: "TOGGLE_ELEMENT_PICKER"; active?: boolean; tabId?: number }
  | { type: "UNDO_PICKED_ELEMENT"; tabId?: number }
  | { type: "RESTORE_PICKED_ELEMENTS"; tabId?: number }
  | { type: "GET_PICKER_STATE"; tabId?: number }
  | { type: "PICKER_STATE_CHANGED"; active: boolean; removedCount: number }
  | { type: "GET_TARGET_TAB" }
  | { type: "SWITCH_TO_TARGET_TAB"; tabId?: number };

export type ContentRequest =
  | { type: "CAPTURE_DOM" }
  | { type: "FETCH_MISSING_ASSETS"; urls: string[] }
  | { type: "AUTO_LOAD_LAZY"; maxSteps?: number; stepDelayMs?: number; maxDurationMs?: number }
  | { type: "ABORT_AUTO_LOAD" }
  | { type: "TOGGLE_ELEMENT_PICKER"; active?: boolean }
  | { type: "UNDO_PICKED_ELEMENT" }
  | { type: "RESTORE_PICKED_ELEMENTS" }
  | { type: "GET_PICKER_STATE" };

export type RuntimeResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: "MISSING_HOST_PERMISSION" | "NO_ACTIVE_TAB" | "NO_SESSION" | "INTERNAL" };

export type PortMessage =
  | { type: "STATE_UPDATE"; payload: SessionStatePayload }
  | { type: "PICKER_UPDATE"; payload: PickerState }
  | { type: "TARGET_TAB_UPDATE"; payload: TargetTabInfo | null }
  | { type: "ERROR"; error: string };
