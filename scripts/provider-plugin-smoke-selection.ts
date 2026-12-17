import type { ProviderPluginSelection } from "@t3tools/plugin-api/release";
import { fixtureRelease } from "@t3tools/provider-fixture/release";
import { grokPluginRelease } from "@t3tools/provider-cursor/federation/release";

/** The packaged web build and each server launch select the same pair of release descriptors. */
export const packagedProviderSelection = (
  options: {
    readonly grokUnavailable?: boolean;
    readonly fixtureMismatch?: boolean;
  } = {},
): ProviderPluginSelection => {
  const fixture = fixtureRelease(
    "http://127.0.0.1:3102/mf-manifest.json",
    "/federation/fixture/mf-manifest.json",
  );
  return {
    format: 1,
    plugins: [
      {
        enabled: true,
        release: grokPluginRelease(
          `http://127.0.0.1:3101/${options.grokUnavailable ? "missing" : "mf-manifest"}.json`,
          "/federation/grok/mf-manifest.json",
        ),
      },
      {
        enabled: true,
        release: options.fixtureMismatch
          ? {
              ...fixture,
              releaseId: "fixture-v2",
              artifacts: {
                ...fixture.artifacts,
                node: { ...fixture.artifacts.node, expose: "./provider-v2" },
              },
            }
          : fixture,
      },
    ],
  };
};

if (import.meta.main) process.stdout.write(JSON.stringify(packagedProviderSelection()));
