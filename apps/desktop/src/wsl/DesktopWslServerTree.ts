import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

// Earlier versions extracted server.asar here to run it inside WSL.
const MARKER_FILE_NAME = "t3code-wsl-server-tree.json";

export class DesktopWslServerTree extends Context.Service<
  DesktopWslServerTree,
  {
    readonly cleanupLegacy: Effect.Effect<void>;
  }
>()("@t3tools/desktop/wsl/DesktopWslServerTree") {}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const join = environment.path.join;

  const treeRoot = join(environment.stateDir, "wsl-server-tree");
  const gate = yield* Semaphore.make(1);

  const cleanupLegacy = gate
    .withPermits(1)(
      environment.isPackaged && environment.platform === "win32"
        ? Effect.gen(function* () {
            // Delete completeness first: a locked Windows file can leave a half-deleted tree that must not be reused.
            yield* fs.remove(join(treeRoot, environment.appVersion, MARKER_FILE_NAME), {
              force: true,
            });
            yield* fs.remove(treeRoot, { recursive: true, force: true });
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("[wsl-server-tree] Could not remove the legacy extraction cache.", {
                treeRoot,
                cause,
              }),
            ),
          )
        : Effect.void,
    )
    .pipe(Effect.withSpan("desktop.wslServerTree.cleanupLegacy"));

  return DesktopWslServerTree.of({ cleanupLegacy });
});

export const layer = Layer.effect(DesktopWslServerTree, make);

export const layerTest = (stub: Partial<DesktopWslServerTree["Service"]> = {}) =>
  Layer.succeed(
    DesktopWslServerTree,
    DesktopWslServerTree.of({ cleanupLegacy: stub.cleanupLegacy ?? Effect.void }),
  );
