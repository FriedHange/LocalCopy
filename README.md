<p align="center">
  <img src="docs/banner.svg" alt="LocalCopy Banner" width="100%" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Chromium-MV3-0d7a77?style=flat-square" alt="Chromium MV3" />
  <img src="https://img.shields.io/badge/Firefox-115%2B-0d7a77?style=flat-square" alt="Firefox 115+" />
  <img src="https://img.shields.io/badge/TypeScript-5.7-1e2d3a?style=flat-square&logo=typescript&logoColor=2bb3ad" alt="TypeScript 5.7" />
  <img src="https://img.shields.io/badge/Vite-6-1e2d3a?style=flat-square&logo=vite&logoColor=2bb3ad" alt="Vite 6" />
  <img src="https://img.shields.io/badge/Vitest-2-1e2d3a?style=flat-square&logo=vitest&logoColor=2bb3ad" alt="Vitest 2" />
  <img src="https://img.shields.io/badge/Node-20%2B-1e2d3a?style=flat-square&logo=node.js&logoColor=2bb3ad" alt="Node 20+" />
</p>

<p align="center">
  <a href="#features">Features</a> &middot;
  <a href="#installation">Installation</a> &middot;
  <a href="#usage">Usage</a> &middot;
  <a href="#offline-editing">Offline Editing</a> &middot;
  <a href="#exported-folder-structure">Folder Structure</a> &middot;
  <a href="#development--testing">Development</a> &middot;
  <a href="#troubleshooting">Troubleshooting</a>
</p>

---

**LocalCopy** is a Manifest V3 browser extension for Chromium browsers and Firefox that captures live websites into clean, self-contained, editable local folders you can open and customize offline on `http://127.0.0.1:8000/`.

<p align="center">
  <img src="docs/workflow-banner.svg" alt="LocalCopy 4-step workflow: Capture and Auto-Load, Rewrite and Bridge, Export Bundle, Serve Locally" width="100%" />
</p>

## Features

- **Dual-browser MV3 support**: Runs on Chrome, Edge, and Brave using the Chrome DevTools Protocol (`chrome.debugger`) and Side Panel API, and on Firefox 115+ using `webRequest.filterResponseData` and the Sidebar API.
- **Quick Snapshot and Interactive Record**: Take a single-click snapshot of a page or record continuously while clicking, scrolling, panning, and zooming so dynamically loaded assets are saved.
- **4-phase Auto-Load for lazy content**:
  1. Activates lazy-loading DOM attributes (`data-src`, `data-original`, `data-lazy-src`, `data-lazy`, `data-srcset`, `data-bg*`, `loading="eager"`).
  2. Scrolls the window and up to 3 vertical plus 3 horizontal inner scroll containers to trigger infinite feeds and carousels.
  3. Probes large interactive `<canvas>` or tiled viewports and sweeps zoom-out and pan grids only when the viewport responds with new network or DOM activity.
  4. Completes missing parent zoom levels and bounded interior holes for quadtree tile pyramids (`{z}/{x}/{y}`, `{z}/{y}/{x}`, or `?z=&x=&y=`).
- **Multi-pass asset recovery**: Performs CORS-free background backfills for missing assets, crawls CSS `@import`/`url(...)` references for fonts and sprites, extracts embedded media and sprite URLs from captured JSON payloads, and captures Web Worker scripts (including Firefox blob-worker subrequests).
- **Offline runtime bridge (`local-bridge.js`)**: Intercepts `fetch`, `XMLHttpRequest`, dynamic DOM URL setters, runtime CSS `url(...)` values, and classic or ES module `Web Worker` instances. Buffers early `postMessage` events during async module worker startup and defers `blob:` URL revocation so workers initialize reliably offline.
- **Outbound link blocker**: Removes click actions on elements that navigate outside the saved local site so offline browsing stays local. Enabled by default and toggleable in the extension settings or in `capture-map.js`.
- **Editable exports with built-in server**: Export directly to a local folder (Chromium) or download a worker-free streaming ZIP archive (Chromium and Firefox). Every export includes `serve.py`, `start-local.bat`, and `start-local.sh`.

