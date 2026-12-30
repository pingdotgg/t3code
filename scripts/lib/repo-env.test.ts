// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { loadRepoEnv } from "./repo-env.ts";

it("prefers the process, then .env.local, then .env", () => {
  const repoRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-repo-env-"));
  try {
    NodeFS.writeFileSync(NodePath.join(repoRoot, ".env"), "A=root\nB=root\nC=root\n");
    NodeFS.writeFileSync(NodePath.join(repoRoot, ".env.local"), "A=local\nB=local\n");
    expect(loadRepoEnv({ baseEnv: { A: "process" }, repoRoot })).toEqual({
      A: "process",
      B: "local",
      C: "root",
    });
  } finally {
    NodeFS.rmSync(repoRoot, { recursive: true, force: true });
  }
});
