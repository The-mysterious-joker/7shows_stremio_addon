import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import express from "express";
import type { Request, Response } from "express";
import {
  fetchSevenShowsCatalog,
  fetchSevenShowsMeta,
  fetchSevenShowsStreams,
  getSevenShowsBaseUrl,
  isAllowedProxyUrl,
  proxyCinezoDashManifest,
  proxyCinezoDashSegment,
  proxyPunkflixAsset,
} from "./client.ts";
import { MOVIE_GENRES, SERIES_GENRES } from "./genres.ts";
import type { MediaType, StremioManifest } from "./types.ts";

export function getRequestOrigin(req: Request): string {
  const fwdHost = (req.headers["x-forwarded-host"] as string)?.split(",")[0]?.trim();
  const host = fwdHost || req.get("host");
  if (host) {
    const isLocal =
      host.startsWith("localhost") ||
      host.startsWith("127.0.0.1") ||
      host.startsWith("[::1]");
    const fwdProto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim();
    // Always enforce HTTPS on non-local public hosts so Android/iOS/Stremio Web never block streams as cleartext HTTP
    const proto = isLocal ? fwdProto || "http" : "https";
    return `${proto}://${host}`;
  }

  const configured = process.env.APP_URL?.trim();
  if (configured && configured.startsWith("http") && !configured.includes("MY_APP_URL")) {
    return configured.replace(/\/+$/, "");
  }
  return "http://localhost:3000";
}

export function wantsManifestJson(req: Request): boolean {
  if (req.query.format === "json" || req.query.manifest === "1") return true;
  const secFetchDest = String(req.headers["sec-fetch-dest"] || "").toLowerCase();
  if (secFetchDest === "document") return false;
  const accept = String(req.headers.accept || "").toLowerCase();
  if (accept.includes("application/json")) return true;
  if (!accept.includes("text/html")) return true;
  return false;
}

export function buildManifest(origin: string): StremioManifest {
  const buildMovieExtras = (includeSearch: boolean) => [
    {
      name: "genre",
      isRequired: false,
      options: MOVIE_GENRES,
      optionsLimit: 1,
    },
    { name: "skip", isRequired: false },
    ...(includeSearch ? [{ name: "search", isRequired: false }] : []),
  ];

  const buildSeriesExtras = (includeSearch: boolean) => [
    {
      name: "genre",
      isRequired: false,
      options: SERIES_GENRES,
      optionsLimit: 1,
    },
    { name: "skip", isRequired: false },
    ...(includeSearch ? [{ name: "search", isRequired: false }] : []),
  ];

  return {
    id: "com.7shows.stremio.addon",
    version: "1.2.0",
    name: "7Shows",
    description:
      "Movies & TV series catalogs, posters, episode metadata, 25+ movie genres & 21+ series genres, and multi-server HLS/DASH/Direct playback from 7shows.st.",
    logo: `${origin}/logo.svg`,
    resources: [
      "catalog",
      {
        name: "meta",
        types: ["movie", "series"],
        idPrefixes: ["7shows:", "tmdb:", "tt"],
      },
      {
        name: "stream",
        types: ["movie", "series"],
        idPrefixes: ["7shows:", "tmdb:", "tt"],
      },
    ],
    types: ["movie", "series"],
    idPrefixes: ["7shows:", "tmdb:", "tt"],
    catalogs: [
      {
        type: "movie",
        id: "7shows-trending-movies",
        name: "7Shows Trending",
        extra: buildMovieExtras(true),
      },
      {
        type: "movie",
        id: "7shows-popular-movies",
        name: "7Shows Popular",
        extra: buildMovieExtras(false),
      },
      {
        type: "movie",
        id: "7shows-top-rated-movies",
        name: "7Shows Top Rated",
        extra: buildMovieExtras(false),
      },
      {
        type: "movie",
        id: "7shows-now-playing-movies",
        name: "7Shows Now Playing",
        extra: buildMovieExtras(false),
      },
      {
        type: "series",
        id: "7shows-trending-series",
        name: "7Shows Trending",
        extra: buildSeriesExtras(true),
      },
      {
        type: "series",
        id: "7shows-popular-series",
        name: "7Shows Popular",
        extra: buildSeriesExtras(false),
      },
      {
        type: "series",
        id: "7shows-top-rated-series",
        name: "7Shows Top Rated",
        extra: buildSeriesExtras(false),
      },
      {
        type: "series",
        id: "7shows-on-air-series",
        name: "7Shows On The Air",
        extra: buildSeriesExtras(false),
      },
    ],
    behaviorHints: {
      adult: false,
      p2p: false,
    },
  };
}