## Prerequisites

- **Node.js 20+** and **npm** (to build the extension from source)
- **Chrome / Edge / Brave** or **Firefox 115+**
- **Python 3** (recommended) or **Node.js (`npx`)** to run the exported local HTTP server

## Build From Source

Clone the repository, install dependencies, and build both browser targets:

```bash
git clone https://github.com/FriedHange/LocalCopy.git
cd LocalCopy
npm install
npm run build
```

This creates two ready-to-load unpacked extension folders:

- `dist/chrome/` — Chromium MV3 build (Chrome, Edge, Brave)
- `dist/firefox/` — Firefox MV3 build (Firefox 115+)

To build a single target:

```bash
npm run build:chrome
npm run build:firefox
```

## Installation

### Chrome, Edge, or Brave (Chromium)

1. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `dist/chrome` folder.
4. Pin **LocalCopy** if desired, then click its toolbar icon to open the side panel.

### Firefox (115+)

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...** and select `dist/firefox/manifest.json`.
3. Open `about:addons`, select **LocalCopy** -> **Permissions**, and make sure access to all websites (`<all_urls>`) is allowed (or click **Grant Site Access** in the LocalCopy sidebar banner). This is required for network response capture and cross-origin asset backfill.
4. Click the LocalCopy toolbar icon to toggle the sidebar.

> Temporary add-ons in Firefox are unloaded when Firefox closes. Reload `dist/firefox/manifest.json` after restarting Firefox or rebuilding the project.

## Usage

### Capture a Website

1. Open the page you want to save.
2. Open the **LocalCopy** side panel / sidebar.
3. Choose a capture mode:
   - **Interactive Record**: Click **Start Recording**, interact with the page (scroll, open tabs/modals, pan/zoom), or click **Auto-Load Lazy Content** to automate loading. Click **Stop Recording** when finished.
   - **Quick Snapshot**: Click **Capture Snapshot** to grab the current page in one pass (runs Auto-Load automatically when enabled).
4. Review the **Captured Assets** counters to verify HTML/CSS, scripts, images, JSON/data, and fonts/media were saved.
5. Click **Export to Folder** (Chromium) or **Download ZIP** (Chromium and Firefox).

### Settings Reference

| Setting | Default | Description |
| --- | --- | --- |
| **HTML Source** | Original Entry | Use **Original Entry** for SPAs and dynamic apps so scripts boot cleanly on localhost. Use **Rendered DOM** for static pages where you want the current DOM markup verbatim. |
| **Auto-load lazy content** | On | Scrolls pages, sweeps interactive viewports, completes missing tiles, and backfills lazy-loaded assets. |
| **Disable outbound links & redirects** | On | Removes click actions on elements that navigate outside the saved local site. |
| **Include localStorage & sessionStorage** | On | Saves Web Storage entries and hydrates them once on first load of the local copy. |
| **Block uncaptured external requests** | On | Prevents offline timeouts and outbound traffic for uncaptured assets or trackers. Missing tiles return `404` so map/deep-zoom viewers overzoom parent tiles cleanly instead of showing blank holes. |
| **Include custom-edits files** | On | Adds blank `custom-edits.css` and `custom-edits.js` hooks to the export for safe customization. |

### Open Your Saved Site Locally

Extract the ZIP archive (if you used **Download ZIP**) and start the bundled local server from inside the exported folder:

- **Windows**: Double-click `start-local.bat`.
- **macOS / Linux**: Run `./start-local.sh` (you may need `chmod +x start-local.sh` once).
- **Any OS**: Run `python3 serve.py` (or `python serve.py`).

The server starts on `http://127.0.0.1:8000/` (automatically advancing up to port `8100` if busy), sets accurate MIME types (including `.js`, `.mjs`, `.woff2`, `.pbf`, `.mvt`, `.webp`, `.avif`, and `.webmanifest`), and sends `Cache-Control: no-store` so edits appear immediately on reload.

