import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import express from "express";
import type { Request, Response } from "express";
import { getRequestOrigin, wantsManifestJson } from "../addon/stremio.ts";
import type { MediaType, StremioManifest } from "../addon/types.ts";
import {
  fetchCinejoyCatalog,
  fetchCinejoyMeta,
  fetchCinejoyStreams,
  proxyCinejoyHlsAsset,
  verifyCinejoyProxyUrl,
  type CinejoyProxyAssetResult,
} from "./client.ts";
import { CINEJOY_MOVIE_GENRES, CINEJOY_SERIES_GENRES } from "./genres.ts";

export function buildCinejoyManifest(origin: string): StremioManifest {
  const buildMovieExtras = (includeSearch: boolean) => [
    {
      name: "genre",
      isRequired: false,
      options: CINEJOY_MOVIE_GENRES,
      optionsLimit: 1,
    },
    { name: "skip", isRequired: false },
    ...(includeSearch ? [{ name: "search", isRequired: false }] : []),
  ];

  const buildSeriesExtras = (includeSearch: boolean) => [
    {
      name: "genre",
      isRequired: false,
      options: CINEJOY_SERIES_GENRES,
      optionsLimit: 1,
    },
    { name: "skip", isRequired: false },
    ...(includeSearch ? [{ name: "search", isRequired: false }] : []),
  ];

  return {
    id: "com.cinejoy.stremio.addon",
    version: "1.0.0",
    name: "CineJoy",
    description:
      "Fast multi-server 4K/1080p HLS streams, subtitles, catalogs, posters, and full series metadata powered by cinejoy.pk.",
    logo: `${origin}/cinejoy/logo.svg`,
    resources: [
      "catalog",
      {
        name: "meta",
        types: ["movie", "series"],
        idPrefixes: ["cinejoy:", "tmdb:", "tt"],
      },
      {
        name: "stream",
        types: ["movie", "series"],
        idPrefixes: ["cinejoy:", "tmdb:", "tt"],
      },
    ],
    types: ["movie", "series"],
    idPrefixes: ["cinejoy:", "tmdb:", "tt"],
    catalogs: [
      {
        type: "movie",
        id: "cinejoy-trending-movies",
        name: "CineJoy Trending",
        extra: buildMovieExtras(true),
      },
      {
        type: "movie",
        id: "cinejoy-popular-movies",
        name: "CineJoy Popular",
        extra: buildMovieExtras(false),
      },
      {
        type: "movie",
        id: "cinejoy-top-rated-movies",
        name: "CineJoy Top Rated",
        extra: buildMovieExtras(false),
      },
      {
        type: "movie",
        id: "cinejoy-now-playing-movies",
        name: "CineJoy Now Playing",
        extra: buildMovieExtras(false),
      },
      {
        type: "series",
        id: "cinejoy-trending-series",
        name: "CineJoy Trending",
        extra: buildSeriesExtras(true),
      },
      {
        type: "series",
        id: "cinejoy-popular-series",
        name: "CineJoy Popular",
        extra: buildSeriesExtras(false),
      },
      {
        type: "series",
        id: "cinejoy-top-rated-series",
        name: "CineJoy Top Rated",
        extra: buildSeriesExtras(false),
      },
      {
        type: "series",
        id: "cinejoy-on-air-series",
        name: "CineJoy On The Air",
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
  proxied: CinejoyProxyAssetResult,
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
  if (proxied.bodyBuffer) {
    res.send(proxied.bodyBuffer);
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

export function createCinejoyRouter() {
  const router = express.Router();

  // Brand SVG logo for CineJoy Stremio manifest
  router.get("/logo.svg", (_req, res) => {
    applyStremioCors(res);
    res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.send(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">` +
        `<rect width="256" height="256" rx="48" fill="#090D16"/>` +
        `<rect x="16" y="16" width="224" height="224" rx="36" fill="none" stroke="#95FF50" stroke-width="6"/>` +
        `<path d="M92 74l94 54-94 54V74z" fill="#95FF50"/>` +
        `<circle cx="72" cy="128" r="10" fill="#F8FAFC"/>` +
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

  // Manifest (also serve JSON on "/cinejoy" and "/cinejoy/" for non-browser addon clients like Nuvio/Stremio)
  const sendManifest = (req: Request, res: Response) => {
    applyStremioCors(res);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(buildCinejoyManifest(getRequestOrigin(req)));
  };

  router.get(["/manifest.json", "/manifest.json/"], sendManifest);
  router.get(["/", ""], (req, res, next) => {
    if (wantsManifestJson(req)) {
      sendManifest(req, res);
      return;
    }
    next();
  });

  // Catalog handler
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
    const metas = await fetchCinejoyCatalog({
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

    const meta = await fetchCinejoyMeta(type, rawId);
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
    const streams = await fetchCinejoyStreams(type, rawId, origin);
    res.setHeader("Cache-Control", "public, max-age=120");
    res.json({ streams });
  });

  // HMAC-signed HLS, fMP4, PNG/WEBP-TS, key, and VTT subtitle proxy
  const handleHlsProxy = async (req: Request, res: Response) => {
    applyStremioCors(res);
    const rawUrl = typeof req.query.u === "string" ? req.query.u : "";
    const sig = typeof req.query.s === "string" ? req.query.s : "";
    const parsed = verifyCinejoyProxyUrl(rawUrl, sig);
    if (!parsed) {
      res.status(400).json({ error: "Invalid or unauthorized CineJoy stream token." });
      return;
    }

    try {
      const origin = getRequestOrigin(req);
      const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
      const method = req.method === "HEAD" ? "HEAD" : "GET";
      const proxied = await proxyCinejoyHlsAsset(parsed, origin, req.path, rangeHeader, method);
      sendProxyResult(res, proxied, method);
    } catch {
      res.status(502).json({ error: "Upstream CineJoy stream unavailable." });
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
      "/proxy/hls/key.bin",
    ],
    (req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        next();
        return;
      }
      void handleHlsProxy(req, res);
    },
  );

  return router;
}
