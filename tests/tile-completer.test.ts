import { describe, expect, it } from "vitest";
import {
  completeTilePyramids,
  parseTileTemplate,
  planInteriorHoleUrls,
  planParentZoomUrls,
  type TileFetchResult
} from "../src/core/tile-completer";

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeTile(url: string, mimeType = "image/png", body = PNG_MAGIC): TileFetchResult {
  return { url, mimeType, status: 200, body };
}

describe("tile-completer", () => {
  it("parses path and query tile templates and separates distinct layers", () => {
    const t1 = parseTileTemplate("https://tiles.example.com/map/layer-a/14/8165/8166.jpg");
    const t2 = parseTileTemplate("https://tiles.example.com/map/layer-b/14/8165/8166.jpg");
    const tq = parseTileTemplate("https://tiles.example.com/render.png?style=dark&z=12&x=100&y=200");

    expect(t1).not.toBeNull();
    expect(t2).not.toBeNull();
    expect(t1!.templateKey).not.toBe(t2!.templateKey);
    expect(t1!.buildUrl(13, 4082, 4083)).toBe("https://tiles.example.com/map/layer-a/13/4082/4083.jpg");

    expect(tq).not.toBeNull();
    expect(tq!.z).toBe(12);
    expect(tq!.a).toBe(100);
    expect(tq!.b).toBe(200);
    expect(tq!.buildUrl(11, 50, 100)).toBe(
      "https://tiles.example.com/render.png?style=dark&z=11&x=50&y=100"
    );
  });

  it("plans deduplicated quadtree parents and bounded interior holes", () => {
    const tpl = parseTileTemplate("https://tiles.example.com/14/10/20.jpg")!;
    const parents = planParentZoomUrls(
      tpl,
      [
        { a: 10, b: 20 },
        { a: 11, b: 21 },
        { a: 12, b: 20 }
      ],
      14,
      new Set(["https://tiles.example.com/13/6/10.jpg"])
    );
    expect(parents).toEqual(["https://tiles.example.com/13/5/10.jpg"]);

    // 3x3 ring missing only center (11, 21)
    const ring = [
      { a: 10, b: 20 },
      { a: 11, b: 20 },
      { a: 12, b: 20 },
      { a: 10, b: 21 },
      { a: 12, b: 21 },
      { a: 10, b: 22 },
      { a: 11, b: 22 },
      { a: 12, b: 22 }
    ];
    const holes = planInteriorHoleUrls(tpl, ring, 14, new Set());
    expect(holes).toEqual(["https://tiles.example.com/14/11/21.jpg"]);
  });

  it("descends parent pyramid until 404, fills interior holes, and rejects HTML soft-404s", async () => {
    const serverTiles = new Map<string, TileFetchResult>([
      ["https://tiles.example.com/13/5/10.jpg", makeTile("https://tiles.example.com/13/5/10.jpg", "image/jpeg")],
      ["https://tiles.example.com/13/6/10.jpg", makeTile("https://tiles.example.com/13/6/10.jpg", "image/jpeg")],
      ["https://tiles.example.com/13/5/11.jpg", makeTile("https://tiles.example.com/13/5/11.jpg", "image/jpeg")],
      ["https://tiles.example.com/13/6/11.jpg", makeTile("https://tiles.example.com/13/6/11.jpg", "image/jpeg")],
      ["https://tiles.example.com/12/2/5.jpg", makeTile("https://tiles.example.com/12/2/5.jpg", "image/jpeg")],
      ["https://tiles.example.com/12/3/5.jpg", makeTile("https://tiles.example.com/12/3/5.jpg", "image/jpeg")],
      // Soft-404 HTML returned at z=14 interior hole
      [
        "https://tiles.example.com/14/11/21.jpg",
        makeTile("https://tiles.example.com/14/11/21.jpg", "text/html", new TextEncoder().encode("<html>404</html>"))
      ]
    ]);

    const captured = new Set<string>([
      "https://tiles.example.com/14/10/20.jpg",
      "https://tiles.example.com/14/11/20.jpg",
      "https://tiles.example.com/14/12/20.jpg",
      "https://tiles.example.com/14/10/21.jpg",
      "https://tiles.example.com/14/12/21.jpg",
      "https://tiles.example.com/14/10/22.jpg",
      "https://tiles.example.com/14/11/22.jpg",
      "https://tiles.example.com/14/12/22.jpg"
    ]);
    const saved: string[] = [];
    const requested: string[] = [];
    const controller = new AbortController();

    const count = await completeTilePyramids({
      capturedUrls: Array.from(captured),
      hasUrl: (u) => captured.has(u),
      fetchTile: async (url) => {
        requested.push(url);
        return serverTiles.get(url) ?? null;
      },
      onTile: async (tile) => {
        captured.add(tile.url);
        saved.push(tile.url);
      },
      signal: controller.signal
    });

    // z=13 (4 tiles) + z=12 (2 tiles); soft-404 at 14/11/21 rejected
    expect(count).toBe(6);
    expect(saved).toContain("https://tiles.example.com/13/5/10.jpg");
    expect(saved).toContain("https://tiles.example.com/12/2/5.jpg");
    expect(saved).not.toContain("https://tiles.example.com/14/11/21.jpg");
    // Stopped descending after z=11 returned no valid tiles (never requested z=10)
    expect(requested.some((u) => u.includes("/10/"))).toBe(false);
  });

  it("stops immediately when AbortSignal is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetched: string[] = [];

    const count = await completeTilePyramids({
      capturedUrls: [
        "https://tiles.example.com/14/10/20.jpg",
        "https://tiles.example.com/14/11/20.jpg"
      ],
      hasUrl: () => false,
      fetchTile: async (url) => {
        fetched.push(url);
        return makeTile(url);
      },
      onTile: async () => {},
      signal: controller.signal
    });

    expect(count).toBe(0);
    expect(fetched).toHaveLength(0);
  });
});
