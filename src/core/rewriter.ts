import type { AdoptedStyleEntry } from "../shared/types";
import { computeRelativePath, lookupLocalPath, type UrlMapLookup } from "./url-mapper";

export interface RewriteHtmlParams {
  originalUrl: string;
  urlMap: UrlMapLookup;
  adoptedStyles?: AdoptedStyleEntry[];
  disableExternalLinks: boolean;
  includeCustomEdits: boolean;
}

const OUTBOUND_SCHEMES = ["mailto:", "tel:", "sms:", "ftp:"];
const INLINE_NAV_RE =
  /\b(?:window\.open|document\.open|location\.assign|location\.replace)\s*\(\s*(['"`])([^'"`]+)\1|\b(?:window\.|document\.|top\.|self\.|parent\.)?location(?:\.href)?\s*=\s*(['"`])([^'"`]+)\3/gi;

export function isOutboundUrl(rawUrl: string, originalUrl: string, urlMap: UrlMapLookup): boolean {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed || trimmed.startsWith("#")) return false;

  const lower = trimmed.toLowerCase();
  if (lower.startsWith("javascript:") || lower.startsWith("data:") || lower.startsWith("blob:")) {
    return false;
  }
  if (OUTBOUND_SCHEMES.some((scheme) => lower.startsWith(scheme))) {
    return true;
  }

  // Already rewritten local relative asset path.
  if (
    trimmed.startsWith("./css/") ||
    trimmed.startsWith("./js/") ||
    trimmed.startsWith("./assets/") ||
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

  if (lookupLocalPath(target.href, originalUrl, urlMap)) {
    return false;
  }

  if (target.origin === originPage.origin && target.pathname === originPage.pathname) {
    return false;
  }

  return true;
}

export function hasOutboundInlineNav(handlerCode: string, originalUrl: string, urlMap: UrlMapLookup): boolean {
  if (!handlerCode) return false;
  INLINE_NAV_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_NAV_RE.exec(handlerCode)) !== null) {
    const candidate = match[2] ?? match[4] ?? "";
    if (candidate && isOutboundUrl(candidate, originalUrl, urlMap)) {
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

function rewriteSrcset(srcset: string, originalUrl: string, urlMap: UrlMapLookup): string {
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
      const rel = computeRelativePath("index.html", mapped);
      return descriptor ? `${rel} ${descriptor}` : rel;
    })
    .filter(Boolean)
    .join(", ");
}

function neutralizeElementAttributes(el: Element, originalUrl: string, urlMap: UrlMapLookup): void {
  const tag = el.tagName.toLowerCase();

  if (tag === "a" || tag === "area") {
    const href = el.getAttribute("href");
    if (href && isOutboundUrl(href, originalUrl, urlMap)) {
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
    if (action && isOutboundUrl(action, originalUrl, urlMap)) {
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
    (onclick && hasOutboundInlineNav(onclick, originalUrl, urlMap)) ||
    (onauxclick && hasOutboundInlineNav(onauxclick, originalUrl, urlMap))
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
  const { originalUrl, urlMap, adoptedStyles, disableExternalLinks, includeCustomEdits } = params;
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, "text/html");

  if (!doc.head) {
    const head = doc.createElement("head");
    doc.documentElement.insertBefore(head, doc.body);
  }
  if (!doc.body) {
    doc.documentElement.appendChild(doc.createElement("body"));
  }

  // Remove <base> tags and CSP meta tags so local edits & offline bridge execute cleanly.
  for (const baseEl of Array.from(doc.querySelectorAll("base"))) {
    baseEl.remove();
  }
  for (const meta of Array.from(doc.querySelectorAll("meta[http-equiv]"))) {
    const eq = (meta.getAttribute("http-equiv") ?? "").toLowerCase();
    if (eq === "content-security-policy" || eq === "content-security-policy-report-only") {
      meta.remove();
    }
  }

  // Strip integrity & crossorigin attributes so local edits are never blocked by SRI.
  for (const el of Array.from(doc.querySelectorAll("script, link, img, audio, video"))) {
    el.removeAttribute("integrity");
    el.removeAttribute("crossorigin");
  }

  // Rewrite asset URL attributes when present in capture map.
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
  for (const [selector, attr] of urlAttrs) {
    for (const el of Array.from(doc.querySelectorAll(selector))) {
      const raw = el.getAttribute(attr);
      if (!raw) continue;
      const mapped = lookupLocalPath(raw, originalUrl, urlMap);
      if (mapped) {
        el.setAttribute(attr, computeRelativePath("index.html", mapped));
      }
    }
  }

  // Rewrite srcset and data-srcset attributes.
  for (const el of Array.from(doc.querySelectorAll("[srcset]"))) {
    const raw = el.getAttribute("srcset");
    if (raw) {
      el.setAttribute("srcset", rewriteSrcset(raw, originalUrl, urlMap));
    }
  }
  for (const el of Array.from(doc.querySelectorAll("[data-srcset]"))) {
    const raw = el.getAttribute("data-srcset");
    if (raw) {
      el.setAttribute("data-srcset", rewriteSrcset(raw, originalUrl, urlMap));
    }
  }

  // Rewrite inline <style> blocks and style attributes.
  for (const styleEl of Array.from(doc.querySelectorAll("style"))) {
    if (styleEl.textContent) {
      styleEl.textContent = rewriteCss(styleEl.textContent, originalUrl, "index.html", urlMap);
    }
  }
  for (const el of Array.from(doc.querySelectorAll("[style]"))) {
    const raw = el.getAttribute("style");
    if (raw && raw.toLowerCase().includes("url(")) {
      el.setAttribute("style", rewriteCss(raw, originalUrl, "index.html", urlMap));
    }
  }

  // Append captured adopted / CSSOM stylesheets if present.
  if (adoptedStyles && adoptedStyles.length > 0) {
    const cssText = adoptedStyles
      .map((entry) => rewriteCss(entry.cssText, originalUrl, "index.html", urlMap))
      .join("\n\n");
    if (cssText.trim()) {
      const injectedStyle = doc.createElement("style");
      injectedStyle.setAttribute("data-localcopy-cssom", "true");
      injectedStyle.textContent = `\n${cssText}\n`;
      doc.head.appendChild(injectedStyle);
    }
  }

  // Neutralize clickable elements that redirect outside the local site when enabled.
  if (disableExternalLinks) {
    for (const el of Array.from(doc.querySelectorAll("a[href], area[href], form[action], [onclick], [onauxclick]"))) {
      neutralizeElementAttributes(el, originalUrl, urlMap);
    }
  }

  // Inject capture-map.js and local-bridge.js as the first two children of <head>.
  const bridgeScript = doc.createElement("script");
  bridgeScript.setAttribute("src", "./local-bridge.js");
  const mapScript = doc.createElement("script");
  mapScript.setAttribute("src", "./capture-map.js");
  doc.head.insertBefore(bridgeScript, doc.head.firstChild);
  doc.head.insertBefore(mapScript, doc.head.firstChild);

  // Inject editable hooks.
  if (includeCustomEdits) {
    const customCss = doc.createElement("link");
    customCss.setAttribute("rel", "stylesheet");
    customCss.setAttribute("href", "./custom-edits.css");
    doc.head.appendChild(customCss);

    const customJs = doc.createElement("script");
    customJs.setAttribute("src", "./custom-edits.js");
    customJs.setAttribute("defer", "");
    doc.body.appendChild(customJs);
  }

  return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
}
