import {
  MOVIE_GENRE_BY_ID,
  MOVIE_GENRE_QUERY_MAP,
  SERIES_GENRE_BY_ID,
  SERIES_GENRE_QUERY_MAP,
} from "./genres.ts";
import type {
  MediaType,
  StremioMetaDetail,
  StremioMetaPreview,
  StremioStream,
  StremioSubtitle,
  StremioVideo,
} from "./types.ts";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ALLOWED_UPSTREAM_HOSTS = new Set(["7shows.st", "www.7shows.st", "7movies.fyi"]);

export function getSevenShowsBaseUrl(): string {
  const raw = process.env.SEVENSHOWS_BASE_URL?.trim() || "https://7shows.st";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" && ALLOWED_UPSTREAM_HOSTS.has(parsed.hostname)) {
      return parsed.origin;
    }
  } catch {
    // Fallback to default verified origin
  }
  return "https://7shows.st";
}

const TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p";
const PUNKFLIX_BASE = "https://punkflix.net";
const VIDQUEEN_REFERER = "https://player.vidqueen.st/";
const FLIKHUB_BASE = "https://proxy3.flikhub.net";
const CINEZO_ORIGIN = "https://player.cinezo.live";
const CINEZO_REFERER = "https://player.cinezo.live/";
const CINEMETA_BASE = "https://v3-cinemeta.strem.io";

// Lightweight in-memory TTL cache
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
  headers: Record<string, string>,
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

interface SevenShowsSearchItem {
  id: number;
  title: string;
  year?: string;
  releaseDate?: string;
  rating?: number;
  backdrop?: string;
  poster?: string;
  mediaType: "movie" | "tv";
  genre?: string;
  description?: string;
}

interface SevenShowsSearchResponse {
  results?: SevenShowsSearchItem[];
}

