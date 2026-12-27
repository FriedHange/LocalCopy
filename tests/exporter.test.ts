import { unzipSync, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { assembleExportFiles, buildZipArchive } from "../src/core/exporter";
import { DEFAULT_EXPORT_OPTIONS, type CaptureSession, type CapturedResource, type DomSnapshot } from "../src/shared/types";

describe("exporter", () => {
  it("assembles full folder tree, rewrites CSS, preserves binary bytes, and round-trips ZIP", async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 255, 0, 128, 127, 200]);
    const cssBytes = new TextEncoder().encode(".hero { background: url(/tiles/1/2/3.png); }");

    const session: CaptureSession = {
      sessionId: "s1",
      tabId: 1,
      url: "https://map.example.com/",
      origin: "https://map.example.com",
      title: "Test Map",
      startedAt: Date.UTC(2026, 11, 26),
      status: "idle",
      engine: "cdp",
      originalDocumentHtml:
        '<!DOCTYPE html><html><head><link rel="stylesheet" href="/css/main.css"></head><body><a href="https://other.site">Out</a></body></html>'
    };

    const resources: CapturedResource[] = [
      {
        sessionId: "s1",
        url: "https://map.example.com/tiles/1/2/3.png",
        normalizedUrl: "https://map.example.com/tiles/1/2/3.png",
        method: "GET",
        status: 200,
        mimeType: "image/png",
        resourceType: "Image",
        category: "tile",
        body: pngBytes,
        headers: {},
        timestamp: 0,
        size: pngBytes.byteLength
      },
      {
        sessionId: "s1",
        url: "https://map.example.com/css/main.css",
        normalizedUrl: "https://map.example.com/css/main.css",
        method: "GET",
        status: 200,
        mimeType: "text/css",
        resourceType: "Stylesheet",
        category: "css",
        body: cssBytes,
        headers: {},
        timestamp: 0,
        size: cssBytes.byteLength
      }
    ];

    const domSnapshot: DomSnapshot = {
      url: session.url,
      title: session.title,
      renderedHtml: session.originalDocumentHtml!,
      adoptedStyles: [],
      localStorage: { charm: "compass" },
      sessionStorage: {},
      discoveredUrls: []
    };

    const assembled = await assembleExportFiles({
      session,
      resources,
      domSnapshot,
      options: { ...DEFAULT_EXPORT_OPTIONS }
    });

    expect(assembled.folderName).toBe("saved-map-example-com-20261226");
    expect(assembled.files.has("index.html")).toBe(true);
    expect(assembled.files.has("local-bridge.js")).toBe(true);
    expect(assembled.files.has("capture-map.js")).toBe(true);
    expect(assembled.files.has("capture-map.json")).toBe(true);
    expect(assembled.files.has("serve.py")).toBe(true);
    expect(assembled.files.has("start-local.bat")).toBe(true);
    expect(assembled.files.has("start-local.sh")).toBe(true);
    expect(assembled.files.has("README-LOCAL.md")).toBe(true);
    expect(assembled.files.has("custom-edits.css")).toBe(true);
    expect(assembled.files.has("custom-edits.js")).toBe(true);

    // Binary PNG passes through untouched bit-for-bit
    const outPng = assembled.files.get("assets/tiles/1/2_3.png")!;
    expect(Array.from(outPng)).toEqual(Array.from(pngBytes));

    // CSS url() rewritten relative to css/
    const outCss = Buffer.from(assembled.files.get("css/main.css")!).toString("utf8");
    expect(outCss).toContain("url(../assets/tiles/1/2_3.png)");

    // Entry HTML disables outbound link
    const outHtml = Buffer.from(assembled.files.get("index.html")!).toString("utf8");
    expect(outHtml).toContain('data-localcopy-blocked-href="https://other.site"');

    // Verify ZIP round-trip via fflate
    const zipInput: Record<string, Uint8Array> = {};
    for (const [k, v] of assembled.files.entries()) {
      zipInput[`${assembled.folderName}/${k}`] = v;
    }
    const unzipped = unzipSync(zipSync(zipInput));
    expect(Array.from(unzipped[`${assembled.folderName}/assets/tiles/1/2_3.png`])).toEqual(Array.from(pngBytes));
  });

  it("buildZipArchive compresses large files >=160KB without spawning Web Workers", async () => {
    const originalWorker = globalThis.Worker;
    const workerSpy = vi.fn(() => {
      throw new Error("Web Worker must not be spawned under MV3 CSP");
    });
    vi.stubGlobal("Worker", workerSpy);

    try {
      const largeText = new TextEncoder().encode("console.log('localcopy');\n".repeat(9000));
      expect(largeText.byteLength).toBeGreaterThan(200_000);
      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
      const emptyBytes = new Uint8Array(0);

      const files = new Map<string, Uint8Array>([
        ["js/bundle.js", largeText],
        ["assets/images/dot.png", pngBytes],
        ["assets/data/empty.txt", emptyBytes]
      ]);

      const progressCalls: Array<{ done: number; total: number; label: string }> = [];
      const chunks = await buildZipArchive(files, "saved-site", (done, total, label) => {
        progressCalls.push({ done, total, label });
      });

      expect(workerSpy).not.toHaveBeenCalled();
      expect(progressCalls.length).toBe(3);
      expect(progressCalls[progressCalls.length - 1].done).toBe(3);

      const totalLen = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const combined = new Uint8Array(totalLen);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }

      const unzipped = unzipSync(combined);
      expect(Array.from(unzipped["saved-site/js/bundle.js"])).toEqual(Array.from(largeText));
      expect(Array.from(unzipped["saved-site/assets/images/dot.png"])).toEqual(Array.from(pngBytes));
      expect(unzipped["saved-site/assets/data/empty.txt"].byteLength).toBe(0);
    } finally {
      vi.stubGlobal("Worker", originalWorker);
    }
  });
});