function parseExtraString(extraRaw?: string): Record<string, string> {
  if (!extraRaw) return {};
  const cleaned = extraRaw.replace(/\.json$/i, "");
  const out: Record<string, string> = {};
  for (const part of cleaned.split("&")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = decodeURIComponent(part.slice(0, eq));
    const v = decodeURIComponent(part.slice(eq + 1));
    if (k) out[k] = v;
  }
  return out;
}

function applyStremioCors(res: Response) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
}

function normalizeType(raw: string): MediaType | null {
  if (raw === "movie" || raw === "series") return raw;
  return null;
}

function sendProxyResult(
  res: Response,
  proxied: Awaited<ReturnType<typeof proxyPunkflixAsset>>,
  method: "GET" | "HEAD",
) {
  res.status(proxied.status);
  res.setHeader("Content-Type", proxied.contentType);
  for (const [k, v] of Object.entries(proxied.headers)) {
    res.setHeader(k, v);
  }
  if (method === "HEAD") {
    res.end();
    return;
  }
  if (typeof proxied.bodyText === "string") {
    res.send(proxied.bodyText);
    return;
  }
  if (proxied.bodyStream) {
    const nodeStream = Readable.fromWeb(proxied.bodyStream as unknown as NodeWebReadableStream);
    nodeStream.on("error", () => {
      if (!res.headersSent) res.status(502);
      res.end();
    });
    nodeStream.pipe(res);
    return;
  }
  res.end();
}

