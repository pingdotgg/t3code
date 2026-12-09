#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone operational script.
// Builds this checkout's `t3` server and packs it as sandbox-image/t3.tgz, the npm package the
// PlanaSandboxImage build installs. Run before deploying or planning PlanaSandboxWake.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { isRuntimeExternalCliDependency } from "../../../scripts/lib/cli-external-packages.ts";

const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
const serverDir = NodePath.join(repoRoot, "apps/server");
const tarball = NodePath.join(import.meta.dirname, "../sandbox-image/t3.tgz");

const serverManifest = JSON.parse(
  NodeFS.readFileSync(NodePath.join(serverDir, "package.json"), "utf8"),
) as { version: string; engines?: unknown; dependencies: Record<string, string> };
// No commit in the version, so an unchanged server packs to the same bytes and the image's
// build hash stays put.
const version = `${serverManifest.version}-plana`;

NodeChildProcess.execFileSync("vp", ["run", "--filter", "t3", "build"], {
  cwd: repoRoot,
  stdio: "inherit",
  env: { ...process.env, APP_VERSION: version },
});

// The bundle inlines everything but the runtime externals, which npm installs at their locked
// versions. Sandboxes are reached through the hosted web app, so the web client is left out.
const installedVersion = (name: string): string =>
  (
    JSON.parse(
      NodeFS.readFileSync(NodePath.join(serverDir, "node_modules", name, "package.json"), "utf8"),
    ) as { version: string }
  ).version;
const dependencies = Object.fromEntries(
  Object.keys(serverManifest.dependencies)
    .filter(isRuntimeExternalCliDependency)
    .toSorted()
    .map((name) => [name, installedVersion(name)]),
);

const stageDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sandbox-pack-"));
try {
  const distDir = NodePath.join(serverDir, "dist");
  NodeFS.cpSync(distDir, NodePath.join(stageDir, "dist"), {
    recursive: true,
    filter: (source) => source !== NodePath.join(distDir, "client") && !source.endsWith(".map"),
  });
  NodeFS.writeFileSync(
    NodePath.join(stageDir, "package.json"),
    `${JSON.stringify(
      {
        name: "t3",
        version,
        type: "module",
        bin: { t3: "./dist/bin.mjs" },
        files: ["dist"],
        engines: serverManifest.engines,
        dependencies,
      },
      null,
      2,
    )}\n`,
  );
  const packed = NodeChildProcess.execFileSync("npm", ["pack", "--json"], {
    cwd: stageDir,
    encoding: "utf8",
  });
  const [{ filename }] = JSON.parse(packed) as [{ filename: string }];
  NodeFS.copyFileSync(NodePath.join(stageDir, filename), tarball);
} finally {
  NodeFS.rmSync(stageDir, { recursive: true, force: true });
}
console.log(`Packed t3@${version} to ${NodePath.relative(process.cwd(), tarball)}`);
