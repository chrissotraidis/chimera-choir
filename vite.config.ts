import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { bandRoutes } from "./tools/band-plugin.ts";

export default defineConfig({
  plugins: [react(), bandRoutes()],
  worker: { format: "es" },
  build: { target: "es2022", sourcemap: true },
  // the band page writes renders and videos into public/shows while it's open: no reload for those
  server: { host: "127.0.0.1", port: 5317, strictPort: true, allowedHosts: true, watch: { ignored: ["**/public/shows/**"] } },
  preview: { host: "127.0.0.1", port: 5318, strictPort: true, allowedHosts: true },
});
