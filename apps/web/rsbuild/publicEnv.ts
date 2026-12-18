import pkg from "../package.json" with { type: "json" };

import { loadRepoEnv } from "../../../scripts/lib/public-config";
import { resolveTaggedSourceVersion } from "../../../scripts/lib/tagged-source-version";

const repoEnv = loadRepoEnv();
Object.assign(process.env, repoEnv);

// Signal single-origin dev explicitly; loadRepoEnv can restore deleted URL keys from .env.
const isSingleOriginDev = process.env.T3CODE_SINGLE_ORIGIN_DEV === "1";

// `vp run dev --share --built` rebuilds on every change and pairs the client with a server run
// from source, so it reports the manifest version and skips the 2 s license manifest.
export const builtDev = process.env.T3CODE_BUILT_DEV === "1";

export const configuredWsUrl = isSingleOriginDev ? undefined : process.env.VITE_WS_URL?.trim();
export const hostedAppChannel = process.env.VITE_HOSTED_APP_CHANNEL?.trim() || "";

function hostedAppUrl() {
  const explicit = process.env.VITE_HOSTED_APP_URL?.trim();
  if (explicit) return explicit;
  if (process.env.VERCEL_ENV === "production" && process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  return process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "";
}

/**
 * Every `import.meta.env.*` value the app reads, for the Rsbuild app build and for Vitest.
 * Only a production build is paired with a packed server, so only it resolves the tagged version.
 */
export function publicEnvDefine(productionBuild: boolean): Record<string, string> {
  const env = {
    VITE_WS_URL: configuredWsUrl ?? "",
    // Override .env URLs with empty values in single-origin dev so clients use window.location.origin.
    VITE_HTTP_URL: (isSingleOriginDev ? undefined : process.env.VITE_HTTP_URL?.trim()) ?? "",
    VITE_T3CODE_RELAY_URL: repoEnv.VITE_T3CODE_RELAY_URL?.trim() || "",
    VITE_CLERK_PUBLISHABLE_KEY: repoEnv.VITE_CLERK_PUBLISHABLE_KEY?.trim() || "",
    VITE_CLERK_JWT_TEMPLATE: repoEnv.VITE_CLERK_JWT_TEMPLATE?.trim() || "",
    VITE_CLERK_CLI_OAUTH_CLIENT_ID: repoEnv.VITE_CLERK_CLI_OAUTH_CLIENT_ID?.trim() || "",
    VITE_RELAY_OTLP_TRACES_URL: repoEnv.VITE_RELAY_OTLP_TRACES_URL?.trim() || "",
    VITE_RELAY_OTLP_TRACES_DATASET: repoEnv.VITE_RELAY_OTLP_TRACES_DATASET?.trim() || "",
    VITE_RELAY_OTLP_TRACES_TOKEN: repoEnv.VITE_RELAY_OTLP_TRACES_TOKEN?.trim() || "",
    VITE_HOSTED_APP_URL: hostedAppUrl(),
    VITE_HOSTED_APP_CHANNEL: hostedAppChannel,
    VITE_T3CODE_PROVIDER_PLUGINS: process.env.T3CODE_PROVIDER_PLUGINS?.trim() || "",
    VITE_T3CODE_UI_PLUGINS: process.env.T3CODE_UI_PLUGINS?.trim() || "",
    VITE_T3CODE_FEATURE_PLUGINS: process.env.T3CODE_FEATURE_PLUGINS?.trim() || "",
    T3CODE_DESKTOP_UPDATE_REPOSITORY:
      process.env.T3CODE_DESKTOP_UPDATE_REPOSITORY?.trim() ||
      process.env.GITHUB_REPOSITORY?.trim() ||
      "",
    VITE_RELEASE_CHANNEL: builtDev ? "dev" : process.env.VITE_RELEASE_CHANNEL?.trim() || "",
    APP_VERSION:
      process.env.APP_VERSION?.trim() ||
      (productionBuild && !builtDev
        ? resolveTaggedSourceVersion(`${import.meta.dirname}/../../..`, pkg.version)
        : pkg.version),
  };
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => [`import.meta.env.${key}`, JSON.stringify(value)]),
  );
}
