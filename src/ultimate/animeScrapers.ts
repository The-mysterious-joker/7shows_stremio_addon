import { createHmac, timingSafeEqual } from "node:crypto";
import type { StremioStream, StremioSubtitle } from "../addon/types.ts";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ANIMESALT_BASE = "https://animesalt.cx";
const BLAKITE_ALL_URL = "https://blakiteapi.xyz/api/getAllAnime.php";
const BLAKITE_EMBED_BASE = "https://blakiteapi.xyz/embed";
const GOGO_BASE = "https://gogoanime.buzz";
const ANIKOTO_BASE = "https://anikoto.cz";
const MEGAPLAY_BASE = "https://megaplay.buzz";
const VIDTUBE_BASE = "https://vidtube.site";
const RAVOK_BASE = "https://ravok.buzz";

const ULTIMATE_PROXY_SECRET =
  process.env.ULTIMATE_PROXY_SECRET?.trim() || "ultimate-stremio-proxy-v1-key";

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const scraperCache = new Map<string, CacheEntry<unknown>>();
const MAX_CACHE_SIZE = 750;

function getCached<T>(key: string): T | null {
  const entry = scraperCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    scraperCache.delete(key);
    return null;
  }
  return entry.value as T;
}

function setCached<T>(key: string, value: T, ttlMs: number): T {
  if (scraperCache.size >= MAX_CACHE_SIZE) {
    const firstKey = scraperCache.keys().next().value;
    if (firstKey) scraperCache.delete(firstKey);
  }
  scraperCache.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}

function withDeadline<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => {
      setTimeout(() => resolve(fallback), ms);
    }),
  ]);
}

async function fetchText(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 5500,
): Promise<{ status: number; text: string; url: string } | null> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        "Accept-Language": "en-US,en;q=0.9",
        ...headers,
      },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    return { status: res.status, text, url: res.url };
  } catch {
    return null;
  }
}

