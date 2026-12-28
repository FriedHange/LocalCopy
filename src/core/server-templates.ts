export function generateServePy(siteTitle: string): string {
  const safeTitle = siteTitle.replace(/[\r\n]+/g, " ").trim() || "LocalCopy Site";
  return `#!/usr/bin/env python3
"""Zero-dependency local HTTP server for: ${safeTitle}

Serves the saved directory on http://127.0.0.1:<port> with accurate MIME types,
Cache-Control: no-store (so edits show immediately on reload), and optional SPA
fallback for extensionless navigation routes.
"""

from __future__ import annotations

import http.server
import json
import mimetypes
import os
import posixpath
import socketserver
import sys
import urllib.parse
import webbrowser

ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_PORT = 8000
MAX_PORT = 8100

PAGE_MAP: dict[str, str] = {}
try:
    with open(os.path.join(ROOT_DIR, "capture-map.json"), "r", encoding="utf-8") as _f:
        _meta = json.load(_f)
        if isinstance(_meta.get("pageMap"), dict):
            PAGE_MAP = {str(k): str(v) for k, v in _meta["pageMap"].items()}
except Exception:
    PAGE_MAP = {}

EXTRA_MIME_TYPES = {
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".geojson": "application/geo+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".wasm": "application/wasm",
    ".pbf": "application/x-protobuf",
    ".mvt": "application/vnd.mapbox-vector-tile",
    ".webmanifest": "application/manifest+json",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".html": "text/html; charset=utf-8",
}

for ext, mime in EXTRA_MIME_TYPES.items():
    mimetypes.add_type(mime, ext)


class LocalCopyHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        **EXTRA_MIME_TYPES,
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT_DIR, **kwargs)

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        self.send_header("Access-Control-Allow-Origin", "*")
        super().end_headers()

    def do_GET(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        raw_path = urllib.parse.unquote(parsed.path)
        clean_path = posixpath.normpath(raw_path).lstrip("/")
        candidate = os.path.join(ROOT_DIR, clean_path) if clean_path else os.path.join(ROOT_DIR, "index.html")
        accept = self.headers.get("Accept", "")
        has_ext = "." in os.path.basename(clean_path)

        if not os.path.exists(candidate):
            # Check multi-page route map before falling back to SPA index.html.
            toggled = (
                raw_path[:-1]
                if len(raw_path) > 1 and raw_path.endswith("/")
                else (raw_path + "/" if raw_path != "/" else raw_path)
            )
            with_query = f"{parsed.path}?{parsed.query}" if parsed.query else parsed.path
            for key in (with_query, parsed.path, toggled):
                mapped = PAGE_MAP.get(key)
                if mapped:
                    mapped_file = os.path.join(ROOT_DIR, mapped.lstrip("/"))
                    if os.path.isfile(mapped_file):
                        self.path = "/" + mapped.lstrip("/")
                        super().do_GET()
                        return

            if not has_ext and "text/html" in accept:
                index_file = os.path.join(ROOT_DIR, "index.html")
                if os.path.isfile(index_file):
                    self.path = "/index.html"
        super().do_GET()

    def do_POST(self) -> None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length > 0:
                self.rfile.read(length)
        except Exception:
            pass
        self.do_GET()

    def log_message(self, format: str, *args) -> None:
        sys.stdout.write(f"[LocalCopy] {self.address_string()} - {format % args}\\n")


class ReusableTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


def start_server() -> None:
    os.chdir(ROOT_DIR)
    httpd = None
    bound_port = DEFAULT_PORT

    for port in range(DEFAULT_PORT, MAX_PORT + 1):
        try:
            httpd = ReusableTCPServer(("127.0.0.1", port), LocalCopyHandler)
            bound_port = port
            break
        except OSError:
            continue

    if httpd is None:
        sys.stderr.write(f"Could not bind any port between {DEFAULT_PORT} and {MAX_PORT}.\\n")
        sys.exit(1)

    url = f"http://127.0.0.1:{bound_port}/"
    print(f"Serving {ROOT_DIR}")
    print(f"Open: {url}  (Press Ctrl+C to stop)")

    try:
        webbrowser.open(url)
    except Exception:
        pass

    try:
        with httpd:
            httpd.serve_forever()
    except KeyboardInterrupt:
        print("\\nServer stopped.")


if __name__ == "__main__":
    start_server()
`;
}

