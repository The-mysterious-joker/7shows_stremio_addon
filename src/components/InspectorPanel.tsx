import React, { useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import { Check, Copy, ExternalLink, Film, Play, Tv } from "lucide-react";
import type { MediaType, StremioMetaDetail, StremioStream } from "../addon/types";

interface InspectorPanelProps {
  initialType: MediaType;
  initialId: string;
}

export const InspectorPanel: React.FC<InspectorPanelProps> = ({
  initialType,
  initialId,
}) => {
  const [mediaType, setMediaType] = useState<MediaType>(initialType);
  const [itemId, setItemId] = useState(initialId);
  const [inputId, setInputId] = useState(initialId);

  const [meta, setMeta] = useState<StremioMetaDetail | null>(null);
  const [metaLoading, setMetaLoading] = useState(false);
  const [metaError, setMetaError] = useState<string | null>(null);

  const [selectedSeason, setSelectedSeason] = useState(1);
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string | null>(null);

  const [streams, setStreams] = useState<StremioStream[]>([]);
  const [streamsLoading, setStreamsLoading] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [showRawJson, setShowRawJson] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!previewUrl || !video) return;
    setPreviewError(null);

    const isHls =
      previewUrl.includes("/proxy/hls") || previewUrl.includes(".m3u8");

    if (isHls && Hls.isSupported()) {
      const hls = new Hls({ enableWorker: true });
      hls.loadSource(previewUrl);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        video.play().catch(() => {
          // Autoplay may be blocked until user clicks play
        });
      });
      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (data.fatal) {
          setPreviewError(
            "HLS stream failed in browser preview. Copy URL or open in Stremio player.",
          );
        }
      });
      return () => {
        hls.destroy();
      };
    }

    video.src = previewUrl;
    video.play().catch(() => {
      // Autoplay fallback
    });
    return () => {
      video.removeAttribute("src");
      video.load();
    };
  }, [previewUrl]);

  useEffect(() => {
    setMediaType(initialType);
    setItemId(initialId);
    setInputId(initialId);
  }, [initialType, initialId]);

  useEffect(() => {
    let cancelled = false;
    const loadMeta = async () => {
      setMetaLoading(true);
      setMetaError(null);
      setMeta(null);
      setStreams([]);
      setPreviewUrl(null);
      try {
        const res = await fetch(
          `/meta/${mediaType}/${encodeURIComponent(itemId)}.json`,
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as { meta?: StremioMetaDetail | null };
        if (!cancelled) {
          if (!json.meta) {
            setMetaError("Title not found on 7Shows.");
          } else {
            setMeta(json.meta);
            if (mediaType === "series" && json.meta.videos?.length) {
              const firstSeason = json.meta.videos[0].season;
              setSelectedSeason(firstSeason);
              setSelectedEpisodeId(json.meta.videos[0].id);
            } else {
              setSelectedEpisodeId(null);
            }
          }
        }
      } catch (e) {
        if (!cancelled) {
          setMetaError(e instanceof Error ? e.message : "Failed to load metadata");
        }
      } finally {
        if (!cancelled) setMetaLoading(false);
      }
    };
    loadMeta();
    return () => {
      cancelled = true;
    };
  }, [mediaType, itemId]);

  const targetStreamId =
    mediaType === "series" ? selectedEpisodeId || `${itemId}:1:1` : itemId;

  useEffect(() => {
    if (!itemId) return;
    let cancelled = false;
    const loadStreams = async () => {
      setStreamsLoading(true);
      setPreviewUrl(null);
      try {
        const res = await fetch(
          `/stream/${mediaType}/${encodeURIComponent(targetStreamId)}.json`,
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as { streams?: StremioStream[] };
        if (!cancelled) {
          setStreams(json.streams || []);
        }
      } catch {
        if (!cancelled) setStreams([]);
      } finally {
        if (!cancelled) setStreamsLoading(false);
      }
    };
    loadStreams();
    return () => {
      cancelled = true;
    };
  }, [mediaType, itemId, targetStreamId]);

  const seasons = meta?.videos
    ? Array.from(new Set(meta.videos.map((v) => v.season))).sort((a, b) => a - b)
    : [];
  const seasonEpisodes = (meta?.videos || []).filter(
    (v) => v.season === selectedSeason,
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = inputId.trim();
    if (cleaned) setItemId(cleaned);
  };

  const copyStreamUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(url);
      window.setTimeout(() => setCopiedUrl(null), 1800);
    } catch {
      // Ignore clipboard failures
    }
  };

  return (
    <div className="space-y-6">
      {/* Lookup Bar */}
      <form
        onSubmit={handleSubmit}
        className="rounded-lg border border-slate-200 bg-white p-4 flex flex-col gap-3 sm:flex-row sm:items-center"
      >
        <div className="flex items-center gap-1 rounded-md bg-slate-100 p-1 shrink-0">
          {(["movie", "series"] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setMediaType(t)}
              className={`rounded px-3 py-1.5 text-xs font-medium transition-colors ${
                mediaType === t
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {t === "movie" ? "Movie" : "Series"}
            </button>
          ))}
        </div>

        <input
          type="text"
          value={inputId}
          onChange={(e) => setInputId(e.target.value)}
          placeholder="7shows:movie:27205, 7shows:tv:1396, or IMDb tt1375666"
          className="flex-1 rounded-md border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-rose-600 focus:outline-none"
        />

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="submit"
            className="rounded-md bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 transition-colors whitespace-nowrap"
          >
            Inspect Title
          </button>
          <button
            type="button"
            onClick={() => {
              setMediaType("movie");
              setInputId("7shows:movie:27205");
              setItemId("7shows:movie:27205");
            }}
            className="rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
          >
            Inception
          </button>
          <button
            type="button"
            onClick={() => {
              setMediaType("series");
              setInputId("7shows:tv:1396");
              setItemId("7shows:tv:1396");
            }}
            className="rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
          >
            Breaking Bad
          </button>
        </div>
      </form>

      {/* Metadata Panel */}
      {metaLoading ? (
        <div className="h-64 rounded-lg border border-slate-200 bg-white animate-pulse" />
      ) : metaError ? (
        <div className="rounded-lg border border-slate-200 bg-white p-8 text-center">
          <p className="text-sm font-medium text-rose-600">{metaError}</p>
        </div>
      ) : meta ? (
        <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="grid grid-cols-1 md:grid-cols-[200px_1fr] gap-6 p-6">
            <div className="aspect-[2/3] w-full max-w-[200px] rounded-md border border-slate-200 bg-slate-100 overflow-hidden">
              {meta.poster ? (
                <img
                  src={meta.poster}
                  alt={meta.name}
                  referrerPolicy="no-referrer"
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full w-full items-center justify-center bg-slate-900 text-slate-400">
                  {mediaType === "movie" ? <Film className="h-8 w-8" /> : <Tv className="h-8 w-8" />}
                </div>
              )}
            </div>

            <div className="space-y-4 min-w-0">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                    <span className="font-mono">{meta.id}</span>
                    {meta.releaseInfo ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{meta.releaseInfo}</span>
                      </>
                    ) : null}
                    {meta.runtime ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{meta.runtime}</span>
                      </>
                    ) : null}
                    {meta.imdbRating ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono text-slate-800">★ {meta.imdbRating}</span>
                      </>
                    ) : null}
                  </div>
                  <h2 className="mt-1 text-2xl font-semibold text-slate-900">{meta.name}</h2>
                </div>

                <button
                  type="button"
                  onClick={() => setShowRawJson((v) => !v)}
                  className="rounded-md border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  {showRawJson ? "Hide JSON" : "View Stremio JSON"}
                </button>
              </div>

              {meta.description ? (
                <p className="text-sm leading-relaxed text-slate-600 max-w-3xl">
                  {meta.description}
                </p>
              ) : null}

              <div className="grid grid-cols-1 gap-3 border-t border-slate-100 pt-4 text-xs sm:grid-cols-2">
                {meta.genres?.length ? (
                  <div>
                    <span className="text-slate-500">Genres: </span>
                    <span className="text-slate-800">{meta.genres.join(", ")}</span>
                  </div>
                ) : null}
                {meta.director?.length ? (
                  <div>
                    <span className="text-slate-500">Creator / Director: </span>
                    <span className="text-slate-800">{meta.director.join(", ")}</span>
                  </div>
                ) : null}
                {meta.cast?.length ? (
                  <div className="sm:col-span-2">
                    <span className="text-slate-500">Cast: </span>
                    <span className="text-slate-800">{meta.cast.slice(0, 6).join(", ")}</span>
                  </div>
                ) : null}
              </div>

              {/* Episode selector for TV series */}
              {mediaType === "series" && seasons.length > 0 ? (
                <div className="border-t border-slate-100 pt-4 space-y-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <label
                      htmlFor="season-select"
                      className="text-xs font-medium text-slate-700"
                    >
                      Season
                    </label>
                    <select
                      id="season-select"
                      value={selectedSeason}
                      onChange={(e) => {
                        const s = Number.parseInt(e.target.value, 10);
                        setSelectedSeason(s);
                        const firstEp = (meta.videos || []).find((v) => v.season === s);
                        if (firstEp) setSelectedEpisodeId(firstEp.id);
                      }}
                      className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                    >
                      {seasons.map((s) => (
                        <option key={s} value={s}>
                          Season {s}
                        </option>
                      ))}
                    </select>

                    <label
                      htmlFor="episode-select"
                      className="text-xs font-medium text-slate-700"
                    >
                      Episode
                    </label>
                    <select
                      id="episode-select"
                      value={selectedEpisodeId || ""}
                      onChange={(e) => setSelectedEpisodeId(e.target.value)}
                      className="max-w-xs rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                    >
                      {seasonEpisodes.map((ep) => (
                        <option key={ep.id} value={ep.id}>
                          E{ep.episode} · {ep.title}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          {showRawJson ? (
            <div className="border-t border-slate-200 bg-slate-950 p-4 text-xs text-slate-200 overflow-x-auto max-h-80">
              <pre className="font-mono">{JSON.stringify({ meta, streams }, null, 2)}</pre>
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Streams Table */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div>
            <h3 className="text-base font-semibold text-slate-900">
              Resolved Playback Streams
            </h3>
            <p className="font-mono text-xs text-slate-500">
              /stream/{mediaType}/{targetStreamId}.json
            </p>
          </div>
          <span className="font-mono text-xs text-slate-600">
            {streamsLoading ? "Resolving..." : `${streams.length} streams`}
          </span>
        </div>

        {previewUrl ? (
          <div className="border-b border-slate-200 bg-slate-950 p-4">
            <div className="mb-2 flex items-center justify-between gap-4 text-xs text-slate-300">
              <span className="font-mono truncate">{previewUrl}</span>
              <button
                type="button"
                onClick={() => {
                  setPreviewUrl(null);
                  setPreviewError(null);
                }}
                className="rounded border border-slate-700 px-2 py-1 text-xs text-slate-200 hover:bg-slate-800 shrink-0"
              >
                Close Preview
              </button>
            </div>
            {previewError ? (
              <div className="mb-2 rounded border border-amber-500/40 bg-amber-950/60 px-3 py-2 text-xs text-amber-200">
                {previewError}
              </div>
            ) : null}
            <video
              ref={videoRef}
              controls
              playsInline
              onError={() =>
                setPreviewError(
                  "This container or audio codec (.mkv/HEVC) is for Stremio native players; use the 7Shows HLS stream for browser preview.",
                )
              }
              className="aspect-video w-full max-h-[420px] rounded bg-black"
            />
          </div>
        ) : null}

        {streamsLoading ? (
          <div className="p-6 space-y-3">
            <div className="h-10 rounded bg-slate-100 animate-pulse" />
            <div className="h-10 rounded bg-slate-100 animate-pulse" />
          </div>
        ) : streams.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            No live streams found for this title ID yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <tr>
                  <th className="px-6 py-3">Source</th>
                  <th className="px-6 py-3">Details</th>
                  <th className="px-6 py-3">Subtitles</th>
                  <th className="px-6 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {streams.map((stream, idx) => {
                  const target = stream.url || stream.externalUrl || "";
                  const isHlsProxy = Boolean(stream.url?.includes("/proxy/hls"));
                  const isDashProxy = Boolean(
                    stream.url?.includes("/proxy/dash") || stream.url?.includes(".mpd"),
                  );
                  const isDirectFile = Boolean(
                    stream.url &&
                      !stream.behaviorHints?.notWebReady &&
                      !isHlsProxy &&
                      !isDashProxy,
                  );

                  return (
                    <tr key={`${stream.name}-${idx}`} className="hover:bg-slate-50/70">
                      <td className="px-6 py-3 font-medium text-slate-900 whitespace-pre-line">
                        {stream.name}
                      </td>
                      <td className="px-6 py-3 text-xs text-slate-600 whitespace-pre-line max-w-md">
                        {stream.title}
                      </td>
                      <td className="px-6 py-3 font-mono text-xs text-slate-600 whitespace-nowrap">
                        {stream.subtitles ? `${stream.subtitles.length} tracks` : "Embedded / None"}
                      </td>
                      <td className="px-6 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          {(isHlsProxy || isDirectFile) && stream.url ? (
                            <button
                              type="button"
                              onClick={() => setPreviewUrl(stream.url!)}
                              className="inline-flex items-center gap-1 rounded bg-rose-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-700"
                            >
                              <Play className="h-3 w-3" />
                              Test Play
                            </button>
                          ) : null}
                          {stream.externalUrl ? (
                            <a
                              href={stream.externalUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                            >
                              <ExternalLink className="h-3 w-3" />
                              Open
                            </a>
                          ) : null}
                          {target ? (
                            <button
                              type="button"
                              onClick={() => copyStreamUrl(target)}
                              className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                            >
                              {copiedUrl === target ? (
                                <>
                                  <Check className="h-3 w-3 text-emerald-600" />
                                  Copied
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3 w-3" />
                                  Copy URL
                                </>
                              )}
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
