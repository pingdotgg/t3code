import type {
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { CodexSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";

const withInstanceShadowHome = Effect.fn("withInstanceShadowHome")(function* (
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
  return yield* resolveCodexHomeLayout(yield* withInstanceShadowHome(stateDir, instanceId, config));
});

/** Keeps the sign-in of an added CLI instance apart, unless the user chose its home. */
export const withCliCodexShadowHome = Effect.fn("withCliCodexShadowHome")(function* (
  stateDir: string,
  instanceId: ProviderInstanceId,
  config: CodexSettings,
  environment: ProviderInstanceEnvironment | undefined,
) {
  const choosesHome =
    config.homePath.trim().length > 0 ||
    environment?.some(
      ({ name, value }) =>
        name.toUpperCase() === "CODEX_HOME" && (typeof value !== "string" || value.trim() !== ""),
    );
  return choosesHome ? config : yield* withInstanceShadowHome(stateDir, instanceId, config);
});
