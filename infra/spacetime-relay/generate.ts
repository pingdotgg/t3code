// Regenerates ./bindings from the module. The server runs its TypeScript
// directly under Node, so relative imports need explicit .ts extensions.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

NodeChildProcess.execFileSync(
  "spacetime",
  [
    "generate",
    "--lang",
    "typescript",
    "--import-extension",
    "ts",
    "--out-dir",
    NodePath.join(import.meta.dirname, "bindings"),
    "--module-path",
    NodePath.join(import.meta.dirname, "spacetimedb"),
    "--yes",
  ],
  { stdio: "inherit" },
);
