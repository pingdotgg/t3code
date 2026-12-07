import type { OrchestrationV2ProviderRef } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { CLAUDE_PROVIDER } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as ProviderSessionKeepAlive from "../orchestration-v2/ProviderSessionKeepAlive.ts";
import { readLiveOwnerLabels } from "../pluginCards/sources/iter8Store.ts";
import { discoverIter8Homes } from "./iter8Instances.ts";

const make = Effect.fn("Iter8SessionKeepAlive.make")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const discover = discoverIter8Homes({ home, iter8Home: environment.ITER8_HOME }).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );

  const holdReason = Effect.fn("Iter8SessionKeepAlive.holdReason")(
    function* ({
      nativeThreads,
    }: {
      readonly nativeThreads: ReadonlyArray<OrchestrationV2ProviderRef>;
    }) {
      const claudeThreads = nativeThreads.filter(({ driver }) => driver === CLAUDE_PROVIDER);
      if (claudeThreads.length === 0) return null;

      for (const { dbPath } of yield* discover) {
        const exists = yield* fs.exists(dbPath).pipe(Effect.orElseSucceed(() => false));
        if (!exists) continue;

        const labels = yield* readLiveOwnerLabels(dbPath);
        if (claudeThreads.some(({ nativeId }) => nativeId !== null && labels.has(nativeId))) {
          return "iter8 review page";
        }
      }
      return null;
    },
    Effect.catchDefect(() => Effect.succeed(null)),
  );

  return ProviderSessionKeepAlive.ProviderSessionKeepAlive.of({ holdReason });
});

export const layer = Layer.effect(ProviderSessionKeepAlive.ProviderSessionKeepAlive, make());