async function fetchJson<T>(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 5500,
): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json, text/plain, */*",
        ...headers,
      },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function normalizeTitle(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\((?:hindi|english|eng|sub|dub|dubbed|multi|org|uncensored|tv|movie)[^)]*\)/gi, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/&amp;/g, "and")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function scoreTitleMatch(candidateRaw: string, queries: string[]): number {
  const cand = normalizeTitle(candidateRaw);
  if (!cand) return 0;
  let best = 0;

  for (const qRaw of queries) {
    const q = normalizeTitle(qRaw);
    if (!q) continue;
    if (cand === q) {
      best = Math.max(best, 100);
      continue;
    }
    const qTokens = q.split(" ").filter(Boolean);
    const cTokens = cand.split(" ").filter(Boolean);
    const qSet = new Set(qTokens);
    const cSet = new Set(cTokens);
    let overlap = 0;
    for (const t of qSet) {
      if (cSet.has(t)) overlap += 1;
    }
    if (overlap === 0) continue;

    const precision = overlap / cSet.size;
    const recall = overlap / qSet.size;
    let score = (precision * 0.45 + recall * 0.55) * 85;
    if (cand.startsWith(q) || q.startsWith(cand)) score += 8;
    // Penalize sequel/spinoff mismatch unless query also contains it
    if (cand.includes("shippuden") && !q.includes("shippuden")) score -= 30;
    if (cand.includes("boruto") && !q.includes("boruto")) score -= 45;
    if (cand.includes("movie") && !q.includes("movie")) score -= 18;
    best = Math.max(best, score);
  }
  return best;
}

// ============================================================================
// Signed Ultimate HLS Proxy URL Helpers
// ============================================================================

function isDisallowedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]" ||
    lower === "0.0.0.0" ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }
  if (/^10\./.test(lower) || /^192\.168\./.test(lower) || /^169\.254\./.test(lower)) {
    return true;
  }
  const m172 = lower.match(/^172\.(\d+)\./);
  if (m172) {
    const o = Number.parseInt(m172[1], 10);
    if (o >= 16 && o <= 31) return true;
  }
  return false;
}

function signUltimateProxyPayload(payload: string): string {
  return createHmac("sha256", ULTIMATE_PROXY_SECRET)
    .update(payload)
    .digest("base64url")
    .slice(0, 22);
}

export function verifyUltimateProxyUrl(
  rawUrl: string,
  ref: string,
  sig: string,
): { url: URL; referer: string } | null {
  if (!rawUrl || !sig) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || isDisallowedHostname(parsed.hostname)) {
    return null;
  }
  const payload = `${rawUrl}|${ref}`;
  const expected = signUltimateProxyPayload(payload);
  if (expected.length !== sig.length) return null;
  try {
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) return null;
    return { url: parsed, referer: ref || `${MEGAPLAY_BASE}/` };
  } catch {
    return null;
  }
}

export function buildUltimateProxyUrl(
  targetUrl: string,
  referer: string,
  origin: string,
  kind: "master" | "playlist" | "segment-mp4" | "segment-ts" | "sub" | "key",
): string {
  const payload = `${targetUrl}|${referer}`;
  const sig = signUltimateProxyPayload(payload);
  const suffixMap: Record<typeof kind, string> = {
    master: "/ultimate/proxy/hls/master.m3u8",
    playlist: "/ultimate/proxy/hls/playlist.m3u8",
    "segment-mp4": "/ultimate/proxy/hls/segment.mp4",
    "segment-ts": "/ultimate/proxy/hls/segment.ts",
    sub: "/ultimate/proxy/hls/sub.vtt",
    key: "/ultimate/proxy/hls/key.bin",
  };
  return `${origin}${suffixMap[kind]}?u=${encodeURIComponent(targetUrl)}&r=${encodeURIComponent(
    referer,
  )}&s=${encodeURIComponent(sig)}`;
}

function guessSegmentKind(urlStr: string): "segment-mp4" | "segment-ts" | "playlist" {
  const pathLower = urlStr.split("?")[0].toLowerCase();
  if (pathLower.endsWith(".m3u8") || urlStr.includes("r_file=chunklist.m3u8")) {
    return "playlist";
  }
  if (pathLower.endsWith(".m4s") || pathLower.endsWith(".mp4")) {
    return "segment-mp4";
  }
  return "segment-ts";
}

function rewriteUltimatePlaylist(
  body: string,
  playlistUrl: string,
  referer: string,
  origin: string,
): string {
  // Normalize accidental double-hash lines like "##EXTM3U" from Ravok master playlists
  const lines = body
    .split(/\r?\n/)
    .map((line) => (line.startsWith("##EXT") ? line.slice(1) : line));

  // Ensure at least one audio track has DEFAULT=YES (Ravok marks every track DEFAULT=NO,
  // which causes some mobile HLS players like ExoPlayer/AVPlayer to fail or play silent).
  const audioLines = lines.filter((l) => l.trim().startsWith("#EXT-X-MEDIA:") && l.includes("TYPE=AUDIO"));
  const hasDefaultAudio = audioLines.some((l) => /DEFAULT=YES\b/i.test(l));
  let defaultAudioTargetLine: string | null = null;
  if (!hasDefaultAudio && audioLines.length > 0) {
    defaultAudioTargetLine =
      audioLines.find((l) => /LANGUAGE="(?:hin|hi)"|NAME="Hindi"/i.test(l)) ||
      audioLines.find((l) => /LANGUAGE="(?:jpn|ja)"|NAME="Japanese"/i.test(l)) ||
      audioLines.find((l) => /LANGUAGE="(?:eng|en)"|NAME="English"/i.test(l)) ||
      audioLines[0];
  }

  const out: string[] = [];
  let prevTag = "";

  for (const rawLine of lines) {
    const lineToRewrite =
      defaultAudioTargetLine && rawLine === defaultAudioTargetLine
        ? rawLine.replace(/DEFAULT=NO\b/i, "DEFAULT=YES")
        : rawLine;
    const trimmed = lineToRewrite.trim();
    if (!trimmed) {
      out.push(lineToRewrite);
      continue;
    }

    if (trimmed.startsWith("#")) {
      // Drop lone "#" lines and duplicate #EXTM3U / #EXT-X-VERSION inside body (e.g. Ravok master playlists)
      if (trimmed === "#") {
        continue;
      }
      if (trimmed === "#EXTM3U" && out.some((l) => l.trim() === "#EXTM3U")) {
        continue;
      }
      if (
        trimmed.startsWith("#EXT-X-VERSION:") &&
        out.some((l) => l.trim().startsWith("#EXT-X-VERSION:"))
      ) {
        continue;
      }

      if (trimmed.includes('URI="')) {
        const rewritten = lineToRewrite.replace(/URI="([^"]+)"/g, (_m, uri: string) => {
          try {
            const abs = new URL(uri, playlistUrl).toString();
            const isKey = trimmed.startsWith("#EXT-X-KEY");
            const isSub = trimmed.includes("TYPE=SUBTITLES");
            const isMediaPlaylist =
              trimmed.startsWith("#EXT-X-MEDIA") && !isSub && !trimmed.includes("TYPE=SUBTITLES");
            const isMap = trimmed.startsWith("#EXT-X-MAP");
            const kind = isKey
              ? "key"
              : isSub
                ? "sub"
                : isMap
                  ? "segment-mp4"
                  : isMediaPlaylist || abs.includes(".m3u8")
                    ? "playlist"
                    : "segment-ts";
            return `URI="${buildUltimateProxyUrl(abs, referer, origin, kind)}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
        out.push(rewritten);
      } else {
        out.push(lineToRewrite);
      }
      prevTag = trimmed;
      continue;
    }

    try {
      const abs = new URL(trimmed, playlistUrl).toString();
      const kind =
        prevTag.startsWith("#EXT-X-STREAM-INF") || abs.toLowerCase().includes(".m3u8")
          ? "playlist"
          : guessSegmentKind(abs);
      out.push(buildUltimateProxyUrl(abs, referer, origin, kind));
    } catch {
      out.push(lineToRewrite);
    }
    prevTag = "";
  }

  return out.join("\n");
}

export interface UltimateProxyAssetResult {
  status: number;
  contentType: string;
  headers: Record<string, string>;
  bodyText?: string;
  bodyBuffer?: Buffer;
  bodyStream?: ReadableStream<Uint8Array>;
}

async function attachMegaPlayCdnToken(
  urlStr: string,
  hostOrigin: string,
): Promise<string> {
  if (!/\/([a-f0-9]{32})\/([a-f0-9]{32})\//i.test(urlStr) || /[?&]token=/i.test(urlStr)) {
    return urlStr;
  }
  const m = urlStr.match(/\/([a-f0-9]{32})\/([a-f0-9]{32})\//i);
  if (!m) return urlStr;
  const pathKey = `${m[1].toLowerCase()}/${m[2].toLowerCase()}`;
  const keys = await getMegaPlayKeys(hostOrigin, false);
  const exp = Math.floor(Date.now() / 1000) + 90;
  const msg = `${exp}|${pathKey}`;
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(keys.cdnSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(msg));
  const token = `${Buffer.from(msg).toString("base64url")}.${Buffer.from(sig).toString("base64url")}`;
  return `${urlStr}${urlStr.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
}

async function getMegaPlayFallbackHost(hostOrigin: string): Promise<string | null> {
  const cacheKey = `ult:mpfallback:${hostOrigin}`;
  const cached = getCached<string>(cacheKey);
  if (cached) return cached;
  const data = await fetchJson<{ fallback?: string }>(
    `${hostOrigin}/lib/check_domain.json`,
    { Referer: `${hostOrigin}/` },
    3000,
  );
  if (data?.fallback) {
    return setCached(cacheKey, data.fallback, 5 * 60 * 1000);
  }
  return null;
}

export async function proxyUltimateHlsAsset(
  targetUrl: URL,
  referer: string,
  origin: string,
  requestPath: string,
  rangeHeader?: string,
  method: "GET" | "HEAD" = "GET",
): Promise<UltimateProxyAssetResult> {
  let refererOrigin = referer;
  try {
    refererOrigin = new URL(referer).origin;
  } catch {
    refererOrigin = RAVOK_BASE;
  }

  const reqHeaders: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Origin: refererOrigin,
    Referer: referer,
    Accept: "*/*",
  };
  if (rangeHeader) {
    reqHeaders.Range = rangeHeader;
  }

  const isMegaPlayLike =
    refererOrigin.includes("megaplay.buzz") || refererOrigin.includes("vidtube.site");
  const fetchTarget = isMegaPlayLike
    ? await attachMegaPlayCdnToken(targetUrl.toString(), refererOrigin)
    : targetUrl.toString();

  let upstream = await fetch(fetchTarget, {
    method,
    headers: reqHeaders,
    redirect: "follow",
    signal: AbortSignal.timeout(15000),
  });

  if (upstream.status === 403 && isMegaPlayLike) {
    const fallbackHost = await getMegaPlayFallbackHost(refererOrigin);
    if (fallbackHost && fallbackHost !== targetUrl.hostname) {
      const altUrl = new URL(targetUrl.toString());
      altUrl.hostname = fallbackHost;
      const altSigned = await attachMegaPlayCdnToken(altUrl.toString(), refererOrigin);
      const retry = await fetch(altSigned, {
        method,
        headers: reqHeaders,
        redirect: "follow",
        signal: AbortSignal.timeout(12000),
      });
      if (retry.ok) {
        upstream = retry;
      }
    }
  }

  const headers: Record<string, string> = {
    "Cache-Control": upstream.ok ? "public, max-age=120" : "no-store",
  };
  const acceptRanges = upstream.headers.get("accept-ranges");
  if (acceptRanges) headers["Accept-Ranges"] = acceptRanges;
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) headers["Content-Range"] = contentRange;

  if (method === "HEAD") {
    const contentLength = upstream.headers.get("content-length");
    if (contentLength) headers["Content-Length"] = contentLength;
    return {
      status: upstream.status,
      contentType: upstream.headers.get("content-type") || "application/octet-stream",
      headers,
    };
  }

  const upCt = (upstream.headers.get("content-type") || "").toLowerCase();
  const pathLower = targetUrl.pathname.toLowerCase();
  const expectSub = requestPath.endsWith(".vtt") || pathLower.endsWith(".vtt");
  const expectPlaylist =
    requestPath.endsWith(".m3u8") ||
    pathLower.endsWith(".m3u8") ||
    targetUrl.search.includes("chunklist.m3u8") ||
    upCt.includes("mpegurl");

  if (expectSub) {
    const text = await upstream.text();
    return {
      status: upstream.status,
      contentType: "text/vtt; charset=utf-8",
      headers,
      bodyText: text,
    };
  }

  if (expectPlaylist) {
    const text = await upstream.text();
    if (text.trimStart().startsWith("#EXTM3U")) {
      return {
        status: upstream.status,
        contentType: "application/vnd.apple.mpegurl; charset=utf-8",
        headers,
        bodyText: rewriteUltimatePlaylist(text, upstream.url || targetUrl.toString(), referer, origin),
      };
    }
    return {
      status: upstream.status,
      contentType: upCt || "text/plain; charset=utf-8",
      headers,
      bodyText: text,
    };
  }

  // Binary segment / key
  const contentLength = upstream.headers.get("content-length");
  if (contentLength) headers["Content-Length"] = contentLength;

  let contentType = upCt || "video/mp2t";
  if (requestPath.endsWith(".ts") || pathLower.endsWith(".ts")) {
    contentType = "video/mp2t";
  } else if (requestPath.endsWith(".mp4") || pathLower.endsWith(".mp4") || pathLower.endsWith(".m4s")) {
    contentType = "video/mp4";
  } else if (requestPath.endsWith(".bin")) {
    contentType = "application/octet-stream";
  } else if (upCt.startsWith("image/") || pathLower.endsWith(".jpg") || pathLower.endsWith(".png")) {
    // Disguised MPEG-TS segments on CDNs
    contentType = "video/mp2t";
  }

  return {
    status: upstream.status,
    contentType,
    headers,
    bodyStream: upstream.body || undefined,
  };
}

