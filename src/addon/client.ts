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
const CINEMETA_BASE = "https://v3-cinemeta.strem.io";

export const MOVIE_GENRES: Record<string, number> = {
  Action: 28,
  Adventure: 12,
  Animation: 16,
  Comedy: 35,
  Crime: 80,
  Documentary: 99,
  Drama: 18,
  Family: 10751,
  Fantasy: 14,
  History: 36,
  Horror: 27,
  Music: 10402,
  Mystery: 9648,
  Romance: 10749,
  "Science Fiction": 878,
  Thriller: 53,
  War: 10752,
  Western: 37,
};

export const SERIES_GENRES: Record<string, number> = {
  "Action & Adventure": 10759,
  Animation: 16,
  Comedy: 35,
  Crime: 80,
  Documentary: 99,
  Drama: 18,
  Family: 10751,
  Kids: 10762,
  Mystery: 9648,
  "Sci-Fi & Fantasy": 10765,
  War: 10768,
  Western: 37,
};

const MOVIE_GENRE_BY_ID: Record<number, string> = Object.fromEntries(
  Object.entries(MOVIE_GENRES).map(([name, id]) => [id, name]),
);
const SERIES_GENRE_BY_ID: Record<number, string> = Object.fromEntries(
  Object.entries(SERIES_GENRES).map(([name, id]) => [id, name]),
);

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry<unknown>>();
const MAX_CACHE_SIZE = 600;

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

