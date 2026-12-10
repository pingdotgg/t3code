import {
  CodexCliError,
  CodexSettings,
  type ProviderInstanceId,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import { resolveManagedCodexHomeLayout } from "../../provider/CodexManagedHome.ts";
import { resolveCodexHomeLayout } from "../../provider/Drivers/CodexHomeLayout.ts";
import type { deriveProviderInstanceConfigMap } from "../../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexCliInstallation from "./codexCliInstallation.ts";
import type { CodexCliRuntime } from "./CodexCliSessions.ts";

const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);

/**
 * Resolves the CLI-pinned 0.175.0 binary and instance environment without touching the account's
 * Codex home or managed OAuth tokens; the CLI's private CODEX_HOME owns its own login.
 */
export const resolveCodexCliRuntime = Effect.fn("resolveCodexCliRuntime")(function* (
  deriveConfigMap: typeof deriveProviderInstanceConfigMap,
  instanceId: ProviderInstanceId,
) {
  const unavailable = (detail: string, cause?: unknown) =>
    new CodexCliError({ reason: "provider_unavailable", detail, cause });
  const cliInstallation = yield* CodexCliInstallation.CodexCliInstallation;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const settings = yield* serverSettings.getSettings.pipe(
    Effect.mapError((cause) => unavailable("Could not read the Codex provider settings.", cause)),
  );
  const instance = deriveConfigMap(settings)[instanceId];
  if (instance?.driver !== "codex" || !resolveProviderInstanceEnabled(instance)) {
    return yield* unavailable("Turn on a Codex provider in Settings, then open the Codex CLI.");
  }
  const config = yield* decodeCodexSettings(instance.config ?? {}).pipe(
    Effect.mapError((cause) => unavailable("The Codex provider settings are invalid.", cause)),
  );
  const environment = yield* mergeProviderInstanceEnvironment(instance.environment);

  yield* cliInstallation.ensureInstalled;

  const executable = yield* cliInstallation.installation
    .acquire()
    .pipe(Effect.mapError((cause) => unavailable("Could not start the Codex CLI runtime.", cause)));
  const processEnv = yield* withVendorCliInstallPath(environment);
  const environmentHome = processEnv.CODEX_HOME;
  const homeLayout =
    config.setupMode === "managed"
      ? yield* resolveManagedCodexHomeLayout(serverConfig.stateDir, instanceId, config)
      : yield* resolveCodexHomeLayout(
          !config.homePath.trim() && environmentHome?.trim()
            ? { ...config, homePath: environmentHome }
            : config,
        );
  return {
    executablePath: executable.executablePath,
    environment: processEnv,
    homeLayout,
  } satisfies CodexCliRuntime;
});
