import react from "@vitejs/plugin-react";
import * as NodeURL from "node:url";
import { defineConfig } from "vite";

// `fileURLToPath`, not `URL.pathname`: the latter keeps spaces and quotes percent-encoded.
const local = (path: string) => NodeURL.fileURLToPath(new URL(path, import.meta.url));

const port = Number(process.env.PORT ?? 5190);

export default defineConfig({
  // Conn serves `entry` from the panel folder, so built asset URLs must be relative.
  base: "./",
  plugins: [react()],
  resolve: {
    alias: {
      "@conn/panel-sdk/react": local("./src/sdk/react.ts"),
      "@conn/panel-sdk": local("./src/sdk/index.ts"),
      "@": local("./src"),
    },
  },
  server: {
    // Conn embeds dev servers only on loopback (`devUrl` rules in panels/addons.rs).
    host: process.env.HOST ?? "127.0.0.1",
    port,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    sourcemap: false,
  },
});