// ============================================================================
// Permanent Dynamic Crypto & Embed Extractors (MegaPlay / VidTube / Ravok)
// ============================================================================

interface MegaPlayKeys {
  encKey: string;
  encIv: string;
  cdnSecret: string;
}

const FALLBACK_MEGAPLAY_KEYS: MegaPlayKeys = {
  encKey: "i?LMTAx0Q6,:}50U",
  encIv: "W0;27ToaUpl_P%'c",
  cdnSecret: "MpCdnT0k3n!9f2K#xQ7vL5mR8wN1pY4s",
};

async function getMegaPlayKeys(hostOrigin: string, forceRefresh = false): Promise<MegaPlayKeys> {
  const cacheKey = `ult:mpkeys:${hostOrigin}`;
  if (!forceRefresh) {
    const cached = getCached<MegaPlayKeys>(cacheKey);
    if (cached) return cached;
  }

  try {
    const jsRes = await fetchText(
      `${hostOrigin}/lib/e1-player.min.js`,
      { Referer: `${hostOrigin}/` },
      4000,
    );
    if (jsRes?.status === 200) {
      const encKey = jsRes.text.match(/SOURCE_ENC_KEY\s*=\s*"([^"]+)"/)?.[1];
      const encIv = jsRes.text.match(/SOURCE_ENC_IV\s*=\s*"([^"]+)"/)?.[1];
      const cdnSecret = jsRes.text.match(/CDN_TOKEN_SECRET\s*=\s*"([^"]+)"/)?.[1];
      if (encKey && encIv) {
        const keys: MegaPlayKeys = {
          encKey,
          encIv,
          cdnSecret: cdnSecret || FALLBACK_MEGAPLAY_KEYS.cdnSecret,
        };
        return setCached(cacheKey, keys, 6 * 60 * 60 * 1000);
      }
    }
  } catch {
    // Fallback below
  }
  return FALLBACK_MEGAPLAY_KEYS;
}

function padBytes(str: string, len: number): Uint8Array<ArrayBuffer> {
  const src = new TextEncoder().encode(str);
  const buf = new ArrayBuffer(len);
  const out = new Uint8Array(buf);
  out.set(src.subarray(0, Math.min(len, src.length)));
  return out;
}

function b64UrlDecode(b64u: string): Uint8Array<ArrayBuffer> {
  let b64 = b64u.replace(/-/g, "+").replace(/_/g, "/");
  const mod = b64.length % 4;
  if (mod) b64 += "====".slice(mod);
  const raw = Buffer.from(b64, "base64");
  const buf = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buf);
  out.set(raw);
  return out;
}

