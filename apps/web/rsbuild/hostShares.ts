import { rspack, type RsbuildPlugin } from "@rsbuild/core";

// Rspack provides a shared package only when the host graph resolves it, so a key the
// app never imports would leave remotes without it. The never-called imports below put
// every configured key in the graph without loading any of them at startup.
export function pluginProvideHostShares(root: string, keys: ReadonlyArray<string>): RsbuildPlugin {
  const path = `${root}/rsbuild/.host-shares.virtual.js`;
  const source = `export const hostShares = [\n${keys
    .map((key) => `  () => import(${JSON.stringify(key)}),`)
    .join("\n")}\n];\n`;
  return {
    name: "t3code:provide-host-shares",
    setup(api) {
      api.modifyRsbuildConfig((config, { mergeRsbuildConfig }) =>
        mergeRsbuildConfig(config, {
          source: { preEntry: [path] },
          tools: {
            rspack: { plugins: [new rspack.experiments.VirtualModulesPlugin({ [path]: source })] },
          },
        }),
      );
    },
  };
}
