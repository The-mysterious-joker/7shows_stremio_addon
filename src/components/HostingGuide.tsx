import React, { useState } from "react";
import { Check, Copy } from "lucide-react";

const GIT_COMMANDS = `git init
git add .
git commit -m "7Shows Stremio Addon"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/7shows-stremio-addon.git
git push -u origin main`;

export const HostingGuide: React.FC = () => {
  const [copied, setCopied] = useState(false);

  const copyGit = async () => {
    try {
      await navigator.clipboard.writeText(GIT_COMMANDS);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures
    }
  };

  const providers = [
    {
      name: "Koyeb (Recommended 24/7 Always-On)",
      tier: "Free Eco Web Service · No Sleep",
      setup:
        "Connect your GitHub repository in Koyeb, choose Docker (uses the included Dockerfile) or Node.js buildpack with `npm run build` and `npm start`, set `PORT=3000`, and deploy. Your Stremio addon stays online 24/7.",
    },
    {
      name: "Vercel (Zero-Sleep Serverless)",
      tier: "Free Hobby Plan · Instant Edge HTTPS",
      setup:
        "Import your GitHub repository in Vercel. The included `vercel.json` and `api/index.ts` automatically route `/manifest.json`, `/catalog/*`, `/meta/*`, `/stream/*`, and `/proxy/hls` with zero sleep timeouts.",
    },
    {
      name: "Hugging Face Spaces (Docker 24/7)",
      tier: "Free 16 GB RAM CPU Basic · Always-On",
      setup:
        "Create a new Docker Space, push your GitHub repository (update `EXPOSE 7860` or set Space `app_port: 3000` in README.md YAML frontmatter), and use the included `Dockerfile` for permanent 24/7 uptime.",
    },
    {
      name: "Render + UptimeRobot",
      tier: "Free Web Service · Keep-Alive Ping",
      setup:
        "Deploy from GitHub with Build Command `npm install && npm run build` and Start Command `npm start`. Add a free 5-minute UptimeRobot HTTP monitor pointing to `/api/health` so the free dyno stays warm.",
    },
  ];

  return (
    <div className="space-y-6">
      <section className="rounded-lg border border-slate-200 bg-white p-6 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">
              1. Push Addon Code to GitHub
            </h2>
            <p className="mt-1 text-sm text-slate-600">
              This repository already includes `server.ts`, `Dockerfile`, `vercel.json`, and
              `api/index.ts` so every major free host deploys directly from `main`.
            </p>
          </div>
          <button
            type="button"
            onClick={copyGit}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 shrink-0"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-600" />
                Copied
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                Copy Git Commands
              </>
            )}
          </button>
        </div>
        <pre className="rounded-md bg-slate-950 p-4 font-mono text-xs text-slate-200 overflow-x-auto">
          {GIT_COMMANDS}
        </pre>
      </section>

      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="border-b border-slate-200 px-6 py-4">
          <h2 className="text-base font-semibold text-slate-900">
            2. Free 24/7 Hosting Options
          </h2>
          <p className="text-xs text-slate-500">
            Once deployed, open `https://your-deployed-url/manifest.json` in Stremio to install.
          </p>
        </div>
        <div className="divide-y divide-slate-100">
          {providers.map((p) => (
            <div key={p.name} className="p-6 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-slate-900">{p.name}</h3>
                <span className="font-mono text-xs text-slate-500">{p.tier}</span>
              </div>
              <p className="text-sm text-slate-600 leading-relaxed">{p.setup}</p>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
