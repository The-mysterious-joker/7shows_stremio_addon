import { createHmac, timingSafeEqual } from "node:crypto";
import {
  CINEJOY_MOVIE_GENRE_BY_ID,
  CINEJOY_MOVIE_GENRE_QUERY_MAP,
  CINEJOY_SERIES_GENRE_BY_ID,
  CINEJOY_SERIES_GENRE_QUERY_MAP,
} from "./genres.ts";
import type {
  MediaType,
  StremioMetaDetail,
  StremioMetaPreview,
  StremioStream,
  StremioSubtitle,
  StremioVideo,
} from "../addon/types.ts";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const CINEJOY_SITE_URL = "https://cinejoy.pk";
export const CINEJOY_API_BASE = "https://api2.wing.st";

const TMDB_API_BASE = "https://api.themoviedb.org/3";
const TMDB_API_KEY =
  process.env.CINEJOY_TMDB_API_KEY?.trim() || "8476a7ab80ad76f0936744df0430e67c";
const TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p";
const PROXY_HMAC_SECRET =
  process.env.CINEJOY_PROXY_SECRET?.trim() || "cinejoy-stremio-proxy-v1-key";

const PREFERRED_SERVER_ORDER = ["Light", "Nebula", "Polaris", "Lisbon", "Sirius"];

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry<unknown>>();
const MAX_CACHE_SIZE = 750;

function getCached<T>(key: string): T | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.value as T;
}

