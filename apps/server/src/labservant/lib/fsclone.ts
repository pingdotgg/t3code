import { LabServantRefusal } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import type * as LabServantExec from "../LabServantExec.ts";

/**
 * Copies a directory tree into a target that must not exist yet: APFS clones on
 * macOS (`cp -c`), reflinks where the filesystem has them on Linux, a plain copy
 * otherwise.
 */
export const cloneTree = Effect.fn("LabServantFsClone.cloneTree")(function* (
  services: {
    readonly exec: LabServantExec.LabServantExec["Service"];
    readonly fileSystem: FileSystem.FileSystem;
  },
  source: string,
  target: string,
  platform: NodeJS.Platform,
) {
  if (yield* services.fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true)))
    return yield* new LabServantRefusal({ reason: "invalid-input" });
  yield* services.exec.run(copyArgv(platform, source, target), { cwd: "/" });
  return platform === "darwin" ? ("clone" as const) : ("copy" as const);
});

const copyArgv = (platform: NodeJS.Platform, source: string, target: string) =>
  platform === "darwin"
    ? ["/bin/cp", "-cR", source, target]
    : platform === "linux"
      ? ["cp", "--reflink=auto", "-a", source, target]
      : ["cp", "-a", source, target];

/** Merges a directory's contents into an existing directory; a missing or empty source is a no-op. */
export const mergeTree = Effect.fn("LabServantFsClone.mergeTree")(function* (
  services: {
    readonly exec: LabServantExec.LabServantExec["Service"];
    readonly fileSystem: FileSystem.FileSystem;
  },
  source: string,
  target: string,
  platform: NodeJS.Platform,
) {
  const entries = yield* services.fileSystem
    .readDirectory(source)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  if (entries.length === 0) return;
  yield* services.fileSystem
    .makeDirectory(target, { recursive: true })
    .pipe(Effect.mapError(() => new LabServantRefusal({ reason: "invalid-input" })));
  yield* services.exec.run(copyArgv(platform, `${source}/.`, target), { cwd: "/" });
});
