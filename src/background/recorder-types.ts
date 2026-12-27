import type { CapturedResource } from "../shared/types";

export interface RecorderCallbacks {
  onResource: (resource: CapturedResource) => Promise<void>;
  onDocumentHtml: (html: string, url: string) => void;
  onDetached?: (reason: string) => void;
  sessionOrigin?: string;
}

export interface NetworkRecorder {
  start(tabId: number, sessionId: string, callbacks: RecorderCallbacks): Promise<void>;
  stop(tabId: number): Promise<void>;
  reloadAndWaitForIdle(tabId: number, idleMs?: number, maxWaitMs?: number): Promise<void>;
  waitForIdle(tabId: number, idleMs?: number, maxWaitMs?: number): Promise<void>;
  isRecording(tabId: number): boolean;
}

const SKIP_SCHEMES = ["data:", "blob:", "javascript:", "about:", "chrome:", "chrome-extension:", "moz-extension:", "edge:"];

export function shouldCaptureUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  const lower = rawUrl.trim().toLowerCase();
  if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
    return false;
  }
  return !SKIP_SCHEMES.some((prefix) => lower.startsWith(prefix));
}

export function shouldCaptureStatus(status: number): boolean {
  return status === 200 || status === 206 || status === 304 || (status >= 200 && status < 300);
}

export function isDataLikeMime(mimeType: string): boolean {
  const lower = (mimeType || "").toLowerCase();
  return (
    lower.includes("json") ||
    lower.includes("xml") ||
    lower.includes("text/plain") ||
    lower.includes("text/csv") ||
    lower.includes("geojson")
  );
}

export function shouldCaptureMethodAndMime(method: string, mimeType: string): boolean {
  const upper = (method || "GET").toUpperCase();
  if (upper === "GET" || upper === "HEAD") return true;
  if (upper === "OPTIONS") return false;
  return isDataLikeMime(mimeType);
}

export function normalizeHeaders(
  headers: Record<string, string> | Array<{ name: string; value?: string }> | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (Array.isArray(headers)) {
    for (const h of headers) {
      if (h?.name) out[h.name.toLowerCase()] = h.value ?? "";
    }
    return out;
  }
  for (const [k, v] of Object.entries(headers)) {
    out[k.toLowerCase()] = String(v ?? "");
  }
  return out;
}

export function stripMimeParams(mimeType: string): string {
  return (mimeType || "").split(";")[0].trim().toLowerCase();
}

export async function hashRequestBody(body: string | undefined): Promise<string> {
  if (!body) return "";
  const encoded = new TextEncoder().encode(body);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 4; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function createIdleWaiter(
  getInFlightCount: () => number,
  idleMs = 1500,
  maxWaitMs = 15000
): Promise<void> {
  return new Promise((resolve) => {
    const started = Date.now();
    let lastBusyAt = Date.now();

    const timer = setInterval(() => {
      const now = Date.now();
      const count = getInFlightCount();
      if (count > 0) {
        lastBusyAt = now;
      }
      if (now - lastBusyAt >= idleMs || now - started >= maxWaitMs) {
        clearInterval(timer);
        resolve();
      }
    }, 150);
  });
}