async function decryptMegaPlayEnc(enc: string, hostOrigin: string): Promise<string | null> {
  for (const forceRefresh of [false, true]) {
    const keys = await getMegaPlayKeys(hostOrigin, forceRefresh);
    try {
      const key = await crypto.subtle.importKey(
        "raw",
        padBytes(keys.encKey, 32),
        { name: "AES-CBC" },
        false,
        ["decrypt"],
      );
      const decBuf = await crypto.subtle.decrypt(
        { name: "AES-CBC", iv: padBytes(keys.encIv, 16) },
        key,
        b64UrlDecode(enc),
      );
      const parsed = JSON.parse(new TextDecoder().decode(decBuf)) as { file?: string };
      if (parsed?.file) return parsed.file;
    } catch {
      // Retry once with refreshed e1-player.min.js keys
    }
  }
  return null;
}

interface ExtractedEmbed {
  m3u8Url: string;
  referer: string;
  subtitles: StremioSubtitle[];
  audioTag: "SUB" | "DUB" | "MULTI";
  maxQuality?: string;
  languages?: string[];
}

async function extractMegaPlayOrVidTube(
  embedUrl: string,
  pageReferer: string,
): Promise<ExtractedEmbed | null> {
  try {
    const parsed = new URL(embedUrl);
    const hostOrigin = parsed.origin;
    const htmlRes = await fetchText(embedUrl, { Referer: pageReferer }, 5000);
    if (!htmlRes || htmlRes.status !== 200) return null;

    const dataId = htmlRes.text.match(/data-id="(\d+)"/)?.[1];
    if (!dataId) return null;

    const sParam = parsed.searchParams.get("s");
    const sourcesUrl = new URL(`${hostOrigin}/stream/getSources`);
    sourcesUrl.searchParams.set("id", dataId);
    if (sParam) sourcesUrl.searchParams.set("s", sParam);

    const data = await fetchJson<{
      enc?: string;
      sources?: Array<{ file?: string }> | { file?: string };
      tracks?: Array<{ file?: string; label?: string; kind?: string }>;
    }>(
      sourcesUrl.toString(),
      {
        Referer: embedUrl,
        "X-Requested-With": "XMLHttpRequest",
      },
      5000,
    );
    if (!data) return null;

    let fileUrl: string | null = null;
    if (data.enc) {
      fileUrl = await decryptMegaPlayEnc(data.enc, hostOrigin);
    } else if (Array.isArray(data.sources) && data.sources[0]?.file) {
      fileUrl = data.sources[0].file;
    } else if (data.sources && !Array.isArray(data.sources) && data.sources.file) {
      fileUrl = data.sources.file;
    }
    if (!fileUrl) return null;

    const isDub = /\/dub(?:[/?#]|$)/i.test(embedUrl);
    if (/\/master\.m3u8(?:\?|$)/i.test(fileUrl) && !/[?&]t=/i.test(fileUrl)) {
      fileUrl += `${fileUrl.includes("?") ? "&" : "?"}t=${isDub ? "dub" : "sub"}`;
    }

    const subtitles: StremioSubtitle[] = [];
    for (const tr of data.tracks || []) {
      if (tr.kind === "captions" && tr.file) {
        subtitles.push({
          id: `sub-${subtitles.length + 1}`,
          url: tr.file,
          lang: tr.label || "English",
        });
      }
    }

    return {
      m3u8Url: fileUrl,
      referer: `${hostOrigin}/`,
      subtitles,
      audioTag: isDub ? "DUB" : "SUB",
    };
  } catch {
    return null;
  }
}

async function extractRavok(embedUrl: string): Promise<ExtractedEmbed | null> {
  try {
    const hash = embedUrl.match(/\/video\/([a-z0-9]+)/i)?.[1];
    if (!hash) return null;

    const endpoint = `${RAVOK_BASE}/player/index.php?data=${encodeURIComponent(hash)}&do=getVideo`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "User-Agent": USER_AGENT,
        "X-Requested-With": "XMLHttpRequest",
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: embedUrl,
      },
      body: `hash=${encodeURIComponent(hash)}&r=${encodeURIComponent(`${ANIMESALT_BASE}/`)}`,
      signal: AbortSignal.timeout(6500),
    });
    if (!res.ok) return null;

    const json = (await res.json()) as {
      hls?: boolean;
      videoSource?: string;
      securedLink?: string;
    };
    const m3u8Url = json.videoSource || json.securedLink;
    if (!m3u8Url) return null;

    // Probe master.m3u8 to confirm it is live and detect exact max resolution + audio languages
    let maxQuality = "1080p";
    const languages: string[] = [];
    try {
      const probe = await fetch(m3u8Url, {
        headers: {
          "User-Agent": USER_AGENT,
          Referer: `${RAVOK_BASE}/`,
          Origin: RAVOK_BASE,
        },
        signal: AbortSignal.timeout(4500),
      });
      if (!probe.ok) return null;
      const body = await probe.text();
      if (!body.trimStart().startsWith("#EXTM3U")) return null;

      let bestHeight = 0;
      for (const m of body.matchAll(/RESOLUTION=\d+x(\d+)/gi)) {
        const h = Number.parseInt(m[1], 10);
        if (Number.isFinite(h) && h > bestHeight) bestHeight = h;
      }
      if (bestHeight >= 2000) maxQuality = "2160p";
      else if (bestHeight >= 1000) maxQuality = "1080p";
      else if (bestHeight >= 700) maxQuality = "720p";
      else if (bestHeight >= 450) maxQuality = "480p";
      else if (bestHeight > 0) maxQuality = `${bestHeight}p`;

      const seenLang = new Set<string>();
      for (const m of body.matchAll(/#EXT-X-MEDIA:[^\n]*TYPE=AUDIO[^\n]*NAME="([^"]+)"/gi)) {
        const label = m[1].trim();
        if (label && !seenLang.has(label.toLowerCase())) {
          seenLang.add(label.toLowerCase());
          languages.push(label);
        }
      }
    } catch {
      // Keep default label if quick probe times out; actual proxy will retry
    }

    return {
      m3u8Url,
      referer: `${RAVOK_BASE}/`,
      subtitles: [],
      audioTag: "MULTI",
      maxQuality,
      languages,
    };
  } catch {
    return null;
  }
}

function finalizeProxySubtitles(
  subs: StremioSubtitle[],
  referer: string,
  origin: string,
): StremioSubtitle[] | undefined {
  if (!subs.length) return undefined;
  return subs.slice(0, 6).map((s, idx) => ({
    id: s.id || `sub-${idx + 1}`,
    lang: s.lang || "English",
    url: buildUltimateProxyUrl(s.url, referer, origin, "sub"),
  }));
}

