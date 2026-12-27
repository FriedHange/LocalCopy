import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { abortAutoLoad, autoLoadLazyContent, discoverAssetUrls } from "../src/content/dom-capturer";

describe("dom-capturer auto-load and discovery", () => {
  beforeEach(() => {
    window.location.href = "https://example.com/page";
    document.head.innerHTML = "";
    document.body.innerHTML = "";
  });

  afterEach(() => {
    abortAutoLoad();
    vi.restoreAllMocks();
  });

  it("discoverAssetUrls finds lazy attributes, data-srcset, data-bg, and same-origin prefetch only", () => {
    document.head.innerHTML = `
      <link rel="prefetch" href="/next-chunk.js">
      <link rel="prefetch" href="https://thirdparty.example/track.js">
    `;
    document.body.innerHTML = `
      <img data-src="/lazy-1.png" data-srcset="/lazy-1x.png 1x, /lazy-2x.png 2x">
      <img data-original="/orig.webp">
      <div data-bg="/hero.jpg"></div>
      <div data-background-image="url('/pattern.svg')"></div>
      <img data-lazy-src="javascript:alert(1)">
    `;

    const urls = discoverAssetUrls("https://example.com/page");
    expect(urls).toContain("https://example.com/lazy-1.png");
    expect(urls).toContain("https://example.com/lazy-1x.png");
    expect(urls).toContain("https://example.com/lazy-2x.png");
    expect(urls).toContain("https://example.com/orig.webp");
    expect(urls).toContain("https://example.com/hero.jpg");
    expect(urls).toContain("https://example.com/pattern.svg");
    expect(urls).toContain("https://example.com/next-chunk.js");
    expect(urls).not.toContain("https://thirdparty.example/track.js");
    expect(urls.some((u) => u.startsWith("javascript:"))).toBe(false);
  });

  it("autoLoadLazyContent activates lazy attributes, skips invalid URLs, and restores scroll position", async () => {
    document.body.innerHTML = `
      <img id="lazy-img" loading="lazy" data-src="/loaded.png" data-srcset="/loaded-1x.png 1x, /loaded-2x.png 2x">
      <img id="placeholder" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-original="/real.jpg">
      <img id="bad" data-lazy-src="javascript:alert(1)">
      <div id="bg" data-bg="/bg.webp"></div>
    `;

    const scrollSpy = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const result = await autoLoadLazyContent({ maxSteps: 2, stepDelayMs: 10, maxDurationMs: 1000 });

    expect(result.aborted).toBe(false);
    expect(result.lazyAttrsActivated).toBeGreaterThanOrEqual(3);

    const lazyImg = document.getElementById("lazy-img")!;
    expect(lazyImg.getAttribute("loading")).toBe("eager");
    expect(lazyImg.getAttribute("src")).toBe("https://example.com/loaded.png");
    expect(lazyImg.getAttribute("srcset")).toBe("/loaded-1x.png 1x, /loaded-2x.png 2x");

    const placeholder = document.getElementById("placeholder")!;
    expect(placeholder.getAttribute("src")).toBe("https://example.com/real.jpg");

    const bad = document.getElementById("bad")!;
    expect(bad.hasAttribute("src")).toBe(false);

    const bg = document.getElementById("bg") as HTMLElement;
    expect(bg.style.backgroundImage).toContain("https://example.com/bg.webp");

    expect(scrollSpy).toHaveBeenCalled();
  });

  it("discoverAssetUrls finds worker attrs, inline script assets, sprite companions, skips analytics, and prioritizes non-tiles", () => {
    document.head.innerHTML = `
      <script src="/app.js" data-worker-url="https://example.com/js/worker.js"></script>
      <script>
        window.__CFG__ = {
          atlas: "https:\\/\\/cdn.example.com\\/icons\\/atlas.png",
          data: "https://cdn.example.com/data/items.json",
          tracker: "https://www.googletagmanager.com/gtag/js?id=G-123"
        };
      </script>
    `;
    document.body.innerHTML = `
      <img src="https://tiles.example.com/tiles/14/100/200.jpg">
      <img src="https://tiles.example.com/tiles/14/100/201.jpg">
      <img data-lazy="/lazy-card.webp">
      <svg><image href="/icon.svg"></image></svg>
    `;

    const urls = discoverAssetUrls("https://example.com/page");
    expect(urls).toContain("https://example.com/js/worker.js");
    expect(urls).toContain("https://cdn.example.com/icons/atlas.png");
    expect(urls).toContain("https://cdn.example.com/icons/atlas.json");
    expect(urls).toContain("https://cdn.example.com/icons/atlas@2x.png");
    expect(urls).toContain("https://cdn.example.com/icons/atlas@2x.json");
    expect(urls).toContain("https://cdn.example.com/data/items.json");
    expect(urls).toContain("https://example.com/lazy-card.webp");
    expect(urls).toContain("https://example.com/icon.svg");
    expect(urls.some((u) => u.includes("googletagmanager.com"))).toBe(false);

    // Non-tile assets must appear before tile URLs.
    const firstTileIdx = urls.findIndex((u) => u.includes("/tiles/"));
    const workerIdx = urls.indexOf("https://example.com/js/worker.js");
    expect(workerIdx).toBeGreaterThanOrEqual(0);
    expect(firstTileIdx).toBeGreaterThan(workerIdx);
  });

  it("autoLoadLazyContent scrolls horizontal containers and restores scrollLeft", async () => {
    const hBox = document.createElement("div");
    Object.defineProperty(hBox, "clientWidth", { value: 400, configurable: true });
    Object.defineProperty(hBox, "scrollWidth", { value: 1200, configurable: true });
    Object.defineProperty(hBox, "clientHeight", { value: 200, configurable: true });
    Object.defineProperty(hBox, "scrollHeight", { value: 200, configurable: true });
    hBox.style.overflowX = "auto";
    hBox.scrollLeft = 50;
    document.body.appendChild(hBox);

    const seenPositions: number[] = [];
    hBox.addEventListener("scroll", () => seenPositions.push(hBox.scrollLeft));

    const result = await autoLoadLazyContent({ maxSteps: 10, stepDelayMs: 5, maxDurationMs: 2000 });
    expect(result.steps).toBeGreaterThan(0);
    expect(seenPositions.some((p) => p > 50)).toBe(true);
    expect(hBox.scrollLeft).toBe(50);
  });

  it("sweepInteractiveViewport skips static canvas and runs pan/zoom when activity grows", async () => {
    const canvas = document.createElement("canvas");
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 700,
      width: 1000,
      height: 700,
      x: 0,
      y: 0,
      toJSON: () => ({})
    });
    document.body.appendChild(canvas);

    // Static canvas: no new DOM/perf entries on wheel/drag -> panZoomSteps must be 0
    const staticResult = await autoLoadLazyContent({ maxSteps: 8, stepDelayMs: 5, maxDurationMs: 1500 });
    expect(staticResult.panZoomSteps).toBe(0);

    // Reactive canvas: simulate lazy image/resource insertion when wheel or drag occurs
    let dynamicCount = 0;
    const origGetEntries = performance.getEntriesByType?.bind(performance);
    const entriesMock = vi.spyOn(performance, "getEntriesByType").mockImplementation((type) => {
      if (type === "resource") {
        return Array.from({ length: dynamicCount }, (_, i) => ({ name: `https://example.com/t/${i}.jpg` })) as PerformanceEntryList;
      }
      return origGetEntries ? origGetEntries(type) : [];
    });
    canvas.addEventListener("wheel", () => {
      if (dynamicCount < 3) dynamicCount += 1;
    });

    const reactiveResult = await autoLoadLazyContent({ maxSteps: 12, stepDelayMs: 5, maxDurationMs: 3000 });
    expect(reactiveResult.panZoomSteps).toBeGreaterThan(0);
    entriesMock.mockRestore();
  });

  it("autoLoadLazyContent honors abortAutoLoad during scrolling", async () => {
    Object.defineProperty(document.documentElement, "scrollHeight", {
      value: 5000,
      configurable: true
    });
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});

    const promise = autoLoadLazyContent({ maxSteps: 20, stepDelayMs: 120, maxDurationMs: 5000 });
    setTimeout(() => abortAutoLoad(), 40);
    const result = await promise;

    expect(result.aborted).toBe(true);
    expect(result.steps).toBeLessThan(20);
  });

  it("discoverAssetUrls expands sprite companions from performance entries and /sprites/ paths", () => {
    const origGetEntries = performance.getEntriesByType?.bind(performance);
    const entriesMock = vi.spyOn(performance, "getEntriesByType").mockImplementation((type) => {
      if (type === "resource") {
        return [
          { name: "https://media.example.com/icon-set/atlas.png" },
          { name: "https://media.example.com/sprites/ui@2x.png" }
        ] as PerformanceEntryList;
      }
      return origGetEntries ? origGetEntries(type) : [];
    });

    try {
      const urls = discoverAssetUrls("https://example.com/page");
      expect(urls).toContain("https://media.example.com/icon-set/atlas.png");
      expect(urls).toContain("https://media.example.com/icon-set/atlas.json");
      expect(urls).toContain("https://media.example.com/icon-set/atlas@2x.png");
      expect(urls).toContain("https://media.example.com/icon-set/atlas@2x.json");
      expect(urls).toContain("https://media.example.com/sprites/ui@2x.png");
      expect(urls).toContain("https://media.example.com/sprites/ui.png");
      expect(urls).toContain("https://media.example.com/sprites/ui.json");
      expect(urls).toContain("https://media.example.com/sprites/ui@2x.json");
    } finally {
      entriesMock.mockRestore();
    }
  });
});
