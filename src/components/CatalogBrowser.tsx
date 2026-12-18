import React, { useEffect, useState } from "react";
import { Film, Search, Tv } from "lucide-react";
import { MOVIE_GENRES, SERIES_GENRES } from "../addon/genres";
import type { MediaType, StremioMetaPreview } from "../addon/types";

interface CatalogBrowserProps {
  onSelectMeta: (type: MediaType, id: string) => void;
}

const CATALOG_OPTIONS: Array<{
  type: MediaType;
  id: string;
  label: string;
}> = [
  { type: "movie", id: "7shows-trending-movies", label: "Trending Movies" },
  { type: "movie", id: "7shows-popular-movies", label: "Popular Movies" },
  { type: "movie", id: "7shows-top-rated-movies", label: "Top Rated Movies" },
  { type: "movie", id: "7shows-now-playing-movies", label: "Now Playing" },
  { type: "series", id: "7shows-trending-series", label: "Trending Series" },
  { type: "series", id: "7shows-popular-series", label: "Popular Series" },
  { type: "series", id: "7shows-top-rated-series", label: "Top Rated Series" },
  { type: "series", id: "7shows-on-air-series", label: "On The Air" },
];

const MOVIE_GENRE_LIST = MOVIE_GENRES;
const SERIES_GENRE_LIST = SERIES_GENRES;

const PosterCard: React.FC<{
  item: StremioMetaPreview;
  onSelect: () => void;
}> = ({ item, onSelect }) => {
  const [imgFailed, setImgFailed] = useState(false);

  return (
    <button
      type="button"
      onClick={onSelect}
      className="group text-left rounded-lg border border-slate-200 bg-white overflow-hidden hover:border-slate-300 transition-colors focus-visible:outline-2 focus-visible:outline-rose-600"
    >
      <div className="aspect-[2/3] w-full bg-slate-100 relative overflow-hidden">
        {item.poster && !imgFailed ? (
          <img
            src={item.poster}
            alt={item.name}
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
            className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
            loading="lazy"
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center bg-slate-900 p-4 text-center text-slate-300">
            {item.type === "movie" ? (
              <Film className="h-8 w-8 text-slate-500" />
            ) : (
              <Tv className="h-8 w-8 text-slate-500" />
            )}
            <span className="mt-2 line-clamp-3 text-xs font-medium text-slate-200">
              {item.name}
            </span>
          </div>
        )}
      </div>
      <div className="p-3">
        <div className="truncate text-sm font-semibold text-slate-900" title={item.name}>
          {item.name}
        </div>
        <div className="mt-1 flex items-center gap-1.5 text-xs text-slate-500 truncate">
          <span>{item.releaseInfo || "TBA"}</span>
          {item.imdbRating ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-slate-700">★ {item.imdbRating}</span>
            </>
          ) : null}
          {item.genres?.[0] ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="truncate">{item.genres[0]}</span>
            </>
          ) : null}
        </div>
      </div>
    </button>
  );
};

