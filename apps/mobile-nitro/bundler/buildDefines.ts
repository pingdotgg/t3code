import { loadRepoEnv } from "../../../scripts/lib/public-config.ts";
import { teamRelayBuildDefines } from "../../../scripts/lib/team-relay-build-defaults.ts";

interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

/**
 * Points the bundle at the org's Team Relay, as the web and server builds do. Dev mode also outputs
 * ESM for HMR, which leaves `import.meta.env` in the bundle, and Hermes cannot parse it; release
 * builds strip it on their own.
 */
export default function buildDefines(context: { readonly mode: string }) {
  const define = {
    ...teamRelayBuildDefines(loadRepoEnv()),
    ...(context.mode === "development" ? { "import.meta.env": "undefined" } : {}),
  };
  return {
    name: "t3-build-defines",
    options(options: BuildOptions) {
      return {
        ...options,
        transform: {
          ...options.transform,
          define: { ...options.transform?.define, ...define },
        },
      };
    },
  };
}
