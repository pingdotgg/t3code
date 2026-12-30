import packageConfig from "../vite.package.config.ts";

// These tests stay uncached: package.json owns the `test` script instead of the shared task.
const { run: _cachedTestTask, ...config } = packageConfig;

export default config;
