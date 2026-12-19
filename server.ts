import "dotenv/config";
import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createStremioRouter } from "./src/addon/stremio.ts";
import { createCinejoyRouter } from "./src/cinejoy/stremio.ts";
import { createUltimateRouter } from "./src/ultimate/stremio.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function createApp() {
  const app = express();
  app.set("trust proxy", true);

  app.use((req, _res, next) => {
    const qIdx = req.url.indexOf("?");
    const rawPath = qIdx === -1 ? req.url : req.url.slice(0, qIdx);
    const query = qIdx === -1 ? "" : req.url.slice(qIdx);
    if (rawPath.includes("//")) {
      req.url = `${rawPath.replace(/\/{2,}/g, "/")}${query}`;
    }
    next();
  });

  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      service: "ultimate-cinejoy-and-7shows-stremio-addons",
      addons: ["ultimate", "cinejoy", "7shows"],
      timestamp: new Date().toISOString(),
    });
  });

  // Mount Ultimate Hub Stremio addon (/ultimate/manifest.json, /ultimate/catalog/..., /ultimate/meta/..., /ultimate/stream/...)
  app.use("/ultimate", createUltimateRouter());

  // Mount CineJoy Stremio addon (/cinejoy/manifest.json, /cinejoy/catalog/..., /cinejoy/meta/..., /cinejoy/stream/...)
  app.use("/cinejoy", createCinejoyRouter());

  // Mount 7Shows Stremio addon (/manifest.json, /catalog/..., /meta/..., /stream/...)
  app.use(createStremioRouter());

  // Never serve HTML for unmatched Stremio protocol routes
  app.use(
    [
      "/catalog",
      "/meta",
      "/stream",
      "/proxy",
      "/cinejoy/catalog",
      "/cinejoy/meta",
      "/cinejoy/stream",
      "/cinejoy/proxy",
      "/ultimate/catalog",
      "/ultimate/meta",
      "/ultimate/stream",
      "/ultimate/proxy",
    ],
    (_req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.status(404).json({ error: "Stremio endpoint not found." });
    },
  );

  const isProd = process.env.NODE_ENV === "production";
  const distDir = path.resolve(__dirname, "dist");

  if (!isProd && !process.env.VERCEL) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  return app;
}

// Start HTTP server when executed directly (local dev, Docker, Koyeb, Render, Railway)
if (!process.env.VERCEL) {
  const port = Number.parseInt(process.env.PORT || "3000", 10) || 3000;
  createApp().then((app) => {
    app.listen(port, "0.0.0.0", () => {
      console.log(`7Shows Stremio Addon running on http://0.0.0.0:${port}`);
    });
  });
}