export function generateStartBat(): string {
  return `@echo off
setlocal
cd /d "%~dp0"

where python >nul 2>nul
if %errorlevel%==0 (
  python serve.py
  goto :eof
)

where py >nul 2>nul
if %errorlevel%==0 (
  py -3 serve.py
  goto :eof
)

where npx >nul 2>nul
if %errorlevel%==0 (
  npx --yes serve .
  goto :eof
)

echo Python 3 or Node.js (npx) is required to run the local server.
echo Install Python 3 from https://www.python.org/downloads/ and re-run start-local.bat.
pause
`;
}

export function generateStartSh(): string {
  return `#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if command -v python3 >/dev/null 2>&1; then
  exec python3 serve.py
elif command -v python >/dev/null 2>&1; then
  exec python serve.py
elif command -v npx >/dev/null 2>&1; then
  exec npx --yes serve .
else
  echo "Python 3 or Node.js (npx) is required to run the local server." >&2
  exit 1
fi
`;
}

export function generateCustomEditsCss(): string {
  return `/* custom-edits.css
 * Loaded last in <head>. Add your custom styles or overrides below.
 * Refresh your browser to see changes immediately (cache is disabled by serve.py).
 */
`;
}

export function generateCustomEditsJs(): string {
  return `/* custom-edits.js
 * Loaded at the end of <body> with defer. Add your custom JavaScript below.
 * Refresh your browser to see changes immediately.
 */
`;
}

export interface ReadmeMeta {
  title: string;
  originalUrl: string;
  capturedAt: string;
  disableExternalLinks: boolean;
  blockExternalRequests: boolean;
  includeStorage: boolean;
  includeCustomEdits: boolean;
  pageCount?: number;
}

export function generateReadmeLocal(meta: ReadmeMeta): string {
  const pageLine =
    meta.pageCount && meta.pageCount > 1
      ? `- **Captured routes:** ${meta.pageCount} pages (\`index.html\` + \`pages/\`)\n`
      : "";
  return `# ${meta.title} (LocalCopy Archive)

- **Original URL:** ${meta.originalUrl}
- **Captured at:** ${meta.capturedAt}
${pageLine}
## Quick Start

Always run this folder through the bundled local server instead of opening \`index.html\` via \`file://\` (browsers block ES modules, \`fetch()\`, and local JSON loading on \`file://\`).

- **Windows:** Double-click \`start-local.bat\`
- **macOS / Linux:** Run \`chmod +x start-local.sh && ./start-local.sh\`
- **Android (Termux):** Extract the ZIP, install Python (\`pkg install python\`), run \`python serve.py\`, then open \`http://127.0.0.1:8000/\` in Firefox or Chrome.
- **Direct Python 3:** Run \`python3 serve.py\` (or \`python serve.py\`)

The server binds to \`http://127.0.0.1:8000/\` (auto-incrementing if busy) and disables browser caching so edits appear immediately on reload.

## Directory Layout

- \`index.html\` — Rewritten entry document loading \`capture-map.js\` and \`local-bridge.js\` first
- \`pages/\` — Additional visited same-origin routes (when multi-page capture is used)
- \`capture-map.js\` / \`capture-map.json\` — URL, POST/GraphQL request-body, and multi-page lookup tables plus runtime settings
- \`local-bridge.js\` — Offline \`fetch\`, \`XMLHttpRequest\`, DOM asset interceptor, and outbound click guard
- \`custom-edits.css\` / \`custom-edits.js\` — Blank files loaded last for safe user customization
- \`css/\` — Rewritten stylesheets
- \`js/\` — Captured JavaScript bundles and chunks
- \`assets/tiles/\` — Tiled image sets (\`z/x_y.ext\`), when present
- \`assets/images/\` — Images, icons, and SVGs
- \`assets/data/\` — JSON, GeoJSON, XML, and WASM payloads
- \`assets/fonts/\` — Fonts
- \`assets/media/\` — Audio and video files

## Toggling Offline & Outbound Link Rules

Current export settings:
- \`disableExternalLinks\`: \`${meta.disableExternalLinks}\`
- \`blockExternalRequests\`: \`${meta.blockExternalRequests}\`
- \`includeStorage\`: \`${meta.includeStorage}\`
- \`includeCustomEdits\`: \`${meta.includeCustomEdits}\`

You can change \`disableExternalLinks\` or \`blockExternalRequests\` later inside \`capture-map.js\`. Elements neutralized during export retain their original target in \`data-localcopy-blocked-href\`, \`data-localcopy-blocked-action\`, or \`data-localcopy-blocked-onclick\`.
`;
}
