import type { AdoptedStyleEntry } from "../shared/types";
import { computeRelativePath, lookupLocalPath, type UrlMapLookup } from "./url-mapper";

export interface RewriteHtmlParams {
  originalUrl: string;
  localFilePath?: string;
  urlMap: UrlMapLookup;
  pageMap?: Record<string, string>;
  adoptedStyles?: AdoptedStyleEntry[];
  removedSelectors?: string[];
  disableExternalLinks: boolean;
  includeCustomEdits: boolean;
  isIframe?: boolean;
}

const OUTBOUND_SCHEMES = ["mailto:", "tel:", "sms:", "ftp:"];
const INLINE_NAV_RE =
  /\b(?:window\.open|document\.open|location\.assign|location\.replace)\s*\(\s*(['"`])([^'"`]+)\1|\b(?:window\.|document\.|top\.|self\.|parent\.)?location(?:\.href)?\s*=\s*(['"`])([^'"`]+)\3/gi;

function lookupPagePath(
  rawUrl: string,
  originalUrl: string,
  pageMap?: Record<string, string>
): { localPath: string; hash: string } | null {
  if (!pageMap) return null;
  const trimmed = (rawUrl || "").trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("javascript:") || lower.startsWith("data:") || lower.startsWith("blob:")) {
    return null;
  }

  let target: URL;
  let originUrl: URL;
  try {
    originUrl = new URL(originalUrl);
    target = new URL(trimmed, originalUrl);
  } catch {
    return null;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return null;

  const hash = target.hash || "";
  const noHash = `${target.origin}${target.pathname}${target.search}`;
  const noQuery = `${target.origin}${target.pathname}`;
  const pathWithSearch = `${target.pathname}${target.search}`;
  const toggledPath =
    target.pathname.length > 1 && target.pathname.endsWith("/")
      ? target.pathname.slice(0, -1)
      : target.pathname !== "/"
        ? `${target.pathname}/`
        : target.pathname;

  const candidates = [
    noHash,
    noQuery,
    `${target.origin}${toggledPath}${target.search}`,
    `${target.origin}${toggledPath}`
  ];
  if (target.origin === originUrl.origin) {
    candidates.push(pathWithSearch, target.pathname, `${toggledPath}${target.search}`, toggledPath);
  }

  for (const key of candidates) {
    if (pageMap[key]) {
      return { localPath: pageMap[key], hash };
    }
  }
  return null;
}

function walkDocumentRoots(root: Document | DocumentFragment): Array<Document | DocumentFragment> {
  const roots: Array<Document | DocumentFragment> = [root];
  const queue: Array<Document | DocumentFragment> = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const templates = current.querySelectorAll("template");
    for (let i = 0; i < templates.length; i++) {
      const tpl = templates[i] as HTMLTemplateElement;
      if (tpl.content) {
        roots.push(tpl.content);
        queue.push(tpl.content);
      }
    }
  }
  return roots;
}

export function isOutboundUrl(
  rawUrl: string,
  originalUrl: string,
  urlMap: UrlMapLookup,
  pageMap?: Record<string, string>
): boolean {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed || trimmed.startsWith("#")) return false;

  const lower = trimmed.toLowerCase();
  if (lower.startsWith("javascript:") || lower.startsWith("data:") || lower.startsWith("blob:")) {
    return false;
  }
  if (OUTBOUND_SCHEMES.some((scheme) => lower.startsWith(scheme))) {
    return true;
  }

  // Already rewritten local relative asset/page path.
  if (
    trimmed.startsWith("./css/") ||
    trimmed.startsWith("./js/") ||
    trimmed.startsWith("./assets/") ||
    trimmed.startsWith("./pages/") ||
    trimmed.startsWith("pages/") ||
    trimmed.startsWith("../") ||
    trimmed === "./index.html"
  ) {
    return false;
  }

  let target: URL;
  let originPage: URL;
  try {
    originPage = new URL(originalUrl);
    target = new URL(trimmed, originalUrl);
  } catch {
    return false;
  }

  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return true;
  }

  if (lookupPagePath(target.href, originalUrl, pageMap)) {
    return false;
  }

  if (lookupLocalPath(target.href, originalUrl, urlMap)) {
    return false;
  }

  if (target.origin === originPage.origin && target.pathname === originPage.pathname) {
    return false;
  }

  return true;
}

