// oxlint-disable effecttsgo/node-builtin-import -- A build-time code generation script.
// The server runs TypeScript directly under Node, which needs explicit .ts imports.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

const root = NodePath.join(import.meta.dirname, "..");

NodeChildProcess.execFileSync(
  "spacetime",
  [
    "generate",
    "--lang",
    "typescript",
    "--import-extension",
    "ts",
    "--out-dir",
    NodePath.join(root, "src/bindings"),
    "--module-path",
    NodePath.join(root, "module"),
    "--yes",
  ],
  { stdio: "inherit" },
);
NodeChildProcess.execFileSync("vp", ["fmt", NodePath.join(root, "src/bindings")], {
  stdio: "inherit",
});
