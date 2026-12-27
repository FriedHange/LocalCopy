import type { AssetCategory, CapturedResource } from "../shared/types";
import { parseRequestKey } from "./request-key";
import { isSkippableEmbeddedAssetHost } from "./tracker-filter";

export interface MappedResource {
  resource: CapturedResource;
  normalizedUrl: string;
  localPath: string;
}

export interface UrlMapLookup {
  exactMap: Record<string, string>;
  pathMap: Record<string, string>;
  requestMap?: Record<string, string>;
}

export interface UrlMapResult extends UrlMapLookup {
  requestMap: Record<string, string>;
  entries: MappedResource[];
}

const MAX_PATH_LENGTH = 140;
const RESERVED_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9"
]);

const SKIP_SCHEMES = [
  "data:",
  "blob:",
  "javascript:",
  "mailto:",
  "tel:",
  "sms:",
  "about:",
  "chrome:",
  "chrome-extension:",
  "moz-extension:",
  "edge:"
];

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg", "ico", "avif", "bmp"]);
const FONT_EXTS = new Set(["woff2", "woff", "ttf", "otf", "eot"]);
const MEDIA_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "flac", "mp4", "webm", "mov", "m4v"]);
const DATA_EXTS = new Set(["json", "geojson", "xml", "csv", "txt", "wasm", "topojson", "yaml", "yml", "pbf", "mvt", "bin", "proto"]);

export function normalizeUrl(rawUrl: string, baseUrl?: string): string | null {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const lower = trimmed.toLowerCase();
  if (SKIP_SCHEMES.some((scheme) => lower.startsWith(scheme))) return null;

  try {
    const resolved = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    resolved.hash = "";
    return resolved.href;
  } catch {
    return null;
  }
}

export function getExtensionFromPath(pathname: string): string {
  const last = pathname.split("/").pop() ?? "";
  const dot = last.lastIndexOf(".");
  if (dot <= 0 || dot === last.length - 1) return "";
  const ext = last.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : "";
}

function defaultExtForMime(mimeType: string): string {
  const lower = (mimeType || "").split(";")[0].trim().toLowerCase();
  switch (lower) {
    case "text/css": return "css";
    case "text/javascript":
    case "application/javascript":
    case "application/x-javascript": return "js";
    case "text/html": return "html";
    case "application/json":
    case "application/geo+json": return "json";
    case "application/manifest+json": return "webmanifest";
    case "application/x-protobuf":
    case "application/vnd.mapbox-vector-tile": return "pbf";
    case "application/xml":
    case "text/xml": return "xml";
    case "application/wasm": return "wasm";
    case "image/png": return "png";
    case "image/jpeg": return "jpg";
    case "image/webp": return "webp";
    case "image/gif": return "gif";
    case "image/svg+xml": return "svg";
    case "image/x-icon":
    case "image/vnd.microsoft.icon": return "ico";
    case "image/avif": return "avif";
    case "font/woff2": return "woff2";
    case "font/woff": return "woff";
    case "font/ttf":
    case "application/x-font-ttf": return "ttf";
    case "font/otf": return "otf";
    case "audio/mpeg": return "mp3";
    case "audio/ogg": return "ogg";
    case "audio/wav": return "wav";
    case "video/mp4": return "mp4";
    case "video/webm": return "webm";
    default: return "";
  }
}

export function matchTileCoordinates(urlStr: string): { z: string; x: string; y: string; ext: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return null;
  }

  // Match /{z}/{x}/{y}.{ext} (optionally prefixed with /tiles/ or /map/)
  const pathMatch = parsed.pathname.match(/\/(-?\d{1,3})\/(-?\d{1,6})\/(-?\d{1,6})(?:\.([a-z0-9]{2,5}))?$/i);
  if (pathMatch) {
    const ext = (pathMatch[4] || "").toLowerCase();
    return { z: pathMatch[1], x: pathMatch[2], y: pathMatch[3], ext };
  }

  // Match ?z=..&x=..&y=.. query coordinates
  const z = parsed.searchParams.get("z");
  const x = parsed.searchParams.get("x");
  const y = parsed.searchParams.get("y");
  if (z && x && y && /^-?\d+$/.test(z) && /^-?\d+$/.test(x) && /^-?\d+$/.test(y)) {
    return { z, x, y, ext: getExtensionFromPath(parsed.pathname) };
  }

  return null;
}

