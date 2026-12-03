import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts";
import { MuseSettings } from "../settings.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";

import { createMuseSdkHost, makeMuseEnvironment } from "./sdk.ts";
import { parseMuseVersion } from "./maintenance.ts";
import {
  museModelCapabilities,
  probeMuseHost,
  resolveMuseStartupTimeoutMs,
} from "./modelCatalog.ts";
import type { MuseAccountState } from "./protocol.ts";
import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ProviderProbeResult,
} from "@t3tools/provider-core/server/snapshotProbe";

const MUSE_PRESENTATION = {
  displayName: "Muse Code",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
  // Muse has no accept-edits mode; map only :ask-me and :unrestricted.
  supportedRuntimeModes: ["approval-required", "full-access"],
} as const;

const FALLBACK_CAPABILITIES = museModelCapabilities();
const EMAIL_ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function museAccountAuth(account: MuseAccountState | undefined): ServerProvider["auth"] {
  switch (account?.state) {
    case "accountLogin": {
      const label = account.label?.trim();
      if (!label) return { status: "authenticated", type: "accountLogin" };
      return EMAIL_ADDRESS.test(label)
        ? { status: "authenticated", type: "accountLogin", email: label }
        : { status: "authenticated", type: "accountLogin", label };
    }
    case "apiKey":
    case "envKey":
      return { status: "authenticated", type: "apiKey", label: "API key" };
    case "loggedOut":
      // Muse reports whether it needs a credential at all; without one, logged out is not an error.
      return account.credentialRequired === false
        ? { status: "unknown" }
        : { status: "unauthenticated" };
    default:
      return { status: "unknown" };
  }
}

export const makePendingMuseProvider = Effect.fn("makePendingMuseProvider")(function* (
  settings: MuseSettings,
) {
  return buildServerProvider({
    presentation: MUSE_PRESENTATION,
    enabled: settings.enabled,
    checkedAt: DateTime.formatIso(yield* DateTime.now),
    models: providerModelsFromSettings([], settings.customModels, FALLBACK_CAPABILITIES),
    slashCommands: settings.enabled ? [COMPACT_SLASH_COMMAND] : [],
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking Muse Code CLI availability..."
        : "Muse Code is disabled in T3 Code settings.",
    },
  });
});

export const checkMuseProviderProbe = Effect.fn("checkMuseProviderProbe")(function* (
  settings: MuseSettings,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  createHost: typeof createMuseSdkHost = createMuseSdkHost,
) {
  if (!settings.enabled) {
    return { provider: yield* makePendingMuseProvider(settings), account: undefined };
  }
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const museEnvironment = providerProbeEnvironment(environment ?? makeMuseEnvironment());
  const snapshot = (probe: ProviderProbeResult, models: ReadonlyArray<ServerProviderModel> = []) =>
    buildServerProvider({
      presentation: MUSE_PRESENTATION,
      enabled: true,
      checkedAt,
      models: providerModelsFromSettings(models, settings.customModels, FALLBACK_CAPABILITIES),
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe,
    });
  const versionResult = yield* Effect.gen(function* () {
    const spawnCommand = yield* resolveSpawnCommand(settings.binaryPath, ["--version"], {
      env: museEnvironment,
    });
    return yield* spawnAndCollect(
      settings.binaryPath,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: museEnvironment,
        shell: spawnCommand.shell,
        ...(cwd ? { cwd } : {}),
      }),
    );
  }).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("muse", DEFAULT_TIMEOUT_MS, museEnvironment),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const missing = isCommandMissingCause(versionResult.failure);
    return {
      provider: snapshot({
        installed: !missing,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: missing
          ? "Muse Code CLI (`muse`) was not found. Install Muse Code and run `muse login` on this T3 server host."
          : "Failed to execute Muse Code CLI. Check its binary path on this T3 server host.",
      }),
      account: undefined,
    };
  }
  if (Option.isNone(versionResult.success)) {
    return {
      provider: snapshot({
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Muse Code CLI version check timed out.",
      }),
      account: undefined,
    };
  }
  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput, parseMuseVersion);
  if (versionOutput.code !== 0) {
    return {
      provider: snapshot({
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        // T3 runs Muse with MUSE_NO_AUTO_UPDATE=1, so a launcher whose runtime was never fetched
        // (common after a mise upgrade) refuses to install it; a manual run completes setup.
        message: versionOutput.stderr.includes("installed binary is missing")
          ? "Muse Code has not finished installing. Run `muse --version` on this T3 server host, then refresh its status."
          : "Muse Code CLI is installed but failed to run.",
      }),
      account: undefined,
    };
  }

  const probe = yield* probeMuseHost(settings, museEnvironment, cwd, createHost).pipe(
    Effect.scoped,
    // Startup shares the override, so the catalog and account read keep 6 seconds on top of it.
    Effect.timeoutOption(resolveMuseStartupTimeoutMs(museEnvironment) + 6_000),
    Effect.result,
  );
  if (Result.isFailure(probe) || Option.isNone(probe.success)) {
    return {
      provider: snapshot({
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message:
          "Muse Code SDK could not read the model catalog. Check your Muse installation and run `muse login` on this T3 server host.",
      }),
      account: undefined,
    };
  }
  const { models, account } = probe.success.value;
  // Hosts without account/read serve cached models while logged out; failures then surface on first turn.
  const auth = museAccountAuth(account);
  if (auth.status === "unauthenticated") {
    return {
      provider: snapshot(
        {
          installed: true,
          version,
          status: "error",
          auth,
          message: "Muse Code is not signed in. Run `muse login` on this T3 server host.",
        },
        models,
      ),
      account,
    };
  }
  return {
    provider: snapshot(
      {
        installed: true,
        version,
        auth,
        ...(models.length > 0
          ? { status: "ready" }
          : {
              status: "warning",
              message:
                "Muse Code returned no models. Run `muse login` on this T3 server host and refresh its status.",
            }),
      },
      models,
    ),
    account,
  };
});

export const checkMuseProviderStatus = Effect.fn("checkMuseProviderStatus")(function* (
  settings: MuseSettings,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  createHost: typeof createMuseSdkHost = createMuseSdkHost,
) {
  return (yield* checkMuseProviderProbe(settings, environment, cwd, createHost)).provider;
});
