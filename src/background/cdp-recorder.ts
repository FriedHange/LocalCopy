import { buildRequestKey, hashRequestBodySync } from "../core/request-key";
import { isTrackerUrl } from "../core/tracker-filter";
import { classifyAsset, normalizeUrl } from "../core/url-mapper";
import { base64ToUint8Array, ext } from "../shared/browser-api";
import {
  createIdleWaiter,
  normalizeHeaders,
  shouldCaptureMethodAndMime,
  shouldCaptureStatus,
  shouldCaptureUrl,
  stripMimeParams,
  type NetworkRecorder,
  type RecorderCallbacks
} from "./recorder-types";

interface TrackedRequest {
  url: string;
  method: string;
  postData?: string;
  hasPostData?: boolean;
  resourceType: string;
  mimeType: string;
  status: number;
  headers: Record<string, string>;
  isMainFrame: boolean;
}

interface TabSessionState {
  sessionId: string;
  callbacks: RecorderCallbacks;
  requests: Map<string, TrackedRequest>;
  mainFrameId: string | null;
  documentCaptured: boolean;
  onEvent: (source: chrome.debugger.Debuggee, method: string, params?: any) => void;
  onDetach: (source: chrome.debugger.Debuggee, reason: string) => void;
}

export class CdpRecorder implements NetworkRecorder {
  private sessions = new Map<number, TabSessionState>();

  isRecording(tabId: number): boolean {
    return this.sessions.has(tabId);
  }

  async start(tabId: number, sessionId: string, callbacks: RecorderCallbacks): Promise<void> {
    if (this.sessions.has(tabId)) {
      await this.stop(tabId);
    }

    const debuggee: chrome.debugger.Debuggee = { tabId };
    await new Promise<void>((resolve, reject) => {
      ext.debugger.attach(debuggee, "1.3", () => {
        const err = ext.runtime?.lastError;
        if (err) {
          reject(new Error(err.message));
        } else {
          resolve();
        }
      });
    });

    const state: TabSessionState = {
      sessionId,
      callbacks,
      requests: new Map(),
      mainFrameId: null,
      documentCaptured: false,
      onEvent: (source, method, params) => {
        if (source.tabId !== tabId) return;
        this.handleEvent(tabId, method, params);
      },
      onDetach: (source, reason) => {
        if (source.tabId !== tabId) return;
        this.cleanupListeners(tabId);
        callbacks.onDetached?.(reason || "detached");
      }
    };

    this.sessions.set(tabId, state);
    ext.debugger.onEvent.addListener(state.onEvent);
    ext.debugger.onDetach.addListener(state.onDetach);

    await this.sendCommand(tabId, "Network.enable", {
      maxTotalBufferSize: 200_000_000,
      maxResourceBufferSize: 50_000_000
    });
    try {
      await this.sendCommand(tabId, "Page.enable");
      const frameTree = await this.sendCommand(tabId, "Page.getFrameTree");
      state.mainFrameId = frameTree?.frameTree?.frame?.id ?? null;
    } catch {
      // Non-fatal: mainFrameId can still be inferred from Document resourceType.
    }
  }

  async stop(tabId: number): Promise<void> {
    const state = this.sessions.get(tabId);
    if (!state) return;
    this.cleanupListeners(tabId);
    try {
      await new Promise<void>((resolve) => {
        ext.debugger.detach({ tabId }, () => resolve());
      });
    } catch {
      // Tab or debugger may already be closed.
    }
  }

  async reloadAndWaitForIdle(tabId: number, idleMs = 1500, maxWaitMs = 15000): Promise<void> {
    const state = this.sessions.get(tabId);
    if (!state) return;
    state.documentCaptured = false;
    state.requests.clear();

    await this.sendCommand(tabId, "Page.reload", { ignoreCache: true });
    // Wait briefly so initial requests register before idle check starts.
    await new Promise((r) => setTimeout(r, 400));
    await createIdleWaiter(() => state.requests.size, idleMs, maxWaitMs);
  }

  async waitForIdle(tabId: number, idleMs = 1200, maxWaitMs = 8000): Promise<void> {
    const state = this.sessions.get(tabId);
    if (!state) return;
    await createIdleWaiter(() => state.requests.size, idleMs, maxWaitMs);
  }

  private cleanupListeners(tabId: number): void {
    const state = this.sessions.get(tabId);
    if (!state) return;
    ext.debugger.onEvent.removeListener(state.onEvent);
    ext.debugger.onDetach.removeListener(state.onDetach);
    state.requests.clear();
    this.sessions.delete(tabId);
  }

