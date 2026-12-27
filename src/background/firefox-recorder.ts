import { buildRequestKey, hashRequestBodySync } from "../core/request-key";
import { isTrackerUrl } from "../core/tracker-filter";
import { classifyAsset, normalizeUrl } from "../core/url-mapper";
import { ext } from "../shared/browser-api";
import {
  createIdleWaiter,
  normalizeHeaders,
  serializeFirefoxRequestBody,
  shouldCaptureMethodAndMime,
  shouldCaptureStatus,
  shouldCaptureUrl,
  stripMimeParams,
  type NetworkRecorder,
  type RecorderCallbacks
} from "./recorder-types";

interface RequestMeta {
  url: string;
  method: string;
  postData?: string;
  resourceType: string;
  status: number;
  mimeType: string;
  headers: Record<string, string>;
  isMainFrame: boolean;
}

interface FirefoxTabState {
  tabId: number;
  sessionOrigin: string;
  sessionId: string;
  callbacks: RecorderCallbacks;
  requests: Map<string, RequestMeta>;
  inFlight: Set<string>;
  documentCaptured: boolean;
  onBeforeRequest: (details: any) => void;
  onHeadersReceived: (details: any) => void;
  onErrorOccurred: (details: any) => void;
}

function mapFirefoxResourceType(type: string): string {
  switch (type) {
    case "main_frame":
      return "Document";
    case "sub_frame":
      return "Document";
    case "stylesheet":
      return "Stylesheet";
    case "script":
      return "Script";
    case "image":
    case "imageset":
      return "Image";
    case "font":
      return "Font";
    case "xmlhttprequest":
      return "XHR";
    case "media":
      return "Media";
    default:
      return "Other";
  }
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export class FirefoxRecorder implements NetworkRecorder {
  private sessions = new Map<number, FirefoxTabState>();

  isRecording(tabId: number): boolean {
    return this.sessions.has(tabId);
  }

  async start(tabId: number, sessionId: string, callbacks: RecorderCallbacks): Promise<void> {
    if (this.sessions.has(tabId)) {
      await this.stop(tabId);
    }

    if (typeof ext?.webRequest?.filterResponseData !== "function") {
      throw new Error("webRequest.filterResponseData is unavailable in this browser.");
    }

    const state: FirefoxTabState = {
      tabId,
      sessionOrigin: callbacks.sessionOrigin ?? "",
      sessionId,
      callbacks,
      requests: new Map(),
      inFlight: new Set(),
      documentCaptured: false,
      onBeforeRequest: (details: any) => this.handleBeforeRequest(state, details),
      onHeadersReceived: (details: any) => this.handleHeadersReceived(state, details),
      onErrorOccurred: (details: any) => {
        if (!this.matchesTab(state, details)) return;
        state.inFlight.delete(details.requestId);
        state.requests.delete(details.requestId);
      }
    };

    // Listen across tabs and filter inside handlers so Firefox blob-worker requests (tabId: -1) are captured too.
    const filter = { urls: ["<all_urls>"] };
    // Attach filterResponseData in onBeforeRequest so Firefox's script byte cache does not bypass JS capture.
    ext.webRequest.onBeforeRequest.addListener(state.onBeforeRequest, filter, ["blocking", "requestBody"]);
    ext.webRequest.onHeadersReceived.addListener(state.onHeadersReceived, filter, ["responseHeaders"]);
    ext.webRequest.onErrorOccurred.addListener(state.onErrorOccurred, filter);

    this.sessions.set(tabId, state);
  }

  async stop(tabId: number): Promise<void> {
    const state = this.sessions.get(tabId);
    if (!state) return;
    ext.webRequest.onBeforeRequest.removeListener(state.onBeforeRequest);
    ext.webRequest.onHeadersReceived.removeListener(state.onHeadersReceived);
    ext.webRequest.onErrorOccurred.removeListener(state.onErrorOccurred);
    state.inFlight.clear();
    state.requests.clear();
    this.sessions.delete(tabId);
  }

  async reloadAndWaitForIdle(tabId: number, idleMs = 1500, maxWaitMs = 15000): Promise<void> {
    const state = this.sessions.get(tabId);
    if (!state) return;
    state.documentCaptured = false;
    state.requests.clear();
    state.inFlight.clear();

    await ext.tabs.reload(tabId, { bypassCache: true });
    await new Promise((r) => setTimeout(r, 400));
    await createIdleWaiter(() => state.inFlight.size, idleMs, maxWaitMs);
  }

  async waitForIdle(tabId: number, idleMs = 1200, maxWaitMs = 8000): Promise<void> {
    const state = this.sessions.get(tabId);
    if (!state) return;
    await createIdleWaiter(() => state.inFlight.size, idleMs, maxWaitMs);
  }

  private matchesTab(state: FirefoxTabState, details: any): boolean {
    if (details?.tabId === state.tabId) return true;
    if (details?.tabId === -1 && state.sessionOrigin) {
      const originUrl = String(details.originUrl || details.documentUrl || "");
      if (
        originUrl.startsWith(state.sessionOrigin) ||
        originUrl.startsWith(`blob:${state.sessionOrigin}`)
      ) {
        return true;
      }
    }
    return false;
  }

  private handleBeforeRequest(state: FirefoxTabState, details: any): void {
    if (!this.matchesTab(state, details)) return;
    const url: string = details?.url ?? "";
    if (!shouldCaptureUrl(url)) return;
    if (state.callbacks.filterTrackers !== false && isTrackerUrl(url, state.callbacks.sessionOrigin)) {
      state.callbacks.onFiltered?.(url);
      return;
    }

    const method = (details.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") return;

    const postData =
      method !== "GET" && method !== "HEAD"
        ? serializeFirefoxRequestBody(details.requestBody)
        : undefined;

    const requestId: string = details.requestId;
    const isMainFrame = details.type === "main_frame" && details.frameId === 0;

    state.requests.set(requestId, {
      url,
      method,
      postData,
      resourceType: mapFirefoxResourceType(details.type ?? ""),
      status: 0,
      mimeType: "",
      headers: {},
      isMainFrame
    });
    state.inFlight.add(requestId);

    let streamFilter: any;
    try {
      streamFilter = ext.webRequest.filterResponseData(requestId);
    } catch {
      state.inFlight.delete(requestId);
      state.requests.delete(requestId);
      return;
    }

    const chunks: Uint8Array[] = [];

    streamFilter.ondata = (event: { data: ArrayBuffer }) => {
      // Copy buffer before forwarding so our stored chunks are never detached or mutated.
      const copy = new Uint8Array(event.data.slice(0));
      chunks.push(copy);
      streamFilter.write(event.data);
    };

    streamFilter.onstop = () => {
      try {
        streamFilter.close();
      } catch {
        // Stream may already be closed.
      }
      const meta = state.requests.get(requestId);
      state.inFlight.delete(requestId);
      state.requests.delete(requestId);
      if (!meta) return;
      void this.persistStreamedResponse(state, meta, chunks);
    };

    streamFilter.onerror = () => {
      try {
        streamFilter.disconnect();
      } catch {
        // Ignore disconnect errors on failed streams.
      }
      state.inFlight.delete(requestId);
      state.requests.delete(requestId);
    };
  }

  private handleHeadersReceived(state: FirefoxTabState, details: any): void {
    if (!this.matchesTab(state, details)) return;
    const meta = state.requests.get(details.requestId);
    if (!meta) return;
    meta.url = details.url ?? meta.url;
    meta.status = details.statusCode ?? 0;
    meta.headers = normalizeHeaders(details.responseHeaders);
    meta.mimeType = stripMimeParams(meta.headers["content-type"] ?? "");
  }

  private async persistStreamedResponse(
    state: FirefoxTabState,
    meta: RequestMeta,
    chunks: Uint8Array[]
  ): Promise<void> {
    if (!shouldCaptureUrl(meta.url)) return;
    if (state.callbacks.filterTrackers !== false && isTrackerUrl(meta.url, state.callbacks.sessionOrigin)) {
      state.callbacks.onFiltered?.(meta.url);
      return;
    }
    if (meta.status >= 300 && meta.status < 400 && meta.status !== 304) return;
    if (meta.status > 0 && !shouldCaptureStatus(meta.status)) return;

    const mimeType = meta.mimeType || stripMimeParams(meta.headers["content-type"] ?? "");
    if (!shouldCaptureMethodAndMime(meta.method, mimeType)) return;

    const body = concatChunks(chunks);
    if (body.byteLength === 0) return;

    const normalized = normalizeUrl(meta.url);
    if (!normalized) return;

    const bodyHash =
      meta.method !== "GET" && meta.method !== "HEAD" && meta.postData
        ? hashRequestBodySync(meta.postData)
        : "";
    const normalizedKey = buildRequestKey(meta.method, normalized, bodyHash);

    const category = classifyAsset(meta.url, mimeType, meta.resourceType);

    if (meta.isMainFrame && mimeType.includes("html")) {
      state.documentCaptured = true;
      const htmlText = new TextDecoder("utf-8", { fatal: false }).decode(body);
      state.callbacks.onDocumentHtml(htmlText, meta.url);
    }

    await state.callbacks.onResource({
      sessionId: state.sessionId,
      url: meta.url,
      normalizedUrl: normalizedKey,
      method: meta.method,
      status: meta.status || 200,
      mimeType,
      resourceType: meta.resourceType,
      category,
      body,
      headers: meta.headers,
      timestamp: Date.now(),
      size: body.byteLength,
      requestBodyHash: bodyHash || undefined
    });
  }
}