// ============================================================================
// 1. AnimeSalt (https://animesalt.cx/) — Hindi / Multi-Audio + English
// ============================================================================

export async function scrapeAnimeSaltStreams(options: {
  titles: string[];
  baseTitles: string[];
  isMovie: boolean;
  season: number;
  episode: number;
  origin: string;
}): Promise<StremioStream[]> {
  const { titles, baseTitles, isMovie, season, episode, origin } = options;
  const queryList = [...new Set([...baseTitles, ...titles])].slice(0, 3);

  try {
    let bestTargetUrl: string | null = null;
    let bestScore = 0;

    for (const q of queryList) {
      const searchRes = await fetchText(
        `${ANIMESALT_BASE}/?s=${encodeURIComponent(q)}`,
        { Referer: `${ANIMESALT_BASE}/` },
        5000,
      );
      if (!searchRes || searchRes.status !== 200) continue;

      const articleBlocks = searchRes.text.split(/<article\b/i).slice(1);
      for (const block of articleBlocks) {
        const endIdx = block.search(/<\/article>/i);
        const cardHtml = endIdx === -1 ? block.slice(0, 2200) : block.slice(0, endIdx);
        const hrefMatch = cardHtml.match(
          /href="(https:\/\/animesalt\.cx\/(series|movies)\/[^"]+)"/i,
        );
        if (!hrefMatch) continue;
        const href = hrefMatch[1];
        const kind = hrefMatch[2].toLowerCase();
        if (isMovie && kind !== "movies") continue;
        if (!isMovie && kind !== "series") continue;
        const h2Match = cardHtml.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
        const slugTitle = href.match(/\/(?:series|movies)\/([^"\/]+)/i)?.[1]?.replace(/-/g, " ") || "";
        const rawName = (h2Match ? h2Match[1].replace(/<[^>]+>/g, "") : slugTitle).trim();
        const sc = scoreTitleMatch(rawName, [...titles, ...baseTitles]);
        if (sc > bestScore) {
          bestScore = sc;
          bestTargetUrl = href;
        }
      }

      // Fallback anchor scan if article layout differs
      if (!bestTargetUrl) {
        const anchors = [
          ...searchRes.text.matchAll(
            /href="(https:\/\/animesalt\.cx\/(?:series|movies)\/([^"\/]+)\/?)"/gi,
          ),
        ];
        for (const a of anchors) {
          const slugTitle = a[2].replace(/-/g, " ");
          const sc = scoreTitleMatch(slugTitle, [...titles, ...baseTitles]);
          if (sc > bestScore) {
            bestScore = sc;
            bestTargetUrl = a[1];
          }
        }
      }
      if (bestScore >= 70) break;
    }

    if (!bestTargetUrl || bestScore < 42) return [];

    let playerPageUrl = bestTargetUrl;
    if (!isMovie && bestTargetUrl.includes("/series/")) {
      const seriesRes = await fetchText(bestTargetUrl, { Referer: `${ANIMESALT_BASE}/` }, 5000);
      if (!seriesRes || seriesRes.status !== 200) return [];

      const epLinks = [
        ...new Set(
          [...seriesRes.text.matchAll(/href="(https:\/\/animesalt\.cx\/episode\/[^"]+)"/gi)].map(
            (m) => m[1],
          ),
        ),
      ];

      const exactSeasonPattern = new RegExp(`-${season}x${episode}(?:\\/|$)`, "i");
      const fallbackSeason1Pattern = new RegExp(`-1x${episode}(?:\\/|$)`, "i");
      const anyEpPattern = new RegExp(`x${episode}(?:\\/|$)`, "i");

      const matchedEp =
        epLinks.find((u) => exactSeasonPattern.test(u)) ||
        (season === 1 ? epLinks.find((u) => fallbackSeason1Pattern.test(u)) : undefined) ||
        (season === 1 ? epLinks.find((u) => anyEpPattern.test(u)) : undefined);

      if (matchedEp) {
        playerPageUrl = matchedEp;
      } else {
        const slug = bestTargetUrl.match(/\/series\/([^\/]+)/)?.[1];
        if (!slug) return [];
        playerPageUrl = `${ANIMESALT_BASE}/episode/${slug}-${season}x${episode}/`;
      }
    }

    const pageRes = await fetchText(playerPageUrl, { Referer: bestTargetUrl }, 6500);
    if (!pageRes || pageRes.status !== 200) return [];

    const iframeUrls = new Set<string>();
    for (const m of pageRes.text.matchAll(/<iframe[^>]+(?:src|data-src)="([^"]+)"/gi)) {
      const u = m[1].trim();
      if (u && u !== "about:blank" && !u.includes("googletagmanager")) {
        iframeUrls.add(u.startsWith("//") ? `https:${u}` : u);
      }
    }

    const resolved = await Promise.all(
      [...iframeUrls].slice(0, 6).map(async (embedUrl): Promise<StremioStream | null> => {
        if (/ravok\.(?:buzz|top|cc|site)\/video\//i.test(embedUrl)) {
          const ex = await extractRavok(embedUrl);
          if (!ex) return null;
          const q = ex.maxQuality || "1080p";
          const langLabel =
            ex.languages && ex.languages.length > 0
              ? ex.languages.join(" / ")
              : "Hindi / Tamil / Telugu / Eng / Jpn";
          return {
            name: `AnimeSalt\n${q} Multi-Audio`,
            title: `AnimeSalt · ${q} HLS Multi-Audio (${langLabel})`,
            url: buildUltimateProxyUrl(ex.m3u8Url, ex.referer, origin, "master"),
            behaviorHints: { notWebReady: false, bingeGroup: `animesalt-${q.toLowerCase()}-multi` },
          } satisfies StremioStream;
        }
        if (embedUrl.includes("megaplay.buzz") || embedUrl.includes("vidtube.site")) {
          const ex = await extractMegaPlayOrVidTube(embedUrl, playerPageUrl);
          if (!ex) return null;
          return {
            name: `AnimeSalt\n1080p ${ex.audioTag} HLS`,
            title: `AnimeSalt · MegaPlay (${ex.audioTag} · 1080p HLS)`,
            url: buildUltimateProxyUrl(ex.m3u8Url, ex.referer, origin, "master"),
            subtitles: finalizeProxySubtitles(ex.subtitles, ex.referer, origin),
            behaviorHints: { notWebReady: false, bingeGroup: `animesalt-${ex.audioTag.toLowerCase()}` },
          } satisfies StremioStream;
        }
        return null;
      }),
    );

    return resolved.filter((s): s is StremioStream => Boolean(s));
  } catch {
    return [];
  }
}

