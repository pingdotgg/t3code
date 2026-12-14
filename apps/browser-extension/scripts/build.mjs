// Builds the three Firefox MV3 bundles and lays the static files beside them.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { build } from "esbuild";

const packageRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
);
const dist = NodePath.join(packageRoot, "dist");

const entries = [
  ["src/background/index.ts", "background.js"],
  ["src/content/index.ts", "content.js"],
  ["src/popup/popup.ts", "popup.js"],
];

const staticFiles = [
  ["src/popup/popup.html", "popup.html"],
  ["src/popup/popup.css", "popup.css"],
];

const GECKO_ID_PATTERN =
  /^(\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}|[a-zA-Z0-9-._]*@[a-zA-Z0-9-._]+)$/;

await NodeFSP.rm(dist, { recursive: true, force: true });
await NodeFSP.mkdir(dist, { recursive: true });

for (const [entry, outfile] of entries) {
  await build({
    absWorkingDir: packageRoot,
    entryPoints: [entry],
    outfile: NodePath.join(dist, outfile),
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "firefox140",
    sourcemap: false,
    minify: false,
    legalComments: "none",
    logLevel: "warning",
  });
}

for (const [source, target] of staticFiles) {
  await NodeFSP.copyFile(NodePath.join(packageRoot, source), NodePath.join(dist, target));
}

const manifest = JSON.parse(
  await NodeFSP.readFile(NodePath.join(packageRoot, "manifest.firefox.json"), "utf8"),
);
const versionOverride = process.env.EXTENSION_VERSION?.trim();
if (versionOverride) manifest.version = versionOverride;
const geckoIdOverride = process.env.EXTENSION_GECKO_ID?.trim();
if (geckoIdOverride) {
  manifest.browser_specific_settings = {
    ...manifest.browser_specific_settings,
    gecko: {
      ...manifest.browser_specific_settings?.gecko,
      id: geckoIdOverride,
    },
  };
}
await NodeFSP.writeFile(
  NodePath.join(dist, "manifest.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
);

if (manifest.manifest_version !== 3) throw new Error("manifest.json must be MV3");
const geckoId = manifest.browser_specific_settings?.gecko?.id;
if (typeof geckoId !== "string" || !GECKO_ID_PATTERN.test(geckoId)) {
  throw new Error(`manifest.json has an invalid gecko id: ${String(geckoId)}`);
}
const requiredData =
  manifest.browser_specific_settings?.gecko?.data_collection_permissions?.required;
if (!Array.isArray(requiredData) || requiredData.length === 0) {
  throw new Error("manifest.json must declare gecko.data_collection_permissions.required for AMO");
}

console.log(
  `Built ${entries.length} bundles and ${staticFiles.length + 1} static files in dist/ (${geckoId} v${manifest.version})`,
);