  private sendCommand(tabId: number, method: string, params?: Record<string, unknown>): Promise<any> {
    return new Promise((resolve, reject) => {
      ext.debugger.sendCommand({ tabId }, method, params ?? {}, (result: any) => {
        const err = ext.runtime?.lastError;
        if (err) {
          reject(new Error(err.message));
        } else {
          resolve(result);
        }
      });
    });
  }

  private handleEvent(tabId: number, method: string, params: any): void {
    const state = this.sessions.get(tabId);
    if (!state || !params) return;

    if (method === "Network.requestWillBeSent") {
      const url: string = params.request?.url ?? "";
      if (!shouldCaptureUrl(url)) return;
      if (state.callbacks.filterTrackers !== false && isTrackerUrl(url, state.callbacks.sessionOrigin)) {
        state.callbacks.onFiltered?.(url);
        return;
      }
      const isMainFrame =
        params.type === "Document" &&
        (state.mainFrameId ? params.frameId === state.mainFrameId : true);
      state.requests.set(params.requestId, {
        url,
        method: params.request?.method ?? "GET",
        postData: params.request?.postData,
        hasPostData: Boolean(params.request?.hasPostData),
        resourceType: params.type ?? "Other",
        mimeType: "",
        status: 0,
        headers: {},
        isMainFrame
      });
      return;
    }

    if (method === "Network.responseReceived") {
      const req = state.requests.get(params.requestId);
      if (!req) return;
      req.url = params.response?.url ?? req.url;
      req.status = params.response?.status ?? 0;
      req.mimeType = stripMimeParams(params.response?.mimeType ?? "");
      req.headers = normalizeHeaders(params.response?.headers);
      if (params.type) req.resourceType = params.type;
      return;
    }

    if (method === "Network.loadingFailed") {
      state.requests.delete(params.requestId);
      return;
    }

    if (method === "Network.loadingFinished") {
      const req = state.requests.get(params.requestId);
      state.requests.delete(params.requestId);
      if (!req) return;
      void this.persistResponse(tabId, state, params.requestId, req);
    }
  }

  private async persistResponse(
    tabId: number,
    state: TabSessionState,
    requestId: string,
    req: TrackedRequest
  ): Promise<void> {
    if (!shouldCaptureUrl(req.url)) return;
    if (state.callbacks.filterTrackers !== false && isTrackerUrl(req.url, state.callbacks.sessionOrigin)) {
      state.callbacks.onFiltered?.(req.url);
      return;
    }
    if (!shouldCaptureStatus(req.status)) return;
    const mimeType = req.mimeType || stripMimeParams(req.headers["content-type"] ?? "");
    if (!shouldCaptureMethodAndMime(req.method, mimeType)) return;

    let postData = req.postData;
    const upperMethod = (req.method || "GET").toUpperCase();
    if (upperMethod !== "GET" && upperMethod !== "HEAD" && req.hasPostData && !postData) {
      try {
        const res = await this.sendCommand(tabId, "Network.getRequestPostData", { requestId });
        if (typeof res?.postData === "string") {
          postData = res.postData;
        }
      } catch {
        // Post data may be unavailable after eviction or redirect.
      }
    }

    let responseBody: { body?: string; base64Encoded?: boolean } | null = null;
    try {
      responseBody = await this.sendCommand(tabId, "Network.getResponseBody", { requestId });
    } catch {
      // Preflights, aborted requests, and redirects often throw "No resource with given identifier".
      return;
    }

    if (!responseBody || typeof responseBody.body !== "string") return;

    const bytes = responseBody.base64Encoded
      ? base64ToUint8Array(responseBody.body)
      : new TextEncoder().encode(responseBody.body);

    if (bytes.byteLength === 0 && req.status === 304) return;

    const normalized = normalizeUrl(req.url);
    if (!normalized) return;

    const bodyHash =
      upperMethod !== "GET" && upperMethod !== "HEAD" && postData
        ? hashRequestBodySync(postData)
        : "";
    const normalizedKey = buildRequestKey(upperMethod, normalized, bodyHash);

    const category = classifyAsset(req.url, mimeType, req.resourceType);

    if (req.isMainFrame && mimeType.includes("html")) {
      state.documentCaptured = true;
      const htmlText = responseBody.base64Encoded
        ? new TextDecoder("utf-8", { fatal: false }).decode(bytes)
        : responseBody.body;
      state.callbacks.onDocumentHtml(htmlText, req.url);
    }

    await state.callbacks.onResource({
      sessionId: state.sessionId,
      url: req.url,
      normalizedUrl: normalizedKey,
      method: upperMethod,
      status: req.status,
      mimeType,
      resourceType: req.resourceType,
      category,
      body: bytes,
      headers: req.headers,
      timestamp: Date.now(),
      size: bytes.byteLength,
      requestBodyHash: bodyHash || undefined
    });
  }
}
