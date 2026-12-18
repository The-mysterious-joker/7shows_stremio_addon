import { useCallback, useEffect, useState } from "react";
import { Compass, ExternalLink, Film, LayoutDashboard, Server } from "lucide-react";
import type { MediaType } from "./addon/types";
import { CatalogBrowser } from "./components/CatalogBrowser";
import { HostingGuide } from "./components/HostingGuide";
import { InspectorPanel } from "./components/InspectorPanel";
import { OverviewPanel, type AddonStatusData } from "./components/OverviewPanel";

type TabId = "overview" | "catalog" | "inspector" | "hosting";

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>("overview");
  const [status, setStatus] = useState<AddonStatusData | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);

  const [inspectorTarget, setInspectorTarget] = useState<{
    type: MediaType;
    id: string;
  }>({ type: "movie", id: "7shows:movie:27205" });

  const loadStatus = useCallback(async () => {
    setStatusLoading(true);
    try {
      const res = await fetch("/api/addon-status");
      if (!res.ok) throw new Error("Status fetch failed");
      const json = (await res.json()) as AddonStatusData;
      setStatus(json);
    } catch {
      setStatus(null);
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  const handleSelectMeta = (type: MediaType, id: string) => {
    setInspectorTarget({ type, id });
    setActiveTab("inspector");
  };

  const navItems: Array<{ id: TabId; label: string; icon: typeof LayoutDashboard }> = [
    { id: "overview", label: "Overview & Install", icon: LayoutDashboard },
    { id: "catalog", label: "Catalog & Search", icon: Compass },
    { id: "inspector", label: "Meta & Streams", icon: Film },
    { id: "hosting", label: "24/7 Free Hosting", icon: Server },
  ];

  const activeLabel = navItems.find((n) => n.id === activeTab)?.label || "Overview";

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col lg:flex-row">
      <aside className="w-full lg:w-64 shrink-0 bg-slate-900 text-slate-100 flex flex-col border-b lg:border-b-0 lg:border-r border-slate-800">
        <div className="px-6 py-5 border-b border-slate-800">
          <span className="text-lg font-bold tracking-tight text-white whitespace-nowrap">
            7Shows Addon
          </span>
        </div>

        <nav className="flex lg:flex-col gap-1 p-3 overflow-x-auto" aria-label="Primary">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`flex items-center gap-3 rounded-md px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                  isActive
                    ? "bg-rose-600 text-white"
                    : "text-slate-300 hover:bg-slate-800 hover:text-white"
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="mt-auto hidden lg:block border-t border-slate-800 px-6 py-4 text-xs text-slate-400">
          <div>Stremio Protocol v3</div>
          <div className="mt-0.5 font-mono text-slate-500">
            {status?.upstreamBaseUrl || "https://7shows.st"}
          </div>
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="bg-white border-b border-slate-200 px-6 py-4 flex items-center justify-between gap-8">
          <div className="text-sm font-medium text-slate-600 truncate">
            <span className="text-slate-400">7Shows Addon / </span>
            <span className="text-slate-900">{activeLabel}</span>
          </div>

          <div className="shrink-0">
            <a
              href={status?.stremioInstallUrl || "/manifest.json"}
              className="inline-flex items-center gap-2 rounded-md bg-rose-600 px-4 py-2 text-xs font-medium text-white hover:bg-rose-700 transition-colors whitespace-nowrap"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Install in Stremio
            </a>
          </div>
        </header>

        <main className="flex-1 p-6 lg:p-8 max-w-6xl w-full mx-auto">
          {activeTab === "overview" && (
            <OverviewPanel
              status={status}
              loading={statusLoading}
              onRefresh={loadStatus}
              onOpenCatalog={() => setActiveTab("catalog")}
            />
          )}
          {activeTab === "catalog" && (
            <CatalogBrowser onSelectMeta={handleSelectMeta} />
          )}
          {activeTab === "inspector" && (
            <InspectorPanel
              initialType={inspectorTarget.type}
              initialId={inspectorTarget.id}
            />
          )}
          {activeTab === "hosting" && <HostingGuide />}
        </main>
      </div>
    </div>
  );
}
