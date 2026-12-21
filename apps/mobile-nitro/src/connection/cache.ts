import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";

import { t3Platform, toArrayBuffer } from "../platform/native.ts";
import { onLiveThreadShellDrawn } from "../platform/startupTrace.ts";
import { isListScrolling, waitForScrollIdle } from "../ui/uikit.ts";
import { cachePaths, makeNitroEnvironmentCacheStore } from "./environmentCacheStore.ts";
import { createImageStore } from "./imageStore.ts";
import { createEnvironmentQueryStore } from "./queryCache.ts";

const waitUntilScrollIdle = Effect.suspend(() =>
  isListScrolling()
    ? Effect.tryPromise({
        try: () => waitForScrollIdle(),
        catch: () => undefined,
      }).pipe(Effect.ignore)
    : Effect.void,
);

// Keep initial cache persistence off the cold-launch critical path while environments are still connecting.
const waitForLaunchSettled = Effect.callback<void>((resume) => {
  const stop = onLiveThreadShellDrawn(() => resume(Effect.void));
  return Effect.sync(stop);
}).pipe(Effect.timeoutOption("3 seconds"), Effect.asVoid);

const sharedQueryStore = createEnvironmentQueryStore({
  readFile: (path) => t3Platform().readCacheFile(path),
  writeFile: (path, contents) => t3Platform().writeCacheFile(path, contents),
  waitUntilIdle: waitUntilScrollIdle,
});

export const queryStoreLayer = Layer.succeed(EnvironmentQueryStore, sharedQueryStore.store);

export const imageStore = createImageStore({
  readFile: (path) => t3Platform().readCacheFileBytes(path),
  writeFile: (path, bytes) => t3Platform().writeCacheFileBytes(path, bytes),
  removeFiles: (path) => t3Platform().removeCacheFiles(path),
  filesSize: (path) => t3Platform().cacheFilesSize(path),
  fileName: (key) =>
    Hex.encode(
      new Uint8Array(t3Platform().digest("SHA-256", toArrayBuffer(new TextEncoder().encode(key)))),
    ),
});

/** Bytes the environment's cached files take on disk; 0 when it has none or the read fails. */
export const environmentCacheSize = (environmentId: EnvironmentId): Promise<number> =>
  t3Platform()
    .cacheFilesSize(cachePaths.environment(environmentId))
    .catch(() => 0);

export const layer = Layer.sync(Persistence.EnvironmentCacheStore, () =>
  makeNitroEnvironmentCacheStore({
    getBackend: () => t3Platform(),
    waitUntilIdle: waitUntilScrollIdle,
    waitForLaunch: waitForLaunchSettled,
    onClearEnvironment: (environmentId) => {
      sharedQueryStore.clearEnvironment(environmentId);
      return imageStore.clearEnvironment(environmentId);
    },
  }),
);
