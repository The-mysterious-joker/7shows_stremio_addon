import type {
  StremioMetaDetail,
  StremioMetaPreview,
  StremioVideo,
} from "../addon/types.ts";
import {
  TMDB_MOVIE_GENRE_BY_ID,
  TMDB_SERIES_GENRE_BY_ID,
  ULTIMATE_MOVIE_GENRE_QUERY_MAP,
  ULTIMATE_SERIES_GENRE_QUERY_MAP,
} from "./genres.ts";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const TMDB_API_BASE = "https://api.themoviedb.org/3";
const TMDB_WEB_BASE = "https://www.themoviedb.org";
const TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p";
const TMDB_API_KEY =
  process.env.TMDB_API_KEY?.trim() ||
  process.env.CINEJOY_TMDB_API_KEY?.trim() ||
  "8476a7ab80ad76f0936744df0430e67c";

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const tmdbCache = new Map<string, CacheEntry<unknown>>();
const MAX_CACHE_SIZE = 750;

function getCached<T>(key: string): T | null {
  const entry = tmdbCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    tmdbCache.delete(key);
    return null;
  }
  return entry.value as T;
}

function setCached<T>(key: string, value: T, ttlMs: number): T {
  if (tmdbCache.size >= MAX_CACHE_SIZE) {
    const firstKey = tmdbCache.keys().next().value;
    if (firstKey) tmdbCache.delete(firstKey);
  }
  tmdbCache.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}

function tmdbImage(path?: string | null, size = "w500"): string | undefined {
  if (!path) return undefined;
  if (path.startsWith("http://") || path.startsWith("https://")) return path;
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `${TMDB_IMAGE_BASE}/${size}${normalized}`;
}

