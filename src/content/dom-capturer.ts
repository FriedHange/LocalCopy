import { ext, uint8ArrayToBase64 } from "../shared/browser-api";
import type {
  AdoptedStyleEntry,
  ContentRequest,
  DomSnapshot,
  FetchedAssetPayload
} from "../shared/types";

const INSTALLED_KEY = "__LOCALCOPY_CAPTURER_INSTALLED__";
const MAX_DISCOVERED_URLS = 2500;
const MAX_COMPUTED_STYLE_NODES = 600;
const MAX_INLINE_SCRIPT_URLS = 250;
const MAX_SCROLL_CONTAINER_SCAN = 2000;
const FETCH_CONCURRENCY = 6;
const FETCH_TIMEOUT_MS = 8000;
const LAZY_URL_ATTRS = ["data-src", "data-original", "data-lazy-src", "data-lazy"] as const;
const LAZY_BG_ATTRS = ["data-bg", "data-background", "data-background-image"] as const;

const INLINE_ASSET_EXT_RE =
  /\.(?:png|jpe?g|webp|svg|avif|gif|json|geojson|pbf|mvt|wasm|mjs|js|css|woff2?|ttf|otf)(?:[?#]|$)/i;
const INLINE_ASSET_PATH_RE = /\/(?:atlas|sprite|manifest)(?:[./?#]|$)/i;
const SKIP_INLINE_HOST_RE =
  /(?:^|\.)(?:googletagmanager\.com|google-analytics\.com|doubleclick\.net|clarity\.ms|scorecardresearch\.com|chartbeat\.com|facebook\.com|x\.com|twitter\.com|reddit\.com|bsky\.app|vk\.com|cookielaw\.org|onetrust\.com|ziffstatic\.com|zdbb\.net|btloader\.com|hcaptcha\.com|recaptcha\.net)$/i;
const TILE_LIKE_URL_RE =
  /(?:\/tiles?\/|\/-?\d{1,3}\/-?\d{1,7}\/-?\d{1,7}(?:\.[a-z0-9]{2,5})?(?:[?#]|$)|[?&]z=-?\d+.*[?&]x=-?\d+|[?&]x=-?\d+.*[?&]z=-?\d+)/i;
const SPRITE_BASE_PATTERNS = [
  /^(https?:\/\/[^?#]*\/[^/?#]*(?:atlas|sprite)[^/?#]*?)(?:@[23]x)?(?:\.(?:png|json))?(?:[?#].*)?$/i,
  /^(https?:\/\/[^?#]*\/(?:sprites?|atlases?)\/[^?#]*?)(?:@[23]x)?\.(?:png|json)(?:[?#].*)?$/i
];

let autoLoadAborted = false;

function isHttpUrl(raw: string, base: string): string | null {
  const trimmed = (raw || "").trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("data:") ||
    lower.startsWith("blob:") ||
    lower.startsWith("javascript:") ||
    lower.startsWith("mailto:") ||
    lower.startsWith("tel:") ||
    lower.startsWith("about:") ||
    lower.startsWith("chrome-extension:") ||
    lower.startsWith("moz-extension:")
  ) {
    return null;
  }
  try {
    const resolved = new URL(trimmed, base);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    resolved.hash = "";
    return resolved.href;
  } catch {
    return null;
  }
}

function extractCssUrls(cssText: string, base: string, out: Set<string>): void {
  const urlRegex = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  let match: RegExpExecArray | null;
  while ((match = urlRegex.exec(cssText)) !== null) {
    const resolved = isHttpUrl(match[2], base);
    if (resolved) out.add(resolved);
  }
}

function extractSrcsetUrls(srcset: string, base: string, out: Set<string>): void {
  for (const part of srcset.split(",")) {
    const candidate = part.trim().split(/\s+/)[0];
    const resolved = isHttpUrl(candidate, base);
    if (resolved) out.add(resolved);
  }
}

function dumpStorage(storage: Storage | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  if (!storage) return map;
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key === null) continue;
      const val = storage.getItem(key);
      if (val !== null) map[key] = val;
    }
  } catch {
    // Storage access can throw in restricted iframes or privacy modes.
  }
  return map;
}

function collectAdoptedStyles(): AdoptedStyleEntry[] {
  const styles: AdoptedStyleEntry[] = [];

  try {
    const adopted = (document as Document & { adoptedStyleSheets?: CSSStyleSheet[] }).adoptedStyleSheets;
    if (Array.isArray(adopted)) {
      for (const sheet of adopted) {
        try {
          const rules = Array.from(sheet.cssRules, (r) => r.cssText).join("\n");
          if (rules.trim()) styles.push({ cssText: rules, source: "adopted" });
        } catch {
          // Cross-origin or inaccessible sheet.
        }
      }
    }
  } catch {
    // Browser may not expose adoptedStyleSheets.
  }

  for (const styleEl of Array.from(document.querySelectorAll("style"))) {
    try {
      const sheet = styleEl.sheet;
      if (!sheet || !sheet.cssRules || sheet.cssRules.length === 0) continue;
      const rawText = (styleEl.textContent ?? "").trim();
      const cssomText = Array.from(sheet.cssRules, (r) => r.cssText).join("\n").trim();
      // Capture runtime CSS-in-JS styles where sheet.cssRules holds rules missing from textContent.
      if (cssomText && (!rawText || (rawText.length === 0 && cssomText.length > 0))) {
        styles.push({ cssText: cssomText, source: "cssom" });
      }
    } catch {
      // Ignore inaccessible stylesheets.
    }
  }

  return styles;
}

function cloneWithFormState(): string {
  const clone = document.documentElement.cloneNode(true) as HTMLElement;

  const liveInputs = document.querySelectorAll("input");
  const clonedInputs = clone.querySelectorAll("input");
  for (let i = 0; i < Math.min(liveInputs.length, clonedInputs.length); i++) {
    const live = liveInputs[i];
    const target = clonedInputs[i];
    if (live.type === "password") continue;
    if (live.type === "checkbox" || live.type === "radio") {
      if (live.checked) target.setAttribute("checked", "");
      else target.removeAttribute("checked");
    } else if (live.value) {
      target.setAttribute("value", live.value);
    }
  }

  const liveTextareas = document.querySelectorAll("textarea");
  const clonedTextareas = clone.querySelectorAll("textarea");
  for (let i = 0; i < Math.min(liveTextareas.length, clonedTextareas.length); i++) {
    clonedTextareas[i].textContent = liveTextareas[i].value;
  }

  const liveSelects = document.querySelectorAll("select");
  const clonedSelects = clone.querySelectorAll("select");
  for (let i = 0; i < Math.min(liveSelects.length, clonedSelects.length); i++) {
    const liveOpts = liveSelects[i].options;
    const clonedOpts = clonedSelects[i].options;
    for (let j = 0; j < Math.min(liveOpts.length, clonedOpts.length); j++) {
      if (liveOpts[j].selected) clonedOpts[j].setAttribute("selected", "");
      else clonedOpts[j].removeAttribute("selected");
    }
  }

  return `<!DOCTYPE html>\n${clone.outerHTML}`;
}

function isSkippableInlineHost(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return SKIP_INLINE_HOST_RE.test(host);
  } catch {
    return true;
  }
}

function extractInlineScriptAssetUrls(baseUrl: string, out: Set<string>, maxInline = MAX_INLINE_SCRIPT_URLS): void {
  const inlineUrls = new Set<string>();
  const plainUrlRe = /https?:\/\/[^\s"'`<>()]+/gi;

  for (const scriptEl of Array.from(document.querySelectorAll("script"))) {
    if (inlineUrls.size >= maxInline) break;
    if (scriptEl.hasAttribute("src")) continue;
    const text = scriptEl.textContent ?? "";
    if (!text || text.length > 600_000) continue;

    // Normalize JSON-escaped slashes first so both plain and escaped URLs match cleanly.
    const unescaped = text.replace(/\\\//g, "/");
    plainUrlRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = plainUrlRe.exec(unescaped)) !== null && inlineUrls.size < maxInline) {
      const candidate = match[0].replace(/[),;.\]]+$/, "");
      // Skip template strings like {z}/{x}/{y} or {fontstack}/{range}
      if (candidate.includes("{") || candidate.includes("}") || candidate.includes("${")) continue;
      const resolved = isHttpUrl(candidate, baseUrl);
      if (!resolved || isSkippableInlineHost(resolved)) continue;
      if (INLINE_ASSET_EXT_RE.test(resolved) || INLINE_ASSET_PATH_RE.test(resolved)) {
        inlineUrls.add(resolved);
      }
    }
  }

  for (const url of inlineUrls) {
    out.add(url);
  }
}

function addSpriteCompanionUrls(urls: Set<string>, baseUrl: string): void {
  const companions: string[] = [];
  for (const url of urls) {
    for (const pattern of SPRITE_BASE_PATTERNS) {
      const match = pattern.exec(url);
      if (!match) continue;
      const base = match[1];
      for (const suffix of [".json", ".png", "@2x.png", "@2x.json"]) {
        const resolved = isHttpUrl(`${base}${suffix}`, baseUrl);
        if (resolved && !urls.has(resolved)) {
          companions.push(resolved);
        }
      }
      break;
    }
  }
  for (const c of companions) {
    urls.add(c);
  }
}

export function discoverAssetUrls(baseUrl: string): string[] {
  const out = new Set<string>();
  let pageOrigin = "";
  try {
    pageOrigin = new URL(baseUrl).origin;
  } catch {
    pageOrigin = "";
  }

  for (const el of Array.from(document.querySelectorAll("img[src], script[src], audio[src], video[src], source[src], iframe[src]"))) {
    const src = el.getAttribute("src");
    const resolved = src ? isHttpUrl(src, baseUrl) : null;
    if (resolved) out.add(resolved);
  }

  for (const el of Array.from(document.querySelectorAll("[data-worker-url]"))) {
    const raw = el.getAttribute("data-worker-url");
    const resolved = raw ? isHttpUrl(raw, baseUrl) : null;
    if (resolved) out.add(resolved);
  }

  for (const el of Array.from(document.querySelectorAll("object[data]"))) {
    const raw = el.getAttribute("data");
    const resolved = raw ? isHttpUrl(raw, baseUrl) : null;
    if (resolved) out.add(resolved);
  }

  for (const el of Array.from(document.querySelectorAll("image, use"))) {
    const href = el.getAttribute("href") ?? el.getAttribute("xlink:href");
    const resolved = href ? isHttpUrl(href, baseUrl) : null;
    if (resolved) out.add(resolved);
  }

  for (const el of Array.from(document.querySelectorAll("[data-src], [data-original], [data-lazy-src], [data-lazy]"))) {
    for (const attr of LAZY_URL_ATTRS) {
      const raw = el.getAttribute(attr);
      const resolved = raw ? isHttpUrl(raw, baseUrl) : null;
      if (resolved) out.add(resolved);
    }
  }

  for (const el of Array.from(document.querySelectorAll("[data-bg], [data-background], [data-background-image]"))) {
    for (const attr of LAZY_BG_ATTRS) {
      const raw = el.getAttribute(attr);
      if (!raw) continue;
      if (raw.toLowerCase().includes("url(")) {
        extractCssUrls(raw, baseUrl, out);
      } else {
        const resolved = isHttpUrl(raw, baseUrl);
        if (resolved) out.add(resolved);
      }
    }
  }

  for (const el of Array.from(document.querySelectorAll("img[srcset], source[srcset]"))) {
    const srcset = el.getAttribute("srcset");
    if (srcset) extractSrcsetUrls(srcset, baseUrl, out);
  }

  for (const el of Array.from(document.querySelectorAll("[data-srcset]"))) {
    const srcset = el.getAttribute("data-srcset");
    if (srcset) extractSrcsetUrls(srcset, baseUrl, out);
  }

  for (const el of Array.from(document.querySelectorAll("video[poster]"))) {
    const poster = el.getAttribute("poster");
    const resolved = poster ? isHttpUrl(poster, baseUrl) : null;
    if (resolved) out.add(resolved);
  }

  for (const el of Array.from(document.querySelectorAll("link[href]"))) {
    const rel = (el.getAttribute("rel") ?? "").toLowerCase();
    const isAssetRel =
      rel.includes("stylesheet") ||
      rel.includes("icon") ||
      rel.includes("preload") ||
      rel.includes("modulepreload") ||
      rel.includes("manifest");
    const isPrefetch = rel.includes("prefetch");
    if (isAssetRel || isPrefetch) {
      const href = el.getAttribute("href");
      const resolved = href ? isHttpUrl(href, baseUrl) : null;
      if (!resolved) continue;
      if (isPrefetch && !isAssetRel) {
        try {
          if (pageOrigin && new URL(resolved).origin !== pageOrigin) continue;
        } catch {
          continue;
        }
      }
      out.add(resolved);
    }
  }

  for (const el of Array.from(document.querySelectorAll("[style]"))) {
    const style = el.getAttribute("style");
    if (style && style.toLowerCase().includes("url(")) extractCssUrls(style, baseUrl, out);
  }

  for (const styleEl of Array.from(document.querySelectorAll("style"))) {
    if (styleEl.textContent) extractCssUrls(styleEl.textContent, baseUrl, out);
  }

  if (document.body && typeof window.getComputedStyle === "function") {
    const bodyNodes = document.body.querySelectorAll("*");
    const limit = Math.min(bodyNodes.length, MAX_COMPUTED_STYLE_NODES);
    for (let i = 0; i < limit && out.size < MAX_DISCOVERED_URLS; i++) {
      try {
        const bg = window.getComputedStyle(bodyNodes[i]).backgroundImage;
        if (bg && bg !== "none" && bg.toLowerCase().includes("url(")) {
          extractCssUrls(bg, baseUrl, out);
        }
      } catch {
        // Ignore nodes where computed style cannot be read.
      }
    }
  }

  extractInlineScriptAssetUrls(baseUrl, out);

  try {
    const entries = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
    for (const entry of entries) {
      const resolved = isHttpUrl(entry.name, baseUrl);
      if (resolved) out.add(resolved);
    }
  } catch {
    // Ignore if Performance API is unavailable.
  }

  addSpriteCompanionUrls(out, baseUrl);

  // Always prioritize non-tile assets (CSS/JS/fonts/sprites/workers/data) before tile URLs
  // so important app resources are never evicted by the discovery cap.
  const nonTiles: string[] = [];
  const tiles: string[] = [];
  for (const url of out) {
    if (TILE_LIKE_URL_RE.test(url)) {
      tiles.push(url);
    } else {
      nonTiles.push(url);
    }
  }
  return [...nonTiles, ...tiles].slice(0, MAX_DISCOVERED_URLS);
}

function extractSingleBgUrl(raw: string, baseUrl: string): string | null {
  if (raw.toLowerCase().includes("url(")) {
    const match = /url\(\s*(['"]?)([^'")]+)\1\s*\)/i.exec(raw);
    return match ? isHttpUrl(match[2], baseUrl) : null;
  }
  return isHttpUrl(raw, baseUrl);
}

function activateLazyElements(baseUrl: string, activated: WeakSet<Element>): number {
  let count = 0;

  for (const el of Array.from(document.querySelectorAll('img[loading="lazy"], iframe[loading="lazy"]'))) {
    el.setAttribute("loading", "eager");
    if (!activated.has(el)) {
      activated.add(el);
      count += 1;
    }
  }

  for (const el of Array.from(document.querySelectorAll("img, source, video, audio, iframe"))) {
    const currentSrc = (el.getAttribute("src") ?? "").trim();
    const needsSrc = !currentSrc || currentSrc.toLowerCase().startsWith("data:");
    if (!needsSrc) continue;

    for (const attr of LAZY_URL_ATTRS) {
      const raw = el.getAttribute(attr);
      const resolved = raw ? isHttpUrl(raw, baseUrl) : null;
      if (resolved) {
        el.setAttribute("src", resolved);
        if (!activated.has(el)) {
          activated.add(el);
          count += 1;
        }
        break;
      }
    }
  }

  for (const el of Array.from(document.querySelectorAll("img[data-srcset], source[data-srcset]"))) {
    const currentSrcset = (el.getAttribute("srcset") ?? "").trim();
    const lazySrcset = (el.getAttribute("data-srcset") ?? "").trim();
    if (!currentSrcset && lazySrcset) {
      el.setAttribute("srcset", lazySrcset);
      if (!activated.has(el)) {
        activated.add(el);
        count += 1;
      }
    }
  }

  for (const el of Array.from(document.querySelectorAll("[data-bg], [data-background], [data-background-image]"))) {
    if (!(el instanceof HTMLElement) || el.style.backgroundImage) continue;
    for (const attr of LAZY_BG_ATTRS) {
      const raw = el.getAttribute(attr);
      if (!raw) continue;
      const resolved = extractSingleBgUrl(raw, baseUrl);
      if (resolved) {
        el.style.backgroundImage = `url("${resolved}")`;
        if (!activated.has(el)) {
          activated.add(el);
          count += 1;
        }
        break;
      }
    }
  }

  for (const el of Array.from(document.querySelectorAll("img[src]"))) {
    const img = el as HTMLImageElement;
    if (!img.complete && typeof img.decode === "function") {
      img.decode().catch(() => {});
    }
  }

  return count;
}

function findScrollContainers(): { vertical: HTMLElement[]; horizontal: HTMLElement[] } {
  if (!document.body || typeof window.getComputedStyle !== "function") {
    return { vertical: [], horizontal: [] };
  }
  const verticalCandidates: Array<{ el: HTMLElement; area: number }> = [];
  const horizontalCandidates: Array<{ el: HTMLElement; area: number }> = [];
  const nodes = document.body.querySelectorAll("*");
  const limit = Math.min(nodes.length, MAX_SCROLL_CONTAINER_SCAN);

  for (let i = 0; i < limit; i++) {
    const node = nodes[i];
    if (!(node instanceof HTMLElement)) continue;
    const canVertical = node.clientHeight >= 150 && node.scrollHeight > node.clientHeight + 120;
    const canHorizontal = node.clientWidth >= 200 && node.scrollWidth > node.clientWidth + 120;
    if (!canVertical && !canHorizontal) continue;

    try {
      const style = window.getComputedStyle(node);
      const area = node.clientWidth * node.clientHeight;
      if (canVertical && (style.overflowY === "auto" || style.overflowY === "scroll")) {
        verticalCandidates.push({ el: node, area });
      }
      if (canHorizontal && (style.overflowX === "auto" || style.overflowX === "scroll")) {
        horizontalCandidates.push({ el: node, area });
      }
    } catch {
      // Skip inaccessible nodes.
    }
  }

  verticalCandidates.sort((a, b) => b.area - a.area);
  horizontalCandidates.sort((a, b) => b.area - a.area);
  return {
    vertical: verticalCandidates.slice(0, 3).map((item) => item.el),
    horizontal: horizontalCandidates.slice(0, 3).map((item) => item.el)
  };
}

function getResourceActivityCount(): number {
  let perfCount = 0;
  try {
    perfCount = performance.getEntriesByType("resource").length;
  } catch {
    perfCount = 0;
  }
  return perfCount + document.querySelectorAll("img").length;
}

function findInteractiveViewport(): { el: HTMLElement; rect: DOMRect } | null {
  if (!document.body) return null;
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 720;
  const minArea = vw * vh * 0.35;

  let best: { el: HTMLElement; rect: DOMRect; area: number } | null = null;
  const canvases = Array.from(document.querySelectorAll("canvas"));
  for (const canvas of canvases) {
    if (!(canvas instanceof HTMLElement)) continue;
    const rect = canvas.getBoundingClientRect();
    const area = rect.width * rect.height;
    if (rect.width >= 300 && rect.height >= 240 && area >= minArea) {
      if (!best || area > best.area) {
        best = { el: canvas, rect, area };
      }
    }
  }
  if (best) return { el: best.el, rect: best.rect };

  // Fallback for DOM-based tiled/zoomable image viewports (overflow: hidden with multiple img nodes).
  const containers = document.body.querySelectorAll("div, section, main");
  const limit = Math.min(containers.length, 400);
  for (let i = 0; i < limit; i++) {
    const el = containers[i];
    if (!(el instanceof HTMLElement)) continue;
    const imgCount = el.querySelectorAll("img").length;
    if (imgCount < 4) continue;
    const rect = el.getBoundingClientRect();
    const area = rect.width * rect.height;
    if (rect.width < 300 || rect.height < 240 || area < minArea) continue;
    try {
      const style = window.getComputedStyle(el);
      if (style.overflow === "hidden" || style.overflowX === "hidden" || style.overflowY === "hidden") {
        if (!best || area > best.area) {
          best = { el, rect, area };
        }
      }
    } catch {
      // Skip inaccessible nodes.
    }
  }

  return best ? { el: best.el, rect: best.rect } : null;
}

function dispatchWheel(target: HTMLElement, cx: number, cy: number, deltaY: number): void {
  try {
    const Ctor = typeof WheelEvent === "function" ? WheelEvent : Event;
    const evt =
      Ctor === WheelEvent
        ? new WheelEvent("wheel", {
            clientX: cx,
            clientY: cy,
            deltaY,
            deltaMode: 0,
            bubbles: true,
            cancelable: true
          })
        : new Event("wheel", { bubbles: true, cancelable: true });
    target.dispatchEvent(evt);
  } catch {
    // Ignore environments without WheelEvent support.
  }
}

function dispatchPointerAndMouse(
  target: EventTarget,
  type: "down" | "move" | "up",
  x: number,
  y: number,
  buttons: number
): void {
  const pointerType = type === "down" ? "pointerdown" : type === "move" ? "pointermove" : "pointerup";
  const mouseType = type === "down" ? "mousedown" : type === "move" ? "mousemove" : "mouseup";
  const init: MouseEventInit = {
    clientX: x,
    clientY: y,
    button: 0,
    buttons,
    bubbles: true,
    cancelable: true
  };
  try {
    if (typeof PointerEvent === "function") {
      target.dispatchEvent(
        new PointerEvent(pointerType, {
          ...init,
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true
        })
      );
    }
  } catch {
    // PointerEvent may not exist in older environments.
  }
  try {
    if (typeof MouseEvent === "function") {
      target.dispatchEvent(new MouseEvent(mouseType, init));
    }
  } catch {
    // Ignore environments without MouseEvent.
  }
}

async function dispatchDrag(
  target: HTMLElement,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  dragSteps = 5
): Promise<void> {
  dispatchPointerAndMouse(target, "down", startX, startY, 1);
  for (let i = 1; i <= dragSteps && !autoLoadAborted; i++) {
    const t = i / dragSteps;
    const x = startX + (endX - startX) * t;
    const y = startY + (endY - startY) * t;
    dispatchPointerAndMouse(window, "move", x, y, 1);
    target.dispatchEvent(new Event("mousemove", { bubbles: true }));
    await waitInterruptible(25);
  }
  dispatchPointerAndMouse(window, "up", endX, endY, 0);
  dispatchPointerAndMouse(target, "up", endX, endY, 0);
}

async function waitForActivitySettle(baseCount: number, minWaitMs = 260, maxWaitMs = 900): Promise<number> {
  const startedAt = Date.now();
  let lastCount = getResourceActivityCount();
  let lastChangeAt = startedAt;

  while (!autoLoadAborted) {
    await waitInterruptible(90);
    const now = Date.now();
    const current = getResourceActivityCount();
    if (current !== lastCount) {
      lastCount = current;
      lastChangeAt = now;
    }
    if (now - startedAt >= minWaitMs && now - lastChangeAt >= 250) {
      break;
    }
    if (now - startedAt >= maxWaitMs) {
      break;
    }
  }

  return Math.max(0, lastCount - baseCount);
}

async function sweepInteractiveViewport(
  hasBudget: () => boolean
): Promise<number> {
  const viewport = findInteractiveViewport();
  if (!viewport || !hasBudget()) return 0;

  const { el, rect } = viewport;
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  let panZoomSteps = 0;

  // Probe-first guard: only run pan/zoom sweep if zooming or dragging triggers new resource/DOM activity.
  const beforeProbe = getResourceActivityCount();
  dispatchWheel(el, cx, cy, 180);
  panZoomSteps += 1;
  await waitInterruptible(220);
  await dispatchDrag(el, cx, cy, cx + 110, cy, 4);
  panZoomSteps += 1;
  const probeDelta = await waitForActivitySettle(beforeProbe, 300, 600);

  if (probeDelta <= 0) {
    // Undo probe so static canvases (charts, animations, games) stay undisturbed.
    await dispatchDrag(el, cx, cy, cx - 110, cy, 3);
    dispatchWheel(el, cx, cy, -180);
    return 0;
  }

  let zoomOutSteps = 1;
  try {
    // 1. Zoom out in bounded steps until resources stop increasing (minZoom reached).
    let idleZooms = 0;
    for (let i = 0; i < 10 && hasBudget(); i++) {
      const before = getResourceActivityCount();
      dispatchWheel(el, cx, cy, 240);
      zoomOutSteps += 1;
      panZoomSteps += 1;
      const delta = await waitForActivitySettle(before, 260, 800);
      if (delta === 0) {
        idleZooms += 1;
        if (idleZooms >= 2) break;
      } else {
        idleZooms = 0;
      }
    }

    // 2. Serpentine pan across up to 3 zoom stops (overview, mid, initial).
    const stepX = Math.max(120, Math.round(rect.width * 0.65));
    const stepY = Math.max(120, Math.round(rect.height * 0.65));
    const stops: Array<{ zoomInFromPrev: number; cols: number; rows: number }> =
      zoomOutSteps >= 4
        ? [
            { zoomInFromPrev: 0, cols: 3, rows: 3 },
            { zoomInFromPrev: Math.floor(zoomOutSteps / 2), cols: 4, rows: 3 },
            { zoomInFromPrev: zoomOutSteps - Math.floor(zoomOutSteps / 2), cols: 4, rows: 3 }
          ]
        : [
            { zoomInFromPrev: 0, cols: 3, rows: 3 },
            { zoomInFromPrev: zoomOutSteps, cols: 4, rows: 3 }
          ];

    for (const stop of stops) {
      if (!hasBudget()) break;
      for (let z = 0; z < stop.zoomInFromPrev && hasBudget(); z++) {
        dispatchWheel(el, cx, cy, -240);
        zoomOutSteps = Math.max(0, zoomOutSteps - 1);
        panZoomSteps += 1;
        await waitInterruptible(180);
      }

      let offsetX = 0;
      let offsetY = 0;
      // Move to top-left corner of the grid relative to center.
      const halfX = Math.floor(stop.cols / 2) * stepX;
      const halfY = Math.floor(stop.rows / 2) * stepY;
      await dispatchDrag(el, cx, cy, cx + halfX, cy + halfY, 4);
      offsetX -= halfX;
      offsetY -= halfY;
      await waitInterruptible(180);

      for (let r = 0; r < stop.rows && hasBudget(); r++) {
        const dir = r % 2 === 0 ? 1 : -1;
        let idleDrags = 0;
        for (let c = 0; c < stop.cols - 1 && hasBudget(); c++) {
          const before = getResourceActivityCount();
          await dispatchDrag(el, cx, cy, cx - dir * stepX, cy, 4);
          offsetX += dir * stepX;
          panZoomSteps += 1;
          const delta = await waitForActivitySettle(before, 220, 700);
          if (delta === 0) {
            idleDrags += 1;
            if (idleDrags >= 2) break;
          } else {
            idleDrags = 0;
          }
        }
        if (r < stop.rows - 1 && hasBudget()) {
          await dispatchDrag(el, cx, cy, cx, cy - stepY, 4);
          offsetY += stepY;
          panZoomSteps += 1;
          await waitInterruptible(200);
        }
      }

      // Return near center before advancing zoom stop.
      if (!autoLoadAborted && (offsetX !== 0 || offsetY !== 0)) {
        await dispatchDrag(el, cx, cy, cx + offsetX, cy + offsetY, 4);
        await waitInterruptible(180);
      }
    }
  } finally {
    // Restore approximate initial zoom level.
    while (zoomOutSteps > 0 && !autoLoadAborted) {
      dispatchWheel(el, cx, cy, -240);
      zoomOutSteps -= 1;
      await waitInterruptible(80);
    }
  }

  return panZoomSteps;
}

function scrollWindowTo(left: number, top: number): void {
  try {
    window.scrollTo({ left, top, behavior: "instant" as ScrollBehavior });
  } catch {
    try {
      window.scrollTo(left, top);
    } catch {
      // Ignore scrollTo errors in restricted environments.
    }
  }
}

async function waitInterruptible(ms: number): Promise<void> {
  const stepMs = 80;
  let remaining = ms;
  while (remaining > 0 && !autoLoadAborted) {
    const slice = Math.min(stepMs, remaining);
    await new Promise((resolve) => setTimeout(resolve, slice));
    remaining -= slice;
  }
}

export function abortAutoLoad(): void {
  autoLoadAborted = true;
}

export async function autoLoadLazyContent(options?: {
  maxSteps?: number;
  stepDelayMs?: number;
  maxDurationMs?: number;
}): Promise<{ steps: number; lazyAttrsActivated: number; panZoomSteps: number; aborted: boolean }> {
  const maxSteps = options?.maxSteps ?? 60;
  const stepDelayMs = options?.stepDelayMs ?? 280;
  const maxDurationMs = options?.maxDurationMs ?? 40_000;
  const startedAt = Date.now();
  const baseUrl = window.location.href;
  const activated = new WeakSet<Element>();

  autoLoadAborted = false;
  let steps = 0;
  let panZoomSteps = 0;
  let lazyAttrsActivated = activateLazyElements(baseUrl, activated);

  const origWinX = window.scrollX || 0;
  const origWinY = window.scrollY || 0;
  const { vertical: vContainers, horizontal: hContainers } = findScrollContainers();
  const origContainerScroll = [...new Set([...vContainers, ...hContainers])].map((el) => ({
    el,
    top: el.scrollTop,
    left: el.scrollLeft
  }));

  const hasBudget = () => !autoLoadAborted && steps + panZoomSteps < maxSteps && Date.now() - startedAt < maxDurationMs;

  try {
    // 1. Scroll window vertically in ~75% viewport steps with multi-batch infinite-scroll retries.
    const docEl = document.documentElement;
    if (docEl && docEl.scrollHeight > window.innerHeight + 100 && hasBudget()) {
      const stepSize = Math.max(240, Math.floor(window.innerHeight * 0.75));
      let pos = 0;
      let growRetries = 0;
      const maxGrowRetries = 6;

      while (hasBudget()) {
        const maxScroll = Math.max(0, docEl.scrollHeight - window.innerHeight);
        pos = Math.min(pos + stepSize, maxScroll);
        scrollWindowTo(origWinX, pos);
        window.dispatchEvent(new Event("scroll"));
        steps += 1;
        lazyAttrsActivated += activateLazyElements(baseUrl, activated);
        await waitInterruptible(stepDelayMs);

        const nextMax = Math.max(0, docEl.scrollHeight - window.innerHeight);
        if (pos >= nextMax) {
          if (growRetries < maxGrowRetries && hasBudget()) {
            growRetries += 1;
            await waitInterruptible(450);
            const grownMax = Math.max(0, docEl.scrollHeight - window.innerHeight);
            if (grownMax > pos + 100) {
              continue;
            }
          }
          break;
        }
      }
    }

    // 2. Scroll up to 3 primary vertical inner scroll containers.
    for (const container of vContainers) {
      if (!hasBudget()) break;
      const stepSize = Math.max(180, Math.floor(container.clientHeight * 0.75));
      let pos = 0;
      let growRetries = 0;
      const maxGrowRetries = 4;

      while (hasBudget()) {
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        pos = Math.min(pos + stepSize, maxScroll);
        container.scrollTop = pos;
        container.dispatchEvent(new Event("scroll"));
        steps += 1;
        lazyAttrsActivated += activateLazyElements(baseUrl, activated);
        await waitInterruptible(stepDelayMs);

        const nextMax = Math.max(0, container.scrollHeight - container.clientHeight);
        if (pos >= nextMax) {
          if (growRetries < maxGrowRetries && hasBudget()) {
            growRetries += 1;
            await waitInterruptible(450);
            const grownMax = Math.max(0, container.scrollHeight - container.clientHeight);
            if (grownMax > pos + 100) {
              continue;
            }
          }
          break;
        }
      }
    }

    // 3. Scroll up to 3 horizontal inner scroll containers (carousels, wide grids, timelines).
    for (const container of hContainers) {
      if (!hasBudget()) break;
      const stepSize = Math.max(180, Math.floor(container.clientWidth * 0.75));
      let pos = 0;

      while (hasBudget()) {
        const maxScroll = Math.max(0, container.scrollWidth - container.clientWidth);
        pos = Math.min(pos + stepSize, maxScroll);
        container.scrollLeft = pos;
        container.dispatchEvent(new Event("scroll"));
        steps += 1;
        lazyAttrsActivated += activateLazyElements(baseUrl, activated);
        await waitInterruptible(stepDelayMs);
        if (pos >= Math.max(0, container.scrollWidth - container.clientWidth)) break;
      }
    }

    // 4. Generic probe-first pan/zoom sweep for interactive canvas/tiled viewports.
    if (hasBudget()) {
      panZoomSteps = await sweepInteractiveViewport(hasBudget);
    }

    lazyAttrsActivated += activateLazyElements(baseUrl, activated);
  } finally {
    scrollWindowTo(origWinX, origWinY);
    for (const saved of origContainerScroll) {
      saved.el.scrollTop = saved.top;
      saved.el.scrollLeft = saved.left;
    }
  }

  return { steps, lazyAttrsActivated, panZoomSteps, aborted: autoLoadAborted };
}

function captureDom(): DomSnapshot {
  const url = window.location.href;
  return {
    url,
    title: document.title || window.location.hostname,
    renderedHtml: cloneWithFormState(),
    adoptedStyles: collectAdoptedStyles(),
    localStorage: dumpStorage(window.localStorage),
    sessionStorage: dumpStorage(window.sessionStorage),
    discoveredUrls: discoverAssetUrls(url)
  };
}

async function fetchOneAsset(url: string): Promise<FetchedAssetPayload | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "GET",
      credentials: "include",
      signal: controller.signal
    });
    if (!response.ok) return null;
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength === 0) return null;
    const mimeType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    return {
      url,
      mimeType,
      status: response.status,
      base64Body: uint8ArrayToBase64(new Uint8Array(buffer))
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchMissingAssets(urls: string[]): Promise<FetchedAssetPayload[]> {
  const results: FetchedAssetPayload[] = [];
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < urls.length) {
      const idx = cursor++;
      const item = await fetchOneAsset(urls[idx]);
      if (item) results.push(item);
    }
  }

  const workers = Array.from({ length: Math.min(FETCH_CONCURRENCY, urls.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

if (!(window as unknown as Record<string, unknown>)[INSTALLED_KEY]) {
  (window as unknown as Record<string, unknown>)[INSTALLED_KEY] = true;
  try {
    performance.setResourceTimingBufferSize?.(5000);
  } catch {
    // Ignore if Performance API buffer resizing is unsupported.
  }

  ext?.runtime?.onMessage?.addListener(
    (
      message: ContentRequest,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response: unknown) => void
    ) => {
      if (!message || typeof message !== "object" || !("type" in message)) return false;

      if (message.type === "CAPTURE_DOM") {
        sendResponse(captureDom());
        return false;
      }

      if (message.type === "FETCH_MISSING_ASSETS") {
        void fetchMissingAssets(message.urls ?? []).then(sendResponse);
        return true;
      }

      if (message.type === "AUTO_LOAD_LAZY") {
        void autoLoadLazyContent({
          maxSteps: message.maxSteps,
          stepDelayMs: message.stepDelayMs,
          maxDurationMs: message.maxDurationMs
        }).then(sendResponse);
        return true;
      }

      if (message.type === "ABORT_AUTO_LOAD") {
        abortAutoLoad();
        sendResponse({ ok: true });
        return false;
      }

      return false;
    }
  );
}
