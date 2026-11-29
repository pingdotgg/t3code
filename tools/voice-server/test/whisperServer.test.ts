import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { isCpuBuild } from "../src/whisperServer.ts";

NodeTest.test("only a build install.sh marked cuda or vulkan counts as a GPU build", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-build-"));
  const versionFile = NodePath.join(directory, "VERSION");
  NodeAssert.equal(await isCpuBuild(directory), true);
  for (const [version, cpu] of [
    ["v1.9.6 static\n", true],
    ["v1.9.6 static cuda\n", false],
    ["v1.9.6 static vulkan\n", false],
  ] as const) {
    await NodeFSP.writeFile(versionFile, version);
    NodeAssert.equal(await isCpuBuild(directory), cpu, version);
  }
});