export function hasOutboundInlineNav(
  handlerCode: string,
  originalUrl: string,
  urlMap: UrlMapLookup,
  pageMap?: Record<string, string>
): boolean {
  if (!handlerCode) return false;
  INLINE_NAV_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_NAV_RE.exec(handlerCode)) !== null) {
    const candidate = match[2] ?? match[4] ?? "";
    if (candidate && isOutboundUrl(candidate, originalUrl, urlMap, pageMap)) {
      return true;
    }
  }
  // Catch dynamic external window.open calls referencing http(s)://
  if (/\bwindow\.open\s*\(/i.test(handlerCode) && /https?:\/\//i.test(handlerCode)) {
    return true;
  }
  return false;
}

export function rewriteCss(
  cssText: string,
  cssOriginalUrl: string,
  cssLocalPath: string,
  urlMap: UrlMapLookup
): string {
  // Rewrite @import "..." and @import url(...)
  let output = cssText.replace(
    /@import\s+(?:url\(\s*)?(['"])([^'"]+)\1(?:\s*\))?/gi,
    (full, quote: string, rawTarget: string) => {
      const mapped = resolveCssAsset(rawTarget, cssOriginalUrl, cssLocalPath, urlMap);
      if (!mapped) return full;
      return full.includes("url(")
        ? `@import url(${quote}${mapped}${quote})`
        : `@import ${quote}${mapped}${quote}`;
    }
  );

  // Rewrite url(...)
  output = output.replace(
    /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi,
    (full, quote: string, rawTarget: string) => {
      const mapped = resolveCssAsset(rawTarget, cssOriginalUrl, cssLocalPath, urlMap);
      if (!mapped) return full;
      return `url(${quote}${mapped}${quote})`;
    }
  );

  return output;
}

function resolveCssAsset(
  rawTarget: string,
  cssOriginalUrl: string,
  cssLocalPath: string,
  urlMap: UrlMapLookup
): string | null {
  const trimmed = (rawTarget || "").trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("data:") || lower.startsWith("blob:")) return null;

  const localPath = lookupLocalPath(trimmed, cssOriginalUrl, urlMap);
  if (!localPath) return null;
  return computeRelativePath(cssLocalPath, localPath);
}

function rewriteSrcset(
  srcset: string,
  originalUrl: string,
  urlMap: UrlMapLookup,
  localFilePath = "index.html"
): string {
  return srcset
    .split(",")
    .map((entry) => {
      const trimmed = entry.trim();
      if (!trimmed) return "";
      const parts = trimmed.split(/\s+/);
      const urlPart = parts[0];
      const descriptor = parts.slice(1).join(" ");
      const mapped = lookupLocalPath(urlPart, originalUrl, urlMap);
      if (!mapped) return trimmed;
      const rel = computeRelativePath(localFilePath, mapped);
      return descriptor ? `${rel} ${descriptor}` : rel;
    })
    .filter(Boolean)
    .join(", ");
}

function neutralizeElementAttributes(
  el: Element,
  originalUrl: string,
  urlMap: UrlMapLookup,
  pageMap?: Record<string, string>
): void {
  const tag = el.tagName.toLowerCase();

  if (tag === "a" || tag === "area") {
    const href = el.getAttribute("href");
    if (href && isOutboundUrl(href, originalUrl, urlMap, pageMap)) {
      el.setAttribute("data-localcopy-blocked-href", href);
      el.removeAttribute("href");
      el.removeAttribute("target");
      el.removeAttribute("ping");
      el.removeAttribute("onclick");
      el.removeAttribute("onauxclick");
      el.removeAttribute("onmousedown");
      el.removeAttribute("onmouseup");
      el.setAttribute("data-localcopy-disabled", "true");
      el.setAttribute("aria-disabled", "true");
      el.setAttribute("tabindex", "-1");
      return;
    }
  }

  if (tag === "form") {
    const action = el.getAttribute("action");
    if (action && isOutboundUrl(action, originalUrl, urlMap, pageMap)) {
      el.setAttribute("data-localcopy-blocked-action", action);
      el.removeAttribute("action");
      el.removeAttribute("target");
      el.removeAttribute("onsubmit");
      el.setAttribute("data-localcopy-disabled", "true");
      return;
    }
  }

  const onclick = el.getAttribute("onclick");
  const onauxclick = el.getAttribute("onauxclick");
  if (
    (onclick && hasOutboundInlineNav(onclick, originalUrl, urlMap, pageMap)) ||
    (onauxclick && hasOutboundInlineNav(onauxclick, originalUrl, urlMap, pageMap))
  ) {
    if (onclick) {
      el.setAttribute("data-localcopy-blocked-onclick", onclick);
      el.removeAttribute("onclick");
    }
    if (onauxclick) {
      el.setAttribute("data-localcopy-blocked-onauxclick", onauxclick);
      el.removeAttribute("onauxclick");
    }
    el.setAttribute("data-localcopy-disabled", "true");
    el.setAttribute("aria-disabled", "true");
    el.setAttribute("tabindex", "-1");
  }
}

export function rewriteHtml(html: string, params: RewriteHtmlParams): string {
  const {
    originalUrl,
    urlMap,
    pageMap,
    adoptedStyles,
    removedSelectors,
    disableExternalLinks,
    includeCustomEdits,
    isIframe
  } = params;
  const localFilePath = params.localFilePath || "index.html";
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, "text/html");

  if (!doc.head) {
    const head = doc.createElement("head");
    doc.documentElement.insertBefore(head, doc.body);
  }
  if (!doc.body) {
    doc.documentElement.appendChild(doc.createElement("body"));
  }

  // Remove <base> tags, CSP meta tags, and any internal picker overlay nodes.
  for (const baseEl of Array.from(doc.querySelectorAll("base"))) {
    baseEl.remove();
  }
  for (const internalEl of Array.from(doc.querySelectorAll('[data-localcopy-internal="true"]'))) {
    internalEl.remove();
  }
  for (const meta of Array.from(doc.querySelectorAll("meta[http-equiv]"))) {
    const eq = (meta.getAttribute("http-equiv") ?? "").toLowerCase();
    if (eq === "content-security-policy" || eq === "content-security-policy-report-only") {
      meta.remove();
    }
  }

  // Apply element-picker removals & fallback hide stylesheet so JS-recreated banners stay hidden.
  const validCleanerSelectors: string[] = [];
  if (removedSelectors && removedSelectors.length > 0) {
    for (const sel of removedSelectors) {
      if (!sel || !sel.trim()) continue;
      try {
        for (const matched of Array.from(doc.querySelectorAll(sel))) {
          matched.remove();
        }
        validCleanerSelectors.push(sel.trim());
      } catch {
        // Skip invalid selectors.
      }
    }
  }

  const roots = walkDocumentRoots(doc);

  // Strip integrity & crossorigin attributes so local edits are never blocked by SRI.
  const urlAttrs: Array<[string, string]> = [
    ["a[href]", "href"],
    ["area[href]", "href"],
    ["link[href]", "href"],
    ["script[src]", "src"],
    ["[data-worker-url]", "data-worker-url"],
    ["img[src]", "src"],
    ["image[href]", "href"],
    ["[data-src]", "data-src"],
    ["[data-original]", "data-original"],
    ["[data-lazy-src]", "data-lazy-src"],
    ["[data-bg]", "data-bg"],
    ["[data-background]", "data-background"],
    ["[data-background-image]", "data-background-image"],
    ["source[src]", "src"],
    ["video[src]", "src"],
    ["video[poster]", "poster"],
    ["audio[src]", "src"],
    ["iframe[src]", "src"]
  ];

  for (const root of roots) {
    for (const el of Array.from(root.querySelectorAll("script, link, img, audio, video"))) {
      el.removeAttribute("integrity");
      el.removeAttribute("crossorigin");
    }

    for (const [selector, attr] of urlAttrs) {
      for (const el of Array.from(root.querySelectorAll(selector))) {
        const raw = el.getAttribute(attr);
        if (!raw) continue;
        const tag = el.tagName.toLowerCase();

        if ((tag === "a" || tag === "area") && attr === "href") {
          const pageHit = lookupPagePath(raw, originalUrl, pageMap);
          if (pageHit) {
            const rel = computeRelativePath(localFilePath, pageHit.localPath);
            el.setAttribute(attr, `${rel}${pageHit.hash}`);
            continue;
          }
        }

        let hash = "";
        const hashIdx = raw.indexOf("#");
        if (hashIdx > 0 && !raw.trim().startsWith("data:")) {
          hash = raw.slice(hashIdx);
        }
        const mapped = lookupLocalPath(raw, originalUrl, urlMap);
        if (mapped) {
          el.setAttribute(attr, `${computeRelativePath(localFilePath, mapped)}${hash}`);
        }
      }
    }

    // Rewrite srcset and data-srcset attributes.
    for (const el of Array.from(root.querySelectorAll("[srcset]"))) {
      const raw = el.getAttribute("srcset");
      if (raw) {
        el.setAttribute("srcset", rewriteSrcset(raw, originalUrl, urlMap, localFilePath));
      }
    }
    for (const el of Array.from(root.querySelectorAll("[data-srcset]"))) {
      const raw = el.getAttribute("data-srcset");
      if (raw) {
        el.setAttribute("data-srcset", rewriteSrcset(raw, originalUrl, urlMap, localFilePath));
      }
    }

    // Rewrite inline <style> blocks and style attributes.
    for (const styleEl of Array.from(root.querySelectorAll("style"))) {
      if (styleEl.textContent) {
        styleEl.textContent = rewriteCss(styleEl.textContent, originalUrl, localFilePath, urlMap);
      }
    }
    for (const el of Array.from(root.querySelectorAll("[style]"))) {
      const raw = el.getAttribute("style");
      if (raw && raw.toLowerCase().includes("url(")) {
        el.setAttribute("style", rewriteCss(raw, originalUrl, localFilePath, urlMap));
      }
    }

    // Recursively rewrite inline iframe srcdoc HTML.
    for (const iframeEl of Array.from(root.querySelectorAll("iframe[srcdoc]"))) {
      const srcdoc = iframeEl.getAttribute("srcdoc");
      if (srcdoc && srcdoc.trim()) {
        iframeEl.setAttribute(
          "srcdoc",
          rewriteHtml(srcdoc, {
            originalUrl,
            localFilePath,
            urlMap,
            pageMap,
            disableExternalLinks,
            includeCustomEdits: false,
            isIframe: true
          })
        );
      }
    }

    // Neutralize clickable elements that redirect outside the local site when enabled.
    if (disableExternalLinks) {
      for (const el of Array.from(root.querySelectorAll("a[href], area[href], form[action], [onclick], [onauxclick]"))) {
        neutralizeElementAttributes(el, originalUrl, urlMap, pageMap);
      }
    }
  }

  // Append captured adopted / CSSOM stylesheets if present.
  if (adoptedStyles && adoptedStyles.length > 0) {
    const cssText = adoptedStyles
      .map((entry) => rewriteCss(entry.cssText, originalUrl, localFilePath, urlMap))
      .join("\n\n");
    if (cssText.trim()) {
      const injectedStyle = doc.createElement("style");
      injectedStyle.setAttribute("data-localcopy-cssom", "true");
      injectedStyle.textContent = `\n${cssText}\n`;
      doc.head.appendChild(injectedStyle);
    }
  }

  // Append cleaner hide stylesheet for picked elements.
  if (validCleanerSelectors.length > 0) {
    const cleanerStyle = doc.createElement("style");
    cleanerStyle.setAttribute("data-localcopy-cleaner", "true");
    cleanerStyle.textContent = `\n${validCleanerSelectors.map((s) => `${s} { display: none !important; }`).join("\n")}\n`;
    doc.head.appendChild(cleanerStyle);
  }

  // Inject root prefix (for nested pages / iframes), capture-map.js, and local-bridge.js first in <head>.
  const mapSrc = computeRelativePath(localFilePath, "capture-map.js");
  const bridgeSrc = computeRelativePath(localFilePath, "local-bridge.js");
  const bridgeScript = doc.createElement("script");
  bridgeScript.setAttribute("src", bridgeSrc);
  const mapScript = doc.createElement("script");
  mapScript.setAttribute("src", mapSrc);

  doc.head.insertBefore(bridgeScript, doc.head.firstChild);
  doc.head.insertBefore(mapScript, doc.head.firstChild);

  if (localFilePath.includes("/")) {
    const rootPrefix = computeRelativePath(localFilePath, "index.html").replace(/index\.html$/, "");
    const prefixScript = doc.createElement("script");
    prefixScript.textContent = `window.__LOCALCOPY_ROOT_PREFIX__=${JSON.stringify(rootPrefix)};`;
    doc.head.insertBefore(prefixScript, doc.head.firstChild);
  }

  // Inject editable hooks (skip inside embedded iframes).
  if (includeCustomEdits && !isIframe) {
    const customCss = doc.createElement("link");
    customCss.setAttribute("rel", "stylesheet");
    customCss.setAttribute("href", computeRelativePath(localFilePath, "custom-edits.css"));
    doc.head.appendChild(customCss);

    const customJs = doc.createElement("script");
    customJs.setAttribute("src", computeRelativePath(localFilePath, "custom-edits.js"));
    customJs.setAttribute("defer", "");
    doc.body.appendChild(customJs);
  }

  return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
}
