import { getExtensionFromPath, normalizeUrl } from "./url-mapper";

export interface TileTemplateMatch {
  templateKey: string;
  z: number;
  a: number;
  b: number;
  ext: string;
  buildUrl: (z: number, a: number, b: number) => string;
}

export interface TileFetchResult {
  url: string;
  mimeType: string;
  status: number;
  body: Uint8Array;
}

const IMAGE_OR_TILE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp", "pbf", "mvt"]);

function hasImageOrGzipMagic(body: Uint8Array): boolean {
  if (body.byteLength < 4) return false;
  // PNG: 89 50 4E 47
  if (body[0] === 0x89 && body[1] === 0x50 && body[2] === 0x4e && body[3] === 0x47) return true;
  // JPEG: FF D8 FF
  if (body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return true;
  // GIF: 47 49 46
  if (body[0] === 0x47 && body[1] === 0x49 && body[2] === 0x46) return true;
  // WebP: RIFF....WEBP
  if (
    body.byteLength >= 12 &&
    body[0] === 0x52 &&
    body[1] === 0x49 &&
    body[2] === 0x46 &&
    body[3] === 0x46 &&
    body[8] === 0x57 &&
    body[9] === 0x45 &&
    body[10] === 0x42 &&
    body[11] === 0x50
  ) {
    return true;
  }
  // GZIP (common for compressed PBF/MVT vector tiles): 1F 8B
  if (body[0] === 0x1f && body[1] === 0x8b) return true;
  return false;
}

function isValidTileResponse(result: TileFetchResult): boolean {
  if (!result.body || result.body.byteLength === 0) return false;
  const mime = (result.mimeType || "").split(";")[0].trim().toLowerCase();
  if (mime.includes("text/html") || mime.includes("text/plain") || mime.includes("application/json")) {
    return false;
  }
  if (
    mime.startsWith("image/") ||
    mime === "application/x-protobuf" ||
    mime === "application/vnd.mapbox-vector-tile" ||
    mime === "application/octet-stream"
  ) {
    return true;
  }
  if (!mime) {
    return hasImageOrGzipMagic(result.body);
  }
  return false;
}

export function parseTileTemplate(rawUrl: string): TileTemplateMatch | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

  // Path pattern: .../{z}/{a}/{b}(.{ext})? (symmetric for {z}/{x}/{y} and {z}/{y}/{x})
  const pathMatch = parsed.pathname.match(/^(.*)\/(\d{1,3})\/(\d{1,7})\/(\d{1,7})(?:\.([a-z0-9]{2,5}))?$/i);
  if (pathMatch) {
    const prefix = pathMatch[1];
    const z = Number.parseInt(pathMatch[2], 10);
    const a = Number.parseInt(pathMatch[3], 10);
    const b = Number.parseInt(pathMatch[4], 10);
    const ext = (pathMatch[5] || "").toLowerCase();
    const isLikelyTile =
      IMAGE_OR_TILE_EXTS.has(ext) ||
      parsed.pathname.toLowerCase().includes("/tile");

    if (isLikelyTile && Number.isFinite(z) && z >= 0 && z <= 30 && Number.isFinite(a) && Number.isFinite(b)) {
      const origin = parsed.origin;
      const search = parsed.search;
      const extSuffix = ext ? `.${ext}` : "";
      return {
        templateKey: `path:${origin}${prefix}/{z}/{a}/{b}${extSuffix}${search}`,
        z,
        a,
        b,
        ext,
        buildUrl: (nz: number, na: number, nb: number) => `${origin}${prefix}/${nz}/${na}/${nb}${extSuffix}${search}`
      };
    }
  }

  // Query pattern: ?z=..&x=..&y=..
  const zRaw = parsed.searchParams.get("z");
  const xRaw = parsed.searchParams.get("x");
  const yRaw = parsed.searchParams.get("y");
  if (zRaw && xRaw && yRaw && /^\d{1,3}$/.test(zRaw) && /^\d{1,7}$/.test(xRaw) && /^\d{1,7}$/.test(yRaw)) {
    const ext = getExtensionFromPath(parsed.pathname);
    const isLikelyTile =
      IMAGE_OR_TILE_EXTS.has(ext) ||
      parsed.pathname.toLowerCase().includes("tile");
    if (isLikelyTile) {
      const z = Number.parseInt(zRaw, 10);
      const a = Number.parseInt(xRaw, 10);
      const b = Number.parseInt(yRaw, 10);
      if (z >= 0 && z <= 30) {
        const origin = parsed.origin;
        const pathname = parsed.pathname;
        const baseParams = new URLSearchParams(parsed.searchParams);
        baseParams.delete("z");
        baseParams.delete("x");
        baseParams.delete("y");
        baseParams.sort();
        const extraKey = baseParams.toString();
        return {
          templateKey: `query:${origin}${pathname}?${extraKey}&z={z}&x={a}&y={b}`,
          z,
          a,
          b,
          ext,
          buildUrl: (nz: number, na: number, nb: number) => {
            const p = new URLSearchParams(baseParams);
            p.set("z", String(nz));
            p.set("x", String(na));
            p.set("y", String(nb));
            return `${origin}${pathname}?${p.toString()}`;
          }
        };
      }
    }
  }

  return null;
}