// ============================================================================
// 2. Blakite Anime (https://www.blakiteanime.buzz/?m=1) — Hindi Dubbed
// ============================================================================

interface BlakiteIndexItem {
  tmdbId: string;
  originalTmdbId?: string;
  title: string;
  language?: string;
  type?: string;
}

async function getBlakiteIndex(): Promise<BlakiteIndexItem[]> {
  const cacheKey = "ult:blakite:index";
  const cached = getCached<BlakiteIndexItem[]>(cacheKey);
  if (cached) return cached;

  const data = await fetchJson<{
    data?: {
      movies?: Record<string, BlakiteIndexItem>;
      series?: Record<string, BlakiteIndexItem>;
      dramas?: Record<string, BlakiteIndexItem>;
    };
  }>(
    BLAKITE_ALL_URL,
    { Referer: "https://www.blakiteanime.buzz/" },
    7000,
  );

  const items: BlakiteIndexItem[] = [
    ...Object.values(data?.data?.series || {}),
    ...Object.values(data?.data?.movies || {}),
    ...Object.values(data?.data?.dramas || {}),
  ];
  if (items.length > 0) {
    setCached(cacheKey, items, 15 * 60 * 1000);
  }
  return items;
}

const RUMBLE_CODE_MAP: Array<{ q: number; label: string; code: string }> = [
  { q: 1080, label: "1080p", code: "haa" },
  { q: 720, label: "720p", code: "gaa" },
  { q: 480, label: "480p", code: "caa" },
  { q: 360, label: "360p", code: "baa" },
  { q: 240, label: "240p", code: "oaa" },
];

export async function scrapeBlakiteStreams(options: {
  titles: string[];
  baseTitles: string[];
  tmdbIdHint?: string;
  isMovie: boolean;
  season: number;
  episode: number;
  origin: string;
}): Promise<StremioStream[]> {
  const { titles, baseTitles, tmdbIdHint, isMovie, season, episode, origin } = options;

  try {
    const index = await getBlakiteIndex();
    if (index.length === 0) return [];

    let matched: BlakiteIndexItem | undefined;
    if (tmdbIdHint) {
      matched = index.find(
        (item) =>
          item.originalTmdbId === tmdbIdHint ||
          String(Number.parseInt(item.tmdbId, 10)) === tmdbIdHint,
      );
    }

    if (!matched) {
      let bestScore = 0;
      for (const item of index) {
        const itemIsMovie = (item.type || "").toLowerCase() === "movie";
        if (isMovie && !itemIsMovie) continue;
        let sc = scoreTitleMatch(item.title, [...titles, ...baseTitles]);
        if (/hindi/i.test(item.title)) sc += 4;
        if (sc > bestScore) {
          bestScore = sc;
          matched = item;
        }
      }
      if (bestScore < 60) matched = undefined;
    }

    if (!matched) return [];

    const idPart = matched.tmdbId;
    const embedUrl =
      (matched.type || "").toLowerCase() === "movie"
        ? `${BLAKITE_EMBED_BASE}/${idPart}`
        : `${BLAKITE_EMBED_BASE}/${idPart}/${season}-${episode}`;

    const htmlRes = await fetchText(
      embedUrl,
      { Referer: "https://www.blakiteanime.buzz/" },
      5500,
    );
    if (!htmlRes || htmlRes.status !== 200) return [];

    const cfgMatch = htmlRes.text.match(/window\.CFG\s*=\s*(\{[\s\S]*?\});/);
    if (!cfgMatch) return [];
    const cfg = JSON.parse(cfgMatch[1]) as {
      err?: string;
      dataId?: string;
      format?: string;
      ranges?: string;
      qid?: number;
      quality?: string;
      title?: string;
    };
    if (cfg.err || !cfg.dataId) return [];

    const rumbleBase = `https://hugh.cdn.rumble.cloud/video/${cfg.dataId}`;
    const isHls = String(cfg.format || "").toUpperCase() === "M3U8";
    const langTag = /hindi|org/i.test(matched.title) ? "Hindi Dub" : "Hindi/Multi";

    if (isHls) {
      const hlsCandidates: Array<{ label: string; url: string }> = [];
      if (cfg.ranges) {
        for (const line of cfg.ranges.split(/\r?\n/)) {
          const m = line.match(/(\d+-\d+)\s*\(\s*(\d+)\s*p\s*\)/i);
          if (!m) continue;
          const q = Number.parseInt(m[2], 10);
          const entry = RUMBLE_CODE_MAP.find((c) => c.q === q);
          if (!entry) continue;
          hlsCandidates.push({
            label: entry.label,
            url: `${rumbleBase}.${entry.code}.tar?r_file=chunklist.m3u8&r_type=${encodeURIComponent(
              "application/vnd.apple.mpegurl",
            )}&r_range=${m[1]}`,
          });
        }
      }
      if (hlsCandidates.length === 0) {
        const orderAsc = [...RUMBLE_CODE_MAP].reverse();
        const count = Math.min(cfg.qid || orderAsc.length, orderAsc.length);
        for (let i = 0; i < count; i += 1) {
          const entry = orderAsc[i];
          hlsCandidates.push({
            label: entry.label,
            url: `${rumbleBase}.${entry.code}.tar?r_file=chunklist.m3u8&r_type=${encodeURIComponent(
              "application/vnd.apple.mpegurl",
            )}`,
          });
        }
      }

      hlsCandidates.sort((a, b) => Number.parseInt(b.label, 10) - Number.parseInt(a.label, 10));
      for (const candidate of hlsCandidates) {
        try {
          const probe = await fetch(candidate.url, {
            headers: { "User-Agent": USER_AGENT },
            signal: AbortSignal.timeout(3000),
          });
          if (!probe.ok) continue;
          const body = await probe.text();
          if (!body.trimStart().startsWith("#EXTM3U")) continue;
          return [
            {
              name: `Blakite\n${langTag} ${candidate.label}`,
              title: `Blakite Anime · ${matched.title} (${candidate.label} HLS)`,
              url: buildUltimateProxyUrl(
                candidate.url,
                "https://blakiteapi.xyz/",
                origin,
                "playlist",
              ),
              behaviorHints: { notWebReady: false, bingeGroup: "blakite-hindi" },
            },
          ];
        } catch {
          // Try next lower quality
        }
      }
      return [];
    }

    // Direct MP4 (Rumble CDN) — verify best available quality with HEAD
    const orderAsc = [...RUMBLE_CODE_MAP].reverse();
    const count = Math.min(cfg.qid || orderAsc.length, orderAsc.length);
    const availableAsc = orderAsc.slice(0, count).reverse(); // Highest quality first

    for (const qItem of availableAsc) {
      const mp4Url = `${rumbleBase}.${qItem.code}.mp4`;
      try {
        const head = await fetch(mp4Url, {
          method: "HEAD",
          headers: { "User-Agent": USER_AGENT },
          signal: AbortSignal.timeout(3000),
        });
        if (head.ok) {
          return [
            {
              name: `Blakite\n${langTag} ${qItem.label}`,
              title: `Blakite Anime · ${matched.title} (${qItem.label} MP4)`,
              url: mp4Url,
              behaviorHints: { notWebReady: false, bingeGroup: "blakite-hindi" },
            },
          ];
        }
      } catch {
        // Try next lower quality
      }
    }

    return [];
  } catch {
    return [];
  }
}

