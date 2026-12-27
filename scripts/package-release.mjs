import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { dirname, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync, zipSync } from "fflate";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const distDir = resolve(rootDir, "dist");
const releaseDir = resolve(distDir, "releases");

const args = new Set(process.argv.slice(2));
const skipBuild = args.has("--skip-build");
const forceSign = args.has("--sign");

const pkg = JSON.parse(readFileSync(resolve(rootDir, "package.json"), "utf8"));
const version = pkg.version;

function collectFiles(dir, baseDir = dir, out = {}) {
  for (const entry of readdirSync(dir)) {
    const abs = resolve(dir, entry);
    const st = statSync(abs);
    if (st.isDirectory()) {
      collectFiles(abs, baseDir, out);
    } else if (st.isFile()) {
      const rel = relative(baseDir, abs).split(sep).join(posix.sep);
      out[rel] = new Uint8Array(readFileSync(abs));
    }
  }
  return out;
}

function writeAndVerifyArchive(sourceDir, outFile) {
  if (!existsSync(sourceDir)) {
    throw new Error(`Missing build directory: ${sourceDir}`);
  }
  const files = collectFiles(sourceDir);
  if (!files["manifest.json"]) {
    throw new Error(`Build directory missing root manifest.json: ${sourceDir}`);
  }
  const zipped = zipSync(files, { level: 9 });
  writeFileSync(outFile, zipped);

  // Validate round-trip and root manifest.
  const extracted = unzipSync(new Uint8Array(readFileSync(outFile)));
  if (!extracted["manifest.json"]) {
    throw new Error(`Archive validation failed (missing root manifest.json): ${outFile}`);
  }
  console.log(`Packaged ${relative(rootDir, outFile)} (${Object.keys(extracted).length} files, ${zipped.byteLength} bytes)`);
}

function sha256Hex(filePath) {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

function signFirefoxWithAmo() {
  const apiKey = process.env.AMO_JWT_ISSUER;
  const apiSecret = process.env.AMO_JWT_SECRET;
  if (!apiKey || !apiSecret) {
    if (forceSign) {
      throw new Error("--sign was specified, but AMO_JWT_ISSUER and AMO_JWT_SECRET are not set.");
    }
    console.log("Skipping AMO signing (AMO_JWT_ISSUER / AMO_JWT_SECRET not set).");
    return null;
  }

  const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";
  execFileSync(
    npxCmd,
    [
      "--yes",
      "web-ext",
      "sign",
      "--channel=unlisted",
      `--source-dir=${resolve(distDir, "firefox")}`,
      `--artifacts-dir=${releaseDir}`,
      `--api-key=${apiKey}`,
      `--api-secret=${apiSecret}`
    ],
    { stdio: "inherit" }
  );

  const candidates = readdirSync(releaseDir).filter(
    (f) => f.endsWith(".xpi") && !f.startsWith("localcopy-firefox-")
  );
  if (candidates.length === 0) {
    throw new Error("web-ext sign completed, but no signed .xpi artifact was found.");
  }
  candidates.sort((a, b) => statSync(resolve(releaseDir, b)).mtimeMs - statSync(resolve(releaseDir, a)).mtimeMs);
  const srcXpi = resolve(releaseDir, candidates[0]);
  const targetXpi = resolve(releaseDir, `localcopy-firefox-signed-v${version}.xpi`);
  if (existsSync(targetXpi)) rmSync(targetXpi, { force: true });
  renameSync(srcXpi, targetXpi);
  console.log(`Signed Firefox XPI: ${relative(rootDir, targetXpi)}`);
  return targetXpi;
}

function writeChecksums() {
  const artifacts = readdirSync(releaseDir)
    .filter((f) => f.endsWith(".zip") || f.endsWith(".xpi"))
    .sort();
  const lines = artifacts.map((name) => `${sha256Hex(resolve(releaseDir, name))}  ${name}`);
  writeFileSync(resolve(releaseDir, "SHA256SUMS.txt"), lines.join("\n") + "\n", "utf8");
  console.log(`Wrote ${relative(rootDir, resolve(releaseDir, "SHA256SUMS.txt"))}`);
}

if (!skipBuild) {
  execFileSync(process.execPath, [resolve(__dirname, "build.mjs")], { stdio: "inherit" });
}

rmSync(releaseDir, { recursive: true, force: true });
mkdirSync(releaseDir, { recursive: true });

writeAndVerifyArchive(
  resolve(distDir, "chrome"),
  resolve(releaseDir, `localcopy-chrome-v${version}.zip`)
);
writeAndVerifyArchive(
  resolve(distDir, "firefox"),
  resolve(releaseDir, `localcopy-firefox-v${version}.xpi`)
);

signFirefoxWithAmo();
writeChecksums();
