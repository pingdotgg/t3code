import { defineConfig } from "vite-plus";

import app from "../vite.config";

/** They name every page after the app, and list the licenses of everything in the app. */
const APP_ONLY_PLUGINS = ["t3code:bootstrap-title", "t3code:third-party-licenses"];

/**
 * T4: builds the page a share link opens, into the app's folder and after it. Building both at once
 * would move the modules they share into files of their own, and the app would load 32 files at
 * startup instead of 20.
 */
export default defineConfig(async (env) => {
  const config = await app(env);
  return {
    ...config,
    plugins: (config.plugins ?? []).filter(
      (plugin) => !(plugin && "name" in plugin && APP_ONLY_PLUGINS.includes(plugin.name)),
    ),
    build: {
      ...config.build,
      emptyOutDir: false,
      copyPublicDir: false,
      // The server and the startup budget read the app's.
      manifest: false,
      rolldownOptions: { ...config.build?.rolldownOptions, input: ["shared/index.html"] },
    },
  };
});