export function planParentZoomUrls(
  template: TileTemplateMatch,
  coordsAtChildZ: Array<{ a: number; b: number }>,
  childZ: number,
  capturedNormalized: Set<string>
): string[] {
  if (childZ <= 0) return [];
  const parentZ = childZ - 1;
  const seenCoords = new Set<string>();
  const urls: string[] = [];

  for (const { a, b } of coordsAtChildZ) {
    const pa = Math.floor(a / 2);
    const pb = Math.floor(b / 2);
    const coordKey = `${pa}_${pb}`;
    if (seenCoords.has(coordKey)) continue;
    seenCoords.add(coordKey);

    const candidate = template.buildUrl(parentZ, pa, pb);
    const norm = normalizeUrl(candidate);
    if (!norm || capturedNormalized.has(norm)) continue;
    urls.push(norm);
  }

  return urls;
}

export function planInteriorHoleUrls(
  template: TileTemplateMatch,
  coordsAtZ: Array<{ a: number; b: number }>,
  z: number,
  capturedNormalized: Set<string>,
  maxHoles = 250
): string[] {
  if (coordsAtZ.length < 4 || maxHoles <= 0) return [];

  let minA = Infinity;
  let maxA = -Infinity;
  let minB = Infinity;
  let maxB = -Infinity;
  const occupied = new Set<string>();

  for (const { a, b } of coordsAtZ) {
    if (a < minA) minA = a;
    if (a > maxA) maxA = a;
    if (b < minB) minB = b;
    if (b > maxB) maxB = b;
    occupied.add(`${a}_${b}`);
  }

  const width = maxA - minA + 1;
  const height = maxB - minB + 1;
  const bboxCount = width * height;
  const missingEstimate = bboxCount - occupied.size;
  if (missingEstimate <= 0) return [];

  const fillFullBbox = missingEstimate <= maxHoles && bboxCount <= 2500;
  const urls: string[] = [];

  if (fillFullBbox) {
    for (let a = minA; a <= maxA && urls.length < maxHoles; a++) {
      for (let b = minB; b <= maxB && urls.length < maxHoles; b++) {
        if (occupied.has(`${a}_${b}`)) continue;
        const candidate = template.buildUrl(z, a, b);
        const norm = normalizeUrl(candidate);
        if (!norm || capturedNormalized.has(norm)) continue;
        urls.push(norm);
      }
    }
    return urls;
  }

  // Large or irregular region: only fill uncaptured cells with >= 2 captured 4-neighbors
  // inside the bounding box to avoid unbounded outward expansion.
  const neighborCounts = new Map<string, { a: number; b: number; count: number }>();
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1]
  ];

  for (const { a, b } of coordsAtZ) {
    for (const [da, db] of dirs) {
      const na = a + da;
      const nb = b + db;
      if (na < minA || na > maxA || nb < minB || nb > maxB) continue;
      const key = `${na}_${nb}`;
      if (occupied.has(key)) continue;
      const existing = neighborCounts.get(key);
      if (existing) existing.count += 1;
      else neighborCounts.set(key, { a: na, b: nb, count: 1 });
    }
  }

  const candidates = Array.from(neighborCounts.values())
    .filter((item) => item.count >= 2)
    .sort((x, y) => y.count - x.count);

  for (const item of candidates) {
    if (urls.length >= maxHoles) break;
    const candidate = template.buildUrl(z, item.a, item.b);
    const norm = normalizeUrl(candidate);
    if (!norm || capturedNormalized.has(norm)) continue;
    urls.push(norm);
  }

  return urls;
}

async function fetchBatch(
  urls: string[],
  concurrency: number,
  signal: AbortSignal,
  fetchTile: (url: string, signal: AbortSignal) => Promise<TileFetchResult | null>,
  onValid: (result: TileFetchResult, normalizedUrl: string) => Promise<void>
): Promise<number> {
  if (urls.length === 0 || signal.aborted) return 0;
  let cursor = 0;
  let hits = 0;

  async function worker(): Promise<void> {
    while (cursor < urls.length && !signal.aborted) {
      const idx = cursor++;
      const url = urls[idx];
      try {
        const result = await fetchTile(url, signal);
        if (!result || signal.aborted) continue;
        if (!isValidTileResponse(result)) continue;
        const norm = normalizeUrl(result.url || url) ?? url;
        hits += 1;
        await onValid(result, norm);
      } catch {
        // Ignore individual failed tile requests.
      }
    }
  }

  const pool = Array.from({ length: Math.min(concurrency, urls.length) }, () => worker());
  await Promise.all(pool);
  return hits;
}

