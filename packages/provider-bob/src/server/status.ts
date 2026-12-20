import {
  type ModelCapabilities,
  type ProviderOptionDescriptor,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { causeErrorTag } from "@t3tools/shared/observability";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import { ACP_SESSION_MODE_OPTION_ID } from "@t3tools/provider-acp/server/sessionConfig";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenance";
import { enrichProviderSnapshotWithVersionAdvisory } from "@t3tools/provider-core/server/maintenanceResolver";
import type * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  type ProviderProbeResult,
  resolveProviderProbeTimeoutMs,
  type ServerProviderDraft,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";

import type { BobSettings } from "../settings.ts";
import {
  BOB_BUILT_IN_MODES,
  BOB_DEFAULT_MODEL_SLUG,
  BOB_DRIVER_KIND,
  BOB_SUPPORTED_RUNTIME_MODES,
  type BobMode,
} from "./constants.ts";

const BOB_PRESENTATION = {
  displayName: "IBM Bob",
  // Bob's Plan mode writes its plan as a message, not a proposed-plan card.
  showInteractionModeToggle: false,
  supportedRuntimeModes: BOB_SUPPORTED_RUNTIME_MODES,
} as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const BOB_API_KEY_ENVS = ["BOB_API_KEY", "BOBSHELL_API_KEY"] as const;
const BOB_GATEWAY_ENV = "BOB_GATEWAY_URL";
const BOB_TOKEN_KEY_PREFIX = "bob.auth.tokens-";
const BOB_DEFAULT_MODE = "agent";

/**
 * The thread's mode picker. The choice is applied with `session/set_mode`, so
 * it uses the shared adapter's id for an agent's session mode. `defaultMode` is
 * the user's `session.defaultMode`, which a session with no pick starts in.
 */
export function bobModeDescriptor(
  modes: ReadonlyArray<BobMode>,
  defaultMode: string,
): ProviderOptionDescriptor | undefined {
  const seen = new Set<string>();
  const options = modes.flatMap((mode) => {
    const id = mode.id.trim();
    if (id.length === 0 || seen.has(id)) return [];
    seen.add(id);
    const description = mode.description?.trim();
    return [
      {
        id,
        label: mode.name.trim() || id,
        ...(description ? { description } : {}),
        ...(id === defaultMode ? { isDefault: true } : {}),
      },
    ];
  });
  // One mode is nothing to choose between.
  if (options.length < 2) return undefined;
  return {
    id: ACP_SESSION_MODE_OPTION_ID,
    label: "Mode",
    type: "select",
    options,
    ...(options.some((option) => option.isDefault) ? { currentValue: defaultMode } : {}),
    role: "mode",
  };
}

/** Bob chooses the model itself, so the one entry carries the mode picker. */
const bobModels = (
  settings: BobSettings,
  modes: ReadonlyArray<BobMode>,
  defaultMode: string,
): ReadonlyArray<ServerProviderModel> => {
  const descriptor = bobModeDescriptor(modes, defaultMode);
  const capabilities =
    descriptor === undefined
      ? EMPTY_CAPABILITIES
      : createModelCapabilities({ optionDescriptors: [descriptor] });
  return providerModelsFromSettings(
    [
      {
        slug: BOB_DEFAULT_MODEL_SLUG,
        name: "Bob default",
        isCustom: false,
        isDefault: true,
        capabilities,
      },
    ],
    settings.customModels,
    capabilities,
  );
};

const snapshot = (
  settings: BobSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  modes: ReadonlyArray<BobMode> = BOB_BUILT_IN_MODES,
  defaultMode: string = BOB_DEFAULT_MODE,
) =>
  buildServerProvider({
    driver: BOB_DRIVER_KIND,
    presentation: BOB_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: bobModels(settings, modes, defaultMode),
    probe,
  });

export const buildInitialBobProviderSnapshot = Effect.fn(
  "BobProvider.buildInitialBobProviderSnapshot",
)(function* (settings: BobSettings): Effect.fn.Return<ServerProviderDraft> {
  const now = yield* DateTime.now;
  return snapshot(settings, DateTime.formatIso(now), {
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled
      ? "Checking Bob Shell availability..."
      : "IBM Bob is disabled in T3 Code settings.",
  });
});

const decodeSecrets = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeStoredTokens = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ refreshToken: Schema.String })),
);

function gatewayOrigin(gateway: string | undefined): string | undefined {
  if (gateway === undefined || !URL.canParse(gateway)) return undefined;
  return new URL(gateway).origin;
}

/**
 * Sign-in state without starting Bob: an API key in the environment, or the login Bob Shell 2.1.0
 * keeps in `auth-secrets.json` under `bob.auth.tokens-<gateway URL>`. `secrets` is that file's
 * text, `undefined` if absent, `null` if unreadable. Only a refresh token's presence is checked.
 */
