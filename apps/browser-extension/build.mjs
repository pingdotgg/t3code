import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { build } from "vite";
import { loadRepoEnv } from "../../scripts/lib/public-config.ts";

const root = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repoRoot = NodePath.resolve(root, "../..");
const dist = NodePath.join(root, "dist");

const targets = [
  { name: "Chromium", outDir: dist, manifestFile: "manifest.json" },
  {
    name: "Firefox/Zen",
    outDir: NodePath.join(root, "dist-firefox"),
    manifestFile: "manifest.firefox.json",
  },
  {
    name: "Safari",
    outDir: NodePath.join(root, "dist-safari"),
    manifestFile: "manifest.safari.json",
  },
];

const repoEnv = loadRepoEnv({ repoRoot });

await Promise.all(
  targets.map((target) =>
    NodeFSP.mkdir(NodePath.join(target.outDir, "icons"), { recursive: true }),
  ),
);

for (const [name, entry] of [
  ["background", NodePath.join(root, "src/background.ts")],
  ["popup", NodePath.join(root, "src/popup.ts")],
]) {
  await build({
    configFile: false,
    logLevel: "warn",
    define: {
      __T3_EXT_RELAY_URL__: JSON.stringify(repoEnv.T3CODE_RELAY_URL?.trim() ?? ""),
      __T3_EXT_CLERK_PUBLISHABLE_KEY__: JSON.stringify(
        repoEnv.T3CODE_CLERK_PUBLISHABLE_KEY?.trim() ?? "",
      ),
      __T3_EXT_CLERK_CLI_OAUTH_CLIENT_ID__: JSON.stringify(
        repoEnv.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID?.trim() ?? "",
      ),
    },
    build: {
      outDir: dist,
      emptyOutDir: false,
      sourcemap: false,
      target: ["chrome125", "firefox121", "safari16.4"],
      lib: {
        entry,
        formats: ["es"],
        fileName: () => `${name}.js`,
      },
    },
  });
}

for (const target of targets) {
  const iconsDist = NodePath.join(target.outDir, "icons");
  const copies = [
    NodeFSP.copyFile(
      NodePath.join(root, target.manifestFile),
      NodePath.join(target.outDir, "manifest.json"),
    ),
    NodeFSP.copyFile(
      NodePath.join(root, "src/popup.html"),
      NodePath.join(target.outDir, "popup.html"),
    ),
    NodeFSP.copyFile(
      NodePath.join(root, "src/popup.css"),
      NodePath.join(target.outDir, "popup.css"),
    ),
    NodeFSP.copyFile(
      NodePath.join(repoRoot, "assets/prod/t3-black-web-favicon-16x16.png"),
      NodePath.join(iconsDist, "icon-16.png"),
    ),
    NodeFSP.copyFile(
      NodePath.join(repoRoot, "assets/prod/t3-black-web-favicon-32x32.png"),
      NodePath.join(iconsDist, "icon-32.png"),
    ),
    NodeFSP.copyFile(
      NodePath.join(repoRoot, "assets/prod/t3-black-web-icon-192x192.png"),
      NodePath.join(iconsDist, "icon-192.png"),
    ),
  ];
  if (target.outDir !== dist) {
    copies.push(
      NodeFSP.copyFile(
        NodePath.join(dist, "background.js"),
        NodePath.join(target.outDir, "background.js"),
      ),
      NodeFSP.copyFile(NodePath.join(dist, "popup.js"), NodePath.join(target.outDir, "popup.js")),
    );
  }
  await Promise.all(copies);
  console.log(`Built T3 Code ${target.name} extension into ${target.outDir}`);
}
