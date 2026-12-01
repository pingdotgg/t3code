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
  const argv =
    platform === "darwin"
      ? ["/bin/cp", "-cR", source, target]
      : platform === "linux"
        ? ["cp", "--reflink=auto", "-a", source, target]
        : ["cp", "-a", source, target];
  yield* services.exec.run(argv, { cwd: "/" });
  return platform === "darwin" ? ("clone" as const) : ("copy" as const);
});
