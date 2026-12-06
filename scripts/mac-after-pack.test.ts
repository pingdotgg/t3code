import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ConfigProvider from "effect/ConfigProvider";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import {
  macNodeArchives,
  namespaceMachOUuids,
  namespacePackagedExecutable,
  readMachOUuids,
  stageMacNode,
} from "./mac-after-pack.ts";

const original = readMachOUuids(
  "UUID: 4C4C448B-5555-3144-A137-BC5609565491 (arm64) /workspace/Y3 Code\n" +
    "UUID: B6A1C19C-94AC-3659-AD62-BDF1839A8683 (x86_64) /workspace/Y3 Code\n",
);
const appId = "io.github.yaoshining.y3code";
const electron = "44.10.1";
const command = (uuid: string) => Buffer.from(`1b00000018000000${uuid.replaceAll("-", "")}`, "hex");

function fixture(slices: typeof original) {
  const padding = Buffer.from("unchanged");
  return Buffer.concat(slices.flatMap(({ uuid }) => [padding, command(uuid), padding]));
}

describe("macOS packaged executable identity", () => {
  it("selects pinned Node archives for each Electron target architecture", () => {
    expect(macNodeArchives(3).map(({ name }) => name)).toEqual([
      "node-v26.13.1-darwin-arm64.tar.gz",
    ]);
    expect(macNodeArchives(1).map(({ name }) => name)).toEqual(["node-v26.13.1-darwin-x64.tar.gz"]);
    expect(macNodeArchives(4)).toEqual([...macNodeArchives(3), ...macNodeArchives(1)]);
    expect(macNodeArchives(0)).toEqual([]);
  });
  it.effect("rejects a local Node archive before extracting it if its digest differs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appOutDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(appOutDir, macNodeArchives(3)[0]!.name), "corrupt");
      const error = yield* stageMacNode({
        appOutDir,
        arch: 3,
        electronPlatformName: "darwin",
        packager: {
          appInfo: { id: appId, productFilename: "Y3 Code" },
          info: { framework: { version: electron } },
        },
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: { Y3CODE_MAC_NODE_ARCHIVE_DIR: appOutDir },
            }),
          ),
        ),
        Effect.flip,
      );
      expect(error.message).toContain("SHA-256 mismatch");
      expect(
        yield* fs.exists(path.join(appOutDir, "Y3 Code.app/Contents/Resources/runtime/node")),
      ).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("writes distinct, repeatable UUIDs for both architectures without changing other bytes", () => {
    const executable = fixture(original);
    const namespaced = namespaceMachOUuids(executable, original, appId, electron);
    expect(namespaced.map(({ arch }) => arch)).toEqual(["arm64", "x86_64"]);
    expect(new Set([...original, ...namespaced].map(({ uuid }) => uuid)).size).toBe(4);
    expect(executable).toEqual(fixture(namespaced));
    expect(namespaceMachOUuids(executable, namespaced, appId, electron)).toEqual(namespaced);
    expect(executable).toEqual(fixture(namespaced));
    expect(
      namespaceMachOUuids(fixture(original), original, `${appId}.other`, electron),
    ).not.toEqual(namespaced);
    expect(namespaceMachOUuids(fixture(original), original, appId, "44.10.2")).not.toEqual(
      namespaced,
    );
  });

  it.effect("checks the UUIDs again after writing the staged executable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appOutDir = yield* fs.makeTempDirectoryScoped();
      const dir = path.join(appOutDir, "Y3 Code.app", "Contents", "MacOS");
      const executable = path.join(dir, "Y3 Code");
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFile(executable, fixture(original));
      const stdout = new TextEncoder().encode(
        original.map(({ uuid, arch }) => `UUID: ${uuid} (${arch})\n`).join(""),
      );
      const spawner = Layer.mock(ChildProcessSpawner.ChildProcessSpawner, {
        spawn: () =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(stdout),
              stderr: Stream.empty,
              all: Stream.make(stdout),
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          ),
      });
      const error = yield* namespacePackagedExecutable({
        appOutDir,
        arch: 3,
        electronPlatformName: "darwin",
        packager: {
          appInfo: { id: appId, productFilename: "Y3 Code" },
          info: { framework: { version: electron } },
        },
      }).pipe(Effect.provide(spawner), Effect.flip);
      expect(error.message).toContain("dwarfdump did not confirm the namespaced UUIDs");
      expect(Buffer.from(yield* fs.readFile(executable))).not.toEqual(fixture(original));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("aborts packaging if inspection or the location of a load command is ambiguous", () => {
    expect(() => readMachOUuids("")).toThrow("exactly one Mach-O UUID");
    const [slice] = original;
    if (!slice) throw new Error("missing test fixture");
    const duplicated = Buffer.concat([fixture(original), command(slice.uuid)]);
    expect(() => namespaceMachOUuids(duplicated, original, appId, electron)).toThrow(
      "unambiguous LC_UUID",
    );
  });
});
