import { afterEach, describe, expect, it, vi } from "vitest";
import {
  generateCaptureMapJs,
  generateLocalBridgeJs,
  type LocalCopyBridgeConfig
} from "../src/core/bridge-generator";
import { hashRequestBodySync } from "../src/core/request-key";

function makeConfig(overrides: Partial<LocalCopyBridgeConfig> = {}): LocalCopyBridgeConfig {
  return {
    originalOrigin: "https://map.example.com",
    originalUrl: "https://map.example.com/hallownest",
    originalPathname: "/hallownest",
    exactMap: {
      "https://map.example.com/tiles/3/4/5.png": "assets/tiles/3/4_5.png",
      "https://map.example.com/api/markers.json?v=2": "assets/data/api/markers_abcd1234.json",
      "https://cdn.example.com/sprite.png": "assets/images/cdn.example.com/sprite.png"
    },
    pathMap: {
      "/tiles/3/4/5.png": "assets/tiles/3/4_5.png",
      "/api/markers.json?v=2": "assets/data/api/markers_abcd1234.json",
      "/api/markers.json": "assets/data/api/markers_abcd1234.json"
    },
    blockExternalRequests: true,
    disableExternalLinks: true,
    includeStorage: true,
    localStorageSnapshot: { grubs_found: "12" },
    sessionStorageSnapshot: { last_zoom: "4" },
    ...overrides
  };
}

function runBridge(config: LocalCopyBridgeConfig) {
  const mapCode = generateCaptureMapJs(config);
  const bridgeCode = generateLocalBridgeJs();
  // eslint-disable-next-line no-new-func
  new Function(mapCode)();
  // eslint-disable-next-line no-new-func
  new Function(bridgeCode)();
  return (window as any).__LOCALCOPY_BRIDGE__ as {
    resolveLocalUrl: (u: string) => string | null;
    resolveRequestUrl: (u: string, method: string, bodyText: string) => string | null;
    resolvePageUrl: (u: string) => string | null;
    hashBodySync: (raw: string) => string;
    isOutboundNavigation: (u: string) => boolean;
    neutralizeElement: (el: Element) => boolean;
    buildWorkerBootstrap: (absTarget: string, isModule: boolean) => string;
    rewriteCssUrlValues: (val: string) => string;
  };
}

const savedFetch = window.fetch;
const savedOpen = window.open;
const savedWorker = window.Worker;
const savedAnchorClick = HTMLAnchorElement.prototype.click;
const savedFormSubmit = HTMLFormElement.prototype.submit;
const savedRequestSubmit = HTMLFormElement.prototype.requestSubmit;
const savedXhrOpen = XMLHttpRequest.prototype.open;
const savedXhrSend = XMLHttpRequest.prototype.send;
const savedXhrSetHeader = XMLHttpRequest.prototype.setRequestHeader;
const savedSetAttr = Element.prototype.setAttribute;
const savedRevokeObjectURL = URL.revokeObjectURL;
const savedCssSetProperty = CSSStyleDeclaration.prototype.setProperty;

afterEach(() => {
  (window as any).__LOCALCOPY_TEARDOWN__?.();
  delete (window as any).__LOCALCOPY_ROOT_PREFIX__;
  window.fetch = savedFetch;
  window.open = savedOpen;
  window.Worker = savedWorker;
  HTMLAnchorElement.prototype.click = savedAnchorClick;
  HTMLFormElement.prototype.submit = savedFormSubmit;
  if (savedRequestSubmit) HTMLFormElement.prototype.requestSubmit = savedRequestSubmit;
  XMLHttpRequest.prototype.open = savedXhrOpen;
  XMLHttpRequest.prototype.send = savedXhrSend;
  XMLHttpRequest.prototype.setRequestHeader = savedXhrSetHeader;
  Element.prototype.setAttribute = savedSetAttr;
  URL.revokeObjectURL = savedRevokeObjectURL;
  CSSStyleDeclaration.prototype.setProperty = savedCssSetProperty;
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
});

