import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

// Single source of truth for the version shown in the admin UI:
// the root package.json version (kept in sync with admin-ui/package.json).
const rootPkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

export default defineConfig({
  plugins: [
    tailwindcss(),
    sveltekit({
      preprocess: vitePreprocess(),
      version: { name: rootPkg.version },
      adapter: adapter({
        fallback: "index.html",
        pages: "build",
        assets: "build",
      }),
      alias: {
        $lib: "./src/lib",
      },
    }),
  ],
  build: {
    rolldownOptions: {
      output: {
        // ECharts is loaded lazily via dynamic import (see lib/EChart.svelte).
        // Split its zrender base lib from the echarts core/charts/components
        // modules so no single chunk trips the 500 kB build warning — both async
        // chunks are fetched together only when a chart actually renders.
        codeSplitting: {
          groups: [
            {
              name: "zrender",
              test: /zrender/,
            },
          ],
        },
      },
    },
  },
});
