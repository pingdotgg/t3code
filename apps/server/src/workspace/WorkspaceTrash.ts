// @effect-diagnostics nodeBuiltinImport:off -- the trash probe needs a write-access check that Effect FileSystem does not expose.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import moveToTrash from "trash";

export class WorkspaceTrashUnavailableError extends Schema.TaggedError<WorkspaceTrashUnavailableError>()(
  "WorkspaceTrashUnavailableError",
  {
    path: Schema.String,
  },
) {
  override get message(): string {
    return `The trash is not available on this server, so '${this.path}' cannot be moved to it.`;
  }
}

export class WorkspaceTrashError extends Schema.TaggedError<WorkspaceTrashError>()(
  "WorkspaceTrashError",
  {
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Moving '${this.path}' to the trash failed.`;
  }
}

export class WorkspaceTrash extends Context.Service<
  WorkspaceTrash,
  {
    /** Probed once at startup; false when the host has no usable OS trash. */
    readonly canTrash: Effect.Effect<boolean>;
    readonly trash: (
      absolutePath: string,
    ) => Effect.Effect<void, WorkspaceTrashError | WorkspaceTrashUnavailableError>;
  }
>()("t3/workspace/WorkspaceTrash") {}

/** @public */
export const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const configuredDataHome = yield* Config.String("XDG_DATA_HOME").pipe(Config.option);
  const dataHome = Option.getOrElse(configuredDataHome, () => path.join(home, ".local", "share"));
  const trashDirectory = path.join(dataHome, "Trash");
  const filesDirectory = path.join(trashDirectory, "files");
  const infoDirectory = path.join(trashDirectory, "info");
  const probe = Effect.gen(function* () {
    // macOS and Windows always have a user trash; the helper reports its own failures at delete time.
    if (platform === "darwin" || platform === "win32") return true;
    // On Linux the helper writes an XDG trash; a headless host may have no writable data home.
    return yield* Effect.tryPromise({
      try: async () => {
        // 0700 keeps trashed contents out of other local users' reach on shared machines.
        await NodeFSP.mkdir(filesDirectory, { recursive: true, mode: 0o700 });
        await NodeFSP.mkdir(infoDirectory, { recursive: true, mode: 0o700 });
        await NodeFSP.access(filesDirectory, NodeFS.constants.W_OK);
        await NodeFSP.access(infoDirectory, NodeFS.constants.W_OK);
        return true;
      },
      catch: () => false,
    }).pipe(Effect.orElseSucceed(() => false));
  }).pipe(Effect.orElseSucceed(() => false));
  const canTrash = yield* Effect.cached(probe);
  const trashOperation = Effect.fn("WorkspaceTrash.trash")(function* (absolutePath: string) {
    // Re-probe at delete time: a cached capability can go stale when the host loses its trash.
    if (!(yield* probe)) {
      return yield* new WorkspaceTrashUnavailableError({ path: absolutePath });
    }
    yield* Effect.tryPromise({
      try: () => moveToTrash(absolutePath, { glob: false }),
      catch: (cause) => new WorkspaceTrashError({ path: absolutePath, cause }),
    });
  });
  const trash: WorkspaceTrash["Service"]["trash"] = (absolutePath) =>
    trashOperation(absolutePath).pipe(Effect.asVoid);
  return WorkspaceTrash.of({ canTrash, trash });
});

export const layer = Layer.effect(WorkspaceTrash, make);