export function isTileUrl(urlStr: string, mimeType: string): boolean {
  const lowerUrl = urlStr.toLowerCase();
  const lowerMime = (mimeType || "").toLowerCase();
  const ext = getExtensionFromPath(safePathname(urlStr));
  const looksLikeImage = lowerMime.startsWith("image/") || IMAGE_EXTS.has(ext);
  if (!looksLikeImage) return false;
  if (lowerUrl.includes("/tiles/") || lowerUrl.includes("/tile/") || lowerUrl.includes("tile=")) {
    return true;
  }
  return matchTileCoordinates(urlStr) !== null;
}

function safePathname(urlStr: string): string {
  try {
    return new URL(urlStr).pathname;
  } catch {
    return urlStr.split("?")[0];
  }
}

export function classifyAsset(urlStr: string, mimeType: string, resourceType?: string): AssetCategory {
  const mime = (mimeType || "").split(";")[0].trim().toLowerCase();
  const ext = getExtensionFromPath(safePathname(urlStr));
  const rt = (resourceType || "").toLowerCase();

  if (mime === "text/css" || ext === "css" || rt === "stylesheet") return "css";
  if (
    mime === "text/javascript" ||
    mime === "application/javascript" ||
    mime === "application/x-javascript" ||
    ext === "js" ||
    ext === "mjs" ||
    rt === "script"
  ) {
    return "js";
  }
  if (mime.startsWith("font/") || FONT_EXTS.has(ext) || rt === "font") return "font";
  if (mime.startsWith("audio/") || mime.startsWith("video/") || MEDIA_EXTS.has(ext) || rt === "media") {
    return "media";
  }
  if (isTileUrl(urlStr, mime)) return "tile";
  if (mime.startsWith("image/") || IMAGE_EXTS.has(ext) || rt === "image") return "image";
  if (
    mime.includes("json") ||
    mime.includes("xml") ||
    mime.includes("wasm") ||
    mime === "text/csv" ||
    mime === "text/plain" ||
    DATA_EXTS.has(ext) ||
    rt === "xhr" ||
    rt === "fetch"
  ) {
    if (mime === "text/html") return "html";
    return "data";
  }
  if (mime === "text/html" || ext === "html" || ext === "htm" || rt === "document") return "html";
  return "other";
}

export function sanitizePathSegment(segment: string): string {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // Keep original if percent-encoding is malformed.
  }

  let cleaned = decoded
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/[. ]+$/g, "")
    .replace(/^\.+/g, "");

  if (!cleaned) cleaned = "item";

  const stem = cleaned.split(".")[0].toLowerCase();
  if (RESERVED_NAMES.has(stem)) {
    cleaned = `_${cleaned}`;
  }

  if (cleaned.length > 64) {
    cleaned = cleaned.slice(0, 64);
  }
  return cleaned;
}

export async function shortHashHex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let out = "";
  for (let i = 0; i < 4; i++) {
    out += view[i].toString(16).padStart(2, "0");
  }
  return out;
}

function categoryFolder(category: AssetCategory): string {
  switch (category) {
    case "css": return "css";
    case "js": return "js";
    case "tile": return "assets/tiles";
    case "image": return "assets/images";
    case "data": return "assets/data";
    case "font": return "assets/fonts";
    case "media": return "assets/media";
    case "html": return "assets/pages";
    default: return "assets/other";
  }
}

function splitNameAndExt(filename: string, fallbackExt: string): { stem: string; ext: string } {
  const dot = filename.lastIndexOf(".");
  if (dot > 0 && dot < filename.length - 1) {
    const rawExt = filename.slice(dot + 1).toLowerCase();
    if (/^[a-z0-9]{1,10}$/.test(rawExt)) {
      return {
        stem: sanitizePathSegment(filename.slice(0, dot)),
        ext: rawExt
      };
    }
  }
  return {
    stem: sanitizePathSegment(filename || "index"),
    ext: fallbackExt
  };
}

