import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const distDir = resolve(rootDir, "dist");
const stagingDir = resolve(distDir, ".staging");
const iconsDir = resolve(rootDir, "public", "icons");
const pkg = JSON.parse(readFileSync(resolve(rootDir, "package.json"), "utf8"));
const version = pkg.version || "1.0.0";

const requested = process.argv.slice(2).filter(Boolean);
const targets = requested.length > 0 ? requested : ["chrome", "firefox"];
for (const target of targets) {
  if (target !== "chrome" && target !== "firefox") {
    throw new Error(`Unknown build target "${target}". Use "chrome" or "firefox".`);
  }
}

function ensureIcons() {
  const missing = [16, 48, 128].some((size) => !existsSync(resolve(iconsDir, `icon-${size}.png`)));
  if (missing) {
    execFileSync(process.execPath, [resolve(__dirname, "generate-icons.mjs")], { stdio: "inherit" });
  }
}

function createManifest(target) {
  const icons = {
    "16": "icons/icon-16.png",
    "48": "icons/icon-48.png",
    "128": "icons/icon-128.png"
  };

  if (target === "chrome") {
    return {
      manifest_version: 3,
      name: "LocalCopy",
      version,
      description: "Save live websites into clean, editable, self-contained local folders for offline viewing on localhost.",
      icons,
      permissions: [
        "activeTab",
        "tabs",
        "debugger",
        "scripting",
        "storage",
        "sidePanel",
        "downloads",
        "unlimitedStorage"
      ],
      host_permissions: ["<all_urls>"],
      background: {
        service_worker: "background/service-worker.js",
        type: "module"
      },
      action: {
        default_title: "Open LocalCopy",
        default_icon: {
          "16": "icons/icon-16.png",
          "48": "icons/icon-48.png"
        }
      },
      side_panel: {
        default_path: "sidepanel/index.html"
      }
    };
  }

  return {
    manifest_version: 3,
    name: "LocalCopy",
    version,
    description: "Save live websites into clean, editable, self-contained local folders for offline viewing on localhost.",
    browser_specific_settings: {
      gecko: {
        id: "localcopy@localcopy.dev",
        strict_min_version: "142.0",
        data_collection_permissions: {
          required: ["none"]
        }
      },
      gecko_android: {
        strict_min_version: "142.0"
      }
    },
    icons,
    permissions: [
      "activeTab",
      "tabs",
      "webRequest",
      "webRequestBlocking",
      "webRequestFilterResponse",
      "scripting",
      "storage",
      "downloads",
      "unlimitedStorage"
    ],
    host_permissions: ["<all_urls>"],
    background: {
      scripts: ["background/service-worker.js"],
      type: "module"
    },
    action: {
      default_title: "Toggle LocalCopy Sidebar",
      default_icon: {
        "16": "icons/icon-16.png",
        "48": "icons/icon-48.png"
      }
    },
    sidebar_action: {
      default_panel: "sidepanel/index.html",
      default_title: "LocalCopy",
      default_icon: {
        "16": "icons/icon-16.png",
        "48": "icons/icon-48.png"
      },
      open_at_install: false
    }
  };
}

