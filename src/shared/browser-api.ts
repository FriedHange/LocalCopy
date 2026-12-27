import type { CaptureEngine } from "./types";

// Cross-browser extension API surface (Firefox `browser` + Chromium `chrome`).
// Firefox exposes Promise-returning `browser.*`; Chromium exposes `chrome.*`.
export const ext: any = (globalThis as any).browser ?? (globalThis as any).chrome;

export function detectBrowserEngine(): CaptureEngine {
  if (typeof ext?.debugger?.attach === "function") {
    return "cdp";
  }
  return "webRequest";
}

export function isFirefox(): boolean {
  return (
    typeof ext?.webRequest?.filterResponseData === "function" ||
    detectBrowserEngine() === "webRequest"
  );
}

export async function hasAllUrlsPermission(): Promise<boolean> {
  if (!ext?.permissions?.contains) {
    return true;
  }
  try {
    return Boolean(await ext.permissions.contains({ origins: ["<all_urls>"] }));
  } catch {
    return false;
  }
}

export async function requestAllUrlsPermission(): Promise<boolean> {
  if (!ext?.permissions?.request) {
    return true;
  }
  try {
    return Boolean(await ext.permissions.request({ origins: ["<all_urls>"] }));
  } catch {
    return false;
  }
}

export async function getActiveTab(): Promise<chrome.tabs.Tab | undefined> {
  if (!ext?.tabs?.query) return undefined;
  const tabs: chrome.tabs.Tab[] = await ext.tabs.query({
    active: true,
    currentWindow: true
  });
  return tabs[0];
}

export async function getSessionStorageArea(): Promise<any> {
  return ext?.storage?.session ?? ext?.storage?.local;
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    let chunk = "";
    for (let j = 0; j < slice.length; j++) {
      chunk += String.fromCharCode(slice[j]);
    }
    chunks.push(chunk);
  }
  return btoa(chunks.join(""));
}