export async function routeUrlToLocalPath(
  routeUrl: string,
  entryNormalizedUrl: string,
  usedPaths: Set<string>
): Promise<string> {
  const normalized = normalizeUrl(routeUrl);
  if (!normalized || normalized === entryNormalizedUrl) {
    usedPaths.add("index.html");
    return "index.html";
  }

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    usedPaths.add("index.html");
    return "index.html";
  }

  const rawSegments = parsed.pathname.split("/").filter(Boolean);
  const pathHash = await shortHashHex(normalized);
  const hasQuery = parsed.search.length > 1;

  let candidate: string;
  if (rawSegments.length === 0) {
    candidate = hasQuery ? `pages/home_${pathHash}.html` : "pages/home.html";
  } else {
    const safeSegments = rawSegments.map(sanitizePathSegment);
    const last = safeSegments.pop()!;
    const dot = last.lastIndexOf(".");
    const hasHtmlExt =
      dot > 0 && /^(?:html?|xhtml)$/i.test(last.slice(dot + 1));
    const stem = hasHtmlExt ? sanitizePathSegment(last.slice(0, dot)) : last;
    const querySuffix = hasQuery ? `_${pathHash}` : "";
    const subDir = safeSegments.length > 0 ? `${safeSegments.join("/")}/` : "";
    candidate = `pages/${subDir}${stem}${querySuffix}.html`;
  }

  if (candidate.length > MAX_PATH_LENGTH) {
    const slug = sanitizePathSegment(rawSegments[rawSegments.length - 1] ?? "page").slice(0, 32);
    candidate = `pages/${slug}_${pathHash}.html`;
  }

  if (usedPaths.has(candidate.toLowerCase())) {
    const base = candidate.slice(0, -5);
    candidate = `${base}_${pathHash}.html`;
    let counter = 2;
    while (usedPaths.has(candidate.toLowerCase())) {
      candidate = `${base}_${pathHash}_${counter}.html`;
      counter += 1;
    }
  }

  usedPaths.add(candidate.toLowerCase());
  return candidate;
}