async function fetchJson<T>(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 8000,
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
  const genreMap = type === "movie" ? MOVIE_GENRES : SERIES_GENRES;
  const genreId = genre ? genreMap[genre] : undefined;

  let tmdbUrl: string;
  if (genreId) {
    tmdbUrl = `${baseUrl}/api/tmdb?path=/discover/${tmdbMedia}&with_genres=${genreId}&sort_by=popularity.desc&page=${page}`;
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

export async function resolveStremioId(
  type: MediaType,
  rawId: string,
): Promise<ResolvedId | null> {
  const decoded = decodeURIComponent(rawId);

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

  if (decoded.startsWith("tmdb:")) {
    const parts = decoded.split(":");
    const tmdbId = Number.parseInt(parts[1] || "", 10);
    if (!Number.isInteger(tmdbId) || tmdbId <= 0) return null;
    const season = parts[2] ? Number.parseInt(parts[2], 10) : undefined;
    const episode = parts[3] ? Number.parseInt(parts[3], 10) : undefined;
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

    const cacheKey = `imdb2tmdb:${type}:${imdbId}`;
    let tmdbId = getCached<number>(cacheKey);

    if (!tmdbId) {
      const cine = await fetchJson<CinemetaMetaResponse>(
        `${CINEMETA_BASE}/meta/${type}/${imdbId}.json`,
        {},
        5000,
      );
      if (cine?.meta?.moviedb_id && Number.isInteger(cine.meta.moviedb_id)) {
        tmdbId = cine.meta.moviedb_id;
      } else if (cine?.meta?.name) {
        const baseUrl = getSevenShowsBaseUrl();
        const search = await fetchJson<SevenShowsSearchResponse>(
          `${baseUrl}/api/search?v=5&q=${encodeURIComponent(cine.meta.name)}`,
          { Referer: `${baseUrl}/` },
        );
        const targetMedia = type === "series" ? "tv" : "movie";
        const yearPrefix = (cine.meta.year || "").slice(0, 4);
        const match =
          (search?.results || []).find(
            (r) =>
              r.mediaType === targetMedia &&
              (!yearPrefix || r.year === yearPrefix) &&
              r.title.toLowerCase() === cine.meta!.name.toLowerCase(),
          ) || (search?.results || []).find((r) => r.mediaType === targetMedia);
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
          6500,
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
    5500,
  );

  const rows = (dl?.rows || []).slice(0, 6);
  if (rows.length === 0) return [];

  const resolved = await Promise.all(
    rows.map(async (row): Promise<StremioStream | null> => {
      const fileRes = await fetchJson<SevenShowsDownloadFileResponse>(
        `${baseUrl}/api/downloads/file?t=${encodeURIComponent(row.token)}`,
        secHeaders,
        4500,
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
    5500,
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
      url: `${origin}/proxy/hls?u=${encodeURIComponent(sub.url!)}`,
      lang: sub.title ? `${sub.language || sub.lang || "eng"} (${sub.title})` : sub.language || sub.lang || "eng",
    }));

  const proxiedUrl = `${origin}/proxy/hls?u=${encodeURIComponent(hlsUrl)}`;

  return [
    {
      name: `7Shows HLS\n${resLabel}`,
      title: `${data?.title || "Adaptive Stream"}\nHLS Proxy · ${codec}${hdr}${bitrate} · ${subtitles.length} Subtitles`,
      url: proxiedUrl,
      subtitles: subtitles.length > 0 ? subtitles : undefined,
      behaviorHints: {
        bingeGroup: "7shows-hls-proxy",
      },
    },
    {
      name: `7Shows HLS Direct\n${resLabel}`,
      title: `${data?.title || "Direct CDN HLS"}\nDirect Referer Mode · ${codec}${hdr}${bitrate}`,
      url: hlsUrl,
      subtitles: subtitles.length > 0 ? subtitles : undefined,
      behaviorHints: {
        notWebReady: true,
        bingeGroup: "7shows-hls-direct",
        proxyHeaders: {
          request: {
            Referer: VIDQUEEN_REFERER,
            "User-Agent": USER_AGENT,
          },
        },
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

  const [hlsStreams, directStreams] = await Promise.all([
    fetchHlsAdaptiveStreams(mediaType, tmdbId, origin, season, episode),
    fetchDirectDownloadStreams(baseUrl, mediaType, tmdbId, season, episode),
  ]);

  const watchPageUrl =
    mediaType === "tv"
      ? `${baseUrl}/tv/${tmdbId}/watch?season=${season || 1}&episode=${episode || 1}`
      : `${baseUrl}/movie/${tmdbId}/watch`;

  const streams: StremioStream[] = [
    ...hlsStreams,
    ...directStreams,
    {
      name: "7Shows Web",
      title: `Watch on ${new URL(baseUrl).hostname} in browser`,
      externalUrl: watchPageUrl,
    },
  ];

  return setCached(cacheKey, streams, 3 * 60 * 1000);
}

export function isAllowedProxyUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return null;
    if (
      parsed.hostname === "punkflix.net" ||
      parsed.hostname.endsWith(".punkflix.net")
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export async function proxyPunkflixAsset(
  targetUrl: URL,
  origin: string,
  rangeHeader?: string,
): Promise<{
  status: number;
  contentType: string;
  body: string | ArrayBuffer;
  headers: Record<string, string>;
}> {
  const upstreamHeaders: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Referer: VIDQUEEN_REFERER,
  };
  if (rangeHeader) {
    upstreamHeaders.Range = rangeHeader;
  }

  const upstream = await fetch(targetUrl.toString(), {
    headers: upstreamHeaders,
    signal: AbortSignal.timeout(15000),
  });

  const contentType = upstream.headers.get("content-type") || "application/octet-stream";
  const isPlaylist =
    targetUrl.pathname.endsWith(".m3u8") ||
    contentType.includes("mpegurl") ||
    contentType.includes("x-mpegURL");

  if (isPlaylist && upstream.ok) {
    const text = await upstream.text();
    const rewritten = rewriteHlsPlaylist(text, targetUrl, origin);
    return {
      status: 200,
      contentType: "application/vnd.apple.mpegurl; charset=utf-8",
      body: rewritten,
      headers: {
        "Cache-Control": "public, max-age=60",
      },
    };
  }

  const buffer = await upstream.arrayBuffer();
  const extraHeaders: Record<string, string> = {};
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) extraHeaders["Content-Range"] = contentRange;
  const acceptRanges = upstream.headers.get("accept-ranges");
  if (acceptRanges) extraHeaders["Accept-Ranges"] = acceptRanges;

  return {
    status: upstream.status,
    contentType,
    body: buffer,
    headers: extraHeaders,
  };
}

function rewriteHlsPlaylist(playlist: string, baseUrl: URL, origin: string): string {
  const toProxy = (ref: string): string => {
    const abs = new URL(ref, baseUrl).toString();
    return `${origin}/proxy/hls?u=${encodeURIComponent(abs)}`;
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
