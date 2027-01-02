import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import { toHostDrivePath } from "./hostDrivePath.ts";

/** Builds the lookup behind file links: `null` for a path chat must treat as missing. */
export const makeStatHostPath = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  // Untraced: it runs for every path a message names, inside the caller's span.
  return Effect.fnUntraced(function* (requestedPath: string) {
    const hostPath = expandHomePath(
      yield* toHostDrivePath(requestedPath).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
      yield* HostProcess.HomeDirectory,
    );
    // Chips ask as soon as an agent's message renders, and touching a network
    // path makes Windows sign in to its host with the user's NTLM credentials.
    if (!path.isAbsolute(hostPath) || isNetworkPath(hostPath)) return null;
    const info = yield* fileSystem.stat(hostPath).pipe(Effect.orElseSucceed(() => null));
    // Server state files answer like missing paths, as readFile refuses them.
    if (info === null || (yield* isServerInternalPath(hostPath))) return null;
    return { hostPath, info };
  });
});
