import { type ModelCapabilities } from "@t3tools/contracts/model";
import { type ServerProviderAuth, type ServerProviderModel } from "@t3tools/contracts/server";
import type { TrogonAiSettings } from "../settings.ts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  TROGONAI_DEFAULT_EFFORT,
  TROGONAI_DEFAULT_MODEL_SLUG,
  TROGONAI_DRIVER_KIND,
  TROGONAI_EFFORT_CONFIG_ID,
  TROGONAI_SUPPORTED_RUNTIME_MODES,
} from "./acpSupport.ts";
import {
  AUTH_PROBE_TIMEOUT_MS,
  buildSelectOptionDescriptor,
  buildServerProvider,
  type CommandResult,
  isCommandMissingCause,
  nonEmptyTrimmed,
  parseCliVersionResult,
  type ProviderProbeResult,
  providerModelsFromSettings,
  type ServerProviderDraft,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";

const TROGONAI_PRESENTATION = {
  displayName: "TrogonAI",
  showInteractionModeToggle: false,
  supportedRuntimeModes: TROGONAI_SUPPORTED_RUNTIME_MODES,
} as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const VERSION_PROBE_TIMEOUT_MS = 10_000;

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

/** One entry of `trogonai-agent models --json`. */
const TrogonAiModels = Schema.fromJsonString(
  Schema.Struct({
    models: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.optional(Schema.NullOr(Schema.String)),
        efforts: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  }),
);
const decodeTrogonAiModels = Schema.decodeUnknownOption(TrogonAiModels);

/** `trogonai-agent status --json`: `auth` is `missing` when signed out, else how it signed in. */
const TrogonAiStatus = Schema.fromJsonString(
  Schema.Struct({
    auth: Schema.optional(Schema.String),
    auth_help: Schema.optional(Schema.String),
    model: Schema.optional(Schema.String),
  }),
);
const decodeTrogonAiStatus = Schema.decodeUnknownOption(TrogonAiStatus);

/**
 * The harness offers `auto` plus the levels the running model lists, under
 * its `effort` option, so the picker offers the same.
 */
function effortCapabilities(efforts: ReadonlyArray<string> | undefined): ModelCapabilities {
  const levels = (efforts ?? []).filter((level) => level !== TROGONAI_DEFAULT_EFFORT);
  if (levels.length === 0) return EMPTY_CAPABILITIES;
  return createModelCapabilities({
    optionDescriptors: [
      buildSelectOptionDescriptor({
        id: TROGONAI_EFFORT_CONFIG_ID,
        label: "Reasoning",
        options: [
          { value: TROGONAI_DEFAULT_EFFORT, label: "Default", isDefault: true },
          ...levels.map((level) => ({ value: level, label: EFFORT_LABELS[level] ?? level })),
        ],
      }),
    ],
  });
}

/** Reads `trogonai-agent models --json`; anything unparsable lists no models. */
function trogonAiModelsFromList(stdout: string): ReadonlyArray<ServerProviderModel> {
  const list = Option.getOrUndefined(decodeTrogonAiModels(stdout.trim()));
  return (list?.models ?? []).flatMap((model) => {
    const id = model.id.trim();
    return id.length === 0 || id === TROGONAI_DEFAULT_MODEL_SLUG
      ? []
      : [
          {
            slug: id,
            name: nonEmptyTrimmed(model.name ?? undefined) ?? id,
            isCustom: false,
            capabilities: effortCapabilities(model.efforts),
          },
        ];
  });
}

/**
 * "Default" keeps the model the harness starts on, named after it when the
 * probe read it.
 */
const trogonAiModels = (
  settings: TrogonAiSettings,
  defaultModel: string | undefined,
  listed: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> =>
  providerModelsFromSettings(
    [
      {
        slug: TROGONAI_DEFAULT_MODEL_SLUG,
        name: defaultModel === undefined ? "Default" : `Default (${defaultModel})`,
        isCustom: false,
        isDefault: true,
        capabilities: EMPTY_CAPABILITIES,
      },
      ...listed,
    ],
    settings.customModels,
    EMPTY_CAPABILITIES,
  );

const snapshot = (
  settings: TrogonAiSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  defaultModel?: string,
  listed: ReadonlyArray<ServerProviderModel> = [],
): ServerProviderDraft => ({
  ...buildServerProvider({
    driver: TROGONAI_DRIVER_KIND,
    presentation: TROGONAI_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: trogonAiModels(settings, defaultModel, listed),
    probe,
  }),
  // Every `trogonai-agent acp` session is saved and ACP has no session delete,
  // so a throwaway text-generation session would stay on disk.
  supportsTextGeneration: false,
});

export const buildInitialTrogonAiProviderSnapshot = (
  settings: TrogonAiSettings,
): Effect.Effect<ServerProviderDraft> =>
  Effect.map(DateTime.now, (now) =>
    snapshot(settings, DateTime.formatIso(now), {
      installed: settings.enabled,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking trogonai-agent availability..."
        : "TrogonAI is disabled in T3 Code settings.",
    }),
  );

const runTrogonAiCli = Effect.fn("runTrogonAiCli")(function* (
  settings: TrogonAiSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const command = settings.binaryPath || "trogonai-agent";
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
    }),
  );
});

