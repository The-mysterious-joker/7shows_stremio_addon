import { useMemo, useState } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";

interface AddonEntry {
  id: "ultimate" | "cinejoy" | "7shows";
  name: string;
  subtitle: string;
  logoPath: string;
  manifestPath: string;
  accentButtonClass: string;
}

const ADDONS: AddonEntry[] = [
  {
    id: "ultimate",
    name: "Ultimate Hub",
    subtitle:
      "TMDB (30+ genres + Netflix/HBO Max/Disney+/Prime/Apple TV+), AniList, AnimeSalt 1080p, Blakite, Gogoanime, Anikoto, 4KHDHub (4K Multi), KDramaSmaza (Hindi K-Dramas), CineJoy + 7Shows.",
    logoPath: "/ultimate/logo.svg",
    manifestPath: "/ultimate/manifest.json",
    accentButtonClass:
      "bg-sky-400 text-slate-950 hover:bg-sky-300 focus-visible:ring-sky-300",
  },
  {
    id: "cinejoy",
    name: "CineJoy",
    subtitle: "Fast multi-server 4K/1080p HLS addon from cinejoy.pk.",
    logoPath: "/cinejoy/logo.svg",
    manifestPath: "/cinejoy/manifest.json",
    accentButtonClass:
      "bg-lime-400 text-slate-950 hover:bg-lime-300 focus-visible:ring-lime-300",
  },
  {
    id: "7shows",
    name: "7Shows",
    subtitle: "Movies and TV series addon from 7shows.st.",
    logoPath: "/logo.svg",
    manifestPath: "/manifest.json",
    accentButtonClass:
      "bg-rose-600 text-white hover:bg-rose-500 focus-visible:ring-rose-400",
  },
];

export default function App() {
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const { origin, hostPath, routeFilter } = useMemo(() => {
    const rawOrigin =
      typeof window !== "undefined" ? window.location.origin : "http://localhost:3000";
    const normalized = rawOrigin.replace(/\/+$/, "");
    const pathname =
      typeof window !== "undefined" ? window.location.pathname.toLowerCase() : "/";
    const filter = pathname.startsWith("/ultimate")
      ? "ultimate"
      : pathname.startsWith("/cinejoy")
        ? "cinejoy"
        : null;
    return {
      origin: normalized,
      hostPath: normalized.replace(/^https?:\/\//, ""),
      routeFilter: filter,
    };
  }, []);

  const visibleAddons = routeFilter
    ? ADDONS.filter((a) => a.id === routeFilter)
    : ADDONS;

  const handleCopy = async (id: string, manifestUrl: string) => {
    let ok = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(manifestUrl);
        ok = true;
      }
    } catch {
      ok = false;
    }

    if (!ok) {
      try {
        const textarea = document.createElement("textarea");
        textarea.value = manifestUrl;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        ok = document.execCommand("copy");
        document.body.removeChild(textarea);
      } catch {
        ok = false;
      }
    }

    if (ok) {
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 2000);
    } else {
      setCopiedId(null);
    }
  };

  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center px-6 py-12">
      <div
        className={`w-full ${
          visibleAddons.length === 1
            ? "max-w-md"
            : "max-w-5xl grid gap-6 md:grid-cols-3"
        }`}
      >
        {visibleAddons.map((addon) => {
          const manifestUrl = `${origin}${addon.manifestPath}`;
          const stremioInstallUrl = `stremio://${hostPath}${addon.manifestPath}`;
          const isCopied = copiedId === addon.id;

          return (
            <section
              key={addon.id}
              className="w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center flex flex-col justify-between"
            >
              <div>
                <img
                  src={addon.logoPath}
                  alt={`${addon.name} logo`}
                  width={64}
                  height={64}
                  className="mx-auto mb-5 h-16 w-16 rounded-2xl"
                />

                <h1 className="text-2xl font-bold tracking-tight text-white">
                  {addon.name}
                </h1>
                <p className="mt-2 text-sm text-slate-400">{addon.subtitle}</p>
              </div>

              <div>
                <div className="mt-7 flex flex-col gap-3">
                  <a
                    href={stremioInstallUrl}
                    className={`inline-flex w-full items-center justify-center gap-2 rounded-lg px-5 py-3 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 transition-colors whitespace-nowrap ${addon.accentButtonClass}`}
                  >
                    <ExternalLink className="h-4 w-4 shrink-0" />
                    <span>Install in Stremio</span>
                  </a>

                  <button
                    type="button"
                    onClick={() => handleCopy(addon.id, manifestUrl)}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-slate-700 bg-slate-800/80 px-5 py-2.5 text-sm font-medium text-slate-200 hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 transition-colors whitespace-nowrap"
                  >
                    {isCopied ? (
                      <>
                        <Check className="h-4 w-4 shrink-0 text-emerald-400" />
                        <span>Manifest Link Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-4 w-4 shrink-0" />
                        <span>Copy Install Link</span>
                      </>
                    )}
                  </button>
                </div>

                <div className="mt-6 pt-5 border-t border-slate-800">
                  <a
                    href={addon.manifestPath}
                    className="block truncate font-mono text-xs text-slate-400 hover:text-slate-200 transition-colors"
                    title={manifestUrl}
                  >
                    {manifestUrl}
                  </a>
                </div>
              </div>
            </section>
          );
        })}
      </div>
    </main>
  );
}