function validateManifestFiles(outDir) {
  const manifest = JSON.parse(readFileSync(resolve(outDir, "manifest.json"), "utf8"));
  if (manifest.version !== version) {
    throw new Error(`Manifest validation failed in ${outDir}: version "${manifest.version}" !== "${version}"`);
  }
  const gecko = manifest.browser_specific_settings?.gecko;
  if (gecko) {
    const req = gecko.data_collection_permissions?.required;
    if (!Array.isArray(req) || req.length === 0) {
      throw new Error(
        `Manifest validation failed in ${outDir}: missing browser_specific_settings.gecko.data_collection_permissions.required`
      );
    }
    const minMajor = Number.parseInt(String(gecko.strict_min_version ?? "0"), 10);
    if (!Number.isFinite(minMajor) || minMajor < 142) {
      throw new Error(
        `Manifest validation failed in ${outDir}: gecko.strict_min_version must be >= 142.0 for data_collection_permissions`
      );
    }
  }
  const geckoAndroid = manifest.browser_specific_settings?.gecko_android;
  if (geckoAndroid) {
    const androidMinMajor = Number.parseInt(String(geckoAndroid.strict_min_version ?? "0"), 10);
    if (!Number.isFinite(androidMinMajor) || androidMinMajor < 142) {
      throw new Error(
        `Manifest validation failed in ${outDir}: gecko_android.strict_min_version must be >= 142.0 for data_collection_permissions`
      );
    }
  }
  const filesToCheck = new Set();

  for (const iconPath of Object.values(manifest.icons ?? {})) {
    filesToCheck.add(iconPath);
  }
  for (const iconPath of Object.values(manifest.action?.default_icon ?? {})) {
    filesToCheck.add(iconPath);
  }
  if (manifest.background?.service_worker) {
    filesToCheck.add(manifest.background.service_worker);
  }
  for (const scriptPath of manifest.background?.scripts ?? []) {
    filesToCheck.add(scriptPath);
  }
  if (manifest.side_panel?.default_path) {
    filesToCheck.add(manifest.side_panel.default_path);
  }
  if (manifest.sidebar_action?.default_panel) {
    filesToCheck.add(manifest.sidebar_action.default_panel);
  }
  for (const iconPath of Object.values(manifest.sidebar_action?.default_icon ?? {})) {
    filesToCheck.add(iconPath);
  }
  filesToCheck.add("content/dom-capturer.js");

  for (const relPath of filesToCheck) {
    const absPath = resolve(outDir, relPath);
    if (!existsSync(absPath)) {
      throw new Error(`Manifest validation failed in ${outDir}: missing "${relPath}"`);
    }
  }
}

async function runBuilds() {
  ensureIcons();
  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(stagingDir, { recursive: true });

  // 1. Side panel UI build
  await build({
    configFile: false,
    root: resolve(rootDir, "src/sidepanel"),
    base: "./",
    logLevel: "warn",
    build: {
      outDir: resolve(stagingDir, "sidepanel"),
      emptyOutDir: true,
      target: "es2022",
      rollupOptions: {
        input: resolve(rootDir, "src/sidepanel/index.html")
      }
    }
  });

  // 2. Background worker / event script build (isolated ES module)
  await build({
    configFile: false,
    publicDir: false,
    root: rootDir,
    logLevel: "warn",
    build: {
      outDir: resolve(stagingDir, "background"),
      emptyOutDir: true,
      target: "es2022",
      minify: false,
      lib: {
        entry: resolve(rootDir, "src/background/service-worker.ts"),
        formats: ["es"],
        fileName: () => "service-worker.js"
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true
        }
      }
    }
  });

  // 3. Content script build (isolated self-contained IIFE)
  await build({
    configFile: false,
    publicDir: false,
    root: rootDir,
    logLevel: "warn",
    build: {
      outDir: resolve(stagingDir, "content"),
      emptyOutDir: true,
      target: "es2022",
      minify: false,
      lib: {
        entry: resolve(rootDir, "src/content/dom-capturer.ts"),
        formats: ["iife"],
        name: "LocalCopyDomCapturer",
        fileName: () => "dom-capturer.js"
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true
        }
      }
    }
  });

  for (const target of targets) {
    const targetDir = resolve(distDir, target);
    rmSync(targetDir, { recursive: true, force: true });
    mkdirSync(targetDir, { recursive: true });
    cpSync(stagingDir, targetDir, { recursive: true });
    cpSync(iconsDir, resolve(targetDir, "icons"), { recursive: true });
    writeFileSync(
      resolve(targetDir, "manifest.json"),
      JSON.stringify(createManifest(target), null, 2) + "\n",
      "utf8"
    );
    validateManifestFiles(targetDir);
    console.log(`Built and validated dist/${target}/`);
  }

  rmSync(stagingDir, { recursive: true, force: true });
}

runBuilds().catch((err) => {
  console.error(err);
  process.exit(1);
});