/** Stdout of a successful run, or none. Never opens an ACP session, which the harness would save. */
const readTrogonAiCli = (
  settings: TrogonAiSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) =>
  runTrogonAiCli(settings, args, environment).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("trogonai", AUTH_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.orElseSucceed(() => Option.none<CommandResult>()),
    Effect.map(Option.filter((output) => output.code === 0)),
    Effect.map(Option.map((output) => output.stdout)),
  );

function trogonAiAuth(auth: string | undefined): ServerProviderAuth {
  const method = nonEmptyTrimmed(auth);
  if (method === undefined) return { status: "unknown" };
  return method === "missing"
    ? { status: "unauthenticated" }
    : { status: "authenticated", label: method };
}

/**
 * Reads `trogonai-agent --version`, `status --json` (sign-in and default
 * model) and, unless signed out, `models --json`.
 */
export const checkTrogonAiProviderStatus = Effect.fn("checkTrogonAiProviderStatus")(function* (
  settings: TrogonAiSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "TrogonAI is disabled in T3 Code settings.",
    });
  }

  const probeEnvironment = providerProbeEnvironment(environment);
  const versionResult = yield* runTrogonAiCli(settings, ["--version"], probeEnvironment).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("trogonai", VERSION_PROBE_TIMEOUT_MS, environment),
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
        ? "trogonai-agent is not installed or not on PATH."
        : "Failed to run `trogonai-agent --version`.",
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
      message: "trogonai-agent is installed but failed to run.",
    });
  }

  const status = Option.getOrUndefined(
    Option.flatMap(
      yield* readTrogonAiCli(settings, ["status", "--json"], probeEnvironment),
      decodeTrogonAiStatus,
    ),
  );
  const auth = trogonAiAuth(status?.auth);
  const defaultModel = nonEmptyTrimmed(settings.model) ?? nonEmptyTrimmed(status?.model);
  if (auth.status === "unauthenticated") {
    return snapshot(
      settings,
      checkedAt,
      {
        installed: true,
        version,
        status: "error",
        auth,
        message:
          nonEmptyTrimmed(status?.auth_help) ??
          "trogonai-agent is not signed in. Run `trogonai-agent login`.",
      },
      defaultModel,
    );
  }
  const listed = Option.getOrUndefined(
    Option.map(
      yield* readTrogonAiCli(settings, ["models", "--json"], probeEnvironment),
      trogonAiModelsFromList,
    ),
  );
  const probe =
    auth.status === "unknown"
      ? {
          status: "warning" as const,
          message: "trogonai-agent is installed but its sign-in could not be read.",
        }
      : listed === undefined || listed.length === 0
        ? {
            status: "warning" as const,
            message: "trogonai-agent is signed in but listed no models. Only Default is offered.",
          }
        : { status: "ready" as const };
  return snapshot(
    settings,
    checkedAt,
    { installed: true, version, auth, ...probe },
    defaultModel,
    listed,
  );
});