## Offline Editing

- Edit `index.html`, stylesheets in `css/`, or scripts in `js/` directly inside the exported folder, or add your overrides to `custom-edits.css` and `custom-edits.js` so they stay separated from captured files.
- Adjust runtime offline flags anytime in `capture-map.js`:
  - Set `"disableExternalLinks": false` to re-enable outbound link navigation.
  - Set `"blockExternalRequests": false` to allow uncaptured external network requests.
  - Set `"includeStorage": false` to skip Web Storage hydration.

## Exported Folder Structure

```text
saved-<host>-<YYYYMMDD>/
├── index.html          # Rewritten entry document
├── capture-map.js      # Runtime URL map and toggleable offline flags
├── capture-map.json    # Machine-readable URL mapping reference
├── local-bridge.js     # Offline fetch, XHR, Worker, DOM, CSS, and link bridge
├── custom-edits.css    # Optional blank stylesheet for your tweaks
├── custom-edits.js     # Optional blank script for your tweaks
├── serve.py            # Zero-dependency Python 3 local server
├── start-local.bat     # Windows launcher
├── start-local.sh      # macOS/Linux launcher
├── css/                # Captured stylesheets
├── js/                 # Captured scripts and worker files
└── assets/
    ├── data/           # JSON, GeoJSON, manifests, vector tiles (.pbf/.mvt)
    ├── fonts/          # WOFF2, WOFF, TTF, OTF, EOT fonts
    ├── images/         # Images, icons, SVGs, sprite atlases
    ├── media/          # Audio and video assets
    └── tiles/          # Organized {z}/{x}_{y}.ext tile pyramids
```

## Development & Testing

```bash
npm run typecheck   # TypeScript typecheck (tsc --noEmit)
npm test            # Run Vitest unit test suite
npm run build       # Build and validate both dist/chrome and dist/firefox
```

### Project Layout

```text
src/
├── background/     # Service worker, CDP recorder (Chrome), webRequest recorder (Firefox)
├── content/        # DOM snapshot, asset discovery, and 4-phase Auto-Load script
├── core/           # URL mapper, HTML/CSS rewriter, tile completer, bridge, exporter, DB
├── shared/         # Cross-browser API wrapper and shared message/data types
└── sidepanel/      # Extension side panel / sidebar UI
scripts/
├── build.mjs           # Dual-target Vite build and manifest validation
└── generate-icons.mjs  # PNG extension icon generator (16, 48, 128)
docs/
├── banner.svg          # README hero banner
├── workflow-banner.svg # README workflow diagram
└── logo.svg            # Vector brand mark
tests/              # Vitest unit tests
```

## Troubleshooting

- **Firefox shows "Site access required"**: Click **Grant Site Access** in the sidebar or enable `<all_urls>` under `about:addons` -> **LocalCopy** -> **Permissions**.
- **Firefox stops showing LocalCopy after restart**: Firefox clears temporary add-ons on exit. Re-load `dist/firefox/manifest.json` from `about:debugging#/runtime/this-firefox`.
- **Chromium shows a debugging banner while recording**: This is expected while `chrome.debugger` captures network response bodies. It disappears as soon as you click **Stop Recording**.
- **A saved site still hits an external URL or blocks a link you want enabled**: Open `capture-map.js` in the exported folder and flip `disableExternalLinks` or `blockExternalRequests` to `false`, then reload `http://127.0.0.1:8000/`.
- **`start-local.bat` says Python or Node is required**: Install Python 3 from `https://www.python.org/downloads/` (or Node.js) and re-run the launcher.

---

<p align="center">
  <img src="docs/logo.svg" alt="LocalCopy Logo" width="28" />
  <br />
  <sub><a href="https://github.com/FriedHange/LocalCopy">github.com/FriedHange/LocalCopy</a></sub>
</p>
