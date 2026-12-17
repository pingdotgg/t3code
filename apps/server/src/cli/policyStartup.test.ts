// oxlint-disable effecttsgo/node-builtin-import -- CLI startup must be exercised in a fresh Node process.
import { assert, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

it("prints managed policy help on a cold CLI start", async () => {
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(process.execPath, [
    NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url)),
    "policy",
    "--help",
  ]);
  assert.include(stdout, "Validate a policy file");
});
