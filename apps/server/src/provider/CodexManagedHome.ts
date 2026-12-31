import type {
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { CodexSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
  const sets = (variable: string) =>
    environment?.some(
      ({ name, value }) =>
        name.toUpperCase() === variable && (typeof value !== "string" || value.trim() !== ""),
    ) === true;
  // Codex falls back to $HOME/.codex, except on Windows, where it ignores HOME and USERPROFILE.
  const followsHome =
    !(yield* HostProcess.isWindows) && !(yield* HostProcess.Environment).CODEX_HOME?.trim();
  const choosesHome =
    config.homePath.trim().length > 0 || sets("CODEX_HOME") || (followsHome && sets("HOME"));
  return choosesHome ? config : yield* withInstanceShadowHome(stateDir, instanceId, config);
});
