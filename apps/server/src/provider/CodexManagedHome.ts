import type { CodexSettings, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";

export const resolveManagedCodexHomeLayout = Effect.fn("resolveManagedCodexHomeLayout")(function* (
  stateDir: string,
  instanceId: ProviderInstanceId,
  config: CodexSettings,
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  // Like a CLI-mode instance, an unset home follows the inherited CODEX_HOME before `~/.codex`.
  const environmentHome = environment.CODEX_HOME?.trim();
  return yield* resolveCodexHomeLayout({
    ...config,
    homePath: config.homePath.trim() ? config.homePath : (environmentHome ?? config.homePath),
    shadowHomePath:
      config.shadowHomePath.trim() ||
      (instanceId === "codex"
        ? ""
        : path.join(stateDir, "providers", "codex", instanceId, "shadow")),
  });
});
