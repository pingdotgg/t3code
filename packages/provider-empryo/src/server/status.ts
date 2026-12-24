import type { ServerProviderAuth, ServerProviderModel } from "@t3tools/contracts/server";
import {
  AUTH_PROBE_TIMEOUT_MS,
  buildServerProvider,
  type CommandResult,
  isCommandMissingCause,
  nonEmptyTrimmed,
  parseCliVersionResult,
  type ProviderProbeResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  type ServerProviderDraft,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { EmpryoSettings } from "../settings.ts";
import {
  EMPRYO_DEFAULT_MODEL_SLUG,
  EMPRYO_DRIVER_KIND,
  EMPRYO_SUPPORTED_RUNTIME_MODES,
} from "./constants.ts";

const EMPRYO_PRESENTATION = {
  displayName: "Empryo",
  showInteractionModeToggle: false,
  supportedRuntimeModes: EMPRYO_SUPPORTED_RUNTIME_MODES,
} as const;
const EMPTY_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });

const EmpryoProviders = Schema.fromJsonString(
  Schema.Struct({
    defaultModel: Schema.NullOr(Schema.String),
    providers: Schema.Array(Schema.Struct({ name: Schema.String, ready: Schema.Boolean })),
  }),
);
const decodeEmpryoProviders = Schema.decodeUnknownOption(EmpryoProviders);

const EmpryoModels = Schema.fromJsonString(
  Schema.Struct({
    providers: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        unavailable: Schema.optional(Schema.Boolean),
        models: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
      }),
    ),
  }),
);
const decodeEmpryoModels = Schema.decodeUnknownOption(EmpryoModels);

const empryoModels = (
  settings: EmpryoSettings,
  defaultModel?: string,
  listing?: typeof EmpryoModels.Type,
): ReadonlyArray<ServerProviderModel> => {
  const listed = (listing?.providers ?? []).flatMap((provider) =>
    provider.models.map((model) => ({
      slug: model.id,
      name: model.name,
      subProvider: provider.name,
      isCustom: false,
      capabilities: EMPTY_CAPABILITIES,
    })),
  );
  const defaultName = listed.find((model) => model.slug === defaultModel)?.name ?? defaultModel;
  return providerModelsFromSettings(
    [
      {
        slug: EMPRYO_DEFAULT_MODEL_SLUG,
        name: defaultName === undefined ? "Default" : `Default (${defaultName})`,
        isCustom: false,
        isDefault: true,
        capabilities: EMPTY_CAPABILITIES,
      },
      ...listed,
    ],
    settings.customModels,
    EMPTY_CAPABILITIES,
  );
};

const snapshot = (
  settings: EmpryoSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  defaultModel?: string,
  listing?: typeof EmpryoModels.Type,
): ServerProviderDraft => ({
  ...buildServerProvider({
    driver: EMPRYO_DRIVER_KIND,
    presentation: EMPRYO_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: empryoModels(settings, defaultModel, listing),
    probe,
  }),
  supportsTextGeneration: false,
});

export const buildInitialEmpryoProviderSnapshot = (
  settings: EmpryoSettings,
): Effect.Effect<ServerProviderDraft> =>
  Effect.map(DateTime.now, (now) =>
    snapshot(settings, DateTime.formatIso(now), {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking Empryo availability..."
        : "Empryo is disabled in T3 Code settings.",
    }),
  );

const runEmpryoCli = Effect.fn("runEmpryoCli")(function* (
  settings: EmpryoSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const command = settings.binaryPath || "empryo";
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
      ...(cwd === undefined ? {} : { cwd }),
    }),
  ).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("empryo", AUTH_PROBE_TIMEOUT_MS, environment),
    ),
  );
});

const readEmpryoCli = (
  settings: EmpryoSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) =>
  runEmpryoCli(settings, args, environment, cwd).pipe(
    Effect.orElseSucceed(() => Option.none<CommandResult>()),
    Effect.map(Option.map((output) => output.stdout)),
  );

const readEmpryoProviders = (
  settings: EmpryoSettings,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) =>
  readEmpryoCli(settings, ["--list-providers", "--json"], environment, cwd).pipe(
    Effect.map(Option.flatMap(decodeEmpryoProviders)),
    Effect.map(Option.getOrUndefined),
  );

export const readEmpryoDefaultModel = (
  settings: EmpryoSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string,
) =>
  readEmpryoProviders(settings, environment, cwd).pipe(
    Effect.map((status) => nonEmptyTrimmed(status?.defaultModel ?? undefined)),
  );

export const checkEmpryoProviderStatus = Effect.fn("checkEmpryoProviderStatus")(function* (
  settings: EmpryoSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) return yield* buildInitialEmpryoProviderSnapshot(settings);

  const probeEnvironment = providerProbeEnvironment(environment);
  const versionResult = yield* runEmpryoCli(settings, ["--version"], probeEnvironment).pipe(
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
        ? "Empryo is not installed or not on PATH."
        : "Failed to run `empryo --version`.",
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
      message: "Empryo is installed but failed to run.",
    });
  }

  const status = yield* readEmpryoProviders(settings, probeEnvironment);
  const ready = status?.providers.filter((provider) => provider.ready) ?? [];
  const defaultModel = nonEmptyTrimmed(status?.defaultModel ?? undefined);
  const auth: ServerProviderAuth =
    ready.length > 0
      ? { status: "authenticated", label: ready.map((provider) => provider.name).join(", ") }
      : status !== undefined && defaultModel === undefined
        ? { status: "unauthenticated" }
        : { status: "unknown" };
  const listing =
    auth.status === "authenticated"
      ? Option.getOrUndefined(
          Option.flatMap(
            yield* readEmpryoCli(settings, ["--list-models", "--json"], probeEnvironment),
            decodeEmpryoModels,
          ),
        )
      : undefined;
  const complete =
    listing !== undefined && listing.providers.every((provider) => provider.unavailable !== true);
  const probe =
    auth.status === "unauthenticated"
      ? {
          status: "error" as const,
          message: "Run `empryo` in a terminal and use `/login` or `/keys` to connect a model.",
        }
      : auth.status === "unknown"
        ? {
            status: "warning" as const,
            message:
              status === undefined
                ? "Empryo is installed but its sign-in state could not be read."
                : "Empryo reports no connected provider. Its default model may still run.",
          }
        : defaultModel === undefined
          ? {
              status: "error" as const,
              message: "Empryo has no default model. Pick one with `/model` in `empryo`.",
            }
          : complete
            ? { status: "ready" as const }
            : {
                status: "warning" as const,
                message: "Empryo could not list every model. Model options may be incomplete.",
              };
  return snapshot(
    settings,
    checkedAt,
    { installed: true, version, auth, ...probe },
    defaultModel,
    listing,
  );
});
