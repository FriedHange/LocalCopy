import { describe, expect, it } from "vitest";
import { rewriteCss, rewriteHtml } from "../src/core/rewriter";
import type { UrlMapLookup } from "../src/core/url-mapper";

const urlMap: UrlMapLookup = {
  exactMap: {
    "https://map.example.com/css/app.css": "css/app.css",
    "https://map.example.com/js/app.js": "js/app.js",
    "https://map.example.com/assets/logo.png": "assets/images/logo.png",
    "https://map.example.com/assets/logo-2x.png": "assets/images/logo-2x.png",
    "https://map.example.com/js/worker.js": "js/worker.js",
    "https://map.example.com/fonts/icon.woff2": "assets/fonts/icon.woff2",
    "https://map.example.com/css/reset.css": "css/reset.css",
    "https://map.example.com/about.html": "assets/pages/about.html"
  },
  pathMap: {
    "/css/app.css": "css/app.css",
    "/js/app.js": "js/app.js",
    "/js/worker.js": "js/worker.js",
    "/assets/logo.png": "assets/images/logo.png",
    "/assets/logo-2x.png": "assets/images/logo-2x.png",
    "/fonts/icon.woff2": "assets/fonts/icon.woff2",
    "/css/reset.css": "css/reset.css",
    "/about.html": "assets/pages/about.html"
  }
};

