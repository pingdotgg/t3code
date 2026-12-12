import type { CodexSettings, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";

/** Gives an added instance its own auth.json beside the shared Codex home, so sign-ins stay apart. */
export const withCodexInstanceShadowHome = Effect.fn("withCodexInstanceShadowHome")(function* (
  stateDir: string,
  instanceId: ProviderInstanceId,
  config: CodexSettings,
) {
  if (config.shadowHomePath.trim() || instanceId === "codex") return config;
  const path = yield* Path.Path;
  return {
    ...config,
    shadowHomePath: path.join(stateDir, "providers", "codex", instanceId, "shadow"),
  };
});

export const resolveManagedCodexHomeLayout = Effect.fn("resolveManagedCodexHomeLayout")(function* (
  stateDir: string,
  instanceId: ProviderInstanceId,
  config: CodexSettings,
) {
  return yield* resolveCodexHomeLayout(
    yield* withCodexInstanceShadowHome(stateDir, instanceId, config),
  );
});
