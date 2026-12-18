import express from "express";
import type { Request, Response } from "express";
import {
  fetchSevenShowsCatalog,
  fetchSevenShowsMeta,
  fetchSevenShowsStreams,
  getSevenShowsBaseUrl,
  isAllowedProxyUrl,
  MOVIE_GENRES,
  proxyPunkflixAsset,
  SERIES_GENRES,
} from "./client.ts";
import type { MediaType, StremioManifest } from "./types.ts";

export function getRequestOrigin(req: Request): string {
  const configured = process.env.APP_URL?.trim();
  if (configured && configured.startsWith("http")) {
    return configured.replace(/\/+$/, "");
  }
  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || req.protocol || "http";
  const host = (req.headers["x-forwarded-host"] as string)?.split(",")[0]?.trim() || req.get("host") || "localhost:3000";
  return `${proto}://${host}`;
}

export function buildManifest(origin: string): StremioManifest {
  return {
    id: "com.7shows.stremio.addon",
    version: "1.0.0",
    name: "7Shows",
    description:
      "Movies & TV series catalogs, posters, episode metadata, and live HLS/Direct playback from 7shows.st.",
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
        extra: [
          { name: "genre", options: Object.keys(MOVIE_GENRES) },
          { name: "skip" },
          { name: "search" },
        ],
      },
      {
        type: "movie",
        id: "7shows-popular-movies",
        name: "7Shows Popular",
        extra: [
          { name: "genre", options: Object.keys(MOVIE_GENRES) },
          { name: "skip" },
        ],
      },
      {
        type: "series",
        id: "7shows-trending-series",
        name: "7Shows Trending",
        extra: [
          { name: "genre", options: Object.keys(SERIES_GENRES) },
          { name: "skip" },
          { name: "search" },
        ],
      },
      {
        type: "series",
        id: "7shows-popular-series",
        name: "7Shows Popular",
        extra: [
          { name: "genre", options: Object.keys(SERIES_GENRES) },
          { name: "skip" },
        ],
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
}

function normalizeType(raw: string): MediaType | null {
  if (raw === "movie" || raw === "series") return raw;
  return null;
}

export function createStremioRouter() {
  const router = express.Router();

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

  router.options(["/manifest.json", "/catalog/*", "/meta/*", "/stream/*", "/proxy/hls"], (_req, res) => {
    applyStremioCors(res);
    res.status(204).end();
  });

  router.get("/manifest.json", (req, res) => {
    applyStremioCors(res);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(buildManifest(getRequestOrigin(req)));
  });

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

  router.get("/proxy/hls", async (req, res) => {
    applyStremioCors(res);
    const rawUrl = typeof req.query.u === "string" ? req.query.u : "";
    const parsed = isAllowedProxyUrl(rawUrl);
    if (!parsed) {
      res.status(400).json({ error: "Invalid or disallowed stream host." });
      return;
    }

    try {
      const origin = getRequestOrigin(req);
      const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
      const proxied = await proxyPunkflixAsset(parsed, origin, rangeHeader);

      res.status(proxied.status);
      res.setHeader("Content-Type", proxied.contentType);
      for (const [k, v] of Object.entries(proxied.headers)) {
        res.setHeader(k, v);
      }
      if (typeof proxied.body === "string") {
        res.send(proxied.body);
      } else {
        res.send(Buffer.from(proxied.body));
      }
    } catch {
      res.status(502).json({ error: "Upstream stream unavailable." });
    }
  });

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
