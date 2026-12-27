import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const iconsDir = resolve(__dirname, "..", "public", "icons");

const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[i] = c >>> 0;
}

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = crcTable[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const lenBytes = Buffer.alloc(4);
  lenBytes.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBytes = Buffer.alloc(4);
  crcBytes.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBytes, typeBytes, data, crcBytes]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

function signedDistRoundedBox(px, py, cx, cy, halfW, halfH, radius) {
  const dx = Math.abs(px - cx) - halfW + radius;
  const dy = Math.abs(py - cy) - halfH + radius;
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return outside + inside - radius;
}

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

function blendPixel(buf, idx, r, g, b, a) {
  const srcA = clamp01(a);
  if (srcA <= 0) return;
  const dstA = buf[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  buf[idx] = Math.round((r * srcA + buf[idx] * dstA * (1 - srcA)) / outA);
  buf[idx + 1] = Math.round((g * srcA + buf[idx + 1] * dstA * (1 - srcA)) / outA);
  buf[idx + 2] = Math.round((b * srcA + buf[idx + 2] * dstA * (1 - srcA)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

function renderIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const scale = size;
  const aa = 1 / scale;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / scale;
      const v = (y + 0.5) / scale;
      const idx = (y * size + x) * 4;

      // Outer rounded-square slate tile
      const bgDist = signedDistRoundedBox(u, v, 0.5, 0.5, 0.44, 0.44, 0.18);
      const bgAlpha = clamp01(0.5 - bgDist / (aa * 1.2));
      if (bgAlpha > 0) {
        const bgR = Math.round(15 + v * 10);
        const bgG = Math.round(27 + v * 16);
        const bgB = Math.round(38 + v * 20);
        blendPixel(buf, idx, bgR, bgG, bgB, bgAlpha);
      }

      // Inner folder silhouette in teal
      const folderTab = signedDistRoundedBox(u, v, 0.34, 0.31, 0.14, 0.055, 0.03);
      const folderBody = signedDistRoundedBox(u, v, 0.5, 0.54, 0.29, 0.21, 0.055);
      const folderDist = Math.min(folderTab, folderBody);
      const folderAlpha = clamp01(0.5 - folderDist / (aa * 1.2));
      if (folderAlpha > 0) {
        const fR = Math.round(20 + (1 - v) * 14);
        const fG = Math.round(145 + (1 - v) * 32);
        const fB = Math.round(145 + (1 - v) * 26);
        blendPixel(buf, idx, fR, fG, fB, folderAlpha);
      }

      // Crisp downward save arrow inside the folder
      const stem = signedDistRoundedBox(u, v, 0.5, 0.505, 0.042, 0.095, 0.012);
      const arrowY = v - 0.545;
      let head = 1;
      if (arrowY >= -0.02 && arrowY <= 0.115) {
        const halfSpan = Math.max(0, 0.125 - arrowY * 1.12);
        head = Math.max(Math.abs(u - 0.5) - halfSpan, -arrowY, arrowY - 0.11);
      }
      const tray = signedDistRoundedBox(u, v, 0.5, 0.675, 0.135, 0.022, 0.01);
      const glyphDist = Math.min(stem, head, tray);
      const glyphAlpha = clamp01(0.5 - glyphDist / (aa * 1.1));
      if (glyphAlpha > 0) {
        blendPixel(buf, idx, 244, 251, 251, glyphAlpha);
      }
    }
  }

  return encodePng(size, size, buf);
}

mkdirSync(iconsDir, { recursive: true });
for (const size of [16, 48, 128]) {
  writeFileSync(resolve(iconsDir, `icon-${size}.png`), renderIcon(size));
}
console.log("Generated icons:", [16, 48, 128].map((s) => `icon-${s}.png`).join(", "));