export function bobAuthFromState(
  environment: NodeJS.ProcessEnv,
  secrets: string | undefined | null,
): ServerProviderAuth {
  const gateway = environment[BOB_GATEWAY_ENV]?.trim() || undefined;
  const endpoint = gatewayOrigin(gateway);
  const onEndpoint = endpoint === undefined ? {} : { endpoint };
  if (BOB_API_KEY_ENVS.some((name) => environment[name]?.trim())) {
    return { status: "authenticated", type: "api_key", label: "Bob API key", ...onEndpoint };
  }
  if (secrets === null) return { status: "unknown", ...onEndpoint };
  if (secrets === undefined) return { status: "unauthenticated", ...onEndpoint };
  const stored = Option.getOrUndefined(decodeSecrets(secrets));
  if (stored === undefined) return { status: "unknown", ...onEndpoint };
  const signedIn = Object.entries(stored).some(
    ([key, value]) =>
      // Without a configured gateway Bob may still read one from its settings, so any login counts.
      (gateway === undefined
        ? key.startsWith(BOB_TOKEN_KEY_PREFIX)
        : key === `${BOB_TOKEN_KEY_PREFIX}${gateway}`) &&
      Option.exists(decodeStoredTokens(value), (tokens) => tokens.refreshToken.length > 0),
  );
  return signedIn
    ? { status: "authenticated", label: "IBM Bob account", ...onEndpoint }
    : { status: "unauthenticated", ...onEndpoint };
}

const decodeBobUserSettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      session: Schema.optional(Schema.Struct({ defaultMode: Schema.optional(Schema.String) })),
    }),
  ),
);

/** The mode a new session starts in: `session.defaultMode` from Bob's settings, else `agent`. */
export function bobDefaultMode(settingsText: string | undefined): string {
  const configured =
    settingsText === undefined
      ? undefined
      : Option.getOrUndefined(decodeBobUserSettings(settingsText))?.session?.defaultMode?.trim();
  return configured || BOB_DEFAULT_MODE;
}

const readBobHomeState = Effect.fn("BobProvider.readBobHomeState")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home =
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    (yield* HostProcess.HomeDirectory);
  const settingsDir = path.join(home, ".bob", "settings");
  const readOptional = (file: string) =>
    fileSystem.readFileString(path.join(settingsDir, file)).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.orElseSucceed(() => null),
    );
  const [secrets, settingsText] = yield* Effect.all(
    [readOptional("auth-secrets.json"), readOptional("settings.json")],
    { concurrency: "unbounded" },
  );
  return {
    auth: bobAuthFromState(environment, secrets),
    defaultMode: bobDefaultMode(settingsText ?? undefined),
  };
});

const runBobCli = Effect.fn("BobProvider.runBobCli")(function* (
  settings: BobSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const command = settings.binaryPath || "bob";
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
    }),
  );
});

/**
 * Checks Bob Shell with `bob --version` and two files under `~/.bob`. It opens
 * no session, so no MCP server starts, no sign-in begins, and nothing is spent.
 * `liveModes` are the modes the last session advertised, when one has run.
 */
export const checkBobProviderStatus = Effect.fn("checkBobProviderStatus")(function* (
  settings: BobSettings,
  environment: NodeJS.ProcessEnv,
  liveModes: Effect.Effect<ReadonlyArray<BobMode> | undefined> = Effect.undefined,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "IBM Bob is disabled in T3 Code settings.",
    });
  }

  const versionResult = yield* runBobCli(
    settings,
    ["--version"],
    providerProbeEnvironment(environment),
  ).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("bob", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );
  if (Result.isFailure(versionResult) || Option.isNone(versionResult.success)) {
    const missing = Result.isFailure(versionResult) && isCommandMissingCause(versionResult.failure);
    return snapshot(settings, checkedAt, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "Bob Shell (`bob`) is not installed or not on PATH."
        : "Failed to run `bob --version`.",
    });
  }
  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message: "Bob Shell is installed but failed to run.",
    });
  }

  const { auth, defaultMode } = yield* readBobHomeState(environment);
  const modes = (yield* liveModes) ?? BOB_BUILT_IN_MODES;
  return snapshot(
    settings,
    checkedAt,
    {
      installed: true,
      version,
      status:
        auth.status === "authenticated"
          ? "ready"
          : auth.status === "unauthenticated"
            ? "error"
            : "warning",
      auth,
      ...(auth.status === "authenticated"
        ? {}
        : {
            message:
              auth.status === "unauthenticated"
                ? "Bob Shell is installed but not signed in. Run `bob` and `/login`, or set BOB_API_KEY."
                : "Could not confirm the IBM Bob sign-in. Run `bob` to check.",
          }),
    },
    modes,
    defaultMode,
  );
});

export const enrichBobSnapshot = (input: {
  readonly snapshot: ServerProvider;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly enableProviderUpdateChecks?: boolean;
  readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
}): Effect.Effect<
  void,
  never,
  HttpClient.HttpClient | ProviderLatestVersions.ProviderLatestVersions
> =>
  enrichProviderSnapshotWithVersionAdvisory(input.snapshot, input.maintenanceCapabilities, {
    enableProviderUpdateChecks: input.enableProviderUpdateChecks,
  }).pipe(
    Effect.flatMap((enrichedSnapshot) => input.publishSnapshot(enrichedSnapshot)),
    Effect.catchCause((cause) =>
      Effect.logWarning("IBM Bob version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