function setCached<T>(key: string, value: T, ttlMs: number): T {
  if (cache.size >= MAX_CACHE_SIZE) {
    const firstKey = cache.keys().next().value;
    if (firstKey) cache.delete(firstKey);
  }
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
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

async function fetchJson<T>(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 6000,
): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json, text/plain, */*",
        ...headers,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function fetchTmdb<T>(
  path: string,
  params: Record<string, string> = {},
  timeoutMs = 6000,
): Promise<T | null> {
  const url = new URL(`${TMDB_API_BASE}${path}`);
  url.searchParams.set("api_key", TMDB_API_KEY);
  url.searchParams.set("include_adult", "false");
  url.searchParams.set("language", "en-US");
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }
  return fetchJson<T>(url.toString(), {}, timeoutMs);
}

interface TmdbListItem {
  id: number;
  title?: string;
  name?: string;
  overview?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  release_date?: string;
  first_air_date?: string;
  vote_average?: number;
  genre_ids?: number[];
}

interface TmdbListResponse {
  page?: number;
  results?: TmdbListItem[];
}

interface TmdbFindResponse {
  movie_results?: TmdbListItem[];
  tv_results?: TmdbListItem[];
}

function mapTmdbPreview(item: TmdbListItem, type: MediaType): StremioMetaPreview | null {
  if (!item?.id) return null;
  const title = (type === "movie" ? item.title : item.name) || item.title || item.name;
  if (!title) return null;
  const rawDate = type === "movie" ? item.release_date : item.first_air_date;
  const year = rawDate ? rawDate.slice(0, 4) : undefined;
  const genreLookup = type === "movie" ? CINEJOY_MOVIE_GENRE_BY_ID : CINEJOY_SERIES_GENRE_BY_ID;
  const genres = (item.genre_ids || [])
    .map((gid) => genreLookup[gid])
    .filter((g): g is string => Boolean(g));

  return {
    id: `cinejoy:${type === "movie" ? "movie" : "tv"}:${item.id}`,
    type,
    name: title,
    poster: item.poster_path ? `${TMDB_IMAGE_BASE}/w500${item.poster_path}` : undefined,
    posterShape: "poster",
    background: item.backdrop_path ? `${TMDB_IMAGE_BASE}/w1280${item.backdrop_path}` : undefined,
    description: item.overview || undefined,
    releaseInfo: year,
    imdbRating:
      typeof item.vote_average === "number" && item.vote_average > 0
        ? item.vote_average.toFixed(1)
        : undefined,
    genres: genres.length > 0 ? genres : undefined,
  };
}

function resolveGenreQuery(type: MediaType, genre?: string): string | undefined {
  if (!genre) return undefined;
  const map = type === "movie" ? CINEJOY_MOVIE_GENRE_QUERY_MAP : CINEJOY_SERIES_GENRE_QUERY_MAP;
  if (map[genre]) return map[genre];

  const normalized = genre.trim().toLowerCase();
  for (const [label, value] of Object.entries(map)) {
    if (label.toLowerCase() === normalized) return value;
  }
  if (type === "series" && normalized === "war") return "10768";
  if (type === "series" && (normalized === "sci-fi" || normalized === "scifi")) return "10765";
  if (type === "movie" && (normalized === "sci-fi" || normalized === "scifi")) return "878";
  return undefined;
}

export async function fetchCinejoyCatalog(params: {
  type: MediaType;
  catalogId: string;
  skip?: number;
  genre?: string;
  search?: string;
}): Promise<StremioMetaPreview[]> {
  const { type, catalogId, skip = 0, genre, search } = params;
  const tmdbMedia = type === "movie" ? "movie" : "tv";
  const page = Math.floor(Math.max(0, skip) / 20) + 1;

  if (search && search.trim().length > 0) {
    const q = search.trim();
    const cacheKey = `cj:search:${type}:${q.toLowerCase()}:p${page}`;
    const cached = getCached<StremioMetaPreview[]>(cacheKey);
    if (cached) return cached;

    const data = await fetchTmdb<TmdbListResponse>(`/search/${tmdbMedia}`, {
      query: q,
      page: String(page),
    });

    const metas = (data?.results || [])
      .filter((item) => Boolean(item.poster_path))
      .map((item) => mapTmdbPreview(item, type))
      .filter((m): m is StremioMetaPreview => m !== null);

    return setCached(cacheKey, metas, 5 * 60 * 1000);
  }

  const cacheKey = `cj:cat:${type}:${catalogId}:p${page}:g=${genre || ""}`;
  const cached = getCached<StremioMetaPreview[]>(cacheKey);
  if (cached) return cached;

  const genreQuery = resolveGenreQuery(type, genre);
  let data: TmdbListResponse | null = null;

  if (genreQuery) {
    if (genreQuery.startsWith("path:")) {
      data = await fetchTmdb<TmdbListResponse>(genreQuery.slice("path:".length), {
        page: String(page),
      });
    } else if (genreQuery.startsWith("discover:")) {
      const qs = new URLSearchParams(genreQuery.slice("discover:".length));
      const extraParams: Record<string, string> = { page: String(page) };
      qs.forEach((v, k) => {
        extraParams[k] = v;
      });
      data = await fetchTmdb<TmdbListResponse>(`/discover/${tmdbMedia}`, extraParams);
    } else {
      data = await fetchTmdb<TmdbListResponse>(`/discover/${tmdbMedia}`, {
        with_genres: genreQuery,
        sort_by: "popularity.desc",
        page: String(page),
      });
    }
  } else if (catalogId.includes("top-rated")) {
    data = await fetchTmdb<TmdbListResponse>(`/${tmdbMedia}/top_rated`, { page: String(page) });
  } else if (catalogId.includes("now-playing") && tmdbMedia === "movie") {
    data = await fetchTmdb<TmdbListResponse>("/movie/now_playing", { page: String(page) });
  } else if (catalogId.includes("on-air") && tmdbMedia === "tv") {
    data = await fetchTmdb<TmdbListResponse>("/tv/on_the_air", { page: String(page) });
  } else if (catalogId.includes("popular")) {
    data = await fetchTmdb<TmdbListResponse>(`/${tmdbMedia}/popular`, { page: String(page) });
  } else {
    data = await fetchTmdb<TmdbListResponse>(`/trending/${tmdbMedia}/week`, {
      page: String(page),
    });
  }

  const metas = (data?.results || [])
    .map((item) => mapTmdbPreview(item, type))
    .filter((m): m is StremioMetaPreview => m !== null);

  return setCached(cacheKey, metas, 10 * 60 * 1000);
}

interface TmdbDetailResponse {
  id: number;
  imdb_id?: string | null;
  external_ids?: {
    imdb_id?: string | null;
  };
  title?: string;
  name?: string;
  overview?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  release_date?: string;
  first_air_date?: string;
  last_air_date?: string;
  runtime?: number | null;
  episode_run_time?: number[];
  vote_average?: number;
  genres?: Array<{ id: number; name: string }>;
  production_countries?: Array<{ name: string }>;
  original_language?: string;
  seasons?: Array<{ season_number: number; episode_count: number; name: string }>;
  credits?: {
    cast?: Array<{ name: string }>;
    crew?: Array<{ name: string; job?: string }>;
  };
  created_by?: Array<{ name: string }>;
  videos?: {
    results?: Array<{ key: string; site: string; type: string }>;
  };
  images?: {
    logos?: Array<{ file_path: string; iso_639_1?: string | null; vote_average?: number }>;
  };
}

interface TmdbSeasonResponse {
  episodes?: Array<{
    id: number;
    episode_number: number;
    name?: string;
    overview?: string;
    air_date?: string;
    still_path?: string | null;
  }>;
}

export interface CinejoyResolvedId {
  mediaType: "movie" | "tv";
  tmdbId: number;
  imdbId?: string;
  season?: number;
  episode?: number;
}

export async function resolveCinejoyStremioId(
  type: MediaType,
  rawId: string,
): Promise<CinejoyResolvedId | null> {
  const decoded = decodeURIComponent(rawId).trim();

  if (decoded.startsWith("cinejoy:")) {
    const parts = decoded.split(":");
    const media = parts[1] === "tv" || type === "series" ? "tv" : "movie";
    const tmdbId = Number.parseInt(parts[2] || "", 10);
    if (!Number.isInteger(tmdbId) || tmdbId <= 0) return null;
    const season = parts[3] ? Number.parseInt(parts[3], 10) : undefined;
    const episode = parts[4] ? Number.parseInt(parts[4], 10) : undefined;
    return {
      mediaType: media,
      tmdbId,
      season: Number.isInteger(season) ? season : undefined,
      episode: Number.isInteger(episode) ? episode : undefined,
    };
  }

  if (decoded.startsWith("tmdb:")) {
    const parts = decoded.split(":");
    const hasExplicitKind = parts[1] === "movie" || parts[1] === "tv" || parts[1] === "series";
    const mediaType: "movie" | "tv" = hasExplicitKind
      ? parts[1] === "tv" || parts[1] === "series"
        ? "tv"
        : "movie"
      : type === "series"
        ? "tv"
        : "movie";
    const idIdx = hasExplicitKind ? 2 : 1;
    const tmdbId = Number.parseInt(parts[idIdx] || "", 10);
    if (!Number.isInteger(tmdbId) || tmdbId <= 0) return null;
    const season = parts[idIdx + 1] ? Number.parseInt(parts[idIdx + 1], 10) : undefined;
    const episode = parts[idIdx + 2] ? Number.parseInt(parts[idIdx + 2], 10) : undefined;
    return {
      mediaType,
      tmdbId,
      season: Number.isInteger(season) ? season : undefined,
      episode: Number.isInteger(episode) ? episode : undefined,
    };
  }

  if (/^\d+(:\d+:\d+)?$/.test(decoded)) {
    const parts = decoded.split(":");
    const tmdbId = Number.parseInt(parts[0] || "", 10);
    if (!Number.isInteger(tmdbId) || tmdbId <= 0) return null;
    const season = parts[1] ? Number.parseInt(parts[1], 10) : undefined;
    const episode = parts[2] ? Number.parseInt(parts[2], 10) : undefined;
    return {
      mediaType: type === "series" ? "tv" : "movie",
      tmdbId,
      season: Number.isInteger(season) ? season : undefined,
      episode: Number.isInteger(episode) ? episode : undefined,
    };
  }

  if (decoded.startsWith("tt")) {
    const parts = decoded.split(":");
    const imdbId = parts[0];
    if (!/^tt\d{5,10}$/.test(imdbId)) return null;
    const season = parts[1] ? Number.parseInt(parts[1], 10) : undefined;
    const episode = parts[2] ? Number.parseInt(parts[2], 10) : undefined;

    const cacheKey = `cj:imdb2tmdb:${type}:${imdbId}`;
    let tmdbId = getCached<number>(cacheKey);

    if (!tmdbId) {
      const found = await fetchTmdb<TmdbFindResponse>(
        `/find/${imdbId}`,
        { external_source: "imdb_id" },
        3500,
      );
      const list = type === "series" ? found?.tv_results : found?.movie_results;
      const fallbackList = type === "series" ? found?.movie_results : found?.tv_results;
      tmdbId = list?.[0]?.id || fallbackList?.[0]?.id || null;
      if (tmdbId) setCached(cacheKey, tmdbId, 24 * 60 * 60 * 1000);
    }

    if (!tmdbId) return null;
    return {
      mediaType: type === "series" ? "tv" : "movie",
      tmdbId,
      imdbId,
      season: Number.isInteger(season) ? season : undefined,
      episode: Number.isInteger(episode) ? episode : undefined,
    };
  }

  return null;
}

function pickBestLogo(images?: TmdbDetailResponse["images"]): string | undefined {
  const logos = images?.logos || [];
  if (logos.length === 0) return undefined;
  const english = logos.filter((l) => l.iso_639_1 === "en");
  const chosen = (english.length > 0 ? english : logos)[0];
  return chosen?.file_path ? `${TMDB_IMAGE_BASE}/w500${chosen.file_path}` : undefined;
}

export async function fetchCinejoyMeta(
  type: MediaType,
  rawId: string,
): Promise<StremioMetaDetail | null> {
  const resolved = await resolveCinejoyStremioId(type, rawId);
  if (!resolved) return null;

  const { mediaType, tmdbId } = resolved;
  const cacheKey = `cj:meta:${mediaType}:${tmdbId}`;
  const cached = getCached<StremioMetaDetail>(cacheKey);
  if (cached) {
    return { ...cached, id: rawId };
  }

  const detail = await fetchTmdb<TmdbDetailResponse>(`/${mediaType}/${tmdbId}`, {
    append_to_response: "credits,videos,images,external_ids",
    include_image_language: "en,null",
  });

  if (!detail?.id) return null;

  const name = (mediaType === "movie" ? detail.title : detail.name) || "Untitled";
  const startYear = (
    (mediaType === "movie" ? detail.release_date : detail.first_air_date) || ""
  ).slice(0, 4);
  const endYear =
    mediaType === "tv" && detail.last_air_date ? detail.last_air_date.slice(0, 4) : "";
  const releaseInfo =
    mediaType === "tv" && startYear && endYear && endYear !== startYear
      ? `${startYear}-${endYear}`
      : startYear || undefined;

  const runtimeMinutes =
    detail.runtime ||
    (Array.isArray(detail.episode_run_time) && detail.episode_run_time[0]) ||
    undefined;

  const cast = (detail.credits?.cast || []).slice(0, 10).map((c) => c.name);
  const directors =
    mediaType === "movie"
      ? (detail.credits?.crew || [])
          .filter((c) => c.job === "Director")
          .map((c) => c.name)
      : (detail.created_by || []).map((c) => c.name);

  const trailers = (detail.videos?.results || [])
    .filter((v) => v.site === "YouTube" && (v.type === "Trailer" || v.type === "Teaser"))
    .slice(0, 3)
    .map((v) => ({ source: v.key, type: "Trailer" as const }));

  let videos: StremioVideo[] | undefined;
  if (mediaType === "tv") {
    const seasonNumbers = (detail.seasons || [])
      .map((s) => s.season_number)
      .filter((n) => n > 0)
      .slice(0, 25);

    const seasonResults = await Promise.all(
      seasonNumbers.map(async (seasonNum) => {
        const sData = await fetchTmdb<TmdbSeasonResponse>(
          `/tv/${tmdbId}/season/${seasonNum}`,
          {},
          6000,
        );
        return { seasonNum, episodes: sData?.episodes || [] };
      }),
    );

    videos = [];
    for (const { seasonNum, episodes } of seasonResults) {
      for (const ep of episodes) {
        videos.push({
          id: `cinejoy:tv:${tmdbId}:${seasonNum}:${ep.episode_number}`,
          title: ep.name || `Episode ${ep.episode_number}`,
          season: seasonNum,
          episode: ep.episode_number,
          released: ep.air_date ? `${ep.air_date}T00:00:00.000Z` : undefined,
          overview: ep.overview || undefined,
          thumbnail: ep.still_path ? `${TMDB_IMAGE_BASE}/w500${ep.still_path}` : undefined,
        });
      }
    }
  }

  const meta: StremioMetaDetail = {
    id: `cinejoy:${mediaType}:${tmdbId}`,
    type,
    name,
    poster: detail.poster_path ? `${TMDB_IMAGE_BASE}/w500${detail.poster_path}` : undefined,
    posterShape: "poster",
    background: detail.backdrop_path
      ? `${TMDB_IMAGE_BASE}/w1280${detail.backdrop_path}`
      : undefined,
    logo: pickBestLogo(detail.images),
    description: detail.overview || undefined,
    releaseInfo,
    runtime: runtimeMinutes ? `${runtimeMinutes} min` : undefined,
    imdbRating:
      typeof detail.vote_average === "number" && detail.vote_average > 0
        ? detail.vote_average.toFixed(1)
        : undefined,
    genres: (detail.genres || []).map((g) => g.name),
    cast: cast.length > 0 ? cast : undefined,
    director: directors.length > 0 ? directors : undefined,
    country: detail.production_countries?.[0]?.name,
    language: detail.original_language?.toUpperCase(),
    trailers: trailers.length > 0 ? trailers : undefined,
    videos,
  };

  setCached(cacheKey, meta, 15 * 60 * 1000);
  return { ...meta, id: rawId };
}

interface CrushWasmExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  alloc: (size: number) => number;
  dealloc: (ptr: number, size: number) => void;
  seal_request: (
    inPtr: number,
    inLen: number,
    randPtr: number,
    randLen: number,
    outPtr: number,
    outCap: number,
  ) => number;
}

const LUMEN_PROTOCOL = "lumen-gate-v2";
const LUMEN_AAD_PREFIX = new TextEncoder().encode(LUMEN_PROTOCOL);
const LUMEN_TEXT_ENCODER = new TextEncoder();
const LUMEN_TEXT_DECODER = new TextDecoder();

let compiledCrushModulePromise: Promise<WebAssembly.Module> | null = null;

async function getCrushModule(forceReload = false): Promise<WebAssembly.Module> {
  if (!compiledCrushModulePromise || forceReload) {
    compiledCrushModulePromise = (async () => {
      const res = await fetch(`${CINEJOY_API_BASE}/crush.wasm`, {
        headers: {
          "User-Agent": USER_AGENT,
          Origin: CINEJOY_SITE_URL,
          Referer: `${CINEJOY_SITE_URL}/`,
        },
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) {
        throw new Error(`crush.wasm HTTP ${res.status}`);
      }
      const bytes = await res.arrayBuffer();
      return WebAssembly.compile(bytes);
    })().catch((err) => {
      compiledCrushModulePromise = null;
      throw err;
    });
  }
  return compiledCrushModulePromise;
}

class LumenHttpError extends Error {
  httpStatus: number;
  constructor(message: string, httpStatus: number) {
    super(message);
    this.httpStatus = httpStatus;
  }
}

async function sealAndFetchCinejoy(
  path: string,
  payload: Record<string, string>,
  forceWasmReload = false,
): Promise<{ status: number; data: unknown }> {
  const mod = await getCrushModule(forceWasmReload);
  const instance = await WebAssembly.instantiate(mod, {});
  const w = instance.exports as CrushWasmExports;

  const encoded = LUMEN_TEXT_ENCODER.encode(JSON.stringify({ path, payload }));
  const rand = new Uint8Array(44);
  globalThis.crypto.getRandomValues(rand);
  const outCap = encoded.length + 512;

  const pIn = w.alloc(encoded.length);
  const pRand = w.alloc(rand.length);
  const pOut = w.alloc(outCap);
  if (!pIn || !pRand || !pOut) {
    if (pIn) w.dealloc(pIn, encoded.length);
    if (pRand) w.dealloc(pRand, rand.length);
    if (pOut) w.dealloc(pOut, outCap);
    throw new Error("WASM alloc failed");
  }

  let sealed: Uint8Array;
  try {
    let mem = new Uint8Array(w.memory.buffer);
    mem.set(encoded, pIn);
    mem.set(rand, pRand);
    const n = w.seal_request(pIn, encoded.length, pRand, rand.length, pOut, outCap);
    if (n <= 98 || n > outCap) {
      throw new Error(`WASM seal_request failed (${n})`);
    }
    mem = new Uint8Array(w.memory.buffer);
    sealed = mem.slice(pOut, pOut + n);
  } finally {
    w.dealloc(pIn, encoded.length);
    w.dealloc(pRand, rand.length);
    w.dealloc(pOut, outCap);
  }

  const responseKey = sealed.slice(0, 32);
  const keyId = sealed[32];
  const eph = sealed.slice(33, 98);
  const body = sealed.slice(98);

  const res = await fetch(`${CINEJOY_API_BASE}/g`, {
    method: "POST",
    headers: {
      "User-Agent": USER_AGENT,
      "Content-Type": "text/plain;charset=UTF-8",
      Origin: CINEJOY_SITE_URL,
      Referer: `${CINEJOY_SITE_URL}/`,
    },
    body,
    signal: AbortSignal.timeout(5000),
  });

  if (!res.ok) {
    throw new LumenHttpError(`Gateway HTTP ${res.status}`, res.status);
  }

  const encrypted = new Uint8Array(await res.arrayBuffer());
  if (encrypted.length < 28) {
    throw new Error("Malformed encrypted response");
  }

  const aad = new Uint8Array(LUMEN_AAD_PREFIX.length + 3 + eph.length);
  aad.set(LUMEN_AAD_PREFIX);
  aad.set([0, 2, keyId], LUMEN_AAD_PREFIX.length);
  aad.set(eph, LUMEN_AAD_PREFIX.length + 3);

  const aesKey = await globalThis.crypto.subtle.importKey(
    "raw",
    responseKey,
    "AES-GCM",
    false,
    ["decrypt"],
  );
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: encrypted.slice(0, 12),
      additionalData: aad,
      tagLength: 128,
    },
    aesKey,
    encrypted.slice(12),
  );

  return JSON.parse(LUMEN_TEXT_DECODER.decode(plainBuf)) as {
    status: number;
    data: unknown;
  };
}

async function callCinejoyGateway(
  path: string,
  payload: Record<string, string>,
): Promise<{ status: number; data: unknown } | null> {
  try {
    return await sealAndFetchCinejoy(path, payload, false);
  } catch (err) {
    if (err instanceof LumenHttpError && err.httpStatus === 404) {
      try {
        return await sealAndFetchCinejoy(path, payload, true);
      } catch {
        return null;
      }
    }
    return null;
  }
}

interface CinejoyServerInfo {
  name: string;
  status: string;
  "4k"?: boolean;
}

interface CinejoyCaption {
  id?: string;
  url?: string;
  language?: string;
  type?: string;
}

interface CinejoyStreamEntry {
  type?: string;
  id?: string;
  playlist?: string;
  captions?: CinejoyCaption[];
  qualities?: Record<string, { url?: string }>;
}

interface CinejoyProviderPayload {
  stream?: CinejoyStreamEntry[];
  qualities?: Record<string, { url?: string }>;
  error?: string;
}

async function fetchActiveCinejoyServers(): Promise<CinejoyServerInfo[]> {
  const cacheKey = "cj:servers";
  const cached = getCached<CinejoyServerInfo[]>(cacheKey);
  if (cached) return cached;

  const data = await fetchJson<{ servers?: CinejoyServerInfo[] }>(
    `${CINEJOY_API_BASE}/servers`,
    {
      Origin: CINEJOY_SITE_URL,
      Referer: `${CINEJOY_SITE_URL}/`,
    },
    4000,
  );

  const okServers = (data?.servers || []).filter(
    (s) => Boolean(s?.name) && s.status === "ok",
  );
  const ranked = [...okServers].sort((a, b) => {
    const ia = PREFERRED_SERVER_ORDER.indexOf(a.name);
    const ib = PREFERRED_SERVER_ORDER.indexOf(b.name);
    const ra = ia === -1 ? 99 : ia;
    const rb = ib === -1 ? 99 : ib;
    return ra - rb;
  });

  if (ranked.length > 0) {
    setCached(cacheKey, ranked, 60 * 1000);
  }
  return ranked;
}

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
  const match172 = lower.match(/^172\.(\d+)\./);
  if (match172) {
    const octet = Number.parseInt(match172[1], 10);
    if (octet >= 16 && octet <= 31) return true;
  }
  return false;
}

export function signCinejoyProxyUrl(url: string): string {
  return createHmac("sha256", PROXY_HMAC_SECRET)
    .update(url)
    .digest("base64url")
    .slice(0, 22);
}

export function verifyCinejoyProxyUrl(rawUrl: string, sig: string): URL | null {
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
  const expected = signCinejoyProxyUrl(rawUrl);
  if (expected.length !== sig.length) return null;
  try {
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function buildCinejoyHlsProxyUrl(
  targetUrl: string,
  origin: string,
  kind: "master" | "playlist" | "segment-mp4" | "segment-ts" | "sub" | "key",
): string {
  const sig = signCinejoyProxyUrl(targetUrl);
  const encoded = encodeURIComponent(targetUrl);
  const suffixMap: Record<typeof kind, string> = {
    master: "/cinejoy/proxy/hls/master.m3u8",
    playlist: "/cinejoy/proxy/hls/playlist.m3u8",
    "segment-mp4": "/cinejoy/proxy/hls/segment.mp4",
    "segment-ts": "/cinejoy/proxy/hls/segment.ts",
    sub: "/cinejoy/proxy/hls/sub.vtt",
    key: "/cinejoy/proxy/hls/key.bin",
  };
  return `${origin}${suffixMap[kind]}?u=${encoded}&s=${encodeURIComponent(sig)}`;
}

async function verifyMasterPlaylistPlayable(playlistUrl: string): Promise<{
  ok: boolean;
  resolutionHint?: string;
}> {
  try {
    const res = await fetch(playlistUrl, {
      headers: {
        "User-Agent": USER_AGENT,
        Origin: CINEJOY_SITE_URL,
        Referer: `${CINEJOY_SITE_URL}/`,
      },
      signal: AbortSignal.timeout(2200),
    });
    if (!res.ok) return { ok: false };
    const text = await res.text();
    if (!text.trimStart().startsWith("#EXTM3U")) return { ok: false };

    const is4k = /RESOLUTION=\d+x\d+/i.test(text) && /RESOLUTION=(?:3840|4096|2560)x/i.test(text);
    const is1080 = /RESOLUTION=\d+x108\d/i.test(text);
    const is720 = /RESOLUTION=\d+x720/i.test(text);
    const resolutionHint = is4k ? "4K" : is1080 ? "1080p" : is720 ? "720p" : undefined;

    if (playlistUrl.toLowerCase().includes(".txt")) {
      const childLine = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("#"));
      if (!childLine) return { ok: false };
      const childUrl = new URL(childLine, playlistUrl).toString();
      const childRes = await fetch(childUrl, {
        headers: {
          "User-Agent": USER_AGENT,
          Origin: CINEJOY_SITE_URL,
          Referer: `${CINEJOY_SITE_URL}/`,
        },
        signal: AbortSignal.timeout(1800),
      });
      if (!childRes.ok) return { ok: false };
    }

    return { ok: true, resolutionHint };
  } catch {
    return { ok: false };
  }
}

function mapCaptions(
  captions: CinejoyCaption[] | undefined,
  origin: string,
): StremioSubtitle[] {
  return (captions || [])
    .filter((c) => typeof c.url === "string" && c.url.startsWith("https://"))
    .slice(0, 20)
    .map((c, idx) => ({
      id: `cj-sub-${idx}-${c.language || c.id || "en"}`,
      url: buildCinejoyHlsProxyUrl(c.url!, origin, "sub"),
      lang: c.language || c.id || "eng",
    }));
}

async function resolveSingleServer(
  server: CinejoyServerInfo,
  mediaType: "movie" | "tv",
  payload: Record<string, string>,
  origin: string,
): Promise<StremioStream[]> {
  const endpointPath = `/${server.name}/${mediaType === "tv" ? "series" : "movie"}`;
  const resp = await callCinejoyGateway(endpointPath, payload);
  if (!resp || resp.status < 200 || resp.status >= 300) return [];

  const data = resp.data as CinejoyProviderPayload | null;
  if (!data) return [];

  const streams: StremioStream[] = [];
  const entries = Array.isArray(data.stream) ? data.stream : [];

  for (const entry of entries) {
    if (entry.type === "file" && entry.qualities) {
      const sorted = Object.entries(entry.qualities)
        .filter(([, q]) => q?.url && q.url.startsWith("https://"))
        .sort((a, b) => Number.parseInt(b[0], 10) - Number.parseInt(a[0], 10));

      for (const [qLabel, qObj] of sorted) {
        streams.push({
          name: `CineJoy · ${server.name}\n${qLabel}p`,
          title: `${server.name} Direct MP4 · ${qLabel}p`,
          url: qObj.url!,
          behaviorHints: {
            bingeGroup: `cinejoy-${server.name.toLowerCase()}-${qLabel}`,
          },
        });
      }
      continue;
    }

    let targetEntry: CinejoyStreamEntry | null = entry;
    if (entry.playlist && !entry.playlist.startsWith("http")) {
      const embedResp = await callCinejoyGateway(endpointPath, {
        ...payload,
        embed: entry.playlist,
      });
      const embedData = embedResp?.data as CinejoyProviderPayload | null;
      targetEntry = embedData?.stream?.[0] || null;
    }

    const playlistUrl = targetEntry?.playlist;
    if (!playlistUrl || !playlistUrl.startsWith("https://")) continue;

    const check = await verifyMasterPlaylistPlayable(playlistUrl);
    if (!check.ok) continue;

    const qualityTag = check.resolutionHint || (server["4k"] ? "4K · Adaptive" : "1080p");
    const subtitles = mapCaptions(targetEntry?.captions, origin);
    const proxiedUrl = buildCinejoyHlsProxyUrl(playlistUrl, origin, "master");

    streams.push({
      name: `CineJoy · ${server.name}\n${qualityTag}`,
      title: `${server.name} Fast HLS · Adaptive${subtitles.length > 0 ? ` · ${subtitles.length} Subtitles` : ""}`,
      url: proxiedUrl,
      subtitles: subtitles.length > 0 ? subtitles : undefined,
      behaviorHints: {
        bingeGroup: `cinejoy-${server.name.toLowerCase()}-hls`,
      },
    });
    break;
  }

  if (streams.length === 0 && data.qualities) {
    const sorted = Object.entries(data.qualities)
      .filter(([, q]) => q?.url && q.url.startsWith("https://"))
      .sort((a, b) => Number.parseInt(b[0], 10) - Number.parseInt(a[0], 10));

    for (const [qLabel, qObj] of sorted) {
      streams.push({
        name: `CineJoy · ${server.name}\n${qLabel}p`,
        title: `${server.name} Direct MP4 · ${qLabel}p`,
        url: qObj.url!,
        behaviorHints: {
          bingeGroup: `cinejoy-${server.name.toLowerCase()}-${qLabel}`,
        },
      });
    }
  }

  return streams;
}

export async function fetchCinejoyStreams(
  type: MediaType,
  rawId: string,
  origin: string,
): Promise<StremioStream[]> {
  const resolved = await resolveCinejoyStremioId(type, rawId);
  if (!resolved) return [];

  const { mediaType, tmdbId, imdbId: initialImdb, season, episode } = resolved;
  const cacheKey = `cj:streams:${origin}:${mediaType}:${tmdbId}:${season || 0}:${episode || 0}`;
  const cached = getCached<StremioStream[]>(cacheKey);
  if (cached) return cached;

  const [servers, tmdbSummary] = await Promise.all([
    fetchActiveCinejoyServers(),
    fetchTmdb<TmdbDetailResponse>(
      `/${mediaType}/${tmdbId}`,
      { append_to_response: "external_ids" },
      3000,
    ),
  ]);

  const title = (mediaType === "movie" ? tmdbSummary?.title : tmdbSummary?.name) || "";
  const rawDate =
    (mediaType === "movie" ? tmdbSummary?.release_date : tmdbSummary?.first_air_date) || "";
  const year = rawDate.slice(0, 4);
  const imdbId = initialImdb || tmdbSummary?.imdb_id || tmdbSummary?.external_ids?.imdb_id || "";

  const payload: Record<string, string> = {
    tmdb: String(tmdbId),
  };
  if (imdbId) payload.imdb = imdbId;
  if (year) payload.year = year;
  if (title) payload.title = title;
  if (mediaType === "tv") {
    payload.season = String(season || 1);
    payload.episode = String(episode || 1);
  }

  const perServerResults = await Promise.all(
    servers.map((srv) =>
      withDeadline(resolveSingleServer(srv, mediaType, payload, origin), 5200, []),
    ),
  );

  const mediaStreams = perServerResults.flat();
  const watchPageUrl =
    mediaType === "tv"
      ? `${CINEJOY_SITE_URL}/tv/${tmdbId}?season=${season || 1}&episode=${episode || 1}`
      : `${CINEJOY_SITE_URL}/movie/${tmdbId}`;

  const streams: StremioStream[] = [
    ...mediaStreams,
    {
      name: "CineJoy Web",
      title: "Watch on cinejoy.pk in browser",
      externalUrl: watchPageUrl,
    },
  ];

  if (mediaStreams.length > 0) {
    setCached(cacheKey, streams, 3 * 60 * 1000);
  }
  return streams;
}

export interface CinejoyProxyAssetResult {
  status: number;
  contentType: string;
  bodyText?: string;
  bodyBuffer?: Buffer;
  bodyStream?: ReadableStream<Uint8Array> | null;
  headers: Record<string, string>;
}

function rewriteCinejoyHlsPlaylist(
  playlist: string,
  baseUrl: URL,
  origin: string,
): string {
  const isFmp4 = /#EXT-X-MAP:/i.test(playlist);
  const segKind: "segment-mp4" | "segment-ts" = isFmp4 ? "segment-mp4" : "segment-ts";

  const toProxy = (
    ref: string,
    kind: "playlist" | "segment-mp4" | "segment-ts" | "sub" | "key",
  ): string => {
    const abs = new URL(ref, baseUrl).toString();
    return buildCinejoyHlsProxyUrl(abs, origin, kind);
  };

  let expectVariantPlaylist = false;

  return playlist
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      if (trimmed.startsWith("#")) {
        if (trimmed.startsWith("#EXT-X-STREAM-INF")) {
          expectVariantPlaylist = true;
          return line;
        }
        if (trimmed.startsWith("#EXT-X-MEDIA")) {
          const isSubs = /TYPE=SUBTITLES/i.test(trimmed);
          return line.replace(/URI="([^"]+)"/g, (_m, uri: string) => {
            const lowerUri = uri.toLowerCase();
            const kind =
              isSubs && (lowerUri.includes(".vtt") || lowerUri.includes(".srt"))
                ? "sub"
                : "playlist";
            return `URI="${toProxy(uri, kind)}"`;
          });
        }
        if (trimmed.startsWith("#EXT-X-KEY")) {
          return line.replace(/URI="([^"]+)"/g, (_m, uri: string) => {
            return `URI="${toProxy(uri, "key")}"`;
          });
        }
        if (trimmed.startsWith("#EXT-X-MAP")) {
          return line.replace(/URI="([^"]+)"/g, (_m, uri: string) => {
            return `URI="${toProxy(uri, "segment-mp4")}"`;
          });
        }
        return line.replace(/URI="([^"]+)"/g, (_m, uri: string) => {
          return `URI="${toProxy(uri, segKind)}"`;
        });
      }

      if (expectVariantPlaylist) {
        expectVariantPlaylist = false;
        return toProxy(trimmed, "playlist");
      }

      const lower = trimmed.toLowerCase();
      if (lower.includes(".m3u8") || lower.includes("/playlist.")) {
        if (
          lower.endsWith(".m3u8") ||
          lower.includes(".m3u8?") ||
          /playlist\.(jpg|png|txt)(\?|$)/.test(lower)
        ) {
          return toProxy(trimmed, "playlist");
        }
      }

      return toProxy(trimmed, segKind);
    })
    .join("\n");
}

function isImageWrapperMagic(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return true;
  }
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return true;
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return true;
  }
  return false;
}

function stripImageWrapperFromMpegTs(buf: Buffer): Buffer {
  let tsStart = -1;
  const searchLimit = Math.min(2048, buf.length - 377);
  for (let i = 0; i < searchLimit; i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) {
      tsStart = i;
      break;
    }
  }
  if (tsStart === -1) return buf;
  const packetCount = Math.floor((buf.length - tsStart) / 188);
  const tsEnd = tsStart + packetCount * 188;
  return buf.subarray(tsStart, tsEnd);
}

function inferCinejoyAssetContentType(
  proxyPathname: string,
  targetPathname: string,
  upstreamType: string,
): string {
  const lowerProxy = proxyPathname.toLowerCase();
  const lowerTarget = targetPathname.toLowerCase();
  if (lowerProxy.endsWith(".m3u8") || lowerTarget.endsWith(".m3u8")) {
    return "application/vnd.apple.mpegurl; charset=utf-8";
  }
  if (lowerProxy.endsWith(".vtt") || lowerTarget.endsWith(".vtt")) {
    return "text/vtt; charset=utf-8";
  }
  if (lowerTarget.endsWith(".srt")) {
    return "application/x-subrip; charset=utf-8";
  }
  if (lowerProxy.endsWith(".ts") || lowerTarget.endsWith(".ts")) {
    return "video/mp2t";
  }
  if (
    lowerProxy.endsWith(".mp4") ||
    lowerTarget.endsWith(".mp4") ||
    lowerTarget.endsWith(".m4s") ||
    lowerTarget.endsWith(".jpg") ||
    lowerTarget.endsWith(".jpeg") ||
    lowerTarget.endsWith(".png") ||
    lowerTarget.endsWith(".webp") ||
    upstreamType.startsWith("image/")
  ) {
    return "video/mp4";
  }
  return upstreamType || "application/octet-stream";
}

export async function proxyCinejoyHlsAsset(
  targetUrl: URL,
  origin: string,
  proxyPathname: string,
  rangeHeader?: string,
  method: "GET" | "HEAD" = "GET",
): Promise<CinejoyProxyAssetResult> {
  const upstreamHeaders: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Origin: CINEJOY_SITE_URL,
    Referer: `${CINEJOY_SITE_URL}/`,
  };
  if (rangeHeader) {
    upstreamHeaders.Range = rangeHeader;
  }

  const upstream = await fetch(targetUrl.toString(), {
    method,
    headers: upstreamHeaders,
    signal: AbortSignal.timeout(15000),
  });

  const rawType = upstream.headers.get("content-type") || "application/octet-stream";
  const lowerTarget = targetUrl.pathname.toLowerCase();
  const lowerProxy = proxyPathname.toLowerCase();

  const maybePlaylist =
    lowerProxy.endsWith(".m3u8") ||
    lowerTarget.endsWith(".m3u8") ||
    lowerTarget.endsWith(".txt") ||
    /playlist\.(jpg|png)$/i.test(lowerTarget) ||
    rawType.includes("mpegurl") ||
    rawType.includes("x-mpegURL");

  if (maybePlaylist && upstream.ok) {
    if (method === "HEAD") {
      return {
        status: 200,
        contentType: "application/vnd.apple.mpegurl; charset=utf-8",
        bodyText: "",
        headers: { "Cache-Control": "public, max-age=60" },
      };
    }
    const text = await upstream.text();
    if (text.trimStart().startsWith("#EXTM3U")) {
      const rewritten = rewriteCinejoyHlsPlaylist(text, targetUrl, origin);
      return {
        status: 200,
        contentType: "application/vnd.apple.mpegurl; charset=utf-8",
        bodyText: rewritten,
        headers: { "Cache-Control": "public, max-age=60" },
      };
    }
    return {
      status: 200,
      contentType: rawType,
      bodyText: text,
      headers: { "Cache-Control": "public, max-age=60" },
    };
  }

  if (
    upstream.ok &&
    method === "GET" &&
    !rangeHeader &&
    (lowerProxy.endsWith(".ts") || rawType.startsWith("image/"))
  ) {
    const rawBuf = Buffer.from(await upstream.arrayBuffer());
    if (isImageWrapperMagic(rawBuf)) {
      const stripped = stripImageWrapperFromMpegTs(rawBuf);
      return {
        status: 200,
        contentType: "video/mp2t",
        bodyBuffer: stripped,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Length": String(stripped.length),
          "Cache-Control": "public, max-age=3600",
        },
      };
    }
    return {
      status: upstream.status,
      contentType: inferCinejoyAssetContentType(proxyPathname, targetUrl.pathname, rawType),
      bodyBuffer: rawBuf,
      headers: {
        "Accept-Ranges": upstream.headers.get("accept-ranges") || "bytes",
        "Content-Length": String(rawBuf.length),
        "Cache-Control": "public, max-age=3600",
      },
    };
  }

  const contentType = inferCinejoyAssetContentType(proxyPathname, targetUrl.pathname, rawType);
  const extraHeaders: Record<string, string> = {
    "Accept-Ranges": upstream.headers.get("accept-ranges") || "bytes",
    "Cache-Control": "public, max-age=3600",
  };
  const contentLength = upstream.headers.get("content-length");
  if (contentLength) extraHeaders["Content-Length"] = contentLength;
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) extraHeaders["Content-Range"] = contentRange;

  return {
    status: upstream.status,
    contentType,
    bodyStream: method === "HEAD" ? null : upstream.body,
    headers: extraHeaders,
  };
}