function mapTmdbPreview(item: TmdbListItem, type: MediaType): StremioMetaPreview | null {
  if (!item?.id) return null;
  const title = (type === "movie" ? item.title : item.name) || item.title || item.name;
  if (!title) return null;
  const rawDate = type === "movie" ? item.release_date : item.first_air_date;
  const year = rawDate ? rawDate.slice(0, 4) : undefined;
  const genreLookup = type === "movie" ? MOVIE_GENRE_BY_ID : SERIES_GENRE_BY_ID;
  const genres = (item.genre_ids || [])
    .map((gid) => genreLookup[gid])
    .filter((g): g is string => Boolean(g));

  return {
    id: `7shows:${type === "movie" ? "movie" : "tv"}:${item.id}`,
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
  const map = type === "movie" ? MOVIE_GENRE_QUERY_MAP : SERIES_GENRE_QUERY_MAP;
  if (map[genre]) return map[genre];

  const normalized = genre.trim().toLowerCase();
  for (const [label, value] of Object.entries(map)) {
    if (label.toLowerCase() === normalized) return value;
  }
  if (type === "series" && normalized === "war") return "10768";
  if (type === "series" && normalized === "sci-fi") return "10765";
  if (type === "movie" && (normalized === "sci-fi" || normalized === "scifi")) return "878";
  return undefined;
}

export async function fetchSevenShowsCatalog(params: {
  type: MediaType;
  catalogId: string;
  skip?: number;
  genre?: string;
  search?: string;
}): Promise<StremioMetaPreview[]> {
  const baseUrl = getSevenShowsBaseUrl();
  const { type, catalogId, skip = 0, genre, search } = params;

  if (search && search.trim().length > 0) {
    const q = search.trim();
    const cacheKey = `search:${type}:${q.toLowerCase()}`;
    const cached = getCached<StremioMetaPreview[]>(cacheKey);
    if (cached) return cached;

    const data = await fetchJson<SevenShowsSearchResponse>(
      `${baseUrl}/api/search?v=5&q=${encodeURIComponent(q)}`,
      { Referer: `${baseUrl}/` },
    );

    const targetMedia = type === "movie" ? "movie" : "tv";
    const metas: StremioMetaPreview[] = (data?.results || [])
      .filter((r) => r.mediaType === targetMedia && Number.isInteger(r.id))
      .map((r) => ({
        id: `7shows:${targetMedia}:${r.id}`,
        type,
        name: r.title,
        poster: r.poster || undefined,
        posterShape: "poster",
        background: r.backdrop || undefined,
        description: r.description || undefined,
        releaseInfo: r.year || undefined,
        imdbRating:
          typeof r.rating === "number" && r.rating > 0 ? r.rating.toFixed(1) : undefined,
      }));

    return setCached(cacheKey, metas, 5 * 60 * 1000);
  }

  const page = Math.floor(Math.max(0, skip) / 20) + 1;
  const cacheKey = `cat:${type}:${catalogId}:p${page}:g=${genre || ""}`;
  const cached = getCached<StremioMetaPreview[]>(cacheKey);
  if (cached) return cached;

  const tmdbMedia = type === "movie" ? "movie" : "tv";
  const genreQuery = resolveGenreQuery(type, genre);

  let tmdbUrl: string;
  if (genreQuery) {
    if (genreQuery.startsWith("path:")) {
      const apiPath = genreQuery.slice("path:".length);
      tmdbUrl = `${baseUrl}/api/tmdb?path=${apiPath}&page=${page}`;
    } else {
      tmdbUrl = `${baseUrl}/api/tmdb?path=/discover/${tmdbMedia}&with_genres=${encodeURIComponent(genreQuery)}&sort_by=popularity.desc&page=${page}`;
    }
  } else if (catalogId.includes("top-rated")) {
    tmdbUrl = `${baseUrl}/api/tmdb?path=/${tmdbMedia}/top_rated&page=${page}`;
  } else if (catalogId.includes("now-playing") && tmdbMedia === "movie") {
    tmdbUrl = `${baseUrl}/api/tmdb?path=/movie/now_playing&page=${page}`;
  } else if (catalogId.includes("on-air") && tmdbMedia === "tv") {
    tmdbUrl = `${baseUrl}/api/tmdb?path=/tv/on_the_air&page=${page}`;
  } else if (catalogId.includes("popular")) {
    tmdbUrl = `${baseUrl}/api/tmdb?path=/${tmdbMedia}/popular&page=${page}`;
  } else {
    tmdbUrl = `${baseUrl}/api/tmdb?path=/trending/${tmdbMedia}/week&page=${page}`;
  }

  const data = await fetchJson<TmdbListResponse>(tmdbUrl, { Referer: `${baseUrl}/` });
  const metas = (data?.results || [])
    .map((item) => mapTmdbPreview(item, type))
    .filter((m): m is StremioMetaPreview => m !== null);

  return setCached(cacheKey, metas, 10 * 60 * 1000);
}

interface TmdbDetailResponse {
  id: number;
  imdb_id?: string | null;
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
  number_of_seasons?: number;
  seasons?: Array<{ season_number: number; episode_count: number; name: string }>;
  credits?: {
    cast?: Array<{ name: string }>;
    crew?: Array<{ name: string; job?: string }>;
  };
  created_by?: Array<{ name: string }>;
  videos?: {
    results?: Array<{ key: string; site: string; type: string }>;
  };
}

interface TmdbImagesResponse {
  logos?: Array<{ file_path: string; iso_639_1?: string | null; vote_average?: number }>;
}

interface SevenShowsSeasonResponse {
  episodes?: Array<{
    id: number;
    episode_number: number;
    name?: string;
    overview?: string;
    air_date?: string;
    still_path?: string | null;
    runtime?: number | null;
  }>;
}

interface CinemetaMetaResponse {
  meta?: {
    id: string;
    type: MediaType;
    name: string;
    year?: string;
    moviedb_id?: number;
  };
}

export interface ResolvedId {
  mediaType: "movie" | "tv";
  tmdbId: number;
  season?: number;
  episode?: number;
}

function normalizeTitleForMatch(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export async function resolveStremioId(
  type: MediaType,
  rawId: string,
): Promise<ResolvedId | null> {
  const decoded = decodeURIComponent(rawId).trim();

  // Format 1: 7shows:movie:27205 or 7shows:tv:1396 or 7shows:tv:1396:1:1
  if (decoded.startsWith("7shows:")) {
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

  // Format 2: tmdb:27205, tmdb:1396:1:1, tmdb:movie:27205, or tmdb:tv:1396:1:1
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

  // Format 3: Bare numeric TMDB ID like 27205 or 1396:1:1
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

  // Format 4: IMDb ID tt1375666 or tt0903747:1:1
  if (decoded.startsWith("tt")) {
    const parts = decoded.split(":");
    const imdbId = parts[0];
    if (!/^tt\d{5,10}$/.test(imdbId)) return null;
    const season = parts[1] ? Number.parseInt(parts[1], 10) : undefined;
    const episode = parts[2] ? Number.parseInt(parts[2], 10) : undefined;

    const cacheKey = `imdb2tmdb:${type}:${imdbId}`;
    let tmdbId = getCached<number>(cacheKey);

    if (!tmdbId) {
      const cine = await fetchJson<CinemetaMetaResponse>(
        `${CINEMETA_BASE}/meta/${type}/${imdbId}.json`,
        {},
        3000,
      );
      if (cine?.meta?.moviedb_id && Number.isInteger(cine.meta.moviedb_id)) {
        tmdbId = cine.meta.moviedb_id;
      } else if (cine?.meta?.name) {
        const baseUrl = getSevenShowsBaseUrl();
        const search = await fetchJson<SevenShowsSearchResponse>(
          `${baseUrl}/api/search?v=5&q=${encodeURIComponent(cine.meta.name)}`,
          { Referer: `${baseUrl}/` },
          3500,
        );
        const targetMedia = type === "series" ? "tv" : "movie";
        const yearPrefix = (cine.meta.year || "").slice(0, 4);
        const targetTitle = normalizeTitleForMatch(cine.meta.name);
        const candidates = (search?.results || []).filter(
          (r) => r.mediaType === targetMedia && Number.isInteger(r.id),
        );
        const match =
          candidates.find(
            (r) =>
              (!yearPrefix || r.year === yearPrefix) &&
              normalizeTitleForMatch(r.title) === targetTitle,
          ) ||
          candidates.find((r) => normalizeTitleForMatch(r.title) === targetTitle) ||
          candidates.find((r) => !yearPrefix || r.year === yearPrefix) ||
          candidates[0];
        if (match?.id) tmdbId = match.id;
      }
      if (tmdbId) setCached(cacheKey, tmdbId, 24 * 60 * 60 * 1000);
    }

    if (!tmdbId) return null;
    return {
      mediaType: type === "series" ? "tv" : "movie",
      tmdbId,
      season: Number.isInteger(season) ? season : undefined,
      episode: Number.isInteger(episode) ? episode : undefined,
    };
  }

  return null;
}

function pickBestLogo(images: TmdbImagesResponse | null): string | undefined {
  const logos = images?.logos || [];
  if (logos.length === 0) return undefined;
  const english = logos.filter((l) => l.iso_639_1 === "en");
  const chosen = (english.length > 0 ? english : logos)[0];
  return chosen?.file_path ? `${TMDB_IMAGE_BASE}/w500${chosen.file_path}` : undefined;
}

export async function fetchSevenShowsMeta(
  type: MediaType,
  rawId: string,
): Promise<StremioMetaDetail | null> {
  const resolved = await resolveStremioId(type, rawId);
  if (!resolved) return null;

  const { mediaType, tmdbId } = resolved;
  const cacheKey = `meta:${mediaType}:${tmdbId}`;
  const cached = getCached<StremioMetaDetail>(cacheKey);
  if (cached) {
    return { ...cached, id: rawId };
  }

  const baseUrl = getSevenShowsBaseUrl();
  const [detail, images] = await Promise.all([
    fetchJson<TmdbDetailResponse>(`${baseUrl}/api/tmdb?path=/${mediaType}/${tmdbId}`, {
      Referer: `${baseUrl}/`,
    }),
    fetchJson<TmdbImagesResponse>(
      `${baseUrl}/api/tmdb?path=/${mediaType}/${tmdbId}/images`,
      { Referer: `${baseUrl}/` },
    ),
  ]);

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
        const sData = await fetchJson<SevenShowsSeasonResponse>(
          `${baseUrl}/api/tv/${tmdbId}/season/${seasonNum}`,
          { Referer: `${baseUrl}/tv/${tmdbId}` },
          6000,
        );
        return { seasonNum, episodes: sData?.episodes || [] };
      }),
    );

    videos = [];
    for (const { seasonNum, episodes } of seasonResults) {
      for (const ep of episodes) {
        videos.push({
          id: `7shows:tv:${tmdbId}:${seasonNum}:${ep.episode_number}`,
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
    id: `7shows:${mediaType}:${tmdbId}`,
    type,
    name,
    poster: detail.poster_path ? `${TMDB_IMAGE_BASE}/w500${detail.poster_path}` : undefined,
    posterShape: "poster",
    background: detail.backdrop_path
      ? `${TMDB_IMAGE_BASE}/w1280${detail.backdrop_path}`
      : undefined,
    logo: pickBestLogo(images),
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

interface SevenShowsDownloadRow {
  file: string;
  quality?: string;
  size?: string;
  bytes?: number;
  languages?: string[];
  tags?: string[];
  source?: string;
  token: string;
}

interface SevenShowsDownloadsResponse {
  rows?: SevenShowsDownloadRow[];
}

interface SevenShowsDownloadFileResponse {
  url?: string;
}

interface PunkflixStreamResponse {
  id?: string;
  title?: string;
  quality?: {
    resolution?: string;
    video_codec?: string;
    video_bitrate_kbps?: number;
    hdr?: string;
  };
  stream?: {
    hls?: string;
    original?: string;
  };
  subtitles?: Array<{
    language?: string;
    lang?: string;
    title?: string;
    url?: string;
  }>;
}

interface FlikHubResponse {
  source?: {
    source?: string;
    label?: string;
    url?: string;
    type?: string;
  };
}

async function fetchDirectDownloadStreams(
  baseUrl: string,
  mediaType: "movie" | "tv",
  tmdbId: number,
  season?: number,
  episode?: number,
): Promise<StremioStream[]> {
  const qs = new URLSearchParams({
    type: mediaType,
    id: String(tmdbId),
    ...(mediaType === "tv"
      ? { season: String(season || 1), episode: String(episode || 1) }
      : {}),
  });

  const referer =
    mediaType === "tv" ? `${baseUrl}/tv/${tmdbId}/watch` : `${baseUrl}/movie/${tmdbId}/watch`;

  const secHeaders = {
    Referer: referer,
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
  };

  const dl = await fetchJson<SevenShowsDownloadsResponse>(
    `${baseUrl}/api/downloads?${qs.toString()}`,
    secHeaders,
    2800,
  );

  // Probe up to 6 rows with a fast per-row timeout so serverless platforms never time out
  const rows = (dl?.rows || []).slice(0, 6);
  if (rows.length === 0) return [];

  const resolved = await Promise.all(
    rows.map(async (row): Promise<StremioStream | null> => {
      const fileRes = await fetchJson<SevenShowsDownloadFileResponse>(
        `${baseUrl}/api/downloads/file?t=${encodeURIComponent(row.token)}`,
        secHeaders,
        2400,
      );
      if (!fileRes?.url || !fileRes.url.startsWith("https://")) return null;

      const quality = row.quality || "HD";
      const langs = row.languages?.length ? row.languages.join(" / ") : "Original";
      const tags = row.tags?.length ? row.tags.join(" · ") : "";
      const metaLine = [row.size, langs, tags].filter(Boolean).join(" · ");

      return {
        name: `7Shows Direct\n${quality}`,
        title: `${row.file}\n${metaLine}`,
        url: fileRes.url,
        behaviorHints: {
          bingeGroup: `7shows-direct-${quality}`,
          filename: row.file,
          videoSize: typeof row.bytes === "number" ? row.bytes : undefined,
        },
      };
    }),
  );

  return resolved.filter((s): s is StremioStream => s !== null);
}

async function fetchHlsAdaptiveStreams(
  mediaType: "movie" | "tv",
  tmdbId: number,
  origin: string,
  season?: number,
  episode?: number,
): Promise<StremioStream[]> {
  const endpoint =
    mediaType === "tv"
      ? `${PUNKFLIX_BASE}/tv/${tmdbId}/${season || 1}/${episode || 1}.json`
      : `${PUNKFLIX_BASE}/movie/${tmdbId}.json`;

  const data = await fetchJson<PunkflixStreamResponse>(
    endpoint,
    { Referer: VIDQUEEN_REFERER },
    4500,
  );

  const hlsUrl = data?.stream?.hls || data?.stream?.original;
  if (!hlsUrl || !hlsUrl.startsWith("https://")) return [];

  const resStr = data?.quality?.resolution || "";
  const height = Number.parseInt(resStr.split("x")[1] || "", 10);
  const resLabel =
    height >= 2000 ? "4K" : height >= 1000 ? "1080p" : height >= 700 ? "720p" : "Auto HLS";
  const codec = data?.quality?.video_codec ? data.quality.video_codec.toUpperCase() : "HLS";
  const hdr = data?.quality?.hdr && data.quality.hdr !== "SDR" ? ` · ${data.quality.hdr}` : "";
  const bitrate = data?.quality?.video_bitrate_kbps
    ? ` · ${(data.quality.video_bitrate_kbps / 1000).toFixed(1)} Mbps`
    : "";

  const subtitles: StremioSubtitle[] = (data?.subtitles || [])
    .filter((sub) => typeof sub.url === "string" && sub.url.startsWith("https://"))
    .slice(0, 20)
    .map((sub, idx) => ({
      id: `sub-${idx}-${sub.language || sub.lang || "en"}`,
      url: `${origin}/proxy/hls/sub.vtt?u=${encodeURIComponent(sub.url!)}`,
      lang: sub.title
        ? `${sub.language || sub.lang || "eng"} (${sub.title})`
        : sub.language || sub.lang || "eng",
    }));

  // Explicit .m3u8 path suffix ensures ExoPlayer, AVPlayer, Nuvio, and Stremio detect HLS reliably
  const proxiedUrl = `${origin}/proxy/hls/master.m3u8?u=${encodeURIComponent(hlsUrl)}`;

  return [
    {
      name: `7Shows Server 1 · HLS\n${resLabel}`,
      title: `${data?.title || "Adaptive Stream"}\nVidQueen HLS Proxy · ${codec}${hdr}${bitrate} · ${subtitles.length} Subtitles`,
      url: proxiedUrl,
      subtitles: subtitles.length > 0 ? subtitles : undefined,
      behaviorHints: {
        bingeGroup: "7shows-hls-proxy",
      },
    },
  ];
}

async function fetchCinezoDashStreams(
  mediaType: "movie" | "tv",
  tmdbId: number,
  origin: string,
  season?: number,
  episode?: number,
): Promise<StremioStream[]> {
  const endpoint =
    mediaType === "tv"
      ? `${FLIKHUB_BASE}/tv?id=${tmdbId}&season=${season || 1}&episode=${episode || 1}`
      : `${FLIKHUB_BASE}/movie?id=${tmdbId}`;

  const data = await fetchJson<FlikHubResponse>(
    endpoint,
    { Referer: CINEZO_REFERER, Origin: CINEZO_ORIGIN },
    4500,
  );

  const mpdUrl = data?.source?.url;
  if (!mpdUrl || !mpdUrl.startsWith("https://")) return [];

  const parsed = isAllowedProxyUrl(mpdUrl, "dash");
  // Skip non-MPD proxy.yenime.net/file links which return 410 Gone
  if (!parsed || !parsed.pathname.endsWith("/manifest.mpd")) return [];

  const label = data?.source?.label || "Cinezo";
  const proxiedMpdUrl = `${origin}/proxy/dash/manifest.mpd?u=${encodeURIComponent(mpdUrl)}`;

  return [
    {
      name: `7Shows Server 2 · DASH\n1080p`,
      title: `${label} Adaptive Stream\nDASH Proxy · Multi-Quality MP4`,
      url: proxiedMpdUrl,
      behaviorHints: {
        bingeGroup: "7shows-cinezo-dash",
      },
    },
  ];
}

export async function fetchSevenShowsStreams(
  type: MediaType,
  rawId: string,
  origin: string,
): Promise<StremioStream[]> {
  const resolved = await resolveStremioId(type, rawId);
  if (!resolved) return [];

  const { mediaType, tmdbId, season, episode } = resolved;
  const cacheKey = `streams:${origin}:${mediaType}:${tmdbId}:${season || 0}:${episode || 0}`;
  const cached = getCached<StremioStream[]>(cacheKey);
  if (cached) return cached;

  const baseUrl = getSevenShowsBaseUrl();

  const [hlsStreams, dashStreams, directStreams] = await Promise.all([
    withDeadline(fetchHlsAdaptiveStreams(mediaType, tmdbId, origin, season, episode), 4800, []),
    withDeadline(fetchCinezoDashStreams(mediaType, tmdbId, origin, season, episode), 4800, []),
    withDeadline(fetchDirectDownloadStreams(baseUrl, mediaType, tmdbId, season, episode), 3600, []),
  ]);

  const watchPageUrl =
    mediaType === "tv"
      ? `${baseUrl}/tv/${tmdbId}/watch?season=${season || 1}&episode=${episode || 1}`
      : `${baseUrl}/movie/${tmdbId}/watch`;

  const streams: StremioStream[] = [
    ...hlsStreams,
    ...directStreams,
    ...dashStreams,
    {
      name: "7Shows Web",
      title: `Watch on ${new URL(baseUrl).hostname} in browser`,
      externalUrl: watchPageUrl,
    },
  ];

  // Only cache when at least one playable media server resolved
  if (hlsStreams.length > 0 || dashStreams.length > 0 || directStreams.length > 0) {
    setCached(cacheKey, streams, 3 * 60 * 1000);
  }
  return streams;
}

export function isAllowedProxyUrl(
  rawUrl: string,
  scope: "hls" | "dash" = "hls",
): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return null;
    if (scope === "hls") {
      if (
        parsed.hostname === "punkflix.net" ||
        parsed.hostname.endsWith(".punkflix.net")
      ) {
        return parsed;
      }
      return null;
    }
    if (scope === "dash") {
      if (parsed.hostname === "proxy.yenime.net") {
        return parsed;
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

export interface ProxyAssetResult {
  status: number;
  contentType: string;
  bodyText?: string;
  bodyStream?: ReadableStream<Uint8Array> | null;
  headers: Record<string, string>;
}

function inferSegmentContentType(pathname: string, upstreamType: string): string {
  const lower = pathname.toLowerCase();
  if (lower.endsWith(".m3u8")) return "application/vnd.apple.mpegurl; charset=utf-8";
  if (lower.endsWith(".vtt")) return "text/vtt; charset=utf-8";
  if (lower.endsWith(".srt")) return "application/x-subrip; charset=utf-8";
  if (lower.endsWith(".ts")) return "video/mp2t";
  if (lower.endsWith(".aac")) return "audio/aac";
  // Punkflix disguises fMP4 init/media segments with .jpg/.png/.webp extensions
  if (
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".png") ||
    lower.endsWith(".webp") ||
    lower.endsWith(".m4s") ||
    lower.endsWith(".mp4")
  ) {
    return "video/mp4";
  }
  if (upstreamType.startsWith("image/")) {
    return "video/mp4";
  }
  return upstreamType || "application/octet-stream";
}

export async function proxyPunkflixAsset(
  targetUrl: URL,
  origin: string,
  rangeHeader?: string,
  method: "GET" | "HEAD" = "GET",
): Promise<ProxyAssetResult> {
  const upstreamHeaders: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Referer: VIDQUEEN_REFERER,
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
  const isPlaylist =
    targetUrl.pathname.toLowerCase().endsWith(".m3u8") ||
    rawType.includes("mpegurl") ||
    rawType.includes("x-mpegURL");

  if (isPlaylist && upstream.ok) {
    if (method === "HEAD") {
      return {
        status: 200,
        contentType: "application/vnd.apple.mpegurl; charset=utf-8",
        bodyText: "",
        headers: {
          "Cache-Control": "public, max-age=60",
        },
      };
    }
    const text = await upstream.text();
    const rewritten = rewriteHlsPlaylist(text, targetUrl, origin);
    return {
      status: 200,
      contentType: "application/vnd.apple.mpegurl; charset=utf-8",
      bodyText: rewritten,
      headers: {
        "Cache-Control": "public, max-age=60",
      },
    };
  }

  const contentType = inferSegmentContentType(targetUrl.pathname, rawType);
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

function buildHlsProxyPath(target: URL, origin: string): string {
  const lower = target.pathname.toLowerCase();
  const encoded = encodeURIComponent(target.toString());
  if (lower.endsWith(".m3u8")) return `${origin}/proxy/hls/playlist.m3u8?u=${encoded}`;
  if (lower.endsWith(".vtt") || lower.endsWith(".srt")) {
    return `${origin}/proxy/hls/sub.vtt?u=${encoded}`;
  }
  if (lower.endsWith(".ts")) return `${origin}/proxy/hls/segment.ts?u=${encoded}`;
  return `${origin}/proxy/hls/segment.mp4?u=${encoded}`;
}

function rewriteHlsPlaylist(playlist: string, baseUrl: URL, origin: string): string {
  const toProxy = (ref: string): string => {
    const abs = new URL(ref, baseUrl);
    return buildHlsProxyPath(abs, origin);
  };

  return playlist
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_m, uri: string) => {
          return `URI="${toProxy(uri)}"`;
        });
      }
      return toProxy(trimmed);
    })
    .join("\n");
}

export async function proxyCinezoDashManifest(
  targetUrl: URL,
  origin: string,
  method: "GET" | "HEAD" = "GET",
): Promise<ProxyAssetResult> {
  const upstream = await fetch(targetUrl.toString(), {
    method,
    headers: {
      "User-Agent": USER_AGENT,
      Referer: CINEZO_REFERER,
      Origin: CINEZO_ORIGIN,
    },
    signal: AbortSignal.timeout(15000),
  });

  if (!upstream.ok) {
    return {
      status: upstream.status,
      contentType: "text/plain; charset=utf-8",
      bodyText: "DASH manifest unavailable",
      headers: {},
    };
  }

  if (method === "HEAD") {
    return {
      status: 200,
      contentType: "application/dash+xml; charset=utf-8",
      bodyText: "",
      headers: { "Cache-Control": "public, max-age=60" },
    };
  }

  const mpdXml = await upstream.text();
  const rewritten = mpdXml.replace(/<BaseURL>([^<]+)<\/BaseURL>/g, (_m, rawBase: string) => {
    const cleaned = rawBase.trim();
    const encodedBase = encodeURIComponent(cleaned);
    return `<BaseURL>${origin}/proxy/dash/seg/${encodedBase}/</BaseURL>`;
  });

  return {
    status: 200,
    contentType: "application/dash+xml; charset=utf-8",
    bodyText: rewritten,
    headers: {
      "Cache-Control": "public, max-age=60",
    },
  };
}

export async function proxyCinezoDashSegment(
  encodedBaseUrl: string,
  segmentFile: string,
  rangeHeader?: string,
  method: "GET" | "HEAD" = "GET",
): Promise<ProxyAssetResult | null> {
  let baseParsed: URL | null = null;
  try {
    const decodedBase = decodeURIComponent(encodedBaseUrl);
    baseParsed = isAllowedProxyUrl(decodedBase, "dash");
  } catch {
    return null;
  }
  if (!baseParsed || !baseParsed.pathname.startsWith("/seg/")) {
    return null;
  }

  // Strictly validate relative segment filename (prevent path traversal or scheme injection)
  const cleanFile = segmentFile.replace(/^\/+/, "");
  if (!cleanFile || cleanFile.includes("..") || !/^[a-zA-Z0-9._/-]+$/.test(cleanFile)) {
    return null;
  }

  const normalizedBase = baseParsed.toString().endsWith("/")
    ? baseParsed.toString()
    : `${baseParsed.toString()}/`;
  const target = new URL(cleanFile, normalizedBase);
  if (target.hostname !== "proxy.yenime.net") {
    return null;
  }

  const upstreamHeaders: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Referer: CINEZO_REFERER,
    Origin: CINEZO_ORIGIN,
  };
  if (rangeHeader) {
    upstreamHeaders.Range = rangeHeader;
  }

  const upstream = await fetch(target.toString(), {
    method,
    headers: upstreamHeaders,
    signal: AbortSignal.timeout(15000),
  });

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
    contentType: cleanFile.endsWith(".m4s") || cleanFile.endsWith(".mp4")
      ? "video/mp4"
      : upstream.headers.get("content-type") || "application/octet-stream",
    bodyStream: method === "HEAD" ? null : upstream.body,
    headers: extraHeaders,
  };
}
