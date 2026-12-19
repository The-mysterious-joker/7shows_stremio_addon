import type { StremioStream } from "../addon/types.ts";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const HDHUB_BASE = "https://4khdhub.lol";
const KDRAMASMAZA_BASE = "https://kdramasmaza.net";

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const extraCache = new Map<string, CacheEntry<unknown>>();
const MAX_CACHE_SIZE = 500;

function getCached<T>(key: string): T | null {
  const entry = extraCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    extraCache.delete(key);
    return null;
  }
  return entry.value as T;
}

function setCached<T>(key: string, value: T, ttlMs: number): T {
  if (extraCache.size >= MAX_CACHE_SIZE) {
    const firstKey = extraCache.keys().next().value;
    if (firstKey) extraCache.delete(firstKey);
  }
  extraCache.set(key, { value, expiresAt: Date.now() + ttlMs });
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

function isSafeHttpsUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    if (
      h === "localhost" ||
      h === "127.0.0.1" ||
      h === "::1" ||
      h === "[::1]" ||
      h === "0.0.0.0" ||
      h.endsWith(".local") ||
      h.endsWith(".internal") ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^169\.254\./.test(h)
    ) {
      return false;
    }
    const m172 = h.match(/^172\.(\d+)\./);
    if (m172) {
      const o = Number.parseInt(m172[1], 10);
      if (o >= 16 && o <= 31) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function fetchText(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 5500,
): Promise<{ status: number; text: string; url: string } | null> {
  if (!isSafeHttpsUrl(url)) return null;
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

function normalizeTitle(raw: string): string {
  return raw
    .replace(/&amp;/g, "and")
    .replace(/&#0?39;/g, "")
    .replace(/&#8211;|&#8212;|&ndash;|&mdash;/g, " ")
    .replace(/&quot;/g, " ")
    .toLowerCase()
    .replace(/\((?:hindi|english|eng|urdu|korean|k-drama|chinese|c-drama|sub|dub|dubbed|multi|dual|season|s\d+)[^)]*\)/gi, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\b(?:season\s*0?\d+|s0?\d+|complete|all episodes|added|korean drama|chinese drama|hindi dubbed|urdu hindi dubbed|in hindi|in urdu)\b/gi, " ")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function scoreTitle(candidateRaw: string, queries: string[], targetYear?: string): number {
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
    let sc = (precision * 0.45 + recall * 0.55) * 85;
    if (cand.startsWith(q) || q.startsWith(cand)) sc += 8;
    if (targetYear && candidateRaw.includes(targetYear)) sc += 8;
    if (/challenge|making|conversation|special|behind the scenes/i.test(candidateRaw) && !/challenge|making|conversation|special/i.test(qRaw)) {
      sc -= 35;
    }
    best = Math.max(best, sc);
  }
  return best;
}

function rot13(input: string): string {
  return input.replace(/[a-zA-Z]/g, (c) => {
    const base = c <= "Z" ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&#0?39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ")
    .replace(/&#8211;|&ndash;/g, "-")
    .replace(/&#8212;|&mdash;/g, "-")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractQualityRank(text: string): { quality: string; rank: number } {
  const cleaned = text.replace(/4khdhub(?:\.(?:com|lol|net|org))?/gi, " ");
  if (/\b2160p\b|\b4k\b|\buhd\b/i.test(cleaned)) return { quality: "2160p", rank: 4 };
  if (/\b1080p\b|\bfhd\b/i.test(cleaned)) return { quality: "1080p", rank: 3 };
  if (/\b720p\b|\bhd\b/i.test(cleaned)) return { quality: "720p", rank: 2 };
  if (/\b480p\b|\bsd\b/i.test(cleaned)) return { quality: "480p", rank: 1 };
  return { quality: "HD", rank: 1 };
}

function formatSize(bytesHeader: string | null): string | null {
  if (!bytesHeader) return null;
  const total = Number.parseInt(bytesHeader.includes("/") ? bytesHeader.split("/")[1] : bytesHeader, 10);
  if (!Number.isFinite(total) || total <= 0) return null;
  const gb = total / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = total / (1024 * 1024);
  return `${mb.toFixed(0)} MB`;
}

// ============================================================================
// Shared Redirector & HubCloud Direct Stream Resolver
// ============================================================================

async function decodeGreenMotorsUrl(gmUrl: string, referer: string): Promise<string | null> {
  if (!isSafeHttpsUrl(gmUrl)) return null;
  const res = await fetchText(gmUrl, { Referer: referer }, 5000);
  if (!res || res.status !== 200) return null;

  const oMatch = res.text.match(/s\(\s*['"]o['"]\s*,\s*['"]([A-Za-z0-9+/=_-]+)['"]/i);
  if (!oMatch) return null;

  try {
    const step1 = Buffer.from(oMatch[1], "base64").toString("utf8");
    const step2 = Buffer.from(step1, "base64").toString("utf8");
    const step3 = Buffer.from(rot13(step2), "base64").toString("utf8");
    const parsed = JSON.parse(step3) as { o?: string };
    if (!parsed?.o) return null;
    const decoded = Buffer.from(parsed.o, "base64").toString("utf8").trim();
    return isSafeHttpsUrl(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

interface ResolvedDirectFile {
  url: string;
  label: string;
  sizeLabel?: string;
  detectedQuality?: string;
}

async function probeDirectVideoUrl(url: string): Promise<{ ok: boolean; sizeLabel?: string }> {
  if (!isSafeHttpsUrl(url)) return { ok: false };
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        "User-Agent": USER_AGENT,
        Range: "bytes=0-1023",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(4000),
    });
    if (res.status !== 200 && res.status !== 206) {
      return { ok: false };
    }
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/html") || ct.includes("application/json") || ct.includes("text/plain")) {
      return { ok: false };
    }
    const sizeLabel =
      formatSize(res.headers.get("content-range")) ||
      formatSize(res.headers.get("content-length")) ||
      undefined;
    try {
      await res.body?.cancel();
    } catch {
      // Ignore cancel error
    }
    return { ok: true, sizeLabel };
  } catch {
    return { ok: false };
  }
}

async function resolveHubCloudDirectLinks(hubcloudUrl: string): Promise<ResolvedDirectFile[]> {
  if (!isSafeHttpsUrl(hubcloudUrl)) return [];
  const cacheKey = `extra:hc:${hubcloudUrl}`;
  const cached = getCached<ResolvedDirectFile[]>(cacheKey);
  if (cached) return cached;

  try {
    const hcRes = await fetchText(hubcloudUrl, {}, 5500);
    if (!hcRes || hcRes.status !== 200) return [];

    const pageTitle = decodeHtmlEntities(
      hcRes.text.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ||
        hcRes.text.match(/class="card-header[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ||
        "",
    );
    const pageTitleClean = pageTitle.replace(/4khdhub(?:\.(?:com|lol|net|org))?/gi, " ");
    const detectedQuality = /\b2160p\b|\b4k\b|\buhd\b/i.test(pageTitleClean)
      ? "2160p"
      : /\b1080p\b/i.test(pageTitleClean)
        ? "1080p"
        : /\b720p\b/i.test(pageTitleClean)
          ? "720p"
          : /\b480p\b/i.test(pageTitleClean)
            ? "480p"
            : undefined;

    const genUrl =
      hcRes.text.match(/href="(https?:\/\/gamerxyt\.com\/hubcloud\.php[^"]+)"/i)?.[1] ||
      hcRes.text.match(/href="(https?:\/\/[^"]*hubcloud\.php[^"]+)"/i)?.[1] ||
      hcRes.text.match(/id="download"[^>]*href="(https?:\/\/[^"]+)"/i)?.[1] ||
      hcRes.text.match(/href="(https?:\/\/[^"]+)"[^>]*id="download"/i)?.[1];

    if (!genUrl || !isSafeHttpsUrl(genUrl)) return [];

    const gRes = await fetchText(genUrl, { Referer: hcRes.url }, 5500);
    if (!gRes || gRes.status !== 200) return [];

    const candidates: Array<{ url: string; label: string; priority: number }> = [];
    const seen = new Set<string>();

    for (const m of gRes.text.matchAll(/<a[^>]+href="(https:\/\/[^"]+)"[^>]*>([\s\S]{0,200}?)<\/a>/gi)) {
      let url = m[1].trim();
      const label = decodeHtmlEntities(m[2]);
      if (!label) continue;
      if (/idm|ida|vpn|telegram|tutorial|report|login|signup|create an account|winexch|tinyurl/i.test(`${label} ${url}`)) {
        continue;
      }
      if (!/download|fsl|pixel|server|10gbps|instant|buzz/i.test(label)) {
        continue;
      }

      // Convert PixelDrain share page -> direct playable video stream API URL
      const pdMatch = url.match(/https:\/\/pixeldrain\.[a-z]+\/u\/([a-zA-Z0-9]+)/i);
      if (pdMatch) {
        const host = new URL(url).hostname;
        url = `https://${host}/api/file/${pdMatch[1]}`;
      }

      if (!isSafeHttpsUrl(url) || seen.has(url)) continue;
      seen.add(url);

      let priority = 1;
      if (/workers\.dev/i.test(url)) priority = 4;
      else if (/pixeldrain\./i.test(url)) priority = 3;
      else if (/fsl|10gbps/i.test(label)) priority = 2;

      candidates.push({ url, label, priority });
    }

    candidates.sort((a, b) => b.priority - a.priority);

    const verified: ResolvedDirectFile[] = [];
    for (const cand of candidates.slice(0, 4)) {
      const probe = await probeDirectVideoUrl(cand.url);
      if (probe.ok) {
        verified.push({
          url: cand.url,
          label: cand.label,
          sizeLabel: probe.sizeLabel,
          detectedQuality,
        });
        // One verified fast mirror per HubCloud release is enough
        break;
      }
    }

    if (verified.length > 0) {
      setCached(cacheKey, verified, 10 * 60 * 1000);
    }
    return verified;
  } catch {
    return [];
  }
}

// ============================================================================
// 1. 4KHDHub (https://4khdhub.lol/) — Movies, Series & Anime (4K / Multi-Lang)
// ============================================================================

export async function scrape4kHdHubStreams(options: {
  titles: string[];
  year?: string;
  isMovie: boolean;
  season: number;
  episode: number;
}): Promise<StremioStream[]> {
  const { titles, year, isMovie, season, episode } = options;
  const queries = [...new Set(titles.map((t) => t.trim()).filter(Boolean))].slice(0, 2);
  if (queries.length === 0) return [];

  const cacheKey = `extra:4khdhub:${isMovie ? "m" : "s"}:${queries[0]}:${year || ""}:${season}:${episode}`;
  const cached = getCached<StremioStream[]>(cacheKey);
  if (cached) return cached;

  try {
    let bestPath: string | null = null;
    let bestScore = 0;

    for (const q of queries) {
      const searchRes = await fetchText(
        `${HDHUB_BASE}/?s=${encodeURIComponent(q)}`,
        { Referer: `${HDHUB_BASE}/` },
        5500,
      );
      if (!searchRes || searchRes.status !== 200) continue;

      const seenPaths = new Set<string>();
      const hrefMatches = [
        ...searchRes.text.matchAll(/href="(\/[a-z0-9-]+-(movie|series)-\d+\/?)"/gi),
      ];
      for (const m of hrefMatches) {
        const path = m[1].endsWith("/") ? m[1] : `${m[1]}/`;
        if (seenPaths.has(path)) continue;
        seenPaths.add(path);
        const kind = m[2].toLowerCase();
        if (isMovie && kind !== "movie") continue;
        if (!isMovie && kind !== "series") continue;
        const slugText = path
          .replace(/-(?:movie|series)-\d+\/?$/i, "")
          .replace(/^\//, "")
          .replace(/-/g, " ");
        const sc = scoreTitle(slugText, queries, year);
        if (sc > bestScore) {
          bestScore = sc;
          bestPath = path;
        }
      }
      if (bestScore >= 85) break;
    }

    if (!bestPath || bestScore < 55) return [];

    const detailUrl = `${HDHUB_BASE}${bestPath}`;
    const detailRes = await fetchText(detailUrl, { Referer: `${HDHUB_BASE}/` }, 6000);
    if (!detailRes || detailRes.status !== 200) return [];

    interface ReleaseCandidate {
      titleText: string;
      langText: string;
      sizeText?: string;
      quality: string;
      rank: number;
      hubcloudGmUrl: string;
    }

    const candidates: ReleaseCandidate[] = [];

    if (isMovie) {
      const cards = detailRes.text.split(/<div[^>]*class="[^"]*download-item[^"]*"/i).slice(1);
      for (const card of cards) {
        const headerHtml = card.match(/class="[^"]*download-header[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] || "";
        const headerText = decodeHtmlEntities(headerHtml);
        if (!headerText) continue;

        const gmLinks = [
          ...card.matchAll(/<a[^>]+href="(https:\/\/greenmotors\.[^"]+)"[^>]*>([\s\S]{0,700}?)<\/a>/gi),
        ];
        const hubCloudGm = gmLinks.find((l) => /hubcloud/i.test(l[2]))?.[1];
        if (!hubCloudGm) continue;

        const badgeTexts = [...card.matchAll(/<span[^>]*class="badge"[^>]*>([\s\S]*?)<\/span>/gi)].map((b) =>
          decodeHtmlEntities(b[1]),
        );
        const langBadge =
          badgeTexts.find((b) =>
            /hindi|english|tamil|telugu|korean|japanese|chinese|malayalam|kannada|bengali|multi|dual/i.test(b),
          ) || "";
        const sizeBadge = badgeTexts.find((b) => /\d+(?:\.\d+)?\s*(?:GB|MB)/i.test(b));
        const { quality, rank } = extractQualityRank(headerText);

        candidates.push({
          titleText: headerText,
          langText: langBadge,
          sizeText: sizeBadge,
          quality,
          rank,
          hubcloudGmUrl: hubCloudGm,
        });
      }
    } else {
      // Series & Anime: match episode-download-item strictly for SxxExx
      const padS = String(season).padStart(2, "0");
      const padE = String(episode).padStart(2, "0");
      const sxeRegex = new RegExp(`S0?${season}[ ._-]*E0?${episode}(?!\\d)`, "i");
      const sxeAltRegex = new RegExp(`S${padS}E${padE}(?!\\d)`, "i");
      const epOnlyRegex = new RegExp(`(?:Episode|Ep|E)[ ._-]*0?${episode}(?!\\d)`, "i");

      // Parse parent season blocks to capture language badges (e.g. "Hindi, English, Japanese")
      const blocks = detailRes.text.split(/<div[^>]*class="[^"]*episode-download-item[^"]*"/i);
      let currentLang = "";

      for (let i = 0; i < blocks.length; i += 1) {
        const chunk = blocks[i];
        if (i === 0) {
          const badges = [...chunk.matchAll(/<span[^>]*class="badge"[^>]*>([\s\S]*?)<\/span>/gi)].map((b) =>
            decodeHtmlEntities(b[1]),
          );
          const foundLang = badges
            .reverse()
            .find((b) => /hindi|english|tamil|telugu|korean|japanese|chinese|multi|dual/i.test(b));
          if (foundLang) currentLang = foundLang;
          continue;
        }

        const itemLangCheck = chunk.match(/<span[^>]*class="badge"[^>]*>([\s\S]*?)<\/span>/gi);
        const epTitle = decodeHtmlEntities(
          chunk.match(/class="[^"]*episode-file-title[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] || "",
        );
        const matched =
          sxeRegex.test(epTitle) ||
          sxeAltRegex.test(epTitle) ||
          (season === 1 && !/S0?[2-9]/i.test(epTitle) && epOnlyRegex.test(epTitle));

        if (matched) {
          const gmLinks = [
            ...chunk.matchAll(/<a[^>]+href="(https:\/\/greenmotors\.[^"]+)"[^>]*>([\s\S]{0,700}?)<\/a>/gi),
          ];
          const hubCloudGm = gmLinks.find((l) => /hubcloud/i.test(l[2]))?.[1] || gmLinks[0]?.[1];
          if (hubCloudGm) {
            const sizeBadge = decodeHtmlEntities(
              chunk.match(/class="[^"]*badge-size[^"]*"[^>]*>([\s\S]*?)<\/span>/i)?.[1] || "",
            );
            const { quality, rank } = extractQualityRank(epTitle);
            candidates.push({
              titleText: epTitle,
              langText: currentLang,
              sizeText: sizeBadge || undefined,
              quality,
              rank,
              hubcloudGmUrl: hubCloudGm,
            });
          }
        }

        if (itemLangCheck) {
          const tailBadges = itemLangCheck.map((raw) => decodeHtmlEntities(raw));
          const foundLang = tailBadges
            .reverse()
            .find((b) => /hindi|english|tamil|telugu|korean|japanese|chinese|multi|dual/i.test(b));
          if (foundLang) currentLang = foundLang;
        }
      }
    }

    if (candidates.length === 0) return [];

    // Prioritize Hindi/Multi first, then highest quality (2160p -> 1080p -> 720p), pick up to 4 distinct tiers
    candidates.sort((a, b) => {
      const aHindi = /hindi/i.test(`${a.langText} ${a.titleText}`) ? 1 : 0;
      const bHindi = /hindi/i.test(`${b.langText} ${b.titleText}`) ? 1 : 0;
      if (a.rank !== b.rank) return b.rank - a.rank;
      return bHindi - aHindi;
    });

    const chosen: ReleaseCandidate[] = [];
    const perQualityCount = new Map<string, number>();
    for (const c of candidates) {
      const count = perQualityCount.get(c.quality) || 0;
      if (c.quality === "2160p" && count >= 2) continue;
      if (c.quality !== "2160p" && count >= 1) continue;
      perQualityCount.set(c.quality, count + 1);
      chosen.push(c);
      if (chosen.length >= 4) break;
    }

    const resolved = await Promise.all(
      chosen.map(async (c): Promise<StremioStream | null> => {
        const hcUrl = await decodeGreenMotorsUrl(c.hubcloudGmUrl, detailUrl);
        if (!hcUrl) return null;
        const files = await resolveHubCloudDirectLinks(hcUrl);
        const file = files[0];
        if (!file) return null;

        const isHdr = /DV|HDR/i.test(c.titleText);
        const isHindi = /hindi/i.test(`${c.langText} ${c.titleText}`);
        const tag = `${c.quality}${isHdr ? " HDR" : ""}${isHindi ? " · Hindi" : ""}`;
        const metaParts = [
          c.langText || (isHindi ? "Hindi / Multi" : "Multi-Audio"),
          file.sizeLabel || c.sizeText,
          /REMUX/i.test(c.titleText)
            ? "REMUX"
            : /BluRay/i.test(c.titleText)
              ? "BluRay"
              : /WEB-DL/i.test(c.titleText)
                ? "WEB-DL"
                : undefined,
        ].filter(Boolean);

        return {
          name: `4KHDHub\n${tag}`,
          title: `4KHDHub · ${c.quality}${isHdr ? " DV/HDR" : ""} (${metaParts.join(" · ")})`,
          url: file.url,
          behaviorHints: {
            notWebReady: true,
            bingeGroup: `4khdhub-${c.quality.toLowerCase()}`,
          },
        } satisfies StremioStream;
      }),
    );

    const out = resolved.filter((s): s is StremioStream => Boolean(s));
    if (out.length > 0) {
      setCached(cacheKey, out, 10 * 60 * 1000);
    }
    return out;
  } catch {
    return [];
  }
}

// ============================================================================
// 2. KDramaSmaza (https://kdramasmaza.net/) — Hindi & Multi-Lang K-Dramas Only
// ============================================================================

export async function scrapeKDramaSmazaStreams(options: {
  titles: string[];
  year?: string;
  season: number;
  episode: number;
}): Promise<StremioStream[]> {
  const { titles, year, season, episode } = options;
  const queries = [...new Set(titles.map((t) => t.trim()).filter(Boolean))].slice(0, 2);
  if (queries.length === 0) return [];

  const cacheKey = `extra:kdrama:${queries[0]}:s${season}e${episode}`;
  const cached = getCached<StremioStream[]>(cacheKey);
  if (cached) return cached;

  try {
    interface Hit {
      url: string;
      title: string;
      score: number;
    }
    const hits: Hit[] = [];

    for (const q of queries) {
      const searchRes = await fetchText(
        `${KDRAMASMAZA_BASE}/?s=${encodeURIComponent(q)}`,
        { Referer: `${KDRAMASMAZA_BASE}/` },
        5500,
      );
      if (!searchRes || searchRes.status !== 200) continue;

      const articles = searchRes.text.split(/<article\b/i).slice(1);
      for (const block of articles) {
        const card = block.slice(0, Math.min(block.length, block.search(/<\/article>/i) === -1 ? 2500 : block.search(/<\/article>/i)));
        const href = card.match(/href="(https:\/\/kdramasmaza\.net\/[^"]+)"/i)?.[1];
        const title = decodeHtmlEntities(
          card.match(/<(?:h2|h3)[^>]*>([\s\S]*?)<\/(?:h2|h3)>/i)?.[1] || "",
        );
        if (!href || !title) continue;
        // Skip roundup/listicle posts
        if (/top\s+\d+\s+|how-to-download|how to download|best korean/i.test(`${title} ${href}`)) {
          continue;
        }
        let sc = scoreTitle(title, queries, year);
        // Bonus if season matches explicitly
        const seasonInPage = `${title} ${href}`.match(/(?:season[- ]?0?|s0?)(\d+)/i);
        if (seasonInPage) {
          const pSeason = Number.parseInt(seasonInPage[1], 10);
          if (pSeason === season) sc += 15;
          else sc -= 25;
        } else if (season > 1) {
          sc -= 20;
        }
        if (/hindi|urdu/i.test(`${title} ${href}`)) sc += 6;
        if (sc >= 58) hits.push({ url: href, title, score: sc });
      }
      if (hits.some((h) => h.score >= 95)) break;
    }

    if (hits.length === 0) return [];
    hits.sort((a, b) => b.score - a.score);
    const best = hits[0];

    const detailRes = await fetchText(best.url, { Referer: `${KDRAMASMAZA_BASE}/` }, 6000);
    if (!detailRes || detailRes.status !== 200) return [];

    // Locate Episode-Wise archive links (1080p / 720p / 480p) on kdramasmaza.com.pk or similar
    const qualityArchives: Array<{ quality: string; rank: number; url: string }> = [];
    const seenArch = new Set<string>();
    const dlSection =
      detailRes.text.match(/<section[^>]*class="[^"]*dl[^"]*"[\s\S]*?<\/section>/i)?.[0] ||
      detailRes.text;

    for (const m of dlSection.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)) {
      const liHtml = m[1];
      const liText = decodeHtmlEntities(liHtml);
      if (/zip/i.test(liText)) continue;
      const href = liHtml.match(/href="(https:\/\/[^"]+)"/i)?.[1];
      if (!href || !isSafeHttpsUrl(href) || seenArch.has(href)) continue;
      const { quality, rank } = extractQualityRank(liText);
      if (rank >= 1) {
        seenArch.add(href);
        qualityArchives.push({ quality, rank, url: href });
      }
    }

    // Fallback: direct archive links matching kdramasmaza.*/archives/
    if (qualityArchives.length === 0) {
      for (const m of dlSection.matchAll(/href="(https:\/\/kdramasmaza\.[a-z.]+\/archives\/\d+)"/gi)) {
        const href = m[1];
        if (seenArch.has(href)) continue;
        seenArch.add(href);
        qualityArchives.push({ quality: "HD", rank: 2, url: href });
      }
    }

    qualityArchives.sort((a, b) => b.rank - a.rank);

    const epPatterns = [
      new RegExp(`^Episode\\s*0?${episode}(?!\\d)`, "i"),
      new RegExp(`^Ep\\s*0?${episode}(?!\\d)`, "i"),
    ];

    const resolved = await Promise.all(
      qualityArchives.slice(0, 3).map(async (arch): Promise<StremioStream | null> => {
        const archRes = await fetchText(arch.url, { Referer: best.url }, 5500);
        if (!archRes || archRes.status !== 200) return null;

        const epBlocks = archRes.text.split(/<h[23][^>]*>\s*((?:Episode|Ep)\s*\d+[^<]*)<\/h[23]>/i);
        let hubCloudUrl: string | undefined;

        for (let i = 1; i < epBlocks.length; i += 2) {
          const heading = decodeHtmlEntities(epBlocks[i] || "");
          if (epPatterns.some((rx) => rx.test(heading))) {
            const body = epBlocks[i + 1] || "";
            hubCloudUrl = body.match(/href="(https:\/\/[^"]*hubcloud[^"]+)"/i)?.[1];
            break;
          }
        }

        if (!hubCloudUrl) return null;
        const files = await resolveHubCloudDirectLinks(hubCloudUrl);
        const file = files[0];
        if (!file) return null;

        const isHindi = /hindi|urdu/i.test(`${best.title} ${best.url}`);
        const langLabel = isHindi ? "Hindi Dub" : "Multi-Lang";
        const qLabel = file.detectedQuality || arch.quality;
        return {
          name: `KDramaSmaza\n${qLabel} ${langLabel}`,
          title: `KDramaSmaza · ${best.title} (${qLabel} · ${langLabel}${file.sizeLabel ? ` · ${file.sizeLabel}` : ""})`,
          url: file.url,
          behaviorHints: {
            notWebReady: false,
            bingeGroup: `kdramasmaza-${qLabel.toLowerCase()}`,
          },
        } satisfies StremioStream;
      }),
    );

    const out = resolved.filter((s): s is StremioStream => Boolean(s));
    if (out.length > 0) {
      setCached(cacheKey, out, 10 * 60 * 1000);
    }
    return out;
  } catch {
    return [];
  }
}

export async function fetch4kHdHubWithDeadline(options: {
  titles: string[];
  year?: string;
  isMovie: boolean;
  season: number;
  episode: number;
}): Promise<StremioStream[]> {
  return withDeadline(scrape4kHdHubStreams(options), 10500, []);
}

export async function fetchKDramaSmazaWithDeadline(options: {
  titles: string[];
  year?: string;
  season: number;
  episode: number;
}): Promise<StremioStream[]> {
  return withDeadline(scrapeKDramaSmazaStreams(options), 10500, []);
}
