import { unzipSync, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import {
  assembleExportFiles,
  buildExportFolderName,
  buildZipArchive,
  sanitizeExportName
} from "../src/core/exporter";
import { buildRequestKey, hashRequestBodySync } from "../src/core/request-key";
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
      startedAt: new Date(2026, 11, 26, 12, 0, 0).getTime(),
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

    expect(assembled.folderName).toBe("map-example-test-map-2026-12-26");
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

  it("exports multi-page routes with cross-links, requestMap for POST payloads, and iframeSnapshots", async () => {
    // Work around Happy-DOM 15 crashing in DOMParser when parsing <iframe> without srcdoc on a detached doc.
    const origParse = DOMParser.prototype.parseFromString;
    const parseSpy = vi
      .spyOn(DOMParser.prototype, "parseFromString")
      .mockImplementation(function (this: DOMParser, str: string, type: DOMParserSupportedType) {
        const masked = str.replace(
          /<iframe\b((?![^>]*\bsrcdoc=)[^>]*)>/gi,
          '<iframe srcdoc=""$1>'
        );
        return origParse.call(this, masked, type);
      });

    try {
      const h1 = hashRequestBodySync('{"query":"{ a }"}');
    const h2 = hashRequestBodySync('{"query":"{ b }"}');
    const gqlUrl = "https://site.example.com/graphql";

    const session: CaptureSession = {
      sessionId: "s-multi",
      tabId: 1,
      url: "https://site.example.com/",
      origin: "https://site.example.com",
      title: "Multi Site",
      startedAt: Date.UTC(2026, 11, 27),
      status: "idle",
      engine: "cdp",
      originalDocumentHtml:
        '<!DOCTYPE html><html><head></head><body><a id="to-about" href="/about">About</a><iframe src="/embed/card.html"></iframe></body></html>',
      pages: [
        {
          url: "https://site.example.com/",
          normalizedUrl: "https://site.example.com/",
          title: "Home",
          originalHtml:
            '<!DOCTYPE html><html><head></head><body><a id="to-about" href="/about">About</a><iframe src="/embed/card.html"></iframe></body></html>',
          capturedAt: 1,
          isEntry: true
        },
        {
          url: "https://site.example.com/about",
          normalizedUrl: "https://site.example.com/about",
          title: "About",
          originalHtml:
            '<!DOCTYPE html><html><head></head><body><a id="to-home" href="/">Home</a></body></html>',
          capturedAt: 2
        }
      ]
    };

    const resources: CapturedResource[] = [
      {
        sessionId: "s-multi",
        url: gqlUrl,
        normalizedUrl: buildRequestKey("POST", gqlUrl, h1),
        method: "POST",
        requestBodyHash: h1,
        status: 200,
        mimeType: "application/json",
        resourceType: "XHR",
        category: "data",
        body: new TextEncoder().encode('{"data":{"a":1}}'),
        headers: {},
        timestamp: 0,
        size: 16
      },
      {
        sessionId: "s-multi",
        url: gqlUrl,
        normalizedUrl: buildRequestKey("POST", gqlUrl, h2),
        method: "POST",
        requestBodyHash: h2,
        status: 200,
        mimeType: "application/json",
        resourceType: "XHR",
        category: "data",
        body: new TextEncoder().encode('{"data":{"b":2}}'),
        headers: {},
        timestamp: 0,
        size: 16
      }
    ];

    const domSnapshot: DomSnapshot = {
      url: "https://site.example.com/",
      title: "Home",
      renderedHtml: session.originalDocumentHtml!,
      adoptedStyles: [],
      localStorage: {},
      sessionStorage: {},
      discoveredUrls: [],
      iframeSnapshots: [
        {
          url: "https://site.example.com/embed/card.html",
          renderedHtml: "<!DOCTYPE html><html><body><p>Embedded Card</p></body></html>",
          adoptedStyles: []
        }
      ]
    };

    const assembled = await assembleExportFiles({
      session,
      resources,
      domSnapshot,
      options: { ...DEFAULT_EXPORT_OPTIONS }
    });

    expect(assembled.files.has("index.html")).toBe(true);
    expect(assembled.files.has("pages/about.html")).toBe(true);
    expect(assembled.files.has("assets/pages/embed/card.html")).toBe(true);

    const indexHtml = Buffer.from(assembled.files.get("index.html")!).toString("utf8");
    expect(indexHtml).toContain('href="./pages/about.html"');
    expect(indexHtml).toContain('src="./assets/pages/embed/card.html"');

    const aboutHtml = Buffer.from(assembled.files.get("pages/about.html")!).toString("utf8");
    expect(aboutHtml).toContain('href="../index.html"');
    expect(aboutHtml).toContain('window.__LOCALCOPY_ROOT_PREFIX__="../"');

      const mapJson = JSON.parse(Buffer.from(assembled.files.get("capture-map.json")!).toString("utf8"));
      expect(mapJson.pageMap["/about"]).toBe("pages/about.html");
      expect(mapJson.requestMap[`POST ${gqlUrl}#body=${h1}`]).toBeTruthy();
      expect(mapJson.requestMap[`POST ${gqlUrl}#body=${h2}`]).toBeTruthy();
      expect(mapJson.requestMap[`POST ${gqlUrl}#body=${h1}`]).not.toBe(
        mapJson.requestMap[`POST ${gqlUrl}#body=${h2}`]
      );
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("exportToZip falls back to anchor download when downloads.download fails and rethrows cancel", async () => {
    const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:localcopy-test");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    const downloadMock = vi.fn().mockRejectedValueOnce(new Error("downloads.download is not supported"));
    vi.stubGlobal("browser", { downloads: { download: downloadMock } });

    try {
      vi.resetModules();
      const { exportToZip } = await import("../src/core/exporter");
      const files = new Map<string, Uint8Array>([["index.html", new TextEncoder().encode("<h1>Hi</h1>")]]);

      const filename = await exportToZip(files, "saved-android");
      expect(filename).toBe("saved-android.zip");
      expect(downloadMock).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);

      downloadMock.mockRejectedValueOnce(new Error("Download canceled by the user"));
      await expect(exportToZip(files, "saved-android")).rejects.toThrow(/cancel/i);
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
      createUrlSpy.mockRestore();
      revokeSpy.mockRestore();
      clickSpy.mockRestore();
    }
  });

  it("builds descriptive export folder names, sanitizes reserved names, and honors customFolderName", async () => {
    const ts = new Date(2026, 11, 26, 12, 0, 0).getTime();

    expect(
      buildExportFolderName("https://mapgenie.io/hollow-knight/maps/hallownest", "Hollow Knight Map | MapGenie", ts)
    ).toBe("mapgenie-hollow-knight-map-2026-12-26");

    expect(
      buildExportFolderName("https://mapgenie.io/hollow-knight/maps/hallownest", "MapGenie", ts)
    ).toBe("mapgenie-hollow-knight-maps-hallownest-2026-12-26");

    expect(buildExportFolderName("https://example.com/", "Example Domain", ts)).toBe(
      "example-domain-2026-12-26"
    );

    expect(sanitizeExportName("CON")).toBe("CON-site");
    expect(sanitizeExportName("  My: Bad/Name*?  ")).toBe("My-Bad-Name");

    const session: CaptureSession = {
      sessionId: "s-custom",
      tabId: 1,
      url: "https://example.com/",
      origin: "https://example.com",
      title: "Example Domain",
      startedAt: ts,
      status: "idle",
      engine: "cdp",
      originalDocumentHtml: "<!doctype html><html><body>Hi</body></html>"
    };
    const domSnapshot: DomSnapshot = {
      url: session.url,
      title: session.title,
      renderedHtml: session.originalDocumentHtml!,
      adoptedStyles: [],
      localStorage: {},
      sessionStorage: {},
      discoveredUrls: []
    };
    const assembled = await assembleExportFiles({
      session,
      resources: [],
      domSnapshot,
      options: { ...DEFAULT_EXPORT_OPTIONS },
      customFolderName: "My Custom: Archive?"
    });
    expect(assembled.folderName).toBe("My-Custom-Archive");
    const readme = Buffer.from(assembled.files.get("README-LOCAL.md")!).toString("utf8");
    expect(readme).toContain("Android (Termux)");
  });
});
