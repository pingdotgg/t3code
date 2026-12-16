// oxlint-disable t3code/no-global-process-runtime -- packaging script: the host platform is the input, not injected runtime
// Package the embedded-island server into full and slim release archives.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const serverDir = NodePath.resolve(NodeURL.fileURLToPath(new URL("..", import.meta.url)));
const distDir = NodePath.join(serverDir, "dist");
const outDir = process.env.T3_SCRIPTC_PACKAGE_OUT ?? NodePath.join(distDir, "release-island");
const platform = `${process.platform}-${process.arch}`;
const libnode = NodePath.join(distDir, "t3-island.libnode");
const required = [
  "t3-island",
  "acp-mcp-call-worker-native",
  "claude-history-worker-native",
  "document-text-worker-native",
  "managed-chatgpt-token-worker-native",
  "peer-name-lookup-worker-native",
  "process-launcher-worker-native",
  "remove-worktree-contents-worker-native",
  "island-deps/undici/package.json",
];
// The ptylib sidecar is built outside this repository; without it the launcher keeps node-pty.
const hasPtySidecar = NodeFS.existsSync(NodePath.join(distDir, "ptylib-sidecar"));
for (const file of required) {
  if (!NodeFS.existsSync(NodePath.join(distDir, file))) {
    throw new Error(`missing dist/${file}; run scripts/build-scriptc-island.mjs first`);
  }
}

const copy = (relative, stage) => {
  const source = NodePath.join(distDir, relative);
  const target = NodePath.join(stage, relative);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.cpSync(source, target, { recursive: true, verbatimSymlinks: true });
};

const writeLauncher = (stage, slim) => {
  const lines = ["#!/bin/sh", 'HERE=$(cd "$(dirname "$0")" && pwd)'];
  if (hasPtySidecar) lines.push('export T3_PTY_ADAPTER="${T3_PTY_ADAPTER:-sidecar}"');
  if (slim) {
    lines.push(
      'if [ -z "${SCRIPTC_LIBNODE:-}" ]; then',
      '  for candidate in "$HERE/scriptc-libnode-linux-x64-gnu" "$HOME/.local/share/scriptc/libnode-linux-x64-gnu"; do',
      '    if [ -f "$candidate/libnode.so.137" ]; then SCRIPTC_LIBNODE=$candidate; break; fi',
      "  done",
      "fi",
      'if [ -z "${SCRIPTC_LIBNODE:-}" ]; then',
      '  echo "t3: libnode pack not found; extract scriptc-libnode-linux-x64-gnu.tar.xz beside t3 or set SCRIPTC_LIBNODE" >&2',
      "  exit 1",
      "fi",
      "export SCRIPTC_LIBNODE",
    );
  }
  lines.push('exec "$HERE/t3-island" "$@"');
  NodeFS.writeFileSync(NodePath.join(stage, "t3"), `${lines.join("\n")}\n`, { mode: 0o755 });
};

const stageServer = (name, slim) => {
  const stage = NodePath.join(outDir, name);
  NodeFS.rmSync(stage, { recursive: true, force: true });
  NodeFS.mkdirSync(stage, { recursive: true });
  for (const relative of [
    "t3-island",
    "acp-mcp-call-worker-native",
    "claude-history-worker-native",
    "document-text-worker-native",
    "managed-chatgpt-token-worker-native",
    "peer-name-lookup-worker-native",
    "process-launcher-worker-native",
    "remove-worktree-contents-worker-native",
    "island-deps",
  ]) {
    copy(relative, stage);
  }
  if (hasPtySidecar) copy("ptylib-sidecar", stage);
  if (!slim) copy("t3-island.libnode", stage);
  writeLauncher(stage, slim);
  return stage;
};

const archive = (stage, file) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.rmSync(file, { force: true });
  NodeChildProcess.execFileSync("tar", ["-C", stage, "-cJf", file, "."], {
    stdio: "inherit",
    env: { ...process.env, XZ_OPT: process.env.XZ_OPT ?? "-6 -T0" },
  });
};

if (!NodeFS.existsSync(NodePath.join(libnode, "libnode.so.137"))) {
  throw new Error("missing dist/t3-island.libnode/libnode.so.137");
}
NodeFS.rmSync(outDir, { recursive: true, force: true });
NodeFS.mkdirSync(outDir, { recursive: true });

const full = stageServer("full", false);
const slim = stageServer("slim", true);
archive(full, NodePath.join(outDir, `t3code-scriptc-server-${platform}.tar.xz`));
archive(slim, NodePath.join(outDir, `t3code-scriptc-server-slim-${platform}.tar.xz`));

const libnodeStage = NodePath.join(outDir, "libnode-stage", "scriptc-libnode-linux-x64-gnu");
NodeFS.mkdirSync(libnodeStage, { recursive: true });
NodeFS.cpSync(libnode, libnodeStage, { recursive: true, verbatimSymlinks: true });
archive(
  NodePath.dirname(libnodeStage),
  NodePath.join(outDir, `scriptc-libnode-${platform}-gnu.tar.xz`),
);
for (const file of NodeFS.readdirSync(outDir)) {
  if (file.endsWith(".tar.xz")) {
    console.log(
      `${file} ${(NodeFS.statSync(NodePath.join(outDir, file)).size / 1048576).toFixed(1)}MB`,
    );
  }
}
