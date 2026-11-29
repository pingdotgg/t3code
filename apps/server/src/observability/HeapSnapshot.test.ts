// @effect-diagnostics nodeBuiltinImport:off - stands in for the synchronous v8 snapshot writer.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import { writeHeapSnapshot } from "./HeapSnapshot.ts";

describe("HeapSnapshot", () => {
  it.effect.each(["broken", "vanished", "directory", "linked-file"] as const)(
    "writes owner-only snapshots and retains the latest two with a %s entry",
    (entry) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heap-snapshot-" });
        const directory = path.join(root, "diagnostics", "heap");
        yield* fs.makeDirectory(directory, { recursive: true });
        const nonRegular = path.join(directory, "directory.heapsnapshot");
        if (entry === "directory") {
          yield* fs.makeDirectory(nonRegular);
          const future = 4_102_444_800;
          yield* fs.utimes(nonRegular, future, future);
        }
        const broken = path.join(directory, "broken.heapsnapshot");
        if (entry === "broken") NodeFS.symlinkSync(path.join(root, "missing"), broken, "junction");
        const linked = path.join(directory, "alias.heapsnapshot");
        const target = path.join(root, "ordinary.txt");
        if (entry === "linked-file") {
          yield* fs.writeFileString(target, "ordinary");
          yield* fs.utimes(target, 4_102_444_800, 4_102_444_800);
          NodeFS.symlinkSync(
            target,
            linked,
            HostProcess.Platform.defaultValue() === "win32" ? "junction" : "file",
          );
        }
        const vanished = path.join(directory, "vanished.heapsnapshot");
        const retentionFs = {
          ...fs,
          // Windows file symlinks require privileges; model their stat through a junction fixture.
          stat: (file) =>
            file === linked && HostProcess.Platform.defaultValue() === "win32"
              ? fs.stat(target)
              : fs.stat(file),
          lstat: (file) =>
            file === vanished
              ? fs.remove(file, { force: true }).pipe(Effect.andThen(fs.lstat(file)))
              : fs.lstat(file),
        } satisfies FileSystem.FileSystem;
        const written: Array<string> = [];
        const write = (file: string) => {
          written.push(file);
          return NodeFS.writeFileSync(file, "{}");
        };

        for (let index = 0; index < 3; index++) {
          if (entry === "vanished") yield* fs.writeFileString(vanished, "{}");
          yield* writeHeapSnapshot(directory, write).pipe(
            Effect.provideService(FileSystem.FileSystem, retentionFs),
          );
          yield* TestClock.adjust("1 second");
        }

        if (entry === "linked-file") expect(yield* fs.readFileString(target)).toBe("ordinary");
        expect(written.every((file) => path.dirname(file) === directory)).toBe(true);
        expect((yield* fs.readDirectory(directory)).toSorted()).toEqual(
          [
            ...(entry === "vanished"
              ? []
              : [
                  path.basename(
                    entry === "broken" ? broken : entry === "linked-file" ? linked : nonRegular,
                  ),
                ]),
            ...written.slice(1).map((file) => path.basename(file)),
          ].toSorted(),
        );
        if (HostProcess.Platform.defaultValue() !== "win32") {
          expect((yield* fs.stat(directory)).mode & 0o777).toBe(0o700);
          expect((yield* fs.stat(written[2]!)).mode & 0o777).toBe(0o600);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["write", "chmod"] as const)(
    "removes partial snapshots after %s failure and preserves prior snapshots",
    (failure) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heap-snapshot-" });
        const write = (file: string) => NodeFS.writeFileSync(file, "existing");
        for (let index = 0; index < 2; index++) {
          yield* writeHeapSnapshot(directory, write);
          yield* TestClock.adjust("1 second");
        }
        const prior = (yield* fs.readDirectory(directory)).toSorted();
        let partial: string | undefined;
        const failingFs = {
          ...fs,
          chmod: (file, mode) =>
            file === directory || failure !== "chmod"
              ? fs.chmod(file, mode)
              : Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "chmod",
                    pathOrDescriptor: file,
                  }),
                ),
        } satisfies FileSystem.FileSystem;
        yield* writeHeapSnapshot(directory, (file) => {
          partial = file;
          NodeFS.writeFileSync(file, "partial");
          if (failure === "write") throw new Error("Snapshot write failed");
        }).pipe(Effect.provideService(FileSystem.FileSystem, failingFs));

        expect(partial).toBeDefined();
        expect(yield* fs.exists(partial!)).toBe(false);
        expect((yield* fs.readDirectory(directory)).toSorted()).toEqual(prior);
        for (const name of prior) {
          expect(yield* fs.readFileString(path.join(directory, name))).toBe("existing");
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
