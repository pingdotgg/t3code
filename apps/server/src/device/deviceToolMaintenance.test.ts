// oxlint-disable effecttsgo/node-builtin-import -- tests the same standalone script used by local and SSH hosts.
import { describe, expect, it } from "@effect/vitest";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProcessRunner from "../processRunner.ts";
import { DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";
import { deviceToolMaintenanceScript, ensureLocalDeviceTool } from "./deviceToolMaintenance.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

describe.each([false, true])("device tool cleanup, flat=%s", (flat) => {
  it("keeps current, previous, active and incomplete installs, pruning unused completed versions", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-tool-cleanup-"));
    const name = "expo-device-hub";
    const directory = (version: string) =>
      flat ? NodePath.join(root, `${name}@${version}`) : NodePath.join(root, name, version);
    try {
      for (const version of ["0.1.0", "0.2.0", "0.3.0", "0.4.0", "0.5.0", "0.6.0"]) {
        await NodeFSP.mkdir(directory(version), { recursive: true });
        if (version === "0.5.0") continue;
        const sentinel = NodePath.join(directory(version), ".install-complete");
        await NodeFSP.writeFile(sentinel, version);
        await NodeFSP.utimes(
          sentinel,
          Number(version.split(".")[1]),
          Number(version.split(".")[1]),
        );
      }
      const script =
        deviceToolMaintenanceScript +
        `
(async () => {
  const root = ${JSON.stringify(root)};
  await pruneTools(root, [['${name}', '0.6.0']], ${flat});
})().catch(error => { console.error(error); process.exitCode = 1; });`;
      await exec(process.execPath, [
        "-e",
        script,
        NodePath.join(directory("0.2.0"), "active-helper.cjs"),
      ]);
      await expect(NodeFSP.stat(directory("0.1.0"))).rejects.toThrow();
      await expect(NodeFSP.stat(directory("0.3.0"))).rejects.toThrow();
      for (const version of ["0.2.0", "0.4.0", "0.5.0", "0.6.0"])
        expect((await NodeFSP.stat(directory(version))).isDirectory()).toBe(true);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

it.effect("an install with no helper start prunes all but the pinned and previous versions", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runner = yield* ProcessRunner.ProcessRunner;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-update-" });
    const hubRoot = path.join(base, "tools", "expo-device-hub");
    const writeInstall = Effect.fn("test.writeInstall")(function* (dir: string, version: string) {
      const entryDir = path.join(dir, "node_modules/expo-device-hub/dist/server");
      yield* fs.makeDirectory(entryDir, { recursive: true });
      yield* fs.writeFileString(path.join(entryDir, "cli.mjs"), "");
      yield* fs.writeFileString(path.join(dir, ".install-complete"), version);
    });
    for (const [version, installedAt] of [
      ["0.8.0", 1],
      ["0.9.0", 2],
    ] as const) {
      yield* writeInstall(path.join(hubRoot, version), version);
      yield* fs.utimes(path.join(hubRoot, version, ".install-complete"), installedAt, installedAt);
    }

    yield* ensureLocalDeviceTool(base, "hub").pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: (input) =>
          input.command !== "npm"
            ? runner.run(input)
            : writeInstall(
                input.args[input.args.indexOf("--prefix") + 1]!,
                DEVICE_HUB_VERSION,
              ).pipe(
                Effect.orDie,
                Effect.as({
                  code: ChildProcessSpawner.ExitCode(0),
                  stdout: "",
                  stderr: "",
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                }),
              ),
      }),
    );

    expect((yield* fs.readDirectory(hubRoot)).toSorted()).toEqual(
      ["0.9.0", DEVICE_HUB_VERSION].toSorted(),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);
