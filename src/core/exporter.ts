import { Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { ext } from "../shared/browser-api";
import type {
  CapturedPage,
  CapturedResource,
  CaptureSession,
  DomSnapshot,
  ExportOptions,
  IframeSnapshot
} from "../shared/types";
import {
  generateCaptureMapJs,
  generateCaptureMapJson,
  generateLocalBridgeJs,
  type LocalCopyBridgeConfig
} from "./bridge-generator";
import { rewriteCss, rewriteHtml } from "./rewriter";
import {
  generateCustomEditsCss,
  generateCustomEditsJs,
  generateReadmeLocal,
  generateServePy,
  generateStartBat,
  generateStartSh
} from "./server-templates";
import {
  buildUrlMap,
  normalizeUrl,
  routeUrlToLocalPath
} from "./url-mapper";

export interface AssembleExportParams {
  session: CaptureSession;
  resources: CapturedResource[];
  domSnapshot: DomSnapshot;
  options: ExportOptions;
  customFolderName?: string;
}

export interface AssembledExport {
  folderName: string;
  files: Map<string, Uint8Array>;
  fileCount: number;
  totalBytes: number;
}

const ALREADY_COMPRESSED_EXTS = new Set([
  "png", "jpg", "jpeg", "webp", "avif", "gif", "woff2", "mp4", "mp3", "ogg", "wasm", "zip", "gz"
]);

const TWO_PART_TLDS = new Set([
  "co.uk", "com.au", "org.uk", "co.jp", "com.br", "com.cn", "co.nz", "co.in", "com.sg"
]);
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const TITLE_SEGMENT_SPLIT = /\s+(?:\||—|–|-|·|::)\s+/;

function toSlug(value: string, maxLen: number): string {
  const raw = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (!raw) return "";
  if (raw.length <= maxLen) return raw;
  const cut = raw.slice(0, maxLen);
  const lastDash = cut.lastIndexOf("-");
  return (lastDash >= Math.floor(maxLen * 0.5) ? cut.slice(0, lastDash) : cut).replace(/-$/g, "");
}

export function sanitizeExportName(rawName: string): string {
  const normalized = rawName
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  if (!normalized) return "";
  const trimmed = normalized.slice(0, 80).replace(/[-.]+$/g, "");
  if (!trimmed) return "";
  return WINDOWS_RESERVED_NAME.test(trimmed) ? `${trimmed}-site` : trimmed;
}

export function buildExportFolderName(
  pageUrl: string,
  pageTitle?: string,
  timestamp = Date.now()
): string {
  let host = "site";
  let pathname = "";
  try {
    const parsed = new URL(pageUrl);
    host = parsed.hostname.replace(/^www\./i, "");
    pathname = parsed.pathname;
  } catch {
    host = "site";
  }

  const fullHostSlug = toSlug(host, 40) || "site";
  let siteSlug = fullHostSlug;
  if (!/^\d+(\.\d+){3}$/.test(host) && host.includes(".")) {
    const parts = host.split(".").filter(Boolean);
    const lastTwo = parts.slice(-2).join(".").toLowerCase();
    if (parts.length > 2 && TWO_PART_TLDS.has(lastTwo)) {
      siteSlug = toSlug(parts.slice(0, -2).join("-"), 28) || fullHostSlug;
    } else if (parts.length >= 2 && /^[a-z]{2,10}$/i.test(parts[parts.length - 1])) {
      siteSlug = toSlug(parts.slice(0, -1).join("-"), 28) || fullHostSlug;
    } else {
      siteSlug = toSlug(host, 28) || fullHostSlug;
    }
  } else {
    siteSlug = toSlug(host, 28) || "site";
  }

  let pageSlug = "";
  if (pageTitle && pageTitle.trim()) {
    const segments = pageTitle
      .split(TITLE_SEGMENT_SPLIT)
      .map((seg) => seg.trim())
      .filter((seg) => {
        const segSlug = toSlug(seg, 60);
        return Boolean(segSlug) && segSlug !== siteSlug && segSlug !== fullHostSlug;
      });
    if (segments.length > 0) {
      pageSlug = toSlug(segments.join(" "), 38);
    }
  }

  if (!pageSlug || pageSlug === siteSlug) {
    const cleanPath = decodeURIComponentSafe(pathname)
      .replace(/\/index\.html?$/i, "")
      .replace(/\.[a-z0-9]{1,8}$/i, "");
    pageSlug = toSlug(cleanPath, 38);
  }

  const d = new Date(timestamp);
  const dateStr = [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0")
  ].join("-");

  let combined = `${siteSlug}-${dateStr}`;
  if (pageSlug && pageSlug.startsWith(`${siteSlug}-`)) {
    combined = `${pageSlug}-${dateStr}`;
  } else if (pageSlug && pageSlug !== siteSlug) {
    combined = `${siteSlug}-${pageSlug}-${dateStr}`;
  }

  return sanitizeExportName(combined) || `site-${dateStr}`;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isCssResource(resource: CapturedResource, localPath: string): boolean {
  const mime = (resource.mimeType || "").toLowerCase();
  return mime.includes("text/css") || localPath.toLowerCase().endsWith(".css");
}

function isAlreadyCompressed(filePath: string): boolean {
  const lastDot = filePath.lastIndexOf(".");
  if (lastDot < 0) return false;
  return ALREADY_COMPRESSED_EXTS.has(filePath.slice(lastDot + 1).toLowerCase());
}

function registerPageMapKeys(pageMap: Record<string, string>, routeUrl: string, localPath: string): void {
  let parsed: URL;
  try {
    parsed = new URL(routeUrl);
  } catch {
    return;
  }
  const noHash = `${parsed.origin}${parsed.pathname}${parsed.search}`;
  const noQuery = `${parsed.origin}${parsed.pathname}`;
  const pathWithSearch = `${parsed.pathname}${parsed.search}`;
  const toggledPath =
    parsed.pathname.length > 1 && parsed.pathname.endsWith("/")
      ? parsed.pathname.slice(0, -1)
      : parsed.pathname !== "/"
        ? `${parsed.pathname}/`
        : parsed.pathname;

  pageMap[noHash] = localPath;
  if (!pageMap[noQuery]) pageMap[noQuery] = localPath;
  if (!pageMap[`${parsed.origin}${toggledPath}${parsed.search}`]) {
    pageMap[`${parsed.origin}${toggledPath}${parsed.search}`] = localPath;
  }
  if (!pageMap[`${parsed.origin}${toggledPath}`]) {
    pageMap[`${parsed.origin}${toggledPath}`] = localPath;
  }
  if (!pageMap[pathWithSearch]) pageMap[pathWithSearch] = localPath;
  if (!pageMap[parsed.pathname]) pageMap[parsed.pathname] = localPath;
  if (!pageMap[`${toggledPath}${parsed.search}`]) {
    pageMap[`${toggledPath}${parsed.search}`] = localPath;
  }
  if (!pageMap[toggledPath]) pageMap[toggledPath] = localPath;
}

export async function assembleExportFiles(params: AssembleExportParams): Promise<AssembledExport> {
  const { session, resources, domSnapshot, options } = params;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: false });

  const pageUrl = session.url || domSnapshot.url;
  let parsedPage: URL;
  try {
    parsedPage = new URL(pageUrl);
  } catch {
    parsedPage = new URL("http://localhost/");
  }

  const normalizedEntryUrl = normalizeUrl(pageUrl) ?? pageUrl;

  // Build ordered list of captured same-origin route pages (entry first).
  const pageByNorm = new Map<string, CapturedPage>();
  const ensurePage = (rawUrl: string): CapturedPage | null => {
    const norm = normalizeUrl(rawUrl, pageUrl);
    if (!norm) return null;
    try {
      if (new URL(norm).origin !== parsedPage.origin) return null;
    } catch {
      return null;
    }
    let existing = pageByNorm.get(norm);
    if (!existing) {
      existing = {
        url: rawUrl,
        normalizedUrl: norm,
        title: session.title || domSnapshot.title || parsedPage.hostname,
        capturedAt: session.startedAt || Date.now(),
        isEntry: norm === normalizedEntryUrl
      };
      pageByNorm.set(norm, existing);
    }
    return existing;
  };

  const entryPage = ensurePage(pageUrl);
  if (entryPage) {
    entryPage.isEntry = true;
    if (session.originalDocumentHtml?.trim()) {
      entryPage.originalHtml = session.originalDocumentHtml;
    }
  }

  for (const p of session.pages ?? []) {
    const slot = ensurePage(p.url);
    if (!slot) continue;
    slot.title = p.title || slot.title;
    if (p.originalHtml?.trim()) slot.originalHtml = p.originalHtml;
    if (p.renderedHtml?.trim()) slot.renderedHtml = p.renderedHtml;
    if (p.adoptedStyles?.length) slot.adoptedStyles = p.adoptedStyles;
    if (p.removedSelectors?.length) slot.removedSelectors = p.removedSelectors;
    slot.capturedAt = p.capturedAt || slot.capturedAt;
    if (p.isEntry) slot.isEntry = true;
  }

  const snapPage = ensurePage(domSnapshot.url || pageUrl);
  if (snapPage) {
    snapPage.title = domSnapshot.title || snapPage.title;
    if (domSnapshot.renderedHtml?.trim()) snapPage.renderedHtml = domSnapshot.renderedHtml;
    if (domSnapshot.adoptedStyles?.length) snapPage.adoptedStyles = domSnapshot.adoptedStyles;
    if (domSnapshot.removedSelectors?.length) snapPage.removedSelectors = domSnapshot.removedSelectors;
  }

  // Index same-origin iframe snapshots so embedded frames can be rewritten and saved cleanly.
  const iframeByNorm = new Map<string, IframeSnapshot>();
  for (const frame of domSnapshot.iframeSnapshots ?? []) {
    const norm = normalizeUrl(frame.url, pageUrl);
    if (norm) iframeByNorm.set(norm, frame);
  }

  // Assign local paths under index.html / pages/... for all route pages and build pageMap.
  const orderedPages = Array.from(pageByNorm.values()).sort((a, b) => {
    if (a.normalizedUrl === normalizedEntryUrl) return -1;
    if (b.normalizedUrl === normalizedEntryUrl) return 1;
    return a.capturedAt - b.capturedAt;
  });

  const usedPagePaths = new Set<string>();
  const pageEntries: Array<{ page: CapturedPage; localPath: string }> = [];
  const pageMap: Record<string, string> = {};
  const routeNormSet = new Set<string>();

  for (const page of orderedPages) {
    const localPath = await routeUrlToLocalPath(page.url, normalizedEntryUrl, usedPagePaths);
    pageEntries.push({ page, localPath });
    registerPageMapKeys(pageMap, page.url, localPath);
    routeNormSet.add(page.normalizedUrl);
  }

  // Exclude route-page HTML resources from assets/pages since they are emitted as index.html or pages/*.html.
  const assetResources: CapturedResource[] = [];
  const seenIframeRes = new Set<string>();
  for (const res of resources) {
    const norm = normalizeUrl(res.url, pageUrl);
    const isHtml = (res.mimeType || "").toLowerCase().includes("text/html") || res.category === "html";
    if (isHtml && norm && routeNormSet.has(norm)) {
      const page = pageByNorm.get(norm);
      if (page && !page.originalHtml?.trim() && res.body.byteLength > 0) {
        page.originalHtml = decoder.decode(res.body);
      }
      continue;
    }
    if (isHtml && norm && iframeByNorm.has(norm)) {
      seenIframeRes.add(norm);
    }
    assetResources.push(res);
  }

  // Synthesize resources for same-origin iframe snapshots missing from network capture.
  for (const [norm, frame] of iframeByNorm.entries()) {
    if (seenIframeRes.has(norm) || routeNormSet.has(norm)) continue;
    const body = encoder.encode(frame.renderedHtml);
    assetResources.push({
      sessionId: session.sessionId,
      url: frame.url,
      normalizedUrl: norm,
      method: "GET",
      status: 200,
      mimeType: "text/html",
      resourceType: "Document",
      category: "html",
      body,
      headers: { "content-type": "text/html" },
      timestamp: Date.now(),
      size: body.byteLength
    });
  }

  const urlMap = await buildUrlMap(assetResources, pageUrl);

  const bridgeConfig: LocalCopyBridgeConfig = {
    originalOrigin: parsedPage.origin,
    originalUrl: pageUrl,
    originalPathname: parsedPage.pathname,
    exactMap: urlMap.exactMap,
    pathMap: urlMap.pathMap,
    requestMap: urlMap.requestMap,
    pageMap,
    blockExternalRequests: options.blockExternalRequests,
    disableExternalLinks: options.disableExternalLinks,
    includeStorage: options.includeStorage,
    localStorageSnapshot: options.includeStorage ? domSnapshot.localStorage : {},
    sessionStorageSnapshot: options.includeStorage ? domSnapshot.sessionStorage : {}
  };

  const files = new Map<string, Uint8Array>();

  for (const { page, localPath } of pageEntries) {
    const sourceHtml =
      options.htmlMode === "original"
        ? page.originalHtml?.trim()
          ? page.originalHtml
          : page.renderedHtml || ""
        : page.renderedHtml?.trim()
          ? page.renderedHtml
          : page.originalHtml || "";

    const rewritten = rewriteHtml(sourceHtml, {
      originalUrl: page.url,
      localFilePath: localPath,
      urlMap,
      pageMap,
      adoptedStyles: page.adoptedStyles ?? (page.isEntry ? domSnapshot.adoptedStyles : undefined),
      removedSelectors: page.removedSelectors ?? domSnapshot.removedSelectors,
      disableExternalLinks: options.disableExternalLinks,
      includeCustomEdits: options.includeCustomEdits
    });
    files.set(localPath, encoder.encode(rewritten));
  }

  files.set("capture-map.js", encoder.encode(generateCaptureMapJs(bridgeConfig)));
  files.set("capture-map.json", encoder.encode(generateCaptureMapJson(bridgeConfig)));
  files.set("local-bridge.js", encoder.encode(generateLocalBridgeJs()));
  files.set("serve.py", encoder.encode(generateServePy(session.title || domSnapshot.title)));
  files.set("start-local.bat", encoder.encode(generateStartBat()));
  files.set("start-local.sh", encoder.encode(generateStartSh()));
  files.set(
    "README-LOCAL.md",
    encoder.encode(
      generateReadmeLocal({
        title: session.title || domSnapshot.title || parsedPage.hostname,
        originalUrl: pageUrl,
        capturedAt: new Date(session.startedAt).toISOString(),
        disableExternalLinks: options.disableExternalLinks,
        blockExternalRequests: options.blockExternalRequests,
        includeStorage: options.includeStorage,
        includeCustomEdits: options.includeCustomEdits,
        pageCount: pageEntries.length
      })
    )
  );

  if (options.includeCustomEdits) {
    files.set("custom-edits.css", encoder.encode(generateCustomEditsCss()));
    files.set("custom-edits.js", encoder.encode(generateCustomEditsJs()));
  }

  for (const entry of urlMap.entries) {
    const { resource, normalizedUrl, localPath } = entry;
    if (isCssResource(resource, localPath)) {
      const cssText = decoder.decode(resource.body);
      const rewrittenCss = rewriteCss(cssText, normalizedUrl, localPath, urlMap);
      files.set(localPath, encoder.encode(rewrittenCss));
    } else if (resource.category === "html") {
      const iframeSnap = iframeByNorm.get(normalizedUrl);
      const rawHtml =
        iframeSnap && (options.htmlMode === "rendered" || resource.body.byteLength === 0)
          ? iframeSnap.renderedHtml
          : decoder.decode(resource.body);
      const rewrittenFrame = rewriteHtml(rawHtml, {
        originalUrl: resource.url,
        localFilePath: localPath,
        urlMap,
        pageMap,
        adoptedStyles: iframeSnap?.adoptedStyles,
        disableExternalLinks: options.disableExternalLinks,
        includeCustomEdits: false,
        isIframe: true
      });
      files.set(localPath, encoder.encode(rewrittenFrame));
    } else {
      // Binary-safe pass-through for images, tiles, fonts, media, WASM, and JS/JSON.
      files.set(localPath, resource.body);
    }
  }

  let totalBytes = 0;
  for (const bytes of files.values()) {
    totalBytes += bytes.byteLength;
  }

  const cleanCustom = params.customFolderName ? sanitizeExportName(params.customFolderName) : "";
  return {
    folderName:
      cleanCustom ||
      buildExportFolderName(pageUrl, domSnapshot.title || session.title, session.startedAt || Date.now()),
    files,
    fileCount: files.size,
    totalBytes
  };
}

