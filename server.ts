import "dotenv/config";
import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createStremioRouter } from "./src/addon/stremio.ts";
import { createCinejoyRouter } from "./src/cinejoy/stremio.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function createApp() {
  const app = express();
  app.set("trust proxy", true);

  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      service: "cinejoy-and-7shows-stremio-addons",
      addons: ["cinejoy", "7shows"],
      timestamp: new Date().toISOString(),
    });
  });

  app.use("/cinejoy", createCinejoyRouter());
  app.use(createStremioRouter());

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

if (!process.env.VERCEL) {
  const port = Number.parseInt(process.env.PORT || "3000", 10) || 3000;
  createApp().then((app) => {
    app.listen(port, "0.0.0.0", () => {
      console.log(`Stremio Addons running on http://0.0.0.0:${port}`);
    });
  });
}