export const CatalogBrowser: React.FC<CatalogBrowserProps> = ({ onSelectMeta }) => {
  const [selectedCatalog, setSelectedCatalog] = useState(CATALOG_OPTIONS[0]);
  const [genre, setGenre] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [activeSearch, setActiveSearch] = useState("");
  const [skip, setSkip] = useState(0);
  const [items, setItems] = useState<StremioMetaPreview[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        const extraParts: string[] = [];
        if (activeSearch) {
          extraParts.push(`search=${encodeURIComponent(activeSearch)}`);
        } else {
          if (genre) extraParts.push(`genre=${encodeURIComponent(genre)}`);
          if (skip > 0) extraParts.push(`skip=${skip}`);
        }
        const catalogId = activeSearch
          ? selectedCatalog.type === "movie"
            ? "7shows-trending-movies"
            : "7shows-trending-series"
          : selectedCatalog.id;
        const url =
          extraParts.length > 0
            ? `/catalog/${selectedCatalog.type}/${catalogId}/${extraParts.join("&")}.json`
            : `/catalog/${selectedCatalog.type}/${catalogId}.json`;

        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as { metas?: StremioMetaPreview[] };
        if (!cancelled) {
          setItems(json.metas || []);
        }
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : "Failed to load catalog");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    load();
    return () => {
      cancelled = true;
    };
  }, [selectedCatalog, genre, activeSearch, skip]);

  const genres =
    selectedCatalog.type === "movie" ? MOVIE_GENRE_LIST : SERIES_GENRE_LIST;

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setSkip(0);
    setActiveSearch(searchInput.trim());
  };

  return (
    <div className="space-y-6">
      {/* Toolbar */}
      <div className="rounded-lg border border-slate-200 bg-white p-4 space-y-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-1 rounded-md bg-slate-100 p-1">
            {CATALOG_OPTIONS.map((opt) => {
              const active = opt.id === selectedCatalog.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setSelectedCatalog(opt);
                    setGenre("");
                    setSkip(0);
                  }}
                  className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    active
                      ? "bg-white text-slate-900 shadow-xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <form onSubmit={handleSearchSubmit} className="flex items-center gap-2">
            <div className="relative flex-1 sm:w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                value={searchInput}
                onChange={(e) => {
                  setSearchInput(e.target.value);
                  if (!e.target.value.trim() && activeSearch) {
                    setActiveSearch("");
                  }
                }}
                placeholder={`Search 7Shows ${selectedCatalog.type === "movie" ? "movies" : "series"}...`}
                className="w-full rounded-md border border-slate-300 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-rose-600 focus:outline-none"
              />
            </div>
            <button
              type="submit"
              className="rounded-md bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 transition-colors whitespace-nowrap"
            >
              Search
            </button>
          </form>
        </div>

        <div className="space-y-3 border-t border-slate-100 pt-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <label htmlFor="genre-select" className="text-xs font-medium text-slate-600">
                Genre ({genres.length})
              </label>
              <select
                id="genre-select"
                value={genre}
                disabled={Boolean(activeSearch)}
                onChange={(e) => {
                  setGenre(e.target.value);
                  setSkip(0);
                }}
                className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800 disabled:opacity-50"
              >
                <option value="">All Genres ({genres.length})</option>
                {genres.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>
              {genre && !activeSearch ? (
                <button
                  type="button"
                  onClick={() => {
                    setGenre("");
                    setSkip(0);
                  }}
                  className="text-xs font-medium text-rose-600 hover:text-rose-700"
                >
                  Reset genre
                </button>
              ) : null}
              {activeSearch ? (
                <button
                  type="button"
                  onClick={() => {
                    setSearchInput("");
                    setActiveSearch("");
                  }}
                  className="text-xs font-medium text-rose-600 hover:text-rose-700"
                >
                  Clear search
                </button>
              ) : null}
            </div>

            <div className="flex items-center gap-2 text-xs text-slate-500">
              <span className="font-mono">
                {items.length} titles · page {Math.floor(skip / 20) + 1}
              </span>
              <button
                type="button"
                disabled={skip === 0 || Boolean(activeSearch) || loading}
                onClick={() => setSkip((s) => Math.max(0, s - 20))}
                className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
              >
                Prev
              </button>
              <button
                type="button"
                disabled={items.length < 20 || Boolean(activeSearch) || loading}
                onClick={() => setSkip((s) => s + 20)}
                className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
            <button
              type="button"
              disabled={Boolean(activeSearch)}
              onClick={() => {
                setGenre("");
                setSkip(0);
              }}
              className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                genre === "" && !activeSearch
                  ? "bg-slate-900 text-white"
                  : "bg-slate-100 text-slate-700 hover:bg-slate-200"
              } disabled:opacity-40`}
            >
              All
            </button>
            {genres.map((g) => {
              const active = genre === g && !activeSearch;
              return (
                <button
                  key={g}
                  type="button"
                  disabled={Boolean(activeSearch)}
                  onClick={() => {
                    setGenre(g);
                    setSkip(0);
                  }}
                  className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                    active
                      ? "bg-rose-600 text-white"
                      : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                  } disabled:opacity-40`}
                >
                  {g}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Results Grid */}
      {loading ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {Array.from({ length: 10 }).map((_, idx) => (
            <div
              key={idx}
              className="aspect-[2/3] rounded-lg border border-slate-200 bg-white animate-pulse"
            />
          ))}
        </div>
      ) : error ? (
        <div className="rounded-lg border border-slate-200 bg-white p-8 text-center">
          <p className="text-sm font-medium text-rose-600">Catalog request failed: {error}</p>
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-lg border border-slate-200 bg-white p-10 text-center">
          <h3 className="text-base font-semibold text-slate-900">No titles matched</h3>
          <p className="mt-1 text-sm text-slate-500">
            Try clearing your search term or switching back to Trending.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {items.map((item) => (
            <PosterCard
              key={item.id}
              item={item}
              onSelect={() => onSelectMeta(item.type, item.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
};