export function createStremioRouter() {
  const router = express.Router();

  // Brand SVG logo for Stremio addon manifest
  router.get("/logo.svg", (_req, res) => {
    applyStremioCors(res);
    res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.send(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">` +
        `<rect width="256" height="256" rx="48" fill="#0F172A"/>` +
        `<rect x="16" y="16" width="224" height="224" rx="36" fill="none" stroke="#E11D48" stroke-width="6"/>` +
        `<path d="M72 78h112l-58 106H88l46-78H72z" fill="#E11D48"/>` +
        `<circle cx="176" cy="170" r="14" fill="#F8FAFC"/>` +
        `</svg>`,
    );
  });

  // Stremio CORS preflight
  router.options(
    ["/manifest.json", "/catalog/*", "/meta/*", "/stream/*", "/proxy/*"],
    (_req, res) => {
      applyStremioCors(res);
      res.status(204).end();
    },
  );

  // Manifest (also serve JSON on "/" when requested by non-browser addon clients like Nuvio/Stremio)
  const sendManifest = (req: Request, res: Response) => {
    applyStremioCors(res);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(buildManifest(getRequestOrigin(req)));
  };

  router.get(["/manifest.json", "/manifest.json/"], sendManifest);
  router.get("/", (req, res, next) => {
    if (wantsManifestJson(req)) {
      sendManifest(req, res);
      return;
    }
    next();
  });

  // Catalog handler (supports /catalog/:type/:id.json and /catalog/:type/:id/:extra.json)
  const handleCatalog = async (req: Request, res: Response) => {
    applyStremioCors(res);
    const type = normalizeType(req.params.type);
    const catalogId = req.params.id?.replace(/\.json$/i, "");
    if (!type || !catalogId) {
      res.status(400).json({ metas: [] });
      return;
    }

    const extra = {
      ...parseExtraString(req.params.extra),
      ...(typeof req.query.search === "string" ? { search: req.query.search } : {}),
      ...(typeof req.query.genre === "string" ? { genre: req.query.genre } : {}),
      ...(typeof req.query.skip === "string" ? { skip: req.query.skip } : {}),
    };

    const skip = extra.skip ? Number.parseInt(extra.skip, 10) || 0 : 0;
    const metas = await fetchSevenShowsCatalog({
      type,
      catalogId,
      skip,
      genre: extra.genre,
      search: extra.search,
    });

    res.setHeader("Cache-Control", "public, max-age=300");
    res.json({ metas });
  };

  router.get("/catalog/:type/:id.json", handleCatalog);
  router.get("/catalog/:type/:id/:extra.json", handleCatalog);

  // Meta handler
  router.get("/meta/:type/:id.json", async (req, res) => {
    applyStremioCors(res);
    const type = normalizeType(req.params.type);
    const rawId = req.params.id?.replace(/\.json$/i, "");
    if (!type || !rawId) {
      res.status(404).json({ meta: null });
      return;
    }

    const meta = await fetchSevenShowsMeta(type, rawId);
    if (!meta) {
      res.status(404).json({ meta: null });
      return;
    }

    res.setHeader("Cache-Control", "public, max-age=600");
    res.json({ meta });
  });

  // Stream handler
  router.get("/stream/:type/:id.json", async (req, res) => {
    applyStremioCors(res);
    const type = normalizeType(req.params.type);
    const rawId = req.params.id?.replace(/\.json$/i, "");
    if (!type || !rawId) {
      res.status(400).json({ streams: [] });
      return;
    }

    const origin = getRequestOrigin(req);
    const streams = await fetchSevenShowsStreams(type, rawId, origin);
    res.setHeader("Cache-Control", "public, max-age=120");
    res.json({ streams });
  });

  // Allowlisted HLS, segment, and VTT subtitle proxy for Punkflix CDN
  const handleHlsProxy = async (req: Request, res: Response) => {
    applyStremioCors(res);
    const rawUrl = typeof req.query.u === "string" ? req.query.u : "";
    const parsed = isAllowedProxyUrl(rawUrl, "hls");
    if (!parsed) {
      res.status(400).json({ error: "Invalid or disallowed stream host." });
      return;
    }

    try {
      const origin = getRequestOrigin(req);
      const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
      const method = req.method === "HEAD" ? "HEAD" : "GET";
      const proxied = await proxyPunkflixAsset(parsed, origin, rangeHeader, method);
      sendProxyResult(res, proxied, method);
    } catch {
      res.status(502).json({ error: "Upstream stream unavailable." });
    }
  };

  router.all(
    [
      "/proxy/hls",
      "/proxy/hls/master.m3u8",
      "/proxy/hls/playlist.m3u8",
      "/proxy/hls/segment.mp4",
      "/proxy/hls/segment.ts",
      "/proxy/hls/sub.vtt",
    ],
    (req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        next();
        return;
      }
      void handleHlsProxy(req, res);
    },
  );

  // Allowlisted Cinezo DASH MPD proxy
  router.all("/proxy/dash/manifest.mpd", async (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      next();
      return;
    }
    applyStremioCors(res);
    const rawUrl = typeof req.query.u === "string" ? req.query.u : "";
    const parsed = isAllowedProxyUrl(rawUrl, "dash");
    if (!parsed) {
      res.status(400).json({ error: "Invalid or disallowed DASH host." });
      return;
    }

    try {
      const origin = getRequestOrigin(req);
      const method = req.method === "HEAD" ? "HEAD" : "GET";
      const proxied = await proxyCinezoDashManifest(parsed, origin, method);
      sendProxyResult(res, proxied, method);
    } catch {
      res.status(502).json({ error: "Upstream DASH manifest unavailable." });
    }
  });

  // Allowlisted Cinezo DASH segment proxy
  router.all("/proxy/dash/seg/:base/*", async (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      next();
      return;
    }
    applyStremioCors(res);
    const encodedBase = req.params.base || "";
    const segmentFile = (req.params as Record<string, string>)["0"] || "";
    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
    const method = req.method === "HEAD" ? "HEAD" : "GET";

    try {
      const proxied = await proxyCinezoDashSegment(encodedBase, segmentFile, rangeHeader, method);
      if (!proxied) {
        res.status(400).json({ error: "Invalid or disallowed DASH segment." });
        return;
      }
      sendProxyResult(res, proxied, method);
    } catch {
      res.status(502).json({ error: "Upstream DASH segment unavailable." });
    }
  });

  // Inspector API for the web dashboard
  router.get("/api/addon-status", async (req, res) => {
    const origin = getRequestOrigin(req);
    const baseUrl = getSevenShowsBaseUrl();
    const manifest = buildManifest(origin);

    let upstreamReachable = false;
    let latencyMs = 0;
    const t0 = Date.now();
    try {
      const probe = await fetch(`${baseUrl}/api/tmdb?path=/movie/popular&page=1`, {
        headers: { Referer: `${baseUrl}/` },
        signal: AbortSignal.timeout(4000),
      });
      upstreamReachable = probe.ok;
      latencyMs = Date.now() - t0;
    } catch {
      latencyMs = Date.now() - t0;
    }

    res.json({
      origin,
      manifestUrl: `${origin}/manifest.json`,
      stremioInstallUrl: `stremio://${origin.replace(/^https?:\/\//, "")}/manifest.json`,
      stremioWebUrl: `https://web.stremio.com/#/addons?addon=${encodeURIComponent(`${origin}/manifest.json`)}`,
      upstreamBaseUrl: baseUrl,
      upstreamReachable,
      latencyMs,
      manifest,
    });
  });

  return router;
}
