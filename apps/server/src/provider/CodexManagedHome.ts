import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { CodexSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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
  const shadowHomePath = instanceShadowHomePath(path, input.stateDir, instanceId);
  // Without file links (Windows without Developer Mode) an account folder would lose the shared
  // config.toml, instructions and hooks, so such a host keeps the shared sign-in.
  if ((yield* HostProcess.isWindows) && !(yield* canLinkFiles(shadowHomePath))) return config;
  return { ...config, shadowHomePath };
});

const canLinkFiles = Effect.fn("CodexManagedHome.canLinkFiles")(function* (directory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const probe = path.join(directory, ".link-probe");
  return yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(
    Effect.andThen(fileSystem.remove(probe, { force: true })),
    Effect.andThen(fileSystem.symlink(path.join(directory, "auth.json"), probe)),
    Effect.andThen(fileSystem.remove(probe, { force: true })),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});