describe("local-bridge.js", () => {
  it("resolves absolute, protocol-relative, root-relative, and query fallback URLs", () => {
    const bridge = runBridge(makeConfig());
    expect(bridge.resolveLocalUrl("https://map.example.com/tiles/3/4/5.png")).toBe("./assets/tiles/3/4_5.png");
    expect(bridge.resolveLocalUrl("//cdn.example.com/sprite.png")).toBe("./assets/images/cdn.example.com/sprite.png");
    expect(bridge.resolveLocalUrl("/tiles/3/4/5.png")).toBe("./assets/tiles/3/4_5.png");
    expect(bridge.resolveLocalUrl("/api/markers.json?v=999")).toBe("./assets/data/api/markers_abcd1234.json");
  });

  it("hydrates localStorage and sessionStorage once on first load", () => {
    runBridge(makeConfig());
    expect(localStorage.getItem("grubs_found")).toBe("12");
    expect(sessionStorage.getItem("last_zoom")).toBe("4");
    localStorage.setItem("grubs_found", "46");
    runBridge(makeConfig());
    expect(localStorage.getItem("grubs_found")).toBe("46");
  });

  it("rewrites fetch, strips integrity, returns 404 for uncaptured tiles, 200 PNG for missing images, and 204 for other remote calls", async () => {
    const mockFetch = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    window.fetch = mockFetch;

    runBridge(makeConfig());

    await window.fetch("/tiles/3/4/5.png", { integrity: "sha384-abc" });
    expect(mockFetch).toHaveBeenCalledWith("./assets/tiles/3/4_5.png", {});

    const tileMiss = await window.fetch("https://map.example.com/tiles/9/9/9.png");
    expect(tileMiss.status).toBe(404);

    const imgMiss = await window.fetch("https://cdn.example.com/missing-avatar.png");
    expect(imgMiss.status).toBe(200);
    expect(imgMiss.headers.get("Content-Type")).toBe("image/png");

    const analyticsMiss = await window.fetch("https://analytics.example.net/collect");
    expect(analyticsMiss.status).toBe(204);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("wraps window.Worker with offline bootstrapper containing absolute local URL and restores on teardown", () => {
    const created: Array<{ url: string; options?: WorkerOptions }> = [];
    class FakeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        created.push({ url: String(url), options });
      }
      terminate() {}
      postMessage() {}
      addEventListener() {}
      removeEventListener() {}
      dispatchEvent() {
        return true;
      }
      onmessage = null;
      onmessageerror = null;
      onerror = null;
    }
    window.Worker = FakeWorker as unknown as typeof Worker;

    const bridge = runBridge(
      makeConfig({
        exactMap: {
          ...makeConfig().exactMap,
          "https://map.example.com/js/map-worker.js": "js/map-worker.js"
        }
      })
    );

    const bootstrap = bridge.buildWorkerBootstrap("http://127.0.0.1:8000/js/map-worker.js", false);
    expect(bootstrap).toContain('importScripts("http://127.0.0.1:8000/js/map-worker.js")');
    expect(bootstrap).toContain("assets/tiles/3/4_5.png");
    // Ensure generated worker script parses cleanly as JavaScript.
    expect(() => new Function(bootstrap)).not.toThrow();

    const moduleBootstrap = bridge.buildWorkerBootstrap("http://127.0.0.1:8000/js/mod-worker.js", true);
    expect(moduleBootstrap).toContain('import("http://127.0.0.1:8000/js/mod-worker.js")');
    expect(moduleBootstrap).toContain("self.addEventListener('message',__buf)");
    expect(moduleBootstrap).toContain("self.removeEventListener('message',__buf)");
    expect(moduleBootstrap).toContain("new MessageEvent('message'");

    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    let blobUrlIssued = false;
    URL.createObjectURL = vi.fn(() => {
      blobUrlIssued = true;
      return "blob:http://127.0.0.1:8000/fake-worker-id";
    });
    URL.revokeObjectURL = vi.fn();

    try {
      // eslint-disable-next-line no-new
      new window.Worker("https://map.example.com/js/map-worker.js");
      expect(blobUrlIssued).toBe(true);
      expect(created[0].url).toBe("blob:http://127.0.0.1:8000/fake-worker-id");
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }

    (window as any).__LOCALCOPY_TEARDOWN__?.();
    expect(window.Worker).toBe(FakeWorker);
  });

  it("neutralizes dynamic outbound links, blocks clicks, window.open, and form submits when enabled", async () => {
    const openSpy = vi.fn(() => ({ closed: false } as Window));
    window.open = openSpy;

    runBridge(makeConfig({ disableExternalLinks: true }));

    // Dynamic external anchor added after bridge init
    const extLink = document.createElement("a");
    extLink.setAttribute("href", "https://external.example.org/out");
    const extClickListener = vi.fn();
    extLink.addEventListener("click", extClickListener);
    document.body.appendChild(extLink);

    // Allow MutationObserver macrotask/microtask to run
    await new Promise((r) => setTimeout(r, 0));
    expect(extLink.hasAttribute("href")).toBe(false);
    expect(extLink.getAttribute("data-localcopy-disabled")).toBe("true");
    expect(extLink.getAttribute("data-localcopy-blocked-href")).toBe("https://external.example.org/out");

    const clickEvt = new MouseEvent("click", { bubbles: true, cancelable: true });
    extLink.dispatchEvent(clickEvt);
    expect(clickEvt.defaultPrevented).toBe(true);
    expect(extClickListener).not.toHaveBeenCalled();

    // Local hash link stays functional
    const hashLink = document.createElement("a");
    hashLink.setAttribute("href", "#bosses");
    const hashListener = vi.fn((e: Event) => e.preventDefault());
    hashLink.addEventListener("click", hashListener);
    document.body.appendChild(hashLink);
    hashLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(hashListener).toHaveBeenCalledTimes(1);

    // window.open blocked for outbound URL
    expect(window.open("https://external.example.org/newtab")).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("does not block outbound clicks or window.open when disableExternalLinks is false", async () => {
    const openSpy = vi.fn(() => ({ closed: false } as Window));
    window.open = openSpy;

    runBridge(makeConfig({ disableExternalLinks: false }));

    const extLink = document.createElement("a");
    extLink.setAttribute("href", "https://external.example.org/out");
    const listener = vi.fn((e: Event) => e.preventDefault());
    extLink.addEventListener("click", listener);
    document.body.appendChild(extLink);

    await Promise.resolve();
    expect(extLink.getAttribute("href")).toBe("https://external.example.org/out");
    extLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(listener).toHaveBeenCalledTimes(1);

    window.open("https://external.example.org/newtab");
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it("buffers and replays module worker message events in FIFO order after async import resolves", async () => {
    const bridge = runBridge(makeConfig());
    const moduleBootstrap = bridge.buildWorkerBootstrap("http://127.0.0.1:8000/js/mod-worker.js", true);

    // Replace dynamic import(...) with a deferred promise hook to verify runtime replay behavior.
    const replaced = moduleBootstrap.replace(
      'import("http://127.0.0.1:8000/js/mod-worker.js")',
      "__fakeImport()"
    );
    expect(replaced).not.toBe(moduleBootstrap);

    const target = new EventTarget();
    const received: unknown[] = [];
    let resolveImport!: () => void;
    const fakeImport = () =>
      new Promise<void>((resolve) => {
        resolveImport = () => {
          target.addEventListener("message", (ev) => {
            received.push((ev as MessageEvent).data);
          });
          resolve();
        };
      });

    // eslint-disable-next-line no-new-func
    new Function("self", "__fakeImport", replaced)(target, fakeImport);

    const early1 = new MessageEvent("message", { data: { type: "SL", seq: 1 } });
    const early2 = new MessageEvent("message", { data: { type: "SI", seq: 2 } });
    target.dispatchEvent(early1);
    target.dispatchEvent(early2);
    expect(received).toEqual([]);

    resolveImport();
    await new Promise((r) => setTimeout(r, 0));
    expect(received).toEqual([
      { type: "SL", seq: 1 },
      { type: "SI", seq: 2 }
    ]);

    // Subsequent messages bypass the removed buffer listener and arrive directly.
    target.dispatchEvent(new MessageEvent("message", { data: { type: "LD", seq: 3 } }));
    expect(received).toEqual([
      { type: "SL", seq: 1 },
      { type: "SI", seq: 2 },
      { type: "LD", seq: 3 }
    ]);
  });

  it("defers URL.revokeObjectURL for blob URLs passed to Worker and restores on teardown", () => {
    vi.useFakeTimers();
    const underlyingRevoke = vi.fn();
    URL.revokeObjectURL = underlyingRevoke;
    const origCreateObjectUrl = URL.createObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:http://127.0.0.1:8000/wrapper-blob");

    class FakeWorker {
      constructor(_url: string | URL, _options?: WorkerOptions) {}
      terminate() {}
      postMessage() {}
      addEventListener() {}
      removeEventListener() {}
      dispatchEvent() {
        return true;
      }
      onmessage = null;
      onmessageerror = null;
      onerror = null;
    }
    window.Worker = FakeWorker as unknown as typeof Worker;

    try {
      runBridge(makeConfig());
      const callerBlob = "blob:http://127.0.0.1:8000/caller-blob";
      const otherBlob = "blob:http://127.0.0.1:8000/other-blob";
      // eslint-disable-next-line no-new
      new window.Worker(callerBlob, { type: "module" });
      URL.revokeObjectURL(callerBlob);
      URL.revokeObjectURL(otherBlob);

      expect(underlyingRevoke).toHaveBeenCalledTimes(1);
      expect(underlyingRevoke).toHaveBeenCalledWith(otherBlob);
      expect(underlyingRevoke).not.toHaveBeenCalledWith(callerBlob);

      vi.advanceTimersByTime(30000);
      expect(underlyingRevoke).toHaveBeenCalledWith(callerBlob);

      (window as any).__LOCALCOPY_TEARDOWN__?.();
      expect(URL.revokeObjectURL).toBe(underlyingRevoke);
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      vi.useRealTimers();
    }
  });

  it("rewrites dynamic CSS url(...) values via backgroundImage, setProperty, and setAttribute('style') and restores on teardown", () => {
    const bridge = runBridge(makeConfig());
    const el = document.createElement("div");
    document.body.appendChild(el);

    expect(bridge.rewriteCssUrlValues("color: red")).toBe("color: red");

    el.style.backgroundImage = "url('https://cdn.example.com/sprite.png')";
    expect(el.style.backgroundImage).toContain("./assets/images/cdn.example.com/sprite.png");

    const el2 = document.createElement("div");
    el2.style.setProperty("background-image", "url('https://cdn.example.com/sprite.png')");
    expect(el2.style.backgroundImage).toContain("./assets/images/cdn.example.com/sprite.png");

    const el3 = document.createElement("div");
    el3.setAttribute("style", "background-image: url(https://cdn.example.com/sprite.png); color: red;");
    expect(el3.getAttribute("style")).toContain("./assets/images/cdn.example.com/sprite.png");
    expect(el3.getAttribute("style")).toContain("color: red");

    const el4 = document.createElement("div");
    el4.style.setProperty("background-image", "url('https://cdn.example.com/missing-icon.png')");
    expect(el4.style.backgroundImage).toContain("data:image/png;base64,");

    (window as any).__LOCALCOPY_TEARDOWN__?.();
    expect(CSSStyleDeclaration.prototype.setProperty).toBe(savedCssSetProperty);
  });

  it("matches hashRequestBodySync parity and routes POST /graphql fetch & XHR bodies to distinct GET local files", async () => {
    const q1 = '{"variables":{"id":1},"query":"{ item(id: $id) { name } }"}';
    const q1Reordered = '{ "query": "{ item(id: $id) { name } }", "variables": { "id": 1 } }';
    const q2 = '{"query":"{ items { id } }"}';

    const h1 = hashRequestBodySync(q1);
    const h2 = hashRequestBodySync(q2);

    const mockFetch = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    window.fetch = mockFetch;

    const bridge = runBridge(
      makeConfig({
        requestMap: {
          [`POST https://map.example.com/graphql#body=${h1}`]: "assets/data/graphql_1.json",
          [`POST /graphql#body=${h1}`]: "assets/data/graphql_1.json",
          [`POST https://map.example.com/graphql#body=${h2}`]: "assets/data/graphql_2.json",
          [`POST /graphql#body=${h2}`]: "assets/data/graphql_2.json"
        }
      })
    );

    // Exact hash parity between TS core module and inline bridge JS.
    expect(bridge.hashBodySync(q1)).toBe(h1);
    expect(bridge.hashBodySync(q1Reordered)).toBe(h1);
    expect(bridge.hashBodySync(q2)).toBe(h2);

    await window.fetch("/graphql", { method: "POST", body: q1Reordered });
    expect(mockFetch).toHaveBeenLastCalledWith(
      "./assets/data/graphql_1.json",
      expect.objectContaining({ method: "GET" })
    );

    await window.fetch("/graphql", { method: "POST", body: q2 });
    expect(mockFetch).toHaveBeenLastCalledWith(
      "./assets/data/graphql_2.json",
      expect.objectContaining({ method: "GET" })
    );

    // Verify XMLHttpRequest POST body keying and teardown restoration.
    const xhrOpenSpy = vi.fn();
    const xhrSendSpy = vi.fn();
    const xhrHeaderSpy = vi.fn();
    (window as any).__LOCALCOPY_TEARDOWN__?.();
    XMLHttpRequest.prototype.open = xhrOpenSpy;
    XMLHttpRequest.prototype.send = xhrSendSpy;
    XMLHttpRequest.prototype.setRequestHeader = xhrHeaderSpy;

    runBridge(
      makeConfig({
        requestMap: {
          [`POST /graphql#body=${h2}`]: "assets/data/graphql_2.json"
        }
      })
    );

    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/graphql");
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.setRequestHeader("X-Custom", "1");
    xhr.send(q2);

    expect(xhrOpenSpy).toHaveBeenCalledWith("GET", "./assets/data/graphql_2.json");
    expect(xhrHeaderSpy).toHaveBeenCalledWith("X-Custom", "1");
    expect(xhrSendSpy).toHaveBeenCalledWith(null);

    (window as any).__LOCALCOPY_TEARDOWN__?.();
    expect(XMLHttpRequest.prototype.open).toBe(xhrOpenSpy);
    expect(XMLHttpRequest.prototype.send).toBe(xhrSendSpy);
    expect(XMLHttpRequest.prototype.setRequestHeader).toBe(xhrHeaderSpy);
  });

  it("supports __LOCALCOPY_ROOT_PREFIX__ for nested pages and treats pageMap entries as internal", () => {
    (window as any).__LOCALCOPY_ROOT_PREFIX__ = "../../";
    const bridge = runBridge(
      makeConfig({
        pageMap: {
          "https://map.example.com/about": "pages/about.html",
          "/about": "pages/about.html"
        }
      })
    );

    expect(bridge.resolveLocalUrl("/tiles/3/4/5.png")).toBe("../../assets/tiles/3/4_5.png");
    expect(bridge.resolvePageUrl("/about#team")).toBe("../../pages/about.html#team");
    expect(bridge.isOutboundNavigation("/about")).toBe(false);
    expect(bridge.isOutboundNavigation("https://other.example.net/out")).toBe(true);
  });
});