export async function exportToDirectory(
  files: Map<string, Uint8Array>,
  folderName: string,
  onProgress?: (done: number, total: number, currentPath: string) => void
): Promise<string> {
  const picker = (window as unknown as { showDirectoryPicker?: (opts: { mode: string }) => Promise<FileSystemDirectoryHandle> })
    .showDirectoryPicker;
  if (typeof picker !== "function") {
    throw new Error("Direct folder export is not supported in this browser. Use Download ZIP instead.");
  }

  const parentHandle = await picker({ mode: "readwrite" });
  const rootHandle = await parentHandle.getDirectoryHandle(folderName, { create: true });
  const dirCache = new Map<string, FileSystemDirectoryHandle>([["", rootHandle]]);

  async function ensureDir(dirPath: string): Promise<FileSystemDirectoryHandle> {
    const cached = dirCache.get(dirPath);
    if (cached) return cached;
    const parts = dirPath.split("/").filter(Boolean);
    let current = rootHandle;
    let built = "";
    for (const part of parts) {
      built = built ? `${built}/${part}` : part;
      const existing = dirCache.get(built);
      if (existing) {
        current = existing;
      } else {
        current = await current.getDirectoryHandle(part, { create: true });
        dirCache.set(built, current);
      }
    }
    return current;
  }

  const entries = Array.from(files.entries());
  for (let i = 0; i < entries.length; i++) {
    const [relPath, bytes] = entries[i];
    const slash = relPath.lastIndexOf("/");
    const dirPath = slash >= 0 ? relPath.slice(0, slash) : "";
    const fileName = slash >= 0 ? relPath.slice(slash + 1) : relPath;
    const dirHandle = await ensureDir(dirPath);
    const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(bytes as BufferSource);
    await writable.close();
    onProgress?.(i + 1, entries.length, relPath);
  }

  return folderName;
}

