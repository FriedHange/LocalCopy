import { describe, expect, it } from "vitest";
import { buildRequestKey, hashRequestBodySync } from "../src/core/request-key";
import {
  buildUrlMap,
  classifyAsset,
  computeRelativePath,
  extractJsonAssetUrls,
  lookupLocalPath,
  normalizeUrl,
  routeUrlToLocalPath,
  sanitizePathSegment
} from "../src/core/url-mapper";
import type { CapturedResource } from "../src/shared/types";

function makeResource(url: string, mimeType: string, resourceType = "Other"): CapturedResource {
  const bytes = new TextEncoder().encode("x");
  return {
    sessionId: "s1",
    url,
    normalizedUrl: url,
    method: "GET",
    status: 200,
    mimeType,
    resourceType,
    category: classifyAsset(url, mimeType, resourceType),
    body: bytes,
    headers: {},
    timestamp: 0,
    size: bytes.byteLength
  };
}

describe("url-mapper", () => {
  it("normalizes protocol-relative, root-relative, and strips hash", () => {
    const base = "https://map.example.com/world/index.html";
    expect(normalizeUrl("//cdn.example.com/a.js#top", base)).toBe("https://cdn.example.com/a.js");
    expect(normalizeUrl("/tiles/3/4/5.png#v1", base)).toBe("https://map.example.com/tiles/3/4/5.png");
    expect(normalizeUrl("data:image/png;base64,abc", base)).toBeNull();
    expect(normalizeUrl("javascript:void(0)", base)).toBeNull();
  });

  it("sanitizes Windows-illegal characters and reserved device names", () => {
    expect(sanitizePathSegment('bad<>:"|?*name...')).toBe("bad_______name");
    expect(sanitizePathSegment("CON")).toBe("_CON");
    expect(sanitizePathSegment("nul.txt")).toBe("_nul.txt");
  });

  it("maps tiles into readable assets/tiles/{z}/{x}_{y}.ext layout", async () => {
    const pageUrl = "https://map.example.com/";
    const res = makeResource("https://map.example.com/tiles/3/4/5.png", "image/png", "Image");
    const map = await buildUrlMap([res], pageUrl);
    expect(map.exactMap[res.url]).toBe("assets/tiles/3/4_5.png");
    expect(map.pathMap["/tiles/3/4/5.png"]).toBe("assets/tiles/3/4_5.png");
  });

  it("preserves query-string uniqueness with an 8-char hash", async () => {
    const pageUrl = "https://map.example.com/";
    const a = makeResource("https://map.example.com/api/markers.json?area=1", "application/json", "XHR");
    const b = makeResource("https://map.example.com/api/markers.json?area=2", "application/json", "XHR");
    const map = await buildUrlMap([a, b], pageUrl);
    expect(map.exactMap[a.url]).toMatch(/^assets\/data\/api\/markers_[0-9a-f]{8}\.json$/);
    expect(map.exactMap[b.url]).toMatch(/^assets\/data\/api\/markers_[0-9a-f]{8}\.json$/);
    expect(map.exactMap[a.url]).not.toBe(map.exactMap[b.url]);
  });

  it("caps overly long paths at 140 characters", async () => {
    const pageUrl = "https://map.example.com/";
    const longSeg = "a".repeat(120);
    const res = makeResource(`https://map.example.com/${longSeg}/${longSeg}/data.json`, "application/json", "XHR");
    const map = await buildUrlMap([res], pageUrl);
    expect(map.exactMap[res.url].length).toBeLessThanOrEqual(140);
    expect(map.exactMap[res.url].endsWith(".json")).toBe(true);
  });

  it("resolves lookupLocalPath and relative paths across folders", async () => {
    const pageUrl = "https://map.example.com/";
    const font = makeResource("https://cdn.example.com/fonts/inter.woff2", "font/woff2", "Font");
    const map = await buildUrlMap([font], pageUrl);
    const hit = lookupLocalPath("//cdn.example.com/fonts/inter.woff2", pageUrl, map);
    expect(hit).toBe(map.exactMap[font.url]);
    expect(computeRelativePath("css/app.css", hit!)).toBe(`../${hit}`);
    expect(computeRelativePath("index.html", hit!)).toBe(`./${hit}`);
  });

  it("extracts JSON asset URLs, expands sprite companions, skips HTML/templates/analytics, and enforces maxUrls", () => {
    const payload = JSON.stringify({
      icon: "https://cdn.example.com/icons/atlas.json",
      photo: "https://media.example.com/storage/pic-1.png",
      font: "https://cdn.example.com/fonts/main.woff2",
      glyph: "https://cdn.example.com/glyphs/open-sans/0-255.pbf",
      template: "https://cdn.example.com/glyphs/{fontstack}/{range}.pbf",
      pageLink: "https://example.com/map?locationIds=123",
      tracker: "https://www.googletagmanager.com/gtag/js?id=G-1"
    });
    // Ensure escaped-slash JSON form works too.
    const escapedPayload = payload.replace(/https:\/\//g, "https:\\/\\/");

    const urls = extractJsonAssetUrls(escapedPayload, "https://example.com/api/data.json");
    expect(urls).toContain("https://cdn.example.com/icons/atlas.json");
    expect(urls).toContain("https://cdn.example.com/icons/atlas.png");
    expect(urls).toContain("https://cdn.example.com/icons/atlas@2x.json");
    expect(urls).toContain("https://cdn.example.com/icons/atlas@2x.png");
    expect(urls).toContain("https://media.example.com/storage/pic-1.png");
    expect(urls).toContain("https://cdn.example.com/fonts/main.woff2");
    expect(urls).toContain("https://cdn.example.com/glyphs/open-sans/0-255.pbf");
    expect(urls.some((u) => u.includes("{fontstack}"))).toBe(false);
    expect(urls.some((u) => u.includes("locationIds"))).toBe(false);
    expect(urls.some((u) => u.includes("googletagmanager"))).toBe(false);

    const capped = extractJsonAssetUrls(escapedPayload, "https://example.com/api/data.json", 3);
    expect(capped.length).toBe(3);
  });

  it("keys POST /graphql payloads distinctly in requestMap without overwriting GET", async () => {
    const pageUrl = "https://app.example.com/";
    const endpoint = "https://app.example.com/graphql";
    const h1 = hashRequestBodySync('{"query":"{ user { name } }"}');
    const h2 = hashRequestBodySync('{"query":"{ posts { title } }"}');

    const getRes = makeResource(endpoint, "application/json", "XHR");
    const post1: CapturedResource = {
      ...makeResource(endpoint, "application/json", "XHR"),
      method: "POST",
      normalizedUrl: buildRequestKey("POST", endpoint, h1),
      requestBodyHash: h1
    };
    const post2: CapturedResource = {
      ...makeResource(endpoint, "application/json", "XHR"),
      method: "POST",
      normalizedUrl: buildRequestKey("POST", endpoint, h2),
      requestBodyHash: h2
    };

    const map = await buildUrlMap([getRes, post1, post2], pageUrl);
    const getPath = map.exactMap[endpoint];
    const p1Path = map.requestMap[`POST ${endpoint}#body=${h1}`];
    const p2Path = map.requestMap[`POST ${endpoint}#body=${h2}`];

    expect(getPath).toBeTruthy();
    expect(p1Path).toBeTruthy();
    expect(p2Path).toBeTruthy();
    expect(p1Path).not.toBe(p2Path);
    expect(p1Path).not.toBe(getPath);
    expect(p2Path).not.toBe(getPath);
  });

  it("maps multi-page routes cleanly under pages/ with index.html for entry", async () => {
    const used = new Set<string>();
    const entryNorm = "https://site.example.com/";
    expect(await routeUrlToLocalPath("https://site.example.com/", entryNorm, used)).toBe("index.html");
    expect(await routeUrlToLocalPath("https://site.example.com/about", entryNorm, used)).toBe("pages/about.html");
    expect(await routeUrlToLocalPath("https://site.example.com/guides/bosses/", entryNorm, used)).toBe(
      "pages/guides/bosses.html"
    );
    const searchPath = await routeUrlToLocalPath("https://site.example.com/search?q=grub", entryNorm, used);
    expect(searchPath).toMatch(/^pages\/search_[0-9a-f]{8}\.html$/);
  });
});
