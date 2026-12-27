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
}

export const DEFAULT_EXPORT_OPTIONS: ExportOptions = {
  htmlMode: "original",
  includeStorage: true,
  blockExternalRequests: true,
  disableExternalLinks: true,
  includeCustomEdits: true,
  autoLoadLazy: true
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
}

export interface FetchedAssetPayload {
  url: string;
  mimeType: string;
  status: number;
  base64Body: string;
}

export interface BrowserCapabilities {
  browser: "chromium" | "firefox";
  engine: CaptureEngine;
  hasDirectoryPicker: boolean;
  hasAllUrlsPermission: boolean;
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
  | { type: "START_RECORDING"; tabId?: number }
  | { type: "STOP_RECORDING" }
  | { type: "QUICK_SNAPSHOT"; tabId?: number; autoLoadLazy?: boolean }
  | { type: "AUTO_LOAD_LAZY"; tabId?: number }
  | { type: "ABORT_AUTO_LOAD" }
  | { type: "PREPARE_EXPORT" }
  | { type: "CLEAR_SESSION" };

export type ContentRequest =
  | { type: "CAPTURE_DOM" }
  | { type: "FETCH_MISSING_ASSETS"; urls: string[] }
  | { type: "AUTO_LOAD_LAZY"; maxSteps?: number; stepDelayMs?: number; maxDurationMs?: number }
  | { type: "ABORT_AUTO_LOAD" };

export type RuntimeResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: "MISSING_HOST_PERMISSION" | "NO_ACTIVE_TAB" | "NO_SESSION" | "INTERNAL" };

export type PortMessage =
  | { type: "STATE_UPDATE"; payload: SessionStatePayload }
  | { type: "ERROR"; error: string };
