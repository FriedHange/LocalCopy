import { describe, expect, it } from "vitest";
import { isSkippableEmbeddedAssetHost, isTrackerUrl } from "../src/core/tracker-filter";

describe("tracker-filter", () => {
  it("blocks known ad, consent, analytics, replay, and captcha domains", () => {
    const origin = "https://mapgenie.io";
    expect(isTrackerUrl("https://cdn.cookielaw.org/scripttemplates/otSDKStub.js", origin)).toBe(true);
    expect(isTrackerUrl("https://privacy.onetrust.com/consent", origin)).toBe(true);
    expect(isTrackerUrl("https://cdn.ziffstatic.com/pg/ad.js", origin)).toBe(true);
    expect(isTrackerUrl("https://static.chartbeat.com/js/chartbeat.js", origin)).toBe(true);
    expect(isTrackerUrl("https://www.clarity.ms/tag/abc123", origin)).toBe(true);
    expect(isTrackerUrl("https://securepubads.g.doubleclick.net/tag/js/gpt.js", origin)).toBe(true);
    expect(isTrackerUrl("https://www.googletagmanager.com/gtag/js?id=G-1", origin)).toBe(true);
    expect(isTrackerUrl("https://js.hcaptcha.com/1/api.js", origin)).toBe(true);
  });

  it("allows legitimate CDNs, non-matching lookalike domains, and same-origin requests", () => {
    expect(isTrackerUrl("https://cdn.mapgenie.io/images/icons/atlas.png", "https://mapgenie.io")).toBe(false);
    expect(isTrackerUrl("https://example.com/not-clarity.ms/app.js", "https://example.com")).toBe(false);
    expect(isTrackerUrl("https://myonetrust.com/app.js", "https://example.com")).toBe(false);
    // Visiting a tracker's own site directly must never filter its own origin.
    expect(isTrackerUrl("https://clarity.ms/index.html", "https://clarity.ms")).toBe(false);
    expect(isTrackerUrl("https://www.clarity.ms/app.js", "https://www.clarity.ms")).toBe(false);
  });

  it("isSkippableEmbeddedAssetHost also skips external social links while keeping same-origin", () => {
    expect(isSkippableEmbeddedAssetHost("https://twitter.com/post/1", "https://example.com")).toBe(true);
    expect(isSkippableEmbeddedAssetHost("https://www.clarity.ms/tag/x", "https://example.com")).toBe(true);
    expect(isSkippableEmbeddedAssetHost("https://cdn.example.com/img.png", "https://example.com")).toBe(false);
    expect(isSkippableEmbeddedAssetHost("https://reddit.com/r/all/icon.png", "https://reddit.com")).toBe(false);
  });
});
