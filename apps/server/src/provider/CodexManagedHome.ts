import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { CodexSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";

const instanceShadowHomePath = (
  path: Path.Path,
  stateDir: string,
  instanceId: ProviderInstanceId,
) => path.join(stateDir, "providers", "codex", instanceId, "shadow");

export const resolveManagedCodexHomeLayout = Effect.fn("resolveManagedCodexHomeLayout")(function* (
  stateDir: string,
  instanceId: ProviderInstanceId,
  config: CodexSettings,
) {
  const path = yield* Path.Path;
  return yield* resolveCodexHomeLayout({
    ...config,
    shadowHomePath:
      config.shadowHomePath.trim() ||
      (instanceId === "codex" ? "" : instanceShadowHomePath(path, stateDir, instanceId)),
  });
});

/**
 * An added Codex CLI instance that names no home would sign in to the default instance's
 * auth.json. Give it the account folder a managed instance gets. A Config folder or CODEX_HOME
 * set on the instance is the user's choice of home and stays as it is.
 */
export const withCodexCliAccountHome = Effect.fn("withCodexCliAccountHome")(function* (input: {
  readonly stateDir: string;
  readonly instanceId: ProviderInstanceId;
  readonly config: CodexSettings;
  readonly environment: ReadonlyArray<{ readonly name: string }> | undefined;
}) {
  const { config, instanceId } = input;
  if (
    instanceId === "codex" ||
    config.setupMode === "managed" ||
    config.homePath.trim() ||
    config.shadowHomePath.trim() ||
    input.environment?.some((variable) => variable.name.toUpperCase() === "CODEX_HOME")
  ) {
    return config;
  }
  const path = yield* Path.Path;
  return {
    ...config,
    shadowHomePath: instanceShadowHomePath(path, input.stateDir, instanceId),
  };
});