describe("rewriter", () => {
  it("strips base/CSP/SRI, rewrites assets and srcset, and injects scripts in order", () => {
    const html = `<!DOCTYPE html>
<html>
  <head>
    <base href="https://map.example.com/">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'">
    <link rel="stylesheet" href="/css/app.css" integrity="sha384-abc" crossorigin="anonymous">
    <script src="/js/app.js" integrity="sha384-def" crossorigin="anonymous" data-worker-url="/js/worker.js"></script>
  </head>
  <body>
    <img src="/assets/logo.png" srcset="/assets/logo.png 1x, /assets/logo-2x.png 2x" data-original="/assets/logo.png" data-srcset="/assets/logo.png 1x, /assets/logo-2x.png 2x">
    <svg><image href="/assets/logo.png"></image></svg>
  </body>
</html>`;

    const out = rewriteHtml(html, {
      originalUrl: "https://map.example.com/",
      urlMap,
      disableExternalLinks: true,
      includeCustomEdits: true
    });

    const doc = new DOMParser().parseFromString(out, "text/html");
    expect(doc.querySelector("base")).toBeNull();
    expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')).toBeNull();

    const headScripts = Array.from(doc.head.children).slice(0, 2);
    expect(headScripts[0].getAttribute("src")).toBe("./capture-map.js");
    expect(headScripts[1].getAttribute("src")).toBe("./local-bridge.js");

    const lastHead = doc.head.lastElementChild;
    expect(lastHead?.getAttribute("href")).toBe("./custom-edits.css");

    const lastBody = doc.body.lastElementChild;
    expect(lastBody?.getAttribute("src")).toBe("./custom-edits.js");

    const cssLink = doc.querySelector('link[href="./css/app.css"]');
    expect(cssLink).not.toBeNull();
    expect(cssLink?.hasAttribute("integrity")).toBe(false);
    expect(cssLink?.hasAttribute("crossorigin")).toBe(false);

    const img = doc.querySelector("img");
    expect(img?.getAttribute("src")).toBe("./assets/images/logo.png");
    expect(img?.getAttribute("srcset")).toBe("./assets/images/logo.png 1x, ./assets/images/logo-2x.png 2x");
    expect(img?.getAttribute("data-original")).toBe("./assets/images/logo.png");
    expect(img?.getAttribute("data-srcset")).toBe("./assets/images/logo.png 1x, ./assets/images/logo-2x.png 2x");

    const workerScript = doc.querySelector('script[src="./js/app.js"]');
    expect(workerScript?.getAttribute("data-worker-url")).toBe("./js/worker.js");
    const svgImage = doc.querySelector("svg image");
    expect(svgImage?.getAttribute("href")).toBe("./assets/images/logo.png");
  });

  it("neutralizes outbound links, forms, and inline nav when disableExternalLinks is true", () => {
    const html = `<!DOCTYPE html>
<html><head></head><body>
  <a id="ext" href="https://external.org/wiki" target="_blank" onclick="track()">Wiki</a>
  <a id="uncap" href="/login">Login</a>
  <a id="mail" href="mailto:hi@example.com">Mail</a>
  <a id="hash" href="#section-1">Jump</a>
  <a id="same" href="https://map.example.com/?pin=42">Same Page</a>
  <a id="js" href="javascript:void(0)">JS</a>
  <a id="captured" href="/about.html">About</a>
  <button id="ui-btn" onclick="toggleLayer()">Toggle</button>
  <button id="nav-btn" onclick="window.open('https://external.org/store')">Store</button>
  <form id="ext-form" action="https://external.org/submit" method="post"><button>Go</button></form>
</body></html>`;

    const out = rewriteHtml(html, {
      originalUrl: "https://map.example.com/",
      urlMap,
      disableExternalLinks: true,
      includeCustomEdits: false
    });
    const doc = new DOMParser().parseFromString(out, "text/html");

    const ext = doc.getElementById("ext")!;
    expect(ext.hasAttribute("href")).toBe(false);
    expect(ext.hasAttribute("onclick")).toBe(false);
    expect(ext.getAttribute("data-localcopy-blocked-href")).toBe("https://external.org/wiki");
    expect(ext.getAttribute("data-localcopy-disabled")).toBe("true");
    expect(ext.getAttribute("aria-disabled")).toBe("true");

    expect(doc.getElementById("uncap")!.hasAttribute("href")).toBe(false);
    expect(doc.getElementById("mail")!.hasAttribute("href")).toBe(false);

    // Local links and regular UI controls stay intact
    expect(doc.getElementById("hash")!.getAttribute("href")).toBe("#section-1");
    expect(doc.getElementById("same")!.getAttribute("href")).toBe("https://map.example.com/?pin=42");
    expect(doc.getElementById("js")!.getAttribute("href")).toBe("javascript:void(0)");
    expect(doc.getElementById("captured")!.getAttribute("href")).toBe("./assets/pages/about.html");
    expect(doc.getElementById("ui-btn")!.getAttribute("onclick")).toBe("toggleLayer()");

    // Inline window.open button & external form neutralized
    const navBtn = doc.getElementById("nav-btn")!;
    expect(navBtn.hasAttribute("onclick")).toBe(false);
    expect(navBtn.getAttribute("data-localcopy-blocked-onclick")).toContain("window.open");
    expect(navBtn.getAttribute("data-localcopy-disabled")).toBe("true");

    const extForm = doc.getElementById("ext-form")!;
    expect(extForm.hasAttribute("action")).toBe(false);
    expect(extForm.getAttribute("data-localcopy-blocked-action")).toBe("https://external.org/submit");
  });

  it("keeps outbound links and actions untouched when disableExternalLinks is false", () => {
    const html = `<!DOCTYPE html><html><head></head><body>
      <a id="ext" href="https://external.org/wiki">Wiki</a>
      <button id="nav-btn" onclick="window.open('https://external.org')">Store</button>
      <form id="ext-form" action="https://external.org/submit"></form>
    </body></html>`;

    const out = rewriteHtml(html, {
      originalUrl: "https://map.example.com/",
      urlMap,
      disableExternalLinks: false,
      includeCustomEdits: false
    });
    const doc = new DOMParser().parseFromString(out, "text/html");

    expect(doc.getElementById("ext")!.getAttribute("href")).toBe("https://external.org/wiki");
    expect(doc.getElementById("nav-btn")!.getAttribute("onclick")).toBe("window.open('https://external.org')");
    expect(doc.getElementById("ext-form")!.getAttribute("action")).toBe("https://external.org/submit");
  });

  it("rewrites CSS url() and @import relative to the stylesheet path", () => {
    const css = `
@import "./reset.css";
@font-face {
  src: url("../fonts/icon.woff2"), url("data:font/woff2;base64,AAA");
}
.bg { background: url(/assets/logo.png); }
`;
    const out = rewriteCss(css, "https://map.example.com/css/app.css", "css/app.css", urlMap);
    expect(out).toContain('@import "./reset.css"');
    expect(out).toContain('url("../assets/fonts/icon.woff2")');
    expect(out).toContain('url("data:font/woff2;base64,AAA")');
    expect(out).toContain("url(../assets/images/logo.png)");
  });

  it("rewrites multi-page links preserving hash, nested page root prefix, Declarative Shadow DOM, iframe srcdoc, and removedSelectors", () => {
    const pageMap: Record<string, string> = {
      "https://map.example.com/": "index.html",
      "/": "index.html",
      "https://map.example.com/guides/bosses": "pages/guides/bosses.html",
      "/guides/bosses": "pages/guides/bosses.html"
    };

    const html = `<!DOCTYPE html><html><head><link rel="stylesheet" href="/css/app.css"></head><body>
      <div id="cookie-banner">Banner</div>
      <a id="home-link" href="/#top">Home</a>
      <a id="out-link" href="https://external.org/ads">Ads</a>
      <my-widget><template shadowrootmode="open"><img src="/assets/logo.png"><a href="/#shadow-sec">Shadow Home</a></template></my-widget>
      <iframe id="embed" srcdoc='<!DOCTYPE html><html><body><img src="/assets/logo.png"></body></html>'></iframe>
    </body></html>`;

    const out = rewriteHtml(html, {
      originalUrl: "https://map.example.com/guides/bosses",
      localFilePath: "pages/guides/bosses.html",
      urlMap,
      pageMap,
      removedSelectors: ["#cookie-banner"],
      disableExternalLinks: true,
      includeCustomEdits: true
    });

    const doc = new DOMParser().parseFromString(out, "text/html");
    expect(doc.getElementById("cookie-banner")).toBeNull();
    expect(doc.querySelector('style[data-localcopy-cleaner="true"]')?.textContent).toContain(
      "#cookie-banner { display: none !important; }"
    );

    const headScripts = Array.from(doc.head.querySelectorAll("script"));
    expect(headScripts[0].textContent).toContain('window.__LOCALCOPY_ROOT_PREFIX__="../../"');
    expect(headScripts[1].getAttribute("src")).toBe("../../capture-map.js");
    expect(headScripts[2].getAttribute("src")).toBe("../../local-bridge.js");
    expect(doc.querySelector('link[href="../../css/app.css"]')).not.toBeNull();

    // Internal captured page link stays enabled and preserves hash.
    const homeLink = doc.getElementById("home-link")!;
    expect(homeLink.getAttribute("href")).toBe("../../index.html#top");
    expect(homeLink.hasAttribute("data-localcopy-disabled")).toBe(false);

    // Outbound link still neutralized.
    expect(doc.getElementById("out-link")!.getAttribute("data-localcopy-disabled")).toBe("true");

    // Declarative Shadow DOM template content rewritten.
    const tpl = doc.querySelector("template") as HTMLTemplateElement;
    expect(tpl.content.querySelector("img")?.getAttribute("src")).toBe("../../assets/images/logo.png");
    expect(tpl.content.querySelector("a")?.getAttribute("href")).toBe("../../index.html#shadow-sec");

    // iframe srcdoc recursively rewritten.
    const srcdoc = doc.getElementById("embed")!.getAttribute("srcdoc")!;
    expect(srcdoc).toContain("../../assets/images/logo.png");
  });
});