export async function buildUrlMap(resources: CapturedResource[], pageUrl: string): Promise<UrlMapResult> {
  const exactMap: Record<string, string> = {};
  const requestMap: Record<string, string> = {};
  const pathCandidates = new Map<string, Set<string>>();
  const requestPathCandidates = new Map<string, Set<string>>();
  const usedPaths = new Set<string>();
  const entries: MappedResource[] = [];

  const pageOrigin = (() => {
    try {
      return new URL(pageUrl).origin;
    } catch {
      return "";
    }
  })();

  // Sort GET/HEAD before non-GET so GET responses always own exactMap[normalized] fallback.
  const sorted = [...resources].sort((a, b) => {
    const aGet = !a.method || a.method.toUpperCase() === "GET" || a.method.toUpperCase() === "HEAD";
    const bGet = !b.method || b.method.toUpperCase() === "GET" || b.method.toUpperCase() === "HEAD";
    if (aGet !== bGet) return aGet ? -1 : 1;
    const urlCmp = a.url.localeCompare(b.url);
    if (urlCmp !== 0) return urlCmp;
    return (a.normalizedUrl || "").localeCompare(b.normalizedUrl || "");
  });

  for (const resource of sorted) {
    const normalized = normalizeUrl(resource.url, pageUrl);
    if (!normalized) continue;

    let parsed: URL;
    try {
      parsed = new URL(normalized);
    } catch {
      continue;
    }

    const method = (resource.method || "GET").toUpperCase();
    const isNonGet = method !== "GET" && method !== "HEAD";
    const parsedKey = parseRequestKey(resource.normalizedUrl || "");
    const bodyHash = resource.requestBodyHash || parsedKey.bodyHash || "";

    const category = resource.category || classifyAsset(normalized, resource.mimeType, resource.resourceType);
    const folder = categoryFolder(category);
    const hasQuery = parsed.search.length > 1;
    const extFromMime = defaultExtForMime(resource.mimeType);
    const hashSource = isNonGet
      ? `${method} ${normalized}${bodyHash ? `#body=${bodyHash}` : ""}`
      : normalized;
    const pathHash = await shortHashHex(hashSource);

    let candidatePath: string;
    const tileCoords = category === "tile" ? matchTileCoordinates(normalized) : null;

    if (tileCoords) {
      const ext = tileCoords.ext || extFromMime || "png";
      const suffix = hasQuery && !(parsed.searchParams.has("z") && parsed.searchParams.has("x") && parsed.searchParams.has("y"))
        ? `_${pathHash}`
        : "";
      candidatePath = `${folder}/${sanitizePathSegment(tileCoords.z)}/${sanitizePathSegment(tileCoords.x)}_${sanitizePathSegment(tileCoords.y)}${suffix}.${ext}`;
    } else {
      const rawSegments = parsed.pathname.split("/").filter(Boolean);
      const rawFilename = rawSegments.pop() ?? "index";
      const dirSegments = rawSegments.map(sanitizePathSegment);
      // Avoid redundant double nesting like css/css/main.css or js/js/app.js.
      const lastFolderSegment = folder.split("/").pop();
      if (lastFolderSegment && dirSegments[0]?.toLowerCase() === lastFolderSegment.toLowerCase()) {
        dirSegments.shift();
      }
      const { stem, ext } = splitNameAndExt(rawFilename, extFromMime);
      const keySuffix = hasQuery || isNonGet ? `_${pathHash}` : "";
      const extPart = ext ? `.${ext}` : "";
      const hostPrefix = parsed.origin !== pageOrigin ? `${sanitizePathSegment(parsed.hostname)}/` : "";
      const subDir = dirSegments.length > 0 ? `${dirSegments.join("/")}/` : "";
      candidatePath = `${folder}/${hostPrefix}${subDir}${stem}${keySuffix}${extPart}`;
    }

    // Cap total relative path length at 140 chars while preserving folder & extension.
    if (candidatePath.length > MAX_PATH_LENGTH) {
      const ext = getExtensionFromPath(candidatePath) || extFromMime;
      const extPart = ext ? `.${ext}` : "";
      const base = candidatePath.slice(0, candidatePath.lastIndexOf("/") + 1);
      const name = candidatePath.slice(base.length);
      const maxStemLen = Math.max(8, 28 - extPart.length);
      const safeStem = sanitizePathSegment(name.replace(/\.[^.]+$/, "")).slice(0, maxStemLen);
      candidatePath = `${folder}/${safeStem}_${pathHash}${extPart}`;
    }

    // Resolve collisions deterministically.
    if (usedPaths.has(candidatePath.toLowerCase())) {
      const dot = candidatePath.lastIndexOf(".");
      if (dot > candidatePath.lastIndexOf("/")) {
        candidatePath = `${candidatePath.slice(0, dot)}_${pathHash}${candidatePath.slice(dot)}`;
      } else {
        candidatePath = `${candidatePath}_${pathHash}`;
      }
      let counter = 2;
      while (usedPaths.has(candidatePath.toLowerCase())) {
        const nextDot = candidatePath.lastIndexOf(".");
        candidatePath = nextDot > candidatePath.lastIndexOf("/")
          ? `${candidatePath.slice(0, nextDot)}_${counter}${candidatePath.slice(nextDot)}`
          : `${candidatePath}_${counter}`;
        counter += 1;
      }
    }

    usedPaths.add(candidatePath.toLowerCase());

    if (isNonGet) {
      const pathWithSearch = `${parsed.pathname}${parsed.search}`;
      const bodySuffix = bodyHash ? `#body=${bodyHash}` : "";
      const fullReqKey = `${method} ${normalized}${bodySuffix}`;
      const relReqKey = `${method} ${pathWithSearch}${bodySuffix}`;
      requestMap[fullReqKey] = candidatePath;
      addCandidate(requestPathCandidates, relReqKey, candidatePath);
      if (!requestMap[`${method} ${normalized}`]) {
        requestMap[`${method} ${normalized}`] = candidatePath;
      }
      addCandidate(requestPathCandidates, `${method} ${pathWithSearch}`, candidatePath);

      if (!exactMap[normalized]) {
        exactMap[normalized] = candidatePath;
      }
      if (resource.normalizedUrl && resource.normalizedUrl !== normalized) {
        exactMap[resource.normalizedUrl] = candidatePath;
      }
    } else {
      exactMap[normalized] = candidatePath;
      if (resource.normalizedUrl && resource.normalizedUrl !== normalized) {
        exactMap[resource.normalizedUrl] = candidatePath;
      }

      const pathWithSearch = `${parsed.pathname}${parsed.search}`;
      addCandidate(pathCandidates, pathWithSearch, candidatePath);
      if (hasQuery) {
        addCandidate(pathCandidates, parsed.pathname, candidatePath);
      }
    }

    entries.push({
      resource: { ...resource, category, method, requestBodyHash: bodyHash || resource.requestBodyHash },
      normalizedUrl: normalized,
      localPath: candidatePath
    });
  }

  const pathMap: Record<string, string> = {};
  for (const [key, values] of pathCandidates.entries()) {
    if (values.size === 1) {
      pathMap[key] = values.values().next().value as string;
    } else if (key.includes("?")) {
      pathMap[key] = values.values().next().value as string;
    }
  }

  for (const [key, values] of requestPathCandidates.entries()) {
    if (values.size === 1 || key.includes("#body=")) {
      requestMap[key] = values.values().next().value as string;
    }
  }

  return { exactMap, pathMap, requestMap, entries };
}

