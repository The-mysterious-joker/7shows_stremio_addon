import type {
  StremioMetaDetail,
  StremioMetaPreview,
  StremioVideo,
} from "../addon/types.ts";
import { ANILIST_OFFICIAL_GENRES } from "./genres.ts";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ANILIST_GRAPHQL = "https://graphql.anilist.co";
const BLAKITE_ALL_URL = "https://blakiteapi.xyz/api/getAllAnime.php";
const TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p";

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const aniCache = new Map<string, CacheEntry<unknown>>();
const MAX_CACHE_SIZE = 750;

function getCached<T>(key: string): T | null {
  const entry = aniCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    aniCache.delete(key);
    return null;
  }
  return entry.value as T;
}

function setCached<T>(key: string, value: T, ttlMs: number): T {
  if (aniCache.size >= MAX_CACHE_SIZE) {
    const firstKey = aniCache.keys().next().value;
    if (firstKey) aniCache.delete(firstKey);
  }
  aniCache.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}

function cleanHtmlText(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  return raw
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

export interface AniListMediaNode {
  id: number;
  idMal?: number | null;
  title: {
    romaji?: string | null;
    english?: string | null;
    native?: string | null;
  };
  synonyms?: string[];
  format?: string | null;
  episodes?: number | null;
  duration?: number | null;
  status?: string | null;
  seasonYear?: number | null;
  startDate?: { year?: number | null; month?: number | null; day?: number | null } | null;
  averageScore?: number | null;
  description?: string | null;
  genres?: string[];
  tags?: Array<{ name: string; rank?: number }>;
  coverImage?: { extraLarge?: string | null; large?: string | null };
  bannerImage?: string | null;
  trailer?: { id?: string | null; site?: string | null } | null;
  streamingEpisodes?: Array<{
    title?: string | null;
    thumbnail?: string | null;
    url?: string | null;
  }>;
  characters?: {
    edges?: Array<{ node?: { name?: { full?: string | null } } }>;
  };
  studios?: {
    nodes?: Array<{ name: string }>;
  };
  relations?: {
    edges?: Array<{
      relationType?: string;
      node?: {
        id: number;
        title?: { english?: string | null; romaji?: string | null };
        format?: string | null;
      };
    }>;
  };
  nextAiringEpisode?: { episode: number } | null;
}

async function queryAniList<T>(
  query: string,
  variables: Record<string, unknown>,
  timeoutMs = 6000,
): Promise<T | null> {
  try {
    const res = await fetch(ANILIST_GRAPHQL, {
      method: "POST",
      headers: {
        "User-Agent": USER_AGENT,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { data?: T };
    return json.data || null;
  } catch {
    return null;
  }
}

function mapAniListPreview(m: AniListMediaNode): StremioMetaPreview {
  const title = m.title.english || m.title.romaji || m.title.native || "Untitled Anime";
  const year = m.seasonYear || m.startDate?.year;
  return {
    id: `anilist:${m.id}`,
    type: "anime",
    name: title,
    poster: m.coverImage?.extraLarge || m.coverImage?.large || undefined,
    posterShape: "poster",
    background: m.bannerImage || m.coverImage?.extraLarge || undefined,
    description: cleanHtmlText(m.description),
    releaseInfo: year ? String(year) : undefined,
    imdbRating:
      typeof m.averageScore === "number" && m.averageScore > 0
        ? (m.averageScore / 10).toFixed(1)
        : undefined,
    genres: m.genres && m.genres.length > 0 ? m.genres : undefined,
  };
}

interface BlakiteEntry {
  tmdbId: string;
  originalTmdbId?: string;
  title: string;
  language?: string;
  type?: string;
  TMDB_DATA?: {
    genres?: string[];
    synopsis?: string;
    rating?: string;
    releaseDate?: string;
    posterPath?: string;
    backdropPath?: string;
  };
  IMAGES?: {
    poster?: string;
    backdrop?: string;
  };
  seasons?: Record<string, unknown>;
}

async function fetchBlakiteHindiCatalog(skip: number, search?: string): Promise<StremioMetaPreview[]> {
  const cacheKey = "ult:blakite:all";
  let entries = getCached<BlakiteEntry[]>(cacheKey);
  if (!entries) {
    try {
      const res = await fetch(BLAKITE_ALL_URL, {
        headers: {
          "User-Agent": USER_AGENT,
          Referer: "https://www.blakiteanime.buzz/",
        },
        signal: AbortSignal.timeout(7000),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          data?: {
            movies?: Record<string, BlakiteEntry>;
            series?: Record<string, BlakiteEntry>;
          };
        };
        const list = [
          ...Object.values(json.data?.series || {}),
          ...Object.values(json.data?.movies || {}),
        ];
        entries = list
          .filter((e) => {
            const genres = e.TMDB_DATA?.genres || [];
            return genres.some((g) => /animation|anime/i.test(g));
          })
          .sort((a, b) => {
            const aHindi = /hindi/i.test(a.title || "") ? 1 : 0;
            const bHindi = /hindi/i.test(b.title || "") ? 1 : 0;
            if (aHindi !== bHindi) return bHindi - aHindi;
            return (
              Number.parseFloat(b.TMDB_DATA?.rating || "0") -
              Number.parseFloat(a.TMDB_DATA?.rating || "0")
            );
          });
        setCached(cacheKey, entries, 15 * 60 * 1000);
      }
    } catch {
      entries = [];
    }
  }

  let filtered = entries || [];
  if (search) {
    const q = search.toLowerCase();
    filtered = filtered.filter((e) => e.title.toLowerCase().includes(q));
  }

  const slice = filtered.slice(skip, skip + 20);
  return slice.map((e) => {
    const isMovie = (e.type || "").toLowerCase() === "movie";
    const tmdbId = e.originalTmdbId || String(Number.parseInt(e.tmdbId, 10) || e.tmdbId);
    const posterRaw = e.IMAGES?.poster || e.TMDB_DATA?.posterPath;
    const bgRaw = e.IMAGES?.backdrop || e.TMDB_DATA?.backdropPath;
    const poster = posterRaw
      ? posterRaw.startsWith("http")
        ? posterRaw
        : `${TMDB_IMAGE_BASE}/w500${posterRaw}`
      : undefined;
    const background = bgRaw
      ? bgRaw.startsWith("http")
        ? bgRaw
        : `${TMDB_IMAGE_BASE}/w1280${bgRaw}`
      : undefined;
    return {
      id: `tmdb:${isMovie ? "movie" : "tv"}:${tmdbId}`,
      type: "anime",
      name: e.title,
      poster,
      posterShape: "poster",
      background,
      description: e.TMDB_DATA?.synopsis,
      releaseInfo: e.TMDB_DATA?.releaseDate?.slice(0, 4),
      imdbRating: e.TMDB_DATA?.rating,
      genres: e.TMDB_DATA?.genres,
    };
  });
}

const CATALOG_QUERY = `
query ($page: Int, $perPage: Int, $sort: [MediaSort], $genreIn: [String], $tagIn: [String], $formatIn: [MediaFormat], $status: MediaStatus, $search: String) {
  Page(page: $page, perPage: $perPage) {
    media(type: ANIME, isAdult: false, sort: $sort, genre_in: $genreIn, tag_in: $tagIn, format_in: $formatIn, status: $status, search: $search) {
      id
      idMal
      title { romaji english native }
      format
      episodes
      status
      seasonYear
      startDate { year }
      averageScore
      description(asHtml: false)
      genres
      coverImage { extraLarge large }
      bannerImage
    }
  }
}`;

export async function fetchAniListCatalog(options: {
  catalogId: string;
  skip?: number;
  genre?: string;
  search?: string;
}): Promise<StremioMetaPreview[]> {
  const { catalogId, skip = 0, genre, search } = options;
  const cleanSearch = search?.trim();
  const cleanGenre = genre?.trim();

  if (catalogId === "ultimate-blakite-hindi-anime" && !cleanGenre) {
    const hindiMetas = await fetchBlakiteHindiCatalog(skip, cleanSearch);
    if (hindiMetas.length > 0) return hindiMetas;
  }

  const page = Math.max(1, Math.floor(skip / 20) + 1);
  const cacheKey = `ult:anilist:cat:${catalogId}:p=${page}:g=${cleanGenre || ""}:q=${cleanSearch || ""}`;
  const cached = getCached<StremioMetaPreview[]>(cacheKey);
  if (cached) return cached;

  let sort: string[] = ["TRENDING_DESC"];
  let formatIn: string[] | undefined;
  let status: string | undefined;
  let genreIn: string[] | undefined;
  let tagIn: string[] | undefined;

  if (cleanSearch) {
    sort = ["SEARCH_MATCH", "POPULARITY_DESC"];
  } else {
    switch (catalogId) {
      case "ultimate-anilist-popular":
        sort = ["POPULARITY_DESC"];
        break;
      case "ultimate-anilist-top-rated":
        sort = ["SCORE_DESC"];
        break;
      case "ultimate-anilist-airing":
        status = "RELEASING";
        sort = ["TRENDING_DESC"];
        break;
      case "ultimate-anilist-movies":
        formatIn = ["MOVIE"];
        sort = ["POPULARITY_DESC"];
        break;
      case "ultimate-anilist-trending":
      default:
        sort = ["TRENDING_DESC"];
        break;
    }
  }

  if (cleanGenre && cleanGenre !== "All") {
    if (cleanGenre === "Anime Movie") {
      formatIn = ["MOVIE"];
    } else if (ANILIST_OFFICIAL_GENRES.has(cleanGenre)) {
      genreIn = [cleanGenre];
    } else {
      tagIn = [cleanGenre];
    }
  }

  const data = await queryAniList<{ Page?: { media?: AniListMediaNode[] } }>(
    CATALOG_QUERY,
    {
      page,
      perPage: 20,
      sort,
      genreIn,
      tagIn,
      formatIn,
      status,
      search: cleanSearch || undefined,
    },
    6000,
  );

  const metas = (data?.Page?.media || []).map(mapAniListPreview);
  if (metas.length > 0) {
    setCached(cacheKey, metas, 5 * 60 * 1000);
  }
  return metas;
}

const META_QUERY = `
query ($id: Int) {
  Media(id: $id, type: ANIME) {
    id
    idMal
    title { romaji english native }
    synonyms
    format
    episodes
    duration
    status
    seasonYear
    startDate { year month day }
    averageScore
    description(asHtml: false)
    genres
    tags { name rank }
    coverImage { extraLarge large }
    bannerImage
    trailer { id site }
    streamingEpisodes { title thumbnail url }
    characters(perPage: 10, sort: ROLE) { edges { node { name { full } } } }
    studios(isMain: true) { nodes { name } }
    relations {
      edges {
        relationType
        node {
          id
          title { english romaji }
          format
        }
      }
    }
    nextAiringEpisode { episode }
  }
}`;

export function extractAniListNumericId(rawId: string): number | null {
  const cleaned = rawId.replace(/^ultimate:/, "");
  const m = cleaned.match(/^anilist:(\d+)/);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export async function fetchAniListMediaNode(anilistId: number): Promise<AniListMediaNode | null> {
  const cacheKey = `ult:anilist:node:${anilistId}`;
  const cached = getCached<AniListMediaNode>(cacheKey);
  if (cached) return cached;

  const data = await queryAniList<{ Media?: AniListMediaNode }>(META_QUERY, { id: anilistId }, 6000);
  if (data?.Media?.id) {
    setCached(cacheKey, data.Media, 15 * 60 * 1000);
    return data.Media;
  }
  return null;
}

export async function fetchAniListMeta(rawId: string): Promise<StremioMetaDetail | null> {
  const anilistId = extractAniListNumericId(rawId);
  if (!anilistId) return null;

  const media = await fetchAniListMediaNode(anilistId);
  if (!media) return null;

  const title = media.title.english || media.title.romaji || media.title.native || "Untitled Anime";
  const year = media.seasonYear || media.startDate?.year;
  const isMovie = media.format === "MOVIE";

  const releasedIso =
    media.startDate?.year && media.startDate.month && media.startDate.day
      ? `${media.startDate.year}-${String(media.startDate.month).padStart(2, "0")}-${String(
          media.startDate.day,
        ).padStart(2, "0")}T00:00:00.000Z`
      : year
        ? `${year}-01-01T00:00:00.000Z`
        : undefined;

  let videos: StremioVideo[] | undefined;
  if (!isMovie) {
    const airedCount = media.nextAiringEpisode?.episode
      ? media.nextAiringEpisode.episode - 1
      : media.episodes || media.streamingEpisodes?.length || 12;
    const epTotal = Math.max(1, Math.min(airedCount, 2000));
    const streamEps = media.streamingEpisodes || [];

    videos = [];
    for (let ep = 1; ep <= epTotal; ep += 1) {
      const se = streamEps[ep - 1];
      let epTitle = se?.title || `Episode ${ep}`;
      epTitle = epTitle.replace(/^Episode\s+\d+\s*[-:]\s*/i, "") || `Episode ${ep}`;
      videos.push({
        id: `anilist:${media.id}:${ep}`,
        title: epTitle,
        season: 1,
        episode: ep,
        thumbnail: se?.thumbnail || media.bannerImage || media.coverImage?.extraLarge || undefined,
        released: releasedIso,
      });
    }
  }

  const cast = (media.characters?.edges || [])
    .map((e) => e.node?.name?.full)
    .filter((n): n is string => Boolean(n));
  const studios = (media.studios?.nodes || []).map((s) => s.name).filter(Boolean);
  const trailers =
    media.trailer?.site === "youtube" && media.trailer.id
      ? [{ source: media.trailer.id, type: "Trailer" as const }]
      : undefined;

  return {
    id: rawId,
    type: "anime",
    name: title,
    poster: media.coverImage?.extraLarge || media.coverImage?.large || undefined,
    posterShape: "poster",
    background: media.bannerImage || media.coverImage?.extraLarge || undefined,
    description: cleanHtmlText(media.description),
    releaseInfo: year ? String(year) : undefined,
    imdbRating:
      typeof media.averageScore === "number" && media.averageScore > 0
        ? (media.averageScore / 10).toFixed(1)
        : undefined,
    runtime: media.duration ? `${media.duration} min` : undefined,
    genres: media.genres && media.genres.length > 0 ? media.genres : undefined,
    cast: cast.length > 0 ? cast : undefined,
    director: studios.length > 0 ? studios : undefined,
    trailers,
    videos,
    links: [
      {
        name: "AniList",
        category: "Metadata",
        url: `https://anilist.co/anime/${media.id}`,
      },
    ],
  };
}

export interface AnimeStreamTarget {
  titles: string[];
  baseTitles: string[];
  isMovie: boolean;
  season: number;
  episode: number;
  tmdbIdHint?: string;
}

export function inferSeasonFromAnimeTitle(title: string): { base: string; season: number } {
  const m =
    title.match(/^(.*?)\s*(?:Season|Series)\s+(\d+)\b/i) ||
    title.match(/^(.*?)\s*(\d+)(?:nd|rd|th)\s+Season\b/i) ||
    title.match(/^(.*?)\s+Part\s+(\d+)\b/i);
  if (m) {
    const base = m[1].replace(/[:\-–\s]+$/, "").trim();
    const sNum = Number.parseInt(m[2], 10);
    if (base.length >= 2 && Number.isFinite(sNum) && sNum >= 1 && sNum <= 20) {
      return { base, season: sNum };
    }
  }
  return { base: title.trim(), season: 1 };
}

export async function resolveAniListStreamTarget(rawId: string): Promise<AnimeStreamTarget | null> {
  const cleaned = rawId.replace(/^ultimate:/, "");
  const parts = cleaned.split(":");
  if (parts[0] !== "anilist") return null;

  const anilistId = Number.parseInt(parts[1] || "", 10);
  if (!Number.isFinite(anilistId) || anilistId <= 0) return null;

  const media = await fetchAniListMediaNode(anilistId);
  if (!media) return null;

  // Support anilist:id:ep OR anilist:id:season:ep
  let episode = 1;
  let explicitSeason: number | undefined;
  if (parts.length >= 4) {
    explicitSeason = Number.parseInt(parts[2] || "1", 10) || 1;
    episode = Number.parseInt(parts[3] || "1", 10) || 1;
  } else if (parts.length === 3) {
    episode = Number.parseInt(parts[2] || "1", 10) || 1;
  }

  const rawTitles = [
    media.title.english,
    media.title.romaji,
    ...(media.synonyms || []).filter((s) => /^[a-z0-9\s:'\-!&.,?]+$/i.test(s)),
  ]
    .map((t) => t?.trim())
    .filter((t): t is string => Boolean(t));

  const uniqueTitles = [...new Set(rawTitles)];
  let inferredSeason = explicitSeason ?? 1;
  const baseCandidates: string[] = [];

  for (const t of uniqueTitles) {
    const info = inferSeasonFromAnimeTitle(t);
    if (!explicitSeason && info.season > 1 && inferredSeason === 1) {
      inferredSeason = info.season;
    }
    baseCandidates.push(info.base);
  }

  // Also grab prequel root title if this AniList entry is a sequel
  const prequel = media.relations?.edges?.find(
    (e) => e.relationType === "PREQUEL" && e.node?.title,
  )?.node;
  if (prequel?.title) {
    if (prequel.title.english) baseCandidates.push(inferSeasonFromAnimeTitle(prequel.title.english).base);
    if (prequel.title.romaji) baseCandidates.push(inferSeasonFromAnimeTitle(prequel.title.romaji).base);
    if (inferredSeason === 1) inferredSeason = 2;
  }

  return {
    titles: uniqueTitles,
    baseTitles: [...new Set([...baseCandidates, ...uniqueTitles])],
    isMovie: media.format === "MOVIE",
    season: inferredSeason,
    episode,
  };
}
