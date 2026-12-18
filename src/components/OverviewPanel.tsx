import React, { useState } from "react";
import { Check, Copy, ExternalLink, RefreshCw } from "lucide-react";
import type { StremioManifest } from "../addon/types";

export interface AddonStatusData {
  origin: string;
  manifestUrl: string;
  stremioInstallUrl: string;
  stremioWebUrl: string;
  upstreamBaseUrl: string;
  upstreamReachable: boolean;
  latencyMs: number;
  manifest: StremioManifest;
}

interface OverviewPanelProps {
  status: AddonStatusData | null;
  loading: boolean;
  onRefresh: () => void;
  onOpenCatalog: () => void;
}

export const OverviewPanel: React.FC<OverviewPanelProps> = ({
  status,
  loading,
  onRefresh,
  onOpenCatalog,
}) => {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Clipboard blocked in restricted iframe fallback
    }
  };

  if (loading && !status) {
    return (
      <div className="space-y-6">
        <div className="h-44 rounded-lg border border-slate-200 bg-white animate-pulse" />
        <div className="h-64 rounded-lg border border-slate-200 bg-white animate-pulse" />
      </div>
    );
  }

  if (!status) {
    return (
      <div className="rounded-lg border border-slate-200 bg-white p-8 text-center">
        <h2 className="text-lg font-semibold text-slate-900">Unable to reach addon server</h2>
        <p className="mt-2 text-sm text-slate-600">
          Make sure the Express server is running on port 3000 and retry.
        </p>
        <button
          type="button"
          onClick={onRefresh}
          className="mt-4 inline-flex items-center gap-2 rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 transition-colors"
        >
          <RefreshCw className="h-4 w-4" />
          Retry Status Check
        </button>
      </div>
    );
  }

  const endpoints = [
    {
      resource: "Manifest",
      path: "/manifest.json",
      purpose: "Addon capabilities, ID prefixes, and catalog definitions",
    },
    {
      resource: "Catalog",
      path: "/catalog/:type/:id.json",
      purpose: "Trending, Popular, Genre filters, and Live Search",
    },
    {
      resource: "Metadata",
      path: "/meta/:type/:id.json",
      purpose: "Posters, backdrops, logos, cast, trailers, and full TV episodes",
    },
    {
      resource: "Streams",
      path: "/stream/:type/:id.json",
      purpose: "VidQueen HLS proxy, Direct CDN MKV/MP4, Cinezo DASH, and Web fallback",
    },
    {
      resource: "Media Proxy",
      path: "/proxy/hls/master.m3u8 · /proxy/dash/manifest.mpd",
      purpose: "Allowlisted Referer-signed HLS/DASH segment and VTT subtitle relay",
    },
  ];

  return (
    <div className="space-y-8">
      {/* Primary Install & Connection Surface */}
      <section className="rounded-lg border border-slate-200 bg-white p-6">
        <div className="flex flex-col gap-6 lg:flex-row lg:items-start lg:justify-between">
          <div className="max-w-2xl space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>{status.manifest.id}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono">v{status.manifest.version}</span>
              <span aria-hidden="true">·</span>
              <span className={status.upstreamReachable ? "text-emerald-700 font-medium" : "text-amber-700 font-medium"}>
                {status.upstreamReachable
                  ? `Upstream connected (${status.latencyMs} ms)`
                  : "Upstream unreachable"}
              </span>
            </div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900 text-balance">
              7Shows Stremio Addon Server
            </h1>
            <p className="text-sm leading-relaxed text-slate-600">
              Serves live movie and TV catalogs, poster artwork, episode metadata, and verified
              direct + HLS playback streams from{" "}
              <span className="font-mono text-slate-900">{status.upstreamBaseUrl}</span>.
              Note: <span className="font-mono text-slate-700">7shows.sts</span> does not resolve
              on public DNS, so upstream requests route to the live{" "}
              <span className="font-mono text-slate-700">7shows.st</span> domain by default.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <a
              href={status.stremioInstallUrl}
              className="inline-flex items-center gap-2 rounded-md bg-rose-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-rose-700 transition-colors whitespace-nowrap"
            >
              <ExternalLink className="h-4 w-4" />
              Install in Stremio
            </a>
            <a
              href={status.stremioWebUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-2 rounded-md border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 hover:bg-slate-50 transition-colors whitespace-nowrap"
            >
              Open Stremio Web
            </a>
          </div>
        </div>

        {/* Manifest URL Copy Row */}
        <div className="mt-6 flex flex-col gap-3 border-t border-slate-100 pt-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium text-slate-500">Addon Manifest URL</div>
            <div className="mt-1 truncate font-mono text-sm text-slate-900">
              {status.manifestUrl}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => copyText("manifest", status.manifestUrl)}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
            >
              {copiedKey === "manifest" ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-600" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  Copy URL
                </>
              )}
            </button>
            <button
              type="button"
              onClick={onRefresh}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </button>
          </div>
        </div>
      </section>

      {/* Protocol Summary Row */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-xs text-slate-500">Catalogs Exposed</div>
          <div className="mt-1 font-mono text-2xl font-semibold text-slate-900">
            {status.manifest.catalogs.length}
          </div>
          <div className="mt-1 text-xs text-slate-500">Movies &amp; TV Series</div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-xs text-slate-500">ID Prefixes</div>
          <div className="mt-1 font-mono text-2xl font-semibold text-slate-900">
            {status.manifest.idPrefixes.length}
          </div>
          <div className="mt-1 font-mono text-xs text-slate-500">
            {status.manifest.idPrefixes.join(" · ")}
          </div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-xs text-slate-500">Stream Lanes</div>
          <div className="mt-1 font-mono text-2xl font-semibold text-slate-900">4</div>
          <div className="mt-1 text-xs text-slate-500">HLS · Direct · DASH · Web</div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="text-xs text-slate-500">Upstream Latency</div>
          <div className="mt-1 font-mono text-2xl font-semibold text-slate-900">
            {status.latencyMs} ms
          </div>
          <div className="mt-1 text-xs text-slate-500">Live probe response</div>
        </div>
      </section>

      {/* Endpoint Matrix Table */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Stremio Protocol Endpoints</h2>
            <p className="text-xs text-slate-500">
              All endpoints emit Stremio-compatible CORS headers and JSON payloads.
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenCatalog}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
          >
            Browse Live Catalog
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
              <tr>
                <th className="px-6 py-3">Resource</th>
                <th className="px-6 py-3">Route</th>
                <th className="px-6 py-3">Description</th>
                <th className="px-6 py-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {endpoints.map((ep) => (
                <tr key={ep.resource} className="hover:bg-slate-50/70 transition-colors">
                  <td className="px-6 py-3 font-medium text-slate-900 whitespace-nowrap">
                    {ep.resource}
                  </td>
                  <td className="px-6 py-3 font-mono text-xs text-slate-700 whitespace-nowrap">
                    {ep.path}
                  </td>
                  <td className="px-6 py-3 text-slate-600">{ep.purpose}</td>
                  <td className="px-6 py-3 text-right whitespace-nowrap">
                    {ep.resource === "Manifest" ? (
                      <a
                        href="/manifest.json"
                        target="_blank"
                        rel="noreferrer"
                        className="text-xs font-medium text-rose-600 hover:text-rose-700"
                      >
                        View JSON
                      </a>
                    ) : (
                      <button
                        type="button"
                        onClick={onOpenCatalog}
                        className="text-xs font-medium text-slate-700 hover:text-slate-900"
                      >
                        Test
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