async function fetchJson<T>(url: string, timeoutMs = 6000): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json, text/plain, */*",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function tmdbApiGet<T>(pathWithQuery: string, timeoutMs = 6000): Promise<T | null> {
  const sep = pathWithQuery.includes("?") ? "&" : "?";
  const normalized = pathWithQuery.startsWith("/") ? pathWithQuery : `/${pathWithQuery}`;
  return fetchJson<T>(`${TMDB_API_BASE}${normalized}${sep}api_key=${TMDB_API_KEY}`, timeoutMs);
}

// Permanent HTML fallback scraper against https://www.themoviedb.org/ if API is ever unavailable
async function scrapeTmdbWebsiteFallback(
  kind: "movie" | "tv",
  page: number,
  search?: string,
): Promise<StremioMetaPreview[]> {
  try {
    const url = search
      ? `${TMDB_WEB_BASE}/search/${kind}?query=${encodeURIComponent(search)}&page=${page}`
      : `${TMDB_WEB_BASE}/${kind}?page=${page}`;
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(6500),
    });
    if (!res.ok) return [];
    const html = await res.text();
    const out: StremioMetaPreview[] = [];
    const seen = new Set<string>();
    const cardRegex =
      /href="\/(movie|tv)\/(\d+)[^"]*"[^>]*title="([^"]+)"[\s\S]{0,600}?(?:src|data-src)="([^"]+)"/gi;
    let m: RegExpExecArray | null;
    while ((m = cardRegex.exec(html)) !== null) {
      const mediaKind = m[1] === "tv" ? "tv" : "movie";
      const tmdbId = m[2];
      const title = m[3].replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
      const img = m[4];
      const id = `tmdb:${mediaKind}:${tmdbId}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        type: mediaKind === "tv" ? "series" : "movie",
        name: title,
        poster: img.startsWith("http") ? img : `${TMDB_WEB_BASE}${img}`,
        posterShape: "poster",
      });
      if (out.length >= 20) break;
    }
    return out;
  } catch {
    return [];
  }
}

interface TmdbListItem {
  id: number;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  overview?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  release_date?: string;
  first_air_date?: string;
  vote_average?: number;
  genre_ids?: number[];
  original_language?: string;
}

interface TmdbListResponse {
  results?: TmdbListItem[];
}

function mapTmdbPreview(item: TmdbListItem, type: "movie" | "series"): StremioMetaPreview {
  const mediaKind = type === "movie" ? "movie" : "tv";
  const genreMap = type === "movie" ? TMDB_MOVIE_GENRE_BY_ID : TMDB_SERIES_GENRE_BY_ID;
  const dateStr = type === "movie" ? item.release_date : item.first_air_date;
  const genres = (item.genre_ids || []).map((id) => genreMap[id]).filter(Boolean);
  return {
    id: `tmdb:${mediaKind}:${item.id}`,
    type,
    name: item.title || item.name || item.original_title || item.original_name || "Untitled",
    poster: tmdbImage(item.poster_path, "w500"),
    posterShape: "poster",
    background: tmdbImage(item.backdrop_path, "w1280"),
    description: item.overview || undefined,
    releaseInfo: dateStr ? dateStr.slice(0, 4) : undefined,
    imdbRating:
      typeof item.vote_average === "number" && item.vote_average > 0
        ? item.vote_average.toFixed(1)
        : undefined,
    genres: genres.length > 0 ? genres : undefined,
  };
}

export async function fetchUltimateTmdbCatalog(options: {
  type: "movie" | "series";
  catalogId: string;
  skip?: number;
  genre?: string;
  search?: string;
}): Promise<StremioMetaPreview[]> {
  const { type, catalogId, skip = 0, genre, search } = options;
  const page = Math.max(1, Math.floor(skip / 20) + 1);
  const mediaKind = type === "movie" ? "movie" : "tv";
  const cleanSearch = search?.trim();
  const cleanGenre = genre?.trim();

  const cacheKey = `ult:tmdb:cat:${type}:${catalogId}:p=${page}:g=${cleanGenre || ""}:q=${cleanSearch || ""}`;
  const cached = getCached<StremioMetaPreview[]>(cacheKey);
  if (cached) return cached;

  let path: string;
  if (cleanSearch) {
    path = `/search/${mediaKind}?query=${encodeURIComponent(cleanSearch)}&page=${page}&include_adult=false`;
  } else if (cleanGenre && cleanGenre !== "All") {
    const queryMap =
      type === "movie" ? ULTIMATE_MOVIE_GENRE_QUERY_MAP : ULTIMATE_SERIES_GENRE_QUERY_MAP;
    const mapped = queryMap[cleanGenre];
    if (mapped?.startsWith("path:")) {
      path = `${mapped.slice(5)}?page=${page}`;
    } else if (mapped?.startsWith("discover:")) {
      path = `/discover/${mediaKind}?${mapped.slice(9)}&page=${page}&include_adult=false`;
    } else if (mapped) {
      path = `/discover/${mediaKind}?with_genres=${encodeURIComponent(mapped)}&sort_by=popularity.desc&page=${page}&include_adult=false`;
    } else {
      path = `/discover/${mediaKind}?sort_by=popularity.desc&page=${page}&include_adult=false`;
    }
  } else {
    switch (catalogId) {
      case "ultimate-tmdb-popular-movies":
        path = `/movie/popular?page=${page}`;
        break;
      case "ultimate-tmdb-top-rated-movies":
        path = `/movie/top_rated?page=${page}`;
        break;
      case "ultimate-tmdb-now-playing-movies":
        path = `/movie/now_playing?page=${page}`;
        break;
      case "ultimate-tmdb-popular-series":
        path = `/tv/popular?page=${page}`;
        break;
      case "ultimate-tmdb-top-rated-series":
        path = `/tv/top_rated?page=${page}`;
        break;
      case "ultimate-tmdb-on-air-series":
        path = `/tv/on_the_air?page=${page}`;
        break;
      case "ultimate-tmdb-kdramas":
        path = `/discover/tv?with_original_language=ko&with_genres=18&without_genres=16,10764,10767&vote_count.gte=50&sort_by=popularity.desc&page=${page}&include_adult=false`;
        break;
      case "ultimate-tmdb-netflix-movies":
        path = `/discover/movie?with_watch_providers=8&watch_region=US&sort_by=popularity.desc&page=${page}&include_adult=false`;
        break;
      case "ultimate-tmdb-netflix-series":
        path = `/discover/tv?with_watch_providers=8&watch_region=US&sort_by=popularity.desc&page=${page}&include_adult=false`;
        break;
      case "ultimate-tmdb-hbo-movies":
        path = `/discover/movie?with_watch_providers=1899|384&watch_region=US&sort_by=popularity.desc&page=${page}&include_adult=false`;
        break;
      case "ultimate-tmdb-hbo-series":
        path = `/discover/tv?with_watch_providers=1899|384&watch_region=US&sort_by=popularity.desc&page=${page}&include_adult=false`;
        break;
      case "ultimate-tmdb-disney-movies":
        path = `/discover/movie?with_watch_providers=337&watch_region=US&sort_by=popularity.desc&page=${page}&include_adult=false`;
        break;
      case "ultimate-tmdb-disney-series":
        path = `/discover/tv?with_watch_providers=337&watch_region=US&sort_by=popularity.desc&page=${page}&include_adult=false`;
        break;
      case "ultimate-tmdb-prime-movies":
        path = `/discover/movie?with_watch_providers=9&watch_region=US&sort_by=popularity.desc&page=${page}&include_adult=false`;
        break;
      case "ultimate-tmdb-prime-series":
        path = `/discover/tv?with_watch_providers=9&watch_region=US&sort_by=popularity.desc&page=${page}&include_adult=false`;
        break;
      case "ultimate-tmdb-apple-movies":
        path = `/discover/movie?with_watch_providers=350&watch_region=US&sort_by=popularity.desc&page=${page}&include_adult=false`;
        break;
      case "ultimate-tmdb-apple-series":
        path = `/discover/tv?with_watch_providers=350&watch_region=US&sort_by=popularity.desc&page=${page}&include_adult=false`;
        break;
      case "ultimate-tmdb-trending-series":
        path = `/trending/tv/week?page=${page}`;
        break;
      case "ultimate-tmdb-trending-movies":
      default:
        path =
          type === "movie"
            ? `/trending/movie/week?page=${page}`
            : `/trending/tv/week?page=${page}`;
        break;
    }
  }

  const data = await tmdbApiGet<TmdbListResponse>(path, 5500);
  let metas = (data?.results || [])
    .filter((item) => item && item.id)
    .map((item) => mapTmdbPreview(item, type));

  if (metas.length === 0) {
    metas = await scrapeTmdbWebsiteFallback(mediaKind, page, cleanSearch);
  }

  if (metas.length > 0) {
    setCached(cacheKey, metas, 5 * 60 * 1000);
  }
  return metas;
}

export interface ParsedTmdbId {
  mediaKind: "movie" | "tv";
  tmdbId: string;
  season?: number;
  episode?: number;
}

export async function parseOrResolveTmdbId(
  type: "movie" | "series" | "anime",
  rawId: string,
): Promise<ParsedTmdbId | null> {
  const cleaned = rawId.replace(/^ultimate:/, "");
  const parts = cleaned.split(":");

  if (parts[0] === "tmdb" || parts[0] === "cinejoy" || parts[0] === "7shows") {
    const kindRaw = parts[1];
    const tmdbId = parts[2];
    if (!tmdbId || !/^\d+$/.test(tmdbId)) return null;
    const mediaKind: "movie" | "tv" =
      kindRaw === "movie" || (type === "movie" && kindRaw !== "tv" && kindRaw !== "series")
        ? "movie"
        : "tv";
    const season = parts[3] ? Number.parseInt(parts[3], 10) : undefined;
    const episode = parts[4] ? Number.parseInt(parts[4], 10) : undefined;
    return {
      mediaKind,
      tmdbId,
      season: Number.isFinite(season) ? season : undefined,
      episode: Number.isFinite(episode) ? episode : undefined,
    };
  }

  // IMDb ID: tt1234567 or tt1234567:season:episode
  if (parts[0]?.startsWith("tt")) {
    const imdbId = parts[0];
    const season = parts[1] ? Number.parseInt(parts[1], 10) : undefined;
    const episode = parts[2] ? Number.parseInt(parts[2], 10) : undefined;
    const cacheKey = `ult:tmdb:imdb:${imdbId}:${type}`;
    const cached = getCached<{ mediaKind: "movie" | "tv"; tmdbId: string }>(cacheKey);
    if (cached) {
      return {
        ...cached,
        season: Number.isFinite(season) ? season : undefined,
        episode: Number.isFinite(episode) ? episode : undefined,
      };
    }

    const found = await tmdbApiGet<{
      movie_results?: Array<{ id: number }>;
      tv_results?: Array<{ id: number }>;
    }>(`/find/${encodeURIComponent(imdbId)}?external_source=imdb_id`, 4500);

    const movieMatch = found?.movie_results?.[0];
    const tvMatch = found?.tv_results?.[0];
    let resolved: { mediaKind: "movie" | "tv"; tmdbId: string } | null = null;
    if (type === "movie" && movieMatch) {
      resolved = { mediaKind: "movie", tmdbId: String(movieMatch.id) };
    } else if (type !== "movie" && tvMatch) {
      resolved = { mediaKind: "tv", tmdbId: String(tvMatch.id) };
    } else if (movieMatch) {
      resolved = { mediaKind: "movie", tmdbId: String(movieMatch.id) };
    } else if (tvMatch) {
      resolved = { mediaKind: "tv", tmdbId: String(tvMatch.id) };
    }
    if (!resolved) return null;
    setCached(cacheKey, resolved, 30 * 60 * 1000);
    return {
      ...resolved,
      season: Number.isFinite(season) ? season : undefined,
      episode: Number.isFinite(episode) ? episode : undefined,
    };
  }

  return null;
}

interface TmdbDetailResponse {
  id: number;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  overview?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  release_date?: string;
  first_air_date?: string;
  last_air_date?: string;
  runtime?: number;
  episode_run_time?: number[];
  vote_average?: number;
  original_language?: string;
  genres?: Array<{ id: number; name: string }>;
  production_countries?: Array<{ iso_3166_1?: string; name?: string }>;
  origin_country?: string[];
  seasons?: Array<{ season_number: number; episode_count: number }>;
  credits?: {
    cast?: Array<{ name: string }>;
    crew?: Array<{ name: string; job?: string }>;
  };
  videos?: {
    results?: Array<{ key: string; site: string; type: string }>;
  };
  images?: {
    logos?: Array<{ file_path: string; iso_639_1?: string }>;
  };
}

interface TmdbSeasonResponse {
  episodes?: Array<{
    id?: number;
    episode_number: number;
    season_number: number;
    name?: string;
    overview?: string;
    air_date?: string;
    still_path?: string | null;
  }>;
}

export interface UltimateTmdbContext {
  tmdbId: string;
  mediaKind: "movie" | "tv";
  title: string;
  originalTitle?: string;
  year?: string;
  originalLanguage?: string;
  isAnime: boolean;
  isKDrama: boolean;
  season: number;
  episode: number;
}

export async function resolveUltimateTmdbContext(
  type: "movie" | "series" | "anime",
  rawId: string,
): Promise<UltimateTmdbContext | null> {
  const parsed = await parseOrResolveTmdbId(type, rawId);
  if (!parsed) return null;

  const cacheKey = `ult:tmdb:detail:${parsed.mediaKind}:${parsed.tmdbId}`;
  let detail = getCached<TmdbDetailResponse>(cacheKey);
  if (!detail) {
    detail = await tmdbApiGet<TmdbDetailResponse>(
      `/${parsed.mediaKind}/${parsed.tmdbId}?append_to_response=credits,videos,images&include_image_language=en,null`,
      5500,
    );
    if (detail?.id) {
      setCached(cacheKey, detail, 15 * 60 * 1000);
    }
  }
  if (!detail) return null;

  const genres = detail.genres || [];
  const hasAnimation = genres.some(
    (g) => g.id === 16 || g.name.toLowerCase() === "animation",
  );
  const origLang = (detail.original_language || "").toLowerCase();
  const isAnime =
    type === "anime" ||
    (hasAnimation && (origLang === "ja" || origLang === "zh" || origLang === "ko"));
  const originCountries = (detail.origin_country || []).map((c) => c.toUpperCase());
  const isKDrama =
    parsed.mediaKind === "tv" &&
    !isAnime &&
    (origLang === "ko" || originCountries.includes("KR"));

  const dateStr = parsed.mediaKind === "movie" ? detail.release_date : detail.first_air_date;
  return {
    tmdbId: parsed.tmdbId,
    mediaKind: parsed.mediaKind,
    title: detail.title || detail.name || detail.original_title || detail.original_name || "Untitled",
    originalTitle: detail.original_title || detail.original_name,
    year: dateStr ? dateStr.slice(0, 4) : undefined,
    originalLanguage: origLang || undefined,
    isAnime,
    isKDrama,
    season: parsed.season ?? 1,
    episode: parsed.episode ?? 1,
  };
}

export async function fetchUltimateTmdbMeta(
  type: "movie" | "series",
  rawId: string,
): Promise<StremioMetaDetail | null> {
  const parsed = await parseOrResolveTmdbId(type, rawId);
  if (!parsed) return null;

  const cacheKey = `ult:tmdb:meta:${parsed.mediaKind}:${parsed.tmdbId}`;
  const cached = getCached<StremioMetaDetail>(cacheKey);
  if (cached) return { ...cached, id: rawId, type };

  const detail = await tmdbApiGet<TmdbDetailResponse>(
    `/${parsed.mediaKind}/${parsed.tmdbId}?append_to_response=credits,videos,images&include_image_language=en,null`,
    6000,
  );
  if (!detail?.id) return null;

  const canonicalId = `tmdb:${parsed.mediaKind}:${parsed.tmdbId}`;
  const genres = (detail.genres || []).map((g) => g.name).filter(Boolean);
  const cast = (detail.credits?.cast || []).slice(0, 12).map((c) => c.name);
  const directors = (detail.credits?.crew || [])
    .filter((c) => c.job === "Director" || c.job === "Creator")
    .slice(0, 4)
    .map((c) => c.name);

  const trailers = (detail.videos?.results || [])
    .filter((v) => v.site === "YouTube" && (v.type === "Trailer" || v.type === "Teaser"))
    .slice(0, 2)
    .map((v) => ({ source: v.key, type: "Trailer" as const }));

  const logos = detail.images?.logos || [];
  const englishLogo = logos.find((l) => l.iso_639_1 === "en") || logos[0];

  const runtimeVal =
    parsed.mediaKind === "movie" ? detail.runtime : detail.episode_run_time?.[0];
  const dateStart = (parsed.mediaKind === "movie" ? detail.release_date : detail.first_air_date)?.slice(0, 4);
  const dateEnd = parsed.mediaKind === "tv" ? detail.last_air_date?.slice(0, 4) : undefined;
  const releaseInfo =
    parsed.mediaKind === "tv" && dateStart && dateEnd && dateEnd !== dateStart
      ? `${dateStart}-${dateEnd}`
      : dateStart;

  let videos: StremioVideo[] | undefined;
  if (parsed.mediaKind === "tv") {
    const validSeasons = (detail.seasons || [])
      .map((s) => s.season_number)
      .filter((n) => n > 0 && n <= 30);

    const seasonResults = await Promise.all(
      validSeasons.slice(0, 15).map((sNum) =>
        tmdbApiGet<TmdbSeasonResponse>(`/tv/${parsed.tmdbId}/season/${sNum}`, 4500),
      ),
    );

    const list: StremioVideo[] = [];
    for (const sRes of seasonResults) {
      for (const ep of sRes?.episodes || []) {
        list.push({
          id: `${canonicalId}:${ep.season_number}:${ep.episode_number}`,
          title: ep.name || `Episode ${ep.episode_number}`,
          season: ep.season_number,
          episode: ep.episode_number,
          overview: ep.overview || undefined,
          released: ep.air_date ? `${ep.air_date}T00:00:00.000Z` : undefined,
          thumbnail: tmdbImage(ep.still_path, "w300"),
        });
      }
    }
    videos = list;
  }

  const meta: StremioMetaDetail = {
    id: rawId,
    type,
    name: detail.title || detail.name || detail.original_title || detail.original_name || "Untitled",
    poster: tmdbImage(detail.poster_path, "w500"),
    posterShape: "poster",
    background: tmdbImage(detail.backdrop_path, "w1280"),
    logo: englishLogo ? tmdbImage(englishLogo.file_path, "w500") : undefined,
    description: detail.overview || undefined,
    releaseInfo,
    imdbRating:
      typeof detail.vote_average === "number" && detail.vote_average > 0
        ? detail.vote_average.toFixed(1)
        : undefined,
    runtime: runtimeVal ? `${runtimeVal} min` : undefined,
    genres: genres.length > 0 ? genres : undefined,
    cast: cast.length > 0 ? cast : undefined,
    director: directors.length > 0 ? directors : undefined,
    country:
      detail.production_countries?.[0]?.name || detail.origin_country?.[0] || undefined,
    language: detail.original_language?.toUpperCase() || undefined,
    trailers: trailers.length > 0 ? trailers : undefined,
    videos,
    links: [
      {
        name: "TMDB",
        category: "Metadata",
        url: `https://www.themoviedb.org/${parsed.mediaKind}/${parsed.tmdbId}`,
      },
    ],
  };

  setCached(cacheKey, meta, 10 * 60 * 1000);
  return meta;
}
