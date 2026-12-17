import { defineConfig, loadEnv } from "vite";
import { loadConfig } from "./src/node/config.ts";

function developmentProxy(mode: string) {
  const port = loadEnv(mode, false, "PORT").PORT ?? loadConfig().shellPort;
  const target = "http://127.0.0.1:" + port;

  return { "/api": target, "/healthz": target };
}

export default defineConfig(({ command, mode }) => ({
  base: "./",
  optimizeDeps: {
    include: ["effect", "effect/http", "effect/http-api", "effect/ui", "effect/ui/html", "effect/reactivity"],
  },
  server: {
    proxy: command === "serve" ? developmentProxy(mode) : {},
  },
  build: {
    target: "es2022",
    license: { fileName: "licenses.md" },
  },
}));
