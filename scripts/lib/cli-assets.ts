// oxlint-disable effecttsgo/node-builtin-import -- Build configs read this before any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** SEA assets for every module of the embedded CLI, keyed by file name for bin.ts to serve. */
export function cliAssets(cliAssetDir: string): Record<string, string> {
  return Object.fromEntries(
    NodeFS.readdirSync(cliAssetDir)
      .filter((name) => name.endsWith(".mjs"))
      .map((name) => [name, NodePath.join(cliAssetDir, name)]),
  );
}