const ZIP_CHUNK_SIZE = 256 * 1024;
const ZIP_YIELD_BYTES = 512 * 1024;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export async function buildZipArchive(
  files: Map<string, Uint8Array>,
  folderName: string,
  onProgress?: (done: number, total: number, label: string) => void
): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  let zipError: Error | null = null;
  let finished = false;

  // Use streaming Zip + ZipDeflate/ZipPassThrough so fflate never spawns blob: Workers blocked by MV3 CSP.
  const zipper = new Zip((err, data, final) => {
    if (err) {
      zipError = err;
      return;
    }
    if (data && data.byteLength > 0) {
      chunks.push(data);
    }
    if (final) {
      finished = true;
    }
  });

  const entries = Array.from(files.entries());
  const total = entries.length;
  let bytesSinceYield = 0;

  for (let i = 0; i < total; i++) {
    const [relPath, bytes] = entries[i];
    const entryPath = `${folderName}/${relPath}`;
    const stream = isAlreadyCompressed(relPath)
      ? new ZipPassThrough(entryPath)
      : new ZipDeflate(entryPath, { level: 6 });

    zipper.add(stream);

    if (bytes.byteLength === 0) {
      stream.push(bytes, true);
    } else {
      for (let offset = 0; offset < bytes.byteLength; offset += ZIP_CHUNK_SIZE) {
        const end = Math.min(offset + ZIP_CHUNK_SIZE, bytes.byteLength);
        const slice = offset === 0 && end === bytes.byteLength ? bytes : bytes.subarray(offset, end);
        const isLast = end >= bytes.byteLength;
        stream.push(slice, isLast);
        bytesSinceYield += slice.byteLength;
        if (zipError) throw zipError;
        if (!isLast && bytesSinceYield >= ZIP_YIELD_BYTES) {
          bytesSinceYield = 0;
          await yieldToEventLoop();
        }
      }
    }

    if (zipError) throw zipError;
    onProgress?.(i + 1, total, `Compressing ${i + 1}/${total} files...`);

    if ((i + 1) % 10 === 0 || bytesSinceYield >= ZIP_YIELD_BYTES) {
      bytesSinceYield = 0;
      await yieldToEventLoop();
    }
  }

  zipper.end();
  if (zipError) throw zipError;
  if (!finished) {
    throw new Error("ZIP archive failed to finalize.");
  }

  return chunks;
}

export async function exportToZip(
  files: Map<string, Uint8Array>,
  folderName: string,
  onProgress?: (done: number, total: number, label: string) => void
): Promise<string> {
  onProgress?.(0, files.size, "Compressing files...");
  const chunks = await buildZipArchive(files, folderName, onProgress);

  const blob = new Blob(chunks as BlobPart[], { type: "application/zip" });
  const blobUrl = URL.createObjectURL(blob);
  const filename = `${folderName}.zip`;

  onProgress?.(files.size, files.size, "Starting download...");
  const triggerAnchorDownload = (): void => {
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  try {
    if (ext?.downloads?.download) {
      try {
        await ext.downloads.download({
          url: blobUrl,
          filename,
          saveAs: true
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/cancel/i.test(msg)) {
          throw err;
        }
        // Firefox for Android does not support downloads.download / saveAs reliably; fall back to anchor download.
        triggerAnchorDownload();
      }
    } else {
      triggerAnchorDownload();
    }
  } finally {
    setTimeout(() => URL.revokeObjectURL(blobUrl), 300_000);
  }

  return filename;
}
