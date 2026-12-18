import { useMemo, useState } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";

export default function App() {
  const [copied, setCopied] = useState(false);

  const { manifestUrl, stremioInstallUrl } = useMemo(() => {
    const origin =
      typeof window !== "undefined" ? window.location.origin : "http://localhost:3000";
    const normalized = origin.replace(/\/+$/, "");
    const manifest = `${normalized}/manifest.json`;
    const hostPath = normalized.replace(/^https?:\/\//, "");
    return {
      manifestUrl: manifest,
      stremioInstallUrl: `stremio://${hostPath}/manifest.json`,
    };
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(manifestUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center px-6 py-12">
      <section className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center">
        <img
          src="/logo.svg"
          alt="7Shows logo"
          width={64}
          height={64}
          className="mx-auto mb-5 h-16 w-16 rounded-2xl"
        />

        <h1 className="text-3xl font-bold tracking-tight text-white">
          7Shows
        </h1>
        <p className="mt-2 text-sm text-slate-400">
          Stremio addon for movies and TV series.
        </p>

        <div className="mt-7 flex flex-col gap-3">
          <a
            href={stremioInstallUrl}
            className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-rose-600 px-5 py-3 text-sm font-semibold text-white hover:bg-rose-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 transition-colors whitespace-nowrap"
          >
            <ExternalLink className="h-4 w-4 shrink-0" />
            <span>Install in Stremio</span>
          </a>

          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-slate-700 bg-slate-800/80 px-5 py-2.5 text-sm font-medium text-slate-200 hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 transition-colors whitespace-nowrap"
          >
            {copied ? (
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
            href="/manifest.json"
            className="block truncate font-mono text-xs text-slate-400 hover:text-slate-200 transition-colors"
            title={manifestUrl}
          >
            {manifestUrl}
          </a>
        </div>
      </section>
    </main>
  );
}