export async function completeTilePyramids(params: {
  capturedUrls: string[];
  hasUrl: (normalizedUrl: string) => boolean;
  fetchTile: (url: string, signal: AbortSignal) => Promise<TileFetchResult | null>;
  onTile: (tile: TileFetchResult) => Promise<void>;
  signal: AbortSignal;
  maxTotalTiles?: number;
  maxHolesPerZoom?: number;
  concurrency?: number;
}): Promise<number> {
  const {
    capturedUrls,
    hasUrl,
    fetchTile,
    onTile,
    signal,
    maxTotalTiles = 600,
    maxHolesPerZoom = 250,
    concurrency = 8
  } = params;

  const groups = new Map<
    string,
    {
      template: TileTemplateMatch;
      coordsByZoom: Map<number, Map<string, { a: number; b: number }>>;
      totalCount: number;
    }
  >();

  const capturedNormalized = new Set<string>();
  for (const rawUrl of capturedUrls) {
    const norm = normalizeUrl(rawUrl);
    if (!norm) continue;
    capturedNormalized.add(norm);

    const parsed = parseTileTemplate(norm);
    if (!parsed) continue;

    let group = groups.get(parsed.templateKey);
    if (!group) {
      group = { template: parsed, coordsByZoom: new Map(), totalCount: 0 };
      groups.set(parsed.templateKey, group);
    }

    let zoomMap = group.coordsByZoom.get(parsed.z);
    if (!zoomMap) {
      zoomMap = new Map();
      group.coordsByZoom.set(parsed.z, zoomMap);
    }
    const coordKey = `${parsed.a}_${parsed.b}`;
    if (!zoomMap.has(coordKey)) {
      zoomMap.set(coordKey, { a: parsed.a, b: parsed.b });
      group.totalCount += 1;
    }
  }

  let completedTotal = 0;

  for (const group of groups.values()) {
    if (signal.aborted || completedTotal >= maxTotalTiles) break;
    // Require at least 2 tiles sharing the same template to avoid false positives (e.g., date paths).
    if (group.totalCount < 2) continue;

    const maxZ = Math.max(...group.coordsByZoom.keys());
    const minZ = 1;

    // 1. Descend quadtree parent pyramid from maxZ down to z=1 -> z=0.
    for (let z = maxZ; z >= minZ; z--) {
      if (signal.aborted || completedTotal >= maxTotalTiles) break;
      const childCoordsMap = group.coordsByZoom.get(z);
      if (!childCoordsMap || childCoordsMap.size === 0) continue;

      const remaining = maxTotalTiles - completedTotal;
      const planned = planParentZoomUrls(
        group.template,
        Array.from(childCoordsMap.values()),
        z,
        capturedNormalized
      )
        .filter((u) => !hasUrl(u))
        .slice(0, remaining);

      if (planned.length === 0) continue;

      const parentZ = z - 1;
      const hits = await fetchBatch(planned, concurrency, signal, fetchTile, async (tile, norm) => {
        capturedNormalized.add(norm);
        const parsedHit = parseTileTemplate(norm);
        if (parsedHit) {
          let zMap = group.coordsByZoom.get(parsedHit.z);
          if (!zMap) {
            zMap = new Map();
            group.coordsByZoom.set(parsedHit.z, zMap);
          }
          zMap.set(`${parsedHit.a}_${parsedHit.b}`, { a: parsedHit.a, b: parsedHit.b });
        }
        completedTotal += 1;
        await onTile(tile);
      });

      // Stop descending when an entire parent zoom level returns no valid tiles (below min_zoom).
      if (hits === 0 && !group.coordsByZoom.has(parentZ)) {
        break;
      }
    }

    // 2. Fill interior holes across each captured zoom level (lower zooms first).
    const sortedZooms = Array.from(group.coordsByZoom.keys()).sort((x, y) => x - y);
    for (const z of sortedZooms) {
      if (signal.aborted || completedTotal >= maxTotalTiles) break;
      const coordsMap = group.coordsByZoom.get(z);
      if (!coordsMap || coordsMap.size < 4) continue;

      const remaining = maxTotalTiles - completedTotal;
      const limit = Math.min(maxHolesPerZoom, remaining);
      const holes = planInteriorHoleUrls(
        group.template,
        Array.from(coordsMap.values()),
        z,
        capturedNormalized,
        limit
      ).filter((u) => !hasUrl(u));

      if (holes.length === 0) continue;

      await fetchBatch(holes, concurrency, signal, fetchTile, async (tile, norm) => {
        capturedNormalized.add(norm);
        const parsedHit = parseTileTemplate(norm);
        if (parsedHit) {
          coordsMap.set(`${parsedHit.a}_${parsedHit.b}`, { a: parsedHit.a, b: parsedHit.b });
        }
        completedTotal += 1;
        await onTile(tile);
      });
    }
  }

  return completedTotal;
}