// ============================================================================
// 3. Gogoanime (https://gogoanime.buzz/) — English Sub & Dub
// ============================================================================

export async function scrapeGogoanimeStreams(options: {
  titles: string[];
  baseTitles: string[];
  isMovie: boolean;
  episode: number;
  origin: string;
}): Promise<StremioStream[]> {
  const { titles, baseTitles, isMovie, episode, origin } = options;
  const queryList = [...new Set([...titles, ...baseTitles])].slice(0, 3);
  const epNum = isMovie ? 1 : episode;

  try {
    const slugCandidates: Array<{ url: string; score: number }> = [];

    for (const q of queryList) {
      const searchRes = await fetchText(
        `${GOGO_BASE}/search?keyword=${encodeURIComponent(q)}`,
        { Referer: `${GOGO_BASE}/` },
        5000,
      );
      if (!searchRes || searchRes.status !== 200) continue;

      const matches = [
        ...searchRes.text.matchAll(
          /<a[^>]+href="(https:\/\/gogoanime\.buzz\/anime\/([^"\/]+))"[^>]*title="([^"]+)"/gi,
        ),
      ];
      for (const m of matches) {
        const url = m[1];
        const title = m[3].replace(/&amp;/g, "&").replace(/&#39;/g, "'");
        const sc = scoreTitleMatch(title, [...titles, ...baseTitles]);
        if (sc >= 55) {
          slugCandidates.push({ url, score: sc });
        }
      }
      if (slugCandidates.some((c) => c.score >= 88)) break;
    }

    if (slugCandidates.length === 0) return [];
    slugCandidates.sort((a, b) => b.score - a.score);
    const bestUrl = slugCandidates[0].url;
    const slug = bestUrl.match(/\/anime\/([^\/]+)/)?.[1];
    if (!slug) return [];

    // Try direct episode URL first; if 404, scan anime detail page for actual episode URL
    let epUrl = `${GOGO_BASE}/episode/${slug}-episode-${epNum}`;
    let epRes = await fetchText(epUrl, { Referer: bestUrl }, 5000);
    if (!epRes || epRes.status !== 200) {
      const detailRes = await fetchText(bestUrl, { Referer: `${GOGO_BASE}/` }, 5000);
      if (detailRes?.status === 200) {
        const epRegex = new RegExp(`href="(https:\\/\\/gogoanime\\.buzz\\/episode\\/[^"]*-episode-${epNum})"`, "i");
        const found = detailRes.text.match(epRegex)?.[1];
        if (found) {
          epUrl = found;
          epRes = await fetchText(epUrl, { Referer: bestUrl }, 5000);
        }
      }
    }
    if (!epRes || epRes.status !== 200) return [];

    const embeds = new Map<string, string>();
    for (const m of epRes.text.matchAll(/data-video="([^"]+)"[^>]*>([\s\S]{0,120}?)<\/a>/gi)) {
      try {
        const decoded = Buffer.from(m[1], "base64").toString("utf8").trim();
        if (decoded.startsWith("http")) {
          const label = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
          embeds.set(decoded, label || "Server");
        }
      } catch {
        // Ignore malformed base64
      }
    }

    // Also include direct iframe fallback
    const frameSrc = epRes.text.match(/<iframe[^>]+src="([^"]+megaplay[^"]+)"/i)?.[1];
    if (frameSrc && !embeds.has(frameSrc)) {
      embeds.set(frameSrc, "MegaPlay");
    }

    const resolved = await Promise.all(
      [...embeds.entries()].slice(0, 4).map(async ([embedUrl]): Promise<StremioStream | null> => {
        const ex = await extractMegaPlayOrVidTube(embedUrl, epUrl);
        if (!ex) return null;
        return {
          name: `Gogoanime\n${ex.audioTag} HLS`,
          title: `Gogoanime · MegaPlay (${ex.audioTag})`,
          url: buildUltimateProxyUrl(ex.m3u8Url, ex.referer, origin, "master"),
          subtitles: finalizeProxySubtitles(ex.subtitles, ex.referer, origin),
          behaviorHints: { notWebReady: false, bingeGroup: `gogo-${ex.audioTag.toLowerCase()}` },
        } satisfies StremioStream;
      }),
    );

    return resolved.filter((s): s is StremioStream => Boolean(s));
  } catch {
    return [];
  }
}

// ============================================================================
// 4. Anikoto (https://anikoto.cz/home) — English Sub & Dub Multi-Server
// ============================================================================

