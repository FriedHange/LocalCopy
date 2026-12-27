const MAX_CANONICAL_BODY_LEN = 512 * 1024;

function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    const val = obj[key];
    if (val === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${stableJsonStringify(val)}`);
  }
  return `{${pairs.join(",")}}`;
}

export function canonicalizeRequestBody(raw: string): string {
  const sliced = raw.length > MAX_CANONICAL_BODY_LEN ? raw.slice(0, MAX_CANONICAL_BODY_LEN) : raw;
  const trimmed = sliced.trim();
  if (!trimmed) return "";
  if (trimmed.charAt(0) === "{" || trimmed.charAt(0) === "[") {
    try {
      return stableJsonStringify(JSON.parse(trimmed));
    } catch {
      // Fall through to line-ending normalization when payload is not valid JSON.
    }
  }
  return trimmed.replace(/\r\n/g, "\n");
}

function fnv1a32(str: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Deterministic synchronous dual-32-bit FNV-1a hash over UTF-16 code units.
 * Matches the inline implementation emitted into local-bridge.js identically
 * across Node, Chromium, Firefox, and Web Workers.
 */
export function hashRequestBodySync(raw: string | undefined): string {
  if (!raw) return "";
  const canonical = canonicalizeRequestBody(raw);
  if (!canonical) return "";
  return `${fnv1a32(canonical, 0x811c9dc5)}${fnv1a32(canonical, 0x9e3779b9)}`;
}

export function buildRequestKey(method: string, normalizedUrl: string, bodyHash?: string): string {
  const upper = (method || "GET").toUpperCase();
  if (upper === "GET" || upper === "HEAD") {
    return normalizedUrl;
  }
  if (bodyHash) {
    return `${upper} ${normalizedUrl}#body=${bodyHash}`;
  }
  return `${upper} ${normalizedUrl}`;
}

export function parseRequestKey(key: string): { method: string; url: string; bodyHash: string } {
  const trimmed = (key || "").trim();
  let method = "GET";
  let rest = trimmed;

  const methodMatch = /^([A-Z]+)\s+(https?:\/\/.+)$/i.exec(trimmed);
  if (methodMatch) {
    method = methodMatch[1].toUpperCase();
    rest = methodMatch[2];
  }

  let bodyHash = "";
  let url = rest;
  const bodyIdx = rest.indexOf("#body=");
  if (bodyIdx >= 0) {
    url = rest.slice(0, bodyIdx);
    bodyHash = rest.slice(bodyIdx + 6);
  }

  return { method, url, bodyHash };
}
