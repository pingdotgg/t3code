import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { isSendableThreadId, run, spawnArgs } from "../src/adapters.ts";

const onlyWindows = { skip: NodePath.sep !== "\\" && "cmd.exe only exists on Windows" };

NodeTest.test("a .cmd shim keeps cmd metacharacters inert", onlyWindows, async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-cmd "));
  const shim = NodePath.join(directory, "echo args.cmd");
  await NodeFSP.writeFile(shim, "@echo off\r\necho %1 %2\r\n");
  const spawned = spawnArgs(shim, ["a & echo injected", "b|c^d"]);
  const output = NodeChildProcess.execFileSync(spawned.file, spawned.args, {
    windowsVerbatimArguments: spawned.verbatim,
    encoding: "utf8",
  });
  NodeAssert.equal(output.trim(), `"a & echo injected" "b|c^d"`);
});

NodeTest.test("arguments that quotes cannot protect from cmd.exe are refused", () => {
  for (const value of ['say "hi"', "%PATH%", "line\nbreak"]) {
    NodeAssert.throws(() => spawnArgs("t3.cmd", [value]));
  }
  NodeAssert.deepEqual(spawnArgs("t3", ['say "hi"']).args, ['say "hi"']);
});

NodeTest.test(
  "a command that exits before reading its input fails instead of crashing",
  // oxlint-disable-next-line t3code/no-global-process-runtime -- `false` is a POSIX command; the service has no Effect runtime.
  { skip: process.platform === "win32" },
  async () => {
    await NodeAssert.rejects(
      run("false", [], { timeoutMillis: 10_000, stdin: "x".repeat(8 * 1024 * 1024) }),
      /exited with 1/,
    );
  },
);

NodeTest.test("thread ids of MCP-launched threads are sendable, option-like ids are not", () => {
  for (const id of [
    "9a508617-9365-490d-9a01-2f4f8d78fbbf",
    "thread:project:mcp%3Aca617514-92cc-4fe4-9534-13436afb8bed:9a508617-9365-490d-9a01-2f4f8d78fbbf",
  ]) {
    NodeAssert.ok(isSendableThreadId(id), id);
  }
  for (const id of ["", "--help", "a b", "a;b", "a/b", "x".repeat(257)]) {
    NodeAssert.ok(!isSendableThreadId(id), id);
  }
});
