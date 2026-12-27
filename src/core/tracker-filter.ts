/**
 * Curated, conservative ad, consent/CMP, analytics, session-replay, and captcha domains
 * skipped during capture to shrink exports and reduce offline console noise.
 */
export const TRACKER_DOMAINS: readonly string[] = [
  // Consent / CMP
  "onetrust.com",
  "cookielaw.org",
  "optanon.blob.core.windows.net",
  "quantcast.com",
  "consensu.org",
  "trustarc.com",
  "cookiebot.com",
  "didomi.io",
  "usercentrics.eu",
  "sourcepoint.com",
  "sp-prod.net",

  // Ads / AdTech
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "adservice.google.com",
  "adnxs.com",
  "amazon-adsystem.com",
  "criteo.com",
  "criteo.net",
  "pubmatic.com",
  "rubiconproject.com",
  "openx.net",
  "casalemedia.com",
  "indexww.com",
  "taboola.com",
  "outbrain.com",
  "ziffstatic.com",
  "zdbb.net",
  "btloader.com",
  "adsafeprotected.com",
  "moatads.com",
  "scorecardresearch.com",
  "doubleverify.com",
  "bidswitch.net",
  "3lift.com",
  "sharethrough.com",
  "gumgum.com",
  "lijit.com",
  "sovrn.com",
  "smartadserver.com",
  "teads.tv",
  "yieldmo.com",
  "kargo.com",
  "mediavine.com",
  "adthrive.com",
  "nitropay.com",
  "playwire.com",
  "venatusmedia.com",
  "snigelweb.com",
  "primis.tech",
  "mgid.com",

  // Analytics / Replay / Pixels
  "google-analytics.com",
  "googletagmanager.com",
  "analytics.google.com",
  "clarity.ms",
  "chartbeat.com",
  "chartbeat.net",
  "hotjar.com",
  "hotjar.io",
  "fullstory.com",
  "mouseflow.com",
  "crazyegg.com",
  "mixpanel.com",
  "amplitude.com",
  "segment.io",
  "segment.com",
  "heapanalytics.com",
  "newrelic.com",
  "nr-data.net",
  "sentry.io",
  "bugsnag.com",
  "datadoghq.com",
  "logrocket.io",
  "logrocket.com",
  "plausible.io",
  "matomo.cloud",
  "quantserve.com",
  "omtrdc.net",
  "demdex.net",
  "2o7.net",
  "branch.io",
  "analytics.tiktok.com",
  "connect.facebook.net",
  "tr.snapchat.com",
  "sc-static.net",
  "px.ads.linkedin.com",
  "snap.licdn.com",
  "bat.bing.com",
  "ads-twitter.com",
  "static.ads-twitter.com",
  "analytics.twitter.com",

  // Captcha / Anti-bot
  "hcaptcha.com",
  "recaptcha.net",
  "challenges.cloudflare.com",
  "arkoselabs.com"
];

const SOCIAL_EMBED_SKIP_DOMAINS: readonly string[] = [
  "facebook.com",
  "x.com",
  "twitter.com",
  "reddit.com",
  "bsky.app",
  "vk.com"
];

function matchesDomainList(hostname: string, domains: readonly string[]): boolean {
  for (const domain of domains) {
    if (hostname === domain || hostname.endsWith(`.${domain}`)) {
      return true;
    }
  }
  return false;
}

function isSameOriginOrHost(parsed: URL, sessionOrigin?: string): boolean {
  if (!sessionOrigin) return false;
  try {
    const originUrl = new URL(sessionOrigin);
    return parsed.origin === originUrl.origin || parsed.hostname.toLowerCase() === originUrl.hostname.toLowerCase();
  } catch {
    return false;
  }
}

export function isTrackerUrl(rawUrl: string, sessionOrigin?: string): boolean {
  if (!rawUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (isSameOriginOrHost(parsed, sessionOrigin)) return false;
  return matchesDomainList(parsed.hostname.toLowerCase(), TRACKER_DOMAINS);
}

export function isSkippableEmbeddedAssetHost(rawUrl: string, sessionOrigin?: string): boolean {
  if (!rawUrl) return true;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  if (isSameOriginOrHost(parsed, sessionOrigin)) return false;
  const host = parsed.hostname.toLowerCase();
  return matchesDomainList(host, TRACKER_DOMAINS) || matchesDomainList(host, SOCIAL_EMBED_SKIP_DOMAINS);
}