function addCandidate(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

export function lookupLocalPath(rawUrl: string, baseUrl: string, lookup: UrlMapLookup): string | null {
  const normalized = normalizeUrl(rawUrl, baseUrl);
  if (!normalized) return null;
  if (lookup.exactMap[normalized]) return lookup.exactMap[normalized];

  try {
    const parsed = new URL(normalized);
    const noQuery = `${parsed.origin}${parsed.pathname}`;
    if (lookup.exactMap[noQuery]) return lookup.exactMap[noQuery];
    const pathWithSearch = `${parsed.pathname}${parsed.search}`;
    if (lookup.pathMap[pathWithSearch]) return lookup.pathMap[pathWithSearch];
    if (lookup.pathMap[parsed.pathname]) return lookup.pathMap[parsed.pathname];
  } catch {
    return null;
  }
  return null;
}

export function computeRelativePath(fromFile: string, toFile: string): string {
  const fromParts = fromFile.split("/").slice(0, -1);
  const toParts = toFile.split("/");

  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
    common += 1;
  }

  const up = Array(fromParts.length - common).fill("..");
  const down = toParts.slice(common);
  const combined = [...up, ...down].join("/");
  return combined.startsWith(".") ? combined : `./${combined}`;
}

const JSON_ASSET_PATH_RE = /\/(?:atlas|sprite|manifest)(?:[./]|$)/i;
const JSON_EXTRA_ASSET_EXTS = new Set(["pbf", "mvt", "wasm"]);
const JSON_SPRITE_BASE_PATTERNS = [
  /^(https?:\/\/[^?#]*\/[^/?#]*(?:atlas|sprite)[^/?#]*?)(?:@[23]x)?(?:\.(?:png|json))?(?:[?#].*)?$/i,
  /^(https?:\/\/[^?#]*\/(?:sprites?|atlases?)\/[^?#]*?)(?:@[23]x)?\.(?:png|json)(?:[?#].*)?$/i
];

export function extractJsonAssetUrls(
  jsonText: string,
  baseUrl: string,
  maxUrls = 300,
  sessionOrigin?: string
): string[] {
  if (!jsonText || jsonText.length > 2_000_000 || maxUrls <= 0) return [];

  const unescaped = jsonText.replace(/\\\//g, "/");
  const urlRe = /https?:\/\/[^\s"'`<>()\\]+/gi;
  const out = new Set<string>();
  const matchedSprites: string[] = [];

  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(unescaped)) !== null && out.size < maxUrls) {
    const candidate = match[0].replace(/[),;.\]]+$/, "");
    if (candidate.includes("{") || candidate.includes("}") || candidate.includes("${")) continue;
    const normalized = normalizeUrl(candidate, baseUrl);
    if (!normalized) continue;

    let parsed: URL;
    try {
      parsed = new URL(normalized);
    } catch {
      continue;
    }

    if (isSkippableEmbeddedAssetHost(normalized, sessionOrigin)) continue;

    const ext = getExtensionFromPath(parsed.pathname);
    const isAssetExt =
      IMAGE_EXTS.has(ext) || FONT_EXTS.has(ext) || MEDIA_EXTS.has(ext) || JSON_EXTRA_ASSET_EXTS.has(ext);
    const isAssetPath = JSON_ASSET_PATH_RE.test(parsed.pathname);
    if (!isAssetExt && !isAssetPath) continue;

    if (!out.has(normalized)) {
      out.add(normalized);
      matchedSprites.push(normalized);
    }
  }

  for (const url of matchedSprites) {
    if (out.size >= maxUrls) break;
    for (const pattern of JSON_SPRITE_BASE_PATTERNS) {
      const spriteMatch = pattern.exec(url);
      if (!spriteMatch) continue;
      const base = spriteMatch[1];
      for (const suffix of [".json", ".png", "@2x.json", "@2x.png"]) {
        if (out.size >= maxUrls) break;
        const companion = normalizeUrl(`${base}${suffix}`, baseUrl);
        if (companion) out.add(companion);
      }
      break;
    }
  }

  return Array.from(out).slice(0, maxUrls);
}
