import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import express from "express";
import type { Request, Response } from "express";
import { fetchSevenShowsStreams } from "../addon/client.ts";
import { getRequestOrigin, wantsManifestJson } from "../addon/stremio.ts";
import type { MediaType, StremioManifest, StremioStream } from "../addon/types.ts";
import { fetchCinejoyStreams } from "../cinejoy/client.ts";
import {
  extractAniListNumericId,
  fetchAniListCatalog,
  fetchAniListMeta,
  inferSeasonFromAnimeTitle,
  resolveAniListStreamTarget,
} from "./anilist.ts";
import {
  fetchAllAnimeStreams,
  proxyUltimateHlsAsset,
  verifyUltimateProxyUrl,
  type UltimateProxyAssetResult,
} from "./animeScrapers.ts";
import {
  fetch4kHdHubWithDeadline,
  fetchKDramaSmazaWithDeadline,
} from "./extraScrapers.ts";
import {
  ULTIMATE_ANIME_GENRES,
  ULTIMATE_MOVIE_GENRES,
  ULTIMATE_SERIES_GENRES,
} from "./genres.ts";
import {
  fetchUltimateTmdbCatalog,
  fetchUltimateTmdbMeta,
  resolveUltimateTmdbContext,
} from "./tmdb.ts";

export function buildUltimateManifest(origin: string): StremioManifest {
  const buildExtras = (genres: string[], includeSearch: boolean) => [
    {
      name: "genre",
      isRequired: false,
      options: genres,
      optionsLimit: 1,
    },
    { name: "skip", isRequired: false },
    ...(includeSearch ? [{ name: "search", isRequired: false }] : []),
  ];

  return {
    id: "com.cineverse.ultimate.addon",
    version: "1.0.0",
    name: "Ultimate Hub (TMDB + AniList)",
    description:
      "All-in-one TMDB (30+ genres + Netflix/HBO Max/Disney+/Prime/Apple TV+), AniList Anime (35 genres), Hindi Anime (AnimeSalt 1080p + Blakite), Sub/Dub Anime (Gogoanime + Anikoto), 4KHDHub (4K Multi-Lang), KDramaSmaza (Hindi K-Dramas), and CineJoy + 7Shows.",
    logo: `${origin}/ultimate/logo.svg`,
    resources: [
      "catalog",
      {
        name: "meta",
        types: ["movie", "series", "anime"],
        idPrefixes: ["ultimate:", "tmdb:", "anilist:", "cinejoy:", "7shows:", "tt"],
      },
      {
        name: "stream",
        types: ["movie", "series", "anime"],
        idPrefixes: ["ultimate:", "tmdb:", "anilist:", "cinejoy:", "7shows:", "tt"],
      },
    ],
    types: ["movie", "series", "anime"],
    idPrefixes: ["ultimate:", "tmdb:", "anilist:", "cinejoy:", "7shows:", "tt"],
    catalogs: [
      // TMDB Movies (35 genres)
      {
        type: "movie",
        id: "ultimate-tmdb-trending-movies",
        name: "TMDB Trending Movies",
        extra: buildExtras(ULTIMATE_MOVIE_GENRES, true),
      },
      {
        type: "movie",
        id: "ultimate-tmdb-popular-movies",
        name: "TMDB Popular Movies",
        extra: buildExtras(ULTIMATE_MOVIE_GENRES, false),
      },
      {
        type: "movie",
        id: "ultimate-tmdb-top-rated-movies",
        name: "TMDB Top Rated Movies",
        extra: buildExtras(ULTIMATE_MOVIE_GENRES, false),
      },
      {
        type: "movie",
        id: "ultimate-tmdb-now-playing-movies",
        name: "TMDB Now Playing",
        extra: buildExtras(ULTIMATE_MOVIE_GENRES, false),
      },
      // TMDB Series (33 genres)
      {
        type: "series",
        id: "ultimate-tmdb-trending-series",
        name: "TMDB Trending Series",
        extra: buildExtras(ULTIMATE_SERIES_GENRES, true),
      },
      {
        type: "series",
        id: "ultimate-tmdb-popular-series",
        name: "TMDB Popular Series",
        extra: buildExtras(ULTIMATE_SERIES_GENRES, false),
      },
      {
        type: "series",
        id: "ultimate-tmdb-top-rated-series",
        name: "TMDB Top Rated Series",
        extra: buildExtras(ULTIMATE_SERIES_GENRES, false),
      },
      {
        type: "series",
        id: "ultimate-tmdb-on-air-series",
        name: "TMDB On The Air",
        extra: buildExtras(ULTIMATE_SERIES_GENRES, false),
      },
      // K-Dramas (Hindi & Multi-Lang via KDramaSmaza + 4KHDHub)
      {
        type: "series",
        id: "ultimate-tmdb-kdramas",
        name: "K-Dramas (Hindi / Multi)",
        extra: [{ name: "skip", isRequired: false }],
      },
      // Streaming Platform Catalogs
      {
        type: "movie",
        id: "ultimate-tmdb-netflix-movies",
        name: "Netflix Movies",
        extra: buildExtras(ULTIMATE_MOVIE_GENRES, false),
      },
      {
        type: "series",
        id: "ultimate-tmdb-netflix-series",
        name: "Netflix Series",
        extra: buildExtras(ULTIMATE_SERIES_GENRES, false),
      },
      {
        type: "movie",
        id: "ultimate-tmdb-hbo-movies",
        name: "HBO Max Movies",
        extra: buildExtras(ULTIMATE_MOVIE_GENRES, false),
      },
      {
        type: "series",
        id: "ultimate-tmdb-hbo-series",
        name: "HBO Max Series",
        extra: buildExtras(ULTIMATE_SERIES_GENRES, false),
      },
      {
        type: "movie",
        id: "ultimate-tmdb-disney-movies",
        name: "Disney+ Movies",
        extra: buildExtras(ULTIMATE_MOVIE_GENRES, false),
      },
      {
        type: "series",
        id: "ultimate-tmdb-disney-series",
        name: "Disney+ Series",
        extra: buildExtras(ULTIMATE_SERIES_GENRES, false),
      },
      {
        type: "movie",
        id: "ultimate-tmdb-prime-movies",
        name: "Prime Video Movies",
        extra: buildExtras(ULTIMATE_MOVIE_GENRES, false),
      },
      {
        type: "series",
        id: "ultimate-tmdb-prime-series",
        name: "Prime Video Series",
        extra: buildExtras(ULTIMATE_SERIES_GENRES, false),
      },
      {
        type: "movie",
        id: "ultimate-tmdb-apple-movies",
        name: "Apple TV+ Movies",
        extra: buildExtras(ULTIMATE_MOVIE_GENRES, false),
      },
      {
        type: "series",
        id: "ultimate-tmdb-apple-series",
        name: "Apple TV+ Series",
        extra: buildExtras(ULTIMATE_SERIES_GENRES, false),
      },
      // AniList + Blakite Anime (35 genres)
      {
        type: "anime",
        id: "ultimate-anilist-trending",
        name: "AniList Trending Anime",
        extra: buildExtras(ULTIMATE_ANIME_GENRES, true),
      },
      {
        type: "anime",
        id: "ultimate-anilist-popular",
        name: "AniList Popular Anime",
        extra: buildExtras(ULTIMATE_ANIME_GENRES, false),
      },
      {
        type: "anime",
        id: "ultimate-anilist-top-rated",
        name: "AniList Top Rated Anime",
        extra: buildExtras(ULTIMATE_ANIME_GENRES, false),
      },
      {
        type: "anime",
        id: "ultimate-anilist-airing",
        name: "AniList Currently Airing",
        extra: buildExtras(ULTIMATE_ANIME_GENRES, false),
      },
      {
        type: "anime",
        id: "ultimate-anilist-movies",
        name: "AniList Anime Movies",
        extra: buildExtras(ULTIMATE_ANIME_GENRES, false),
      },
      {
        type: "anime",
        id: "ultimate-blakite-hindi-anime",
        name: "Hindi Dubbed Anime",
        extra: [
          { name: "skip", isRequired: false },
          { name: "search", isRequired: false },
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
  res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
}

function normalizeType(raw: string): MediaType | null {
  if (raw === "movie" || raw === "series" || raw === "anime") return raw;
  return null;
}

function sendProxyResult(
  res: Response,
  proxied: UltimateProxyAssetResult,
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

function toLegacyId(rawId: string, prefix: "cinejoy" | "7shows", type: "movie" | "series"): string {
  const cleaned = rawId.replace(/^ultimate:/, "");
  if (cleaned.startsWith("tmdb:")) {
    const parts = cleaned.split(":");
    return `${prefix}:${parts[1]}:${parts.slice(2).join(":")}`;
  }
  if (cleaned.startsWith("tt")) return cleaned;
  if (cleaned.startsWith(`${prefix}:`)) return cleaned;
  const parts = cleaned.split(":");
  if (parts[0] === "cinejoy" || parts[0] === "7shows") {
    return `${prefix}:${parts.slice(1).join(":")}`;
  }
  return `${prefix}:${type === "movie" ? "movie" : "tv"}:${cleaned}`;
}

export function createUltimateRouter() {
  const router = express.Router();

  router.get("/logo.svg", (_req, res) => {
    applyStremioCors(res);
    res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.send(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">` +
        `<rect width="256" height="256" rx="48" fill="#090D16"/>` +
        `<rect x="16" y="16" width="224" height="224" rx="36" fill="none" stroke="#38BDF8" stroke-width="6"/>` +
        `<path d="M84 74l102 54-102 54V74z" fill="#38BDF8"/>` +
        `<circle cx="68" cy="128" r="10" fill="#A3E635"/>` +
        `</svg>`,
    );
  });

  router.options(
    ["/manifest.json", "/catalog/*", "/meta/*", "/stream/*", "/proxy/*"],
    (_req, res) => {
      applyStremioCors(res);
      res.status(204).end();
    },
  );

  // Manifest (also serve JSON on "/ultimate" and "/ultimate/" for Nuvio/Stremio)
  const sendManifest = (req: Request, res: Response) => {
    applyStremioCors(res);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(buildUltimateManifest(getRequestOrigin(req)));
  };

  router.get(["/manifest.json", "/manifest.json/"], sendManifest);
  router.get(["/", ""], (req, res, next) => {
    if (wantsManifestJson(req)) {
      sendManifest(req, res);
      return;
    }
    next();
  });

  // Catalog handler (TMDB Movies, TMDB Series, AniList Anime)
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

    const metas =
      type === "anime" || catalogId.startsWith("ultimate-anilist") || catalogId.startsWith("ultimate-blakite")
        ? await fetchAniListCatalog({
            catalogId,
            skip,
            genre: extra.genre,
            search: extra.search,
          })
        : await fetchUltimateTmdbCatalog({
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

    if (extractAniListNumericId(rawId)) {
      const meta = await fetchAniListMeta(rawId);
      if (!meta) {
        res.status(404).json({ meta: null });
        return;
      }
      res.setHeader("Cache-Control", "public, max-age=600");
      res.json({ meta });
      return;
    }

    const tmdbType: "movie" | "series" =
      type === "movie" || rawId.includes(":movie:") ? "movie" : "series";
    const meta = await fetchUltimateTmdbMeta(tmdbType, rawId);
    if (!meta) {
      res.status(404).json({ meta: null });
      return;
    }
    if (type === "anime") {
      meta.type = "anime";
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

    // Case 1: AniList ID (anilist:<id>[:ep]) -> AnimeSalt + Blakite + Gogoanime + Anikoto + 4KHDHub
    if (extractAniListNumericId(rawId)) {
      const target = await resolveAniListStreamTarget(rawId);
      if (!target) {
        res.status(200).json({ streams: [] });
        return;
      }
      const [animeRes, hdhubRes] = await Promise.allSettled([
        fetchAllAnimeStreams({
          titles: target.titles,
          baseTitles: target.baseTitles,
          tmdbIdHint: target.tmdbIdHint,
          isMovie: target.isMovie,
          season: target.season,
          episode: target.episode,
          origin,
        }),
        fetch4kHdHubWithDeadline({
          titles: [...new Set([...target.baseTitles, ...target.titles])],
          isMovie: target.isMovie,
          season: target.season,
          episode: target.episode,
        }),
      ]);
      const combined: StremioStream[] = [];
      const seenUrls = new Set<string>();
      for (const r of [animeRes, hdhubRes]) {
        if (r.status !== "fulfilled") continue;
        for (const st of r.value) {
          if (!st.url || seenUrls.has(st.url)) continue;
          seenUrls.add(st.url);
          combined.push(st);
        }
      }
      res.setHeader("Cache-Control", "public, max-age=120");
      res.json({ streams: combined });
      return;
    }

    // Case 2: TMDB / IMDb / CineJoy / 7Shows ID
    // - 4KHDHub (4K/1080p Multi-Lang for Movies, Series & Anime)
    // - KDramaSmaza (Hindi/Multi-Lang for K-Dramas only)
    // - CineJoy + 7Shows fast movie/series servers
    // - AnimeSalt + Blakite + Gogoanime + Anikoto (when Anime)
    const ctx = await resolveUltimateTmdbContext(type, rawId);
    const legacyType: "movie" | "series" =
      ctx?.mediaKind === "movie" || type === "movie" ? "movie" : "series";
    const ctxTitles = ctx
      ? [...new Set([ctx.title, ...(ctx.originalTitle ? [ctx.originalTitle] : [])])]
      : [];

    const cinejoyPromise = fetchCinejoyStreams(
      legacyType,
      toLegacyId(rawId, "cinejoy", legacyType),
      origin,
    );
    const sevenShowsPromise = fetchSevenShowsStreams(
      legacyType,
      toLegacyId(rawId, "7shows", legacyType),
      origin,
    );

    const hdhubPromise = ctx
      ? fetch4kHdHubWithDeadline({
          titles: ctxTitles,
          year: ctx.year,
          isMovie: ctx.mediaKind === "movie",
          season: ctx.season,
          episode: ctx.episode,
        })
      : Promise.resolve([] as StremioStream[]);

    const kdramaPromise =
      ctx && ctx.isKDrama
        ? fetchKDramaSmazaWithDeadline({
            titles: ctxTitles,
            year: ctx.year,
            season: ctx.season,
            episode: ctx.episode,
          })
        : Promise.resolve([] as StremioStream[]);

    const animePromise =
      ctx && (ctx.isAnime || type === "anime")
        ? fetchAllAnimeStreams({
            titles: ctxTitles,
            baseTitles: [
              inferSeasonFromAnimeTitle(ctx.title).base,
              ...(ctx.originalTitle ? [inferSeasonFromAnimeTitle(ctx.originalTitle).base] : []),
            ],
            tmdbIdHint: ctx.tmdbId,
            isMovie: ctx.mediaKind === "movie",
            season: ctx.season,
            episode: ctx.episode,
            origin,
          })
        : Promise.resolve([] as StremioStream[]);

    const [anRes, kdRes, hhRes, cjRes, ssRes] = await Promise.allSettled([
      animePromise,
      kdramaPromise,
      hdhubPromise,
      cinejoyPromise,
      sevenShowsPromise,
    ]);

    const combined: StremioStream[] = [];
    const seen = new Set<string>();

    const pushPlayable = (list: StremioStream[]) => {
      for (const st of list) {
        if (!st.url) continue; // Put externalWeb links only at the bottom if needed
        if (seen.has(st.url)) continue;
        seen.add(st.url);
        combined.push(st);
      }
    };

    if (anRes.status === "fulfilled") pushPlayable(anRes.value);
    if (kdRes.status === "fulfilled") pushPlayable(kdRes.value);
    if (hhRes.status === "fulfilled") pushPlayable(hhRes.value);
    if (cjRes.status === "fulfilled") pushPlayable(cjRes.value);
    if (ssRes.status === "fulfilled") pushPlayable(ssRes.value);

    // Keep external fallback link only if no direct playable servers resolved
    if (combined.length === 0) {
      for (const resItem of [cjRes, ssRes]) {
        if (resItem.status === "fulfilled") {
          for (const st of resItem.value) {
            if (st.externalUrl) combined.push(st);
          }
        }
      }
    }

    res.setHeader("Cache-Control", "public, max-age=120");
    res.json({ streams: combined });
  });

  // HMAC-signed HLS / VTT proxy for anime servers
  const handleHlsProxy = async (req: Request, res: Response) => {
    applyStremioCors(res);
    const rawUrl = typeof req.query.u === "string" ? req.query.u : "";
    const ref = typeof req.query.r === "string" ? req.query.r : "";
    const sig = typeof req.query.s === "string" ? req.query.s : "";
    const parsed = verifyUltimateProxyUrl(rawUrl, ref, sig);
    if (!parsed) {
      res.status(400).json({ error: "Invalid or unauthorized Ultimate stream token." });
      return;
    }

    try {
      const origin = getRequestOrigin(req);
      const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
      const method = req.method === "HEAD" ? "HEAD" : "GET";
      const proxied = await proxyUltimateHlsAsset(
        parsed.url,
        parsed.referer,
        origin,
        req.path,
        rangeHeader,
        method,
      );
      sendProxyResult(res, proxied, method);
    } catch {
      res.status(502).json({ error: "Upstream anime stream unavailable." });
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