export async function scrapeAnikotoStreams(options: {
  titles: string[];
  baseTitles: string[];
  isMovie: boolean;
  episode: number;
  origin: string;
}): Promise<StremioStream[]> {
  const { titles, baseTitles, isMovie, episode, origin } = options;
  const queryList = [...new Set([...titles, ...baseTitles])].slice(0, 3);
  const epNum = isMovie ? 1 : episode;

  try {
    let bestWatchUrl: string | null = null;
    let bestScore = 0;

    for (const q of queryList) {
      const ajaxRes = await fetchJson<{ status?: number; result?: { html?: string } }>(
        `${ANIKOTO_BASE}/ajax/anime/search?keyword=${encodeURIComponent(q)}`,
        {
          Referer: `${ANIKOTO_BASE}/home`,
          "X-Requested-With": "XMLHttpRequest",
        },
        4500,
      );
      const html = ajaxRes?.result?.html || "";
      const cards = [
        ...html.matchAll(
          /<a[^>]+href="(https:\/\/anikoto\.cz\/watch\/[^"]+)"[\s\S]{0,600}?class="name[^"]*"[^>]*>([\s\S]*?)<\/div>/gi,
        ),
      ];
      for (const c of cards) {
        const href = c[1];
        const title = c[2].replace(/<[^>]+>/g, "").trim();
        const sc = scoreTitleMatch(title, [...titles, ...baseTitles]);
        if (sc > bestScore) {
          bestScore = sc;
          bestWatchUrl = href;
        }
      }
      if (bestScore >= 85) break;
    }

    if (!bestWatchUrl || bestScore < 50) return [];

    const watchRes = await fetchText(bestWatchUrl, { Referer: `${ANIKOTO_BASE}/home` }, 5000);
    if (!watchRes || watchRes.status !== 200) return [];

    const animeId = watchRes.text.match(/data-id="(\d+)"/)?.[1];
    if (!animeId) return [];

    const epListJson = await fetchJson<{ status?: number; result?: string }>(
      `${ANIKOTO_BASE}/ajax/episode/list/${encodeURIComponent(animeId)}`,
      {
        Referer: bestWatchUrl,
        "X-Requested-With": "XMLHttpRequest",
      },
      5000,
    );
    const epHtml = epListJson?.result || "";
    if (!epHtml) return [];

    // Locate episode anchor with data-num="epNum" and extract data-ids
    const epRegex = new RegExp(
      `<a[^>]*data-num="${epNum}"[^>]*data-ids="([^"]+)"|<a[^>]*data-ids="([^"]+)"[^>]*data-num="${epNum}"`,
      "i",
    );
    const epMatch = epHtml.match(epRegex);
    const serverIds = epMatch?.[1] || epMatch?.[2];
    if (!serverIds) return [];

    const srvListJson = await fetchJson<{ status?: number; result?: string }>(
      `${ANIKOTO_BASE}/ajax/server/list?servers=${encodeURIComponent(serverIds)}`,
      {
        Referer: bestWatchUrl,
        "X-Requested-With": "XMLHttpRequest",
      },
      5000,
    );
    const srvHtml = srvListJson?.result || "";
    if (!srvHtml) return [];

    const subBlock = srvHtml.match(/<div class="type" data-type="sub">([\s\S]*?)<\/div>/i)?.[1] || "";
    const dubBlock = srvHtml.match(/<div class="type" data-type="dub">([\s\S]*?)<\/div>/i)?.[1] || "";

    const serverTargets: Array<{ audio: "SUB" | "DUB"; name: string; linkId: string }> = [];
    for (const [audio, block] of [
      ["SUB", subBlock],
      ["DUB", dubBlock],
    ] as const) {
      for (const m of block.matchAll(/<li[^>]*data-link-id="([^"]+)"[^>]*>([^<]+)<\/li>/gi)) {
        serverTargets.push({ audio, name: m[2].trim(), linkId: m[1] });
      }
    }

    // Prioritize Vidstream-2, HD-2, VidPlay across SUB and DUB (up to 4 parallel fetches)
    const prioritized: typeof serverTargets = [];
    const subTop = serverTargets.filter((s) => s.audio === "SUB").slice(0, 2);
    const dubTop = serverTargets.filter((s) => s.audio === "DUB").slice(0, 2);
    prioritized.push(...subTop, ...dubTop);

    const resolved = await Promise.all(
      prioritized.map(async (srv): Promise<StremioStream | null> => {
        const srvRes = await fetchJson<{ status?: number; result?: { url?: string } }>(
          `${ANIKOTO_BASE}/ajax/server?get=${encodeURIComponent(srv.linkId)}`,
          {
            Referer: bestWatchUrl!,
            "X-Requested-With": "XMLHttpRequest",
          },
          4500,
        );
        const embedUrl = srvRes?.result?.url;
        if (!embedUrl) return null;

        const ex = await extractMegaPlayOrVidTube(embedUrl, `${ANIKOTO_BASE}/`);
        if (!ex) return null;

        return {
          name: `Anikoto\n${srv.audio} · ${srv.name}`,
          title: `Anikoto · ${srv.name} (${srv.audio})`,
          url: buildUltimateProxyUrl(ex.m3u8Url, ex.referer, origin, "master"),
          subtitles: finalizeProxySubtitles(ex.subtitles, ex.referer, origin),
          behaviorHints: {
            notWebReady: false,
            bingeGroup: `anikoto-${srv.audio.toLowerCase()}-${srv.name.toLowerCase()}`,
          },
        } satisfies StremioStream;
      }),
    );

    return resolved.filter((s): s is StremioStream => Boolean(s));
  } catch {
    return [];
  }
}

// ============================================================================
// Unified Anime Stream Orchestrator (Hindi + Sub/Dub Parallel Scraping)
// ============================================================================

export async function fetchAllAnimeStreams(options: {
  titles: string[];
  baseTitles: string[];
  tmdbIdHint?: string;
  isMovie: boolean;
  season: number;
  episode: number;
  origin: string;
}): Promise<StremioStream[]> {
  const results = await Promise.allSettled([
    withDeadline(scrapeAnimeSaltStreams(options), 11500, []),
    withDeadline(scrapeBlakiteStreams(options), 9500, []),
    withDeadline(scrapeGogoanimeStreams(options), 9000, []),
    withDeadline(scrapeAnikotoStreams(options), 9000, []),
  ]);

  const streams: StremioStream[] = [];
  const seenUrls = new Set<string>();

  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    for (const st of r.value) {
      if (!st.url || seenUrls.has(st.url)) continue;
      seenUrls.add(st.url);
      streams.push(st);
    }
  }

  return streams;
}
