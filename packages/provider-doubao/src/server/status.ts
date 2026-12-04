import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  type ModelCapabilities,
  ProviderDriverKind,
  type ServerProviderAuth,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { ChildProcess } from "effect/process";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  buildServerProvider,
  buildSelectOptionDescriptor,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { DoubaoSettings } from "../settings.ts";
import { DOUBAO_EFFORT_CONFIG_ID, resolveDoubaoNativeBinaryPath } from "./acpSupport.ts";

const DOUBAO_DRIVER_KIND = ProviderDriverKind.make("doubao");
const DOUBAO_PRESENTATION = {
  displayName: "Doubao",
  showInteractionModeToggle: true,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
} as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const DOUBAO_DEFAULT_MODEL_SLUG = "default";
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const AUTH_PROBE_TIMEOUT_MS = 15_000;

const DOUBAO_BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: DOUBAO_DEFAULT_MODEL_SLUG,
    name: "Doubao default",
    isCustom: false,
    isDefault: true,
    capabilities: EMPTY_CAPABILITIES,
  },
];

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

/** Doubao's effort levels are ordered; its own default wins when the account lists one. */
function doubaoModelCapabilities(
  efforts: ReadonlyArray<string>,
  defaultEffort?: string,
): ModelCapabilities {
  if (efforts.length === 0) return EMPTY_CAPABILITIES;
  const defaultIndex = efforts.indexOf(defaultEffort ?? "");
  const fallbackIndex = Math.floor(efforts.length / 2);
  return createModelCapabilities({
    optionDescriptors: [
      buildSelectOptionDescriptor({
        // Doubao's own session option id, so the composer's value reaches `session/set_config_option`.
        id: DOUBAO_EFFORT_CONFIG_ID,
        label: "Reasoning",
        options: efforts.map((effort, index) => ({
          value: effort,
          label: EFFORT_LABELS[effort] ?? effort,
          ...(index === (defaultIndex >= 0 ? defaultIndex : fallbackIndex)
            ? { isDefault: true }
            : {}),
        })),
      }),
    ],
  });
}

const doubaoModels = (settings: DoubaoSettings, listed?: ReadonlyArray<ServerProviderModel>) =>
  providerModelsFromSettings(
    listed ?? DOUBAO_BUILT_IN_MODELS,
    settings.customModels,
    EMPTY_CAPABILITIES,
  );

const snapshot = (
  settings: DoubaoSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  listed?: ReadonlyArray<ServerProviderModel>,
) =>
  buildServerProvider({
    driver: DOUBAO_DRIVER_KIND,
    presentation: DOUBAO_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: doubaoModels(settings, listed),
    probe,
  });

export const buildInitialDoubaoProviderSnapshot = Effect.fn(
  "DoubaoProvider.buildInitialDoubaoProviderSnapshot",
)(function* (settings: DoubaoSettings): Effect.fn.Return<ServerProviderDraft> {
  const now = yield* DateTime.now;
  return snapshot(settings, DateTime.formatIso(now), {
    installed: settings.enabled,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled
      ? "Checking Doubao CLI availability..."
      : "Doubao is disabled in T3 Code settings.",
  });
});

const runDoubaoCli = Effect.fn("DoubaoProvider.runDoubaoCli")(function* (
  settings: DoubaoSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  const resolved = resolveDoubaoNativeBinaryPath({
    configuredBinaryPath: settings.binaryPath,
    platform,
    env: environment,
    homeDir,
  });
  const spawnCommand = resolved.directNative
    ? { command: resolved.command, args, shell: false }
    : yield* resolveSpawnCommand(resolved.command, args, { env: environment });
  return yield* spawnAndCollect(
    resolved.command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
    }),
  );
});

/**
 * Parse `doubao auth status`, treating unverified stored sessions as `unknown`
 * rather than authenticated, and masking signed-in user IDs as `Doubao (…xxxx)`.
 */
export function doubaoAuthFromStatus(
  output: { readonly code: number; readonly stdout: string; readonly stderr: string } | undefined,
): ServerProviderAuth {
  if (output === undefined) return { status: "unknown" };
  const text = `${output.stdout}\n${output.stderr}`;
  if (text.includes("login_required")) {
    return { status: "unauthenticated" };
  }
  // A failed probe is not proof of a signed-out account; the CLI also fails
  // while its shared service restarts.
  if (output.code !== 0 || text.includes("无法确认登录状态")) {
    return { status: "unknown" };
  }
  const userMatch = /(?:用户\s*ID|User\s*ID)\s*[：:]\s*([^\s]+)/iu.exec(text);
  const userId = userMatch?.[1]?.trim();
  const label = userId && userId.length >= 4 ? `Doubao (…${userId.slice(-4)})` : "Doubao account";
  return { status: "authenticated", label };
}

const DoubaoModelEntry = Schema.Struct({
  id: Schema.optional(Schema.String),
  model_id: Schema.optional(Schema.String),
  modelId: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  is_default: Schema.optional(Schema.Boolean),
  isDefault: Schema.optional(Schema.Boolean),
  efforts: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.String,
        Schema.Struct({ level: Schema.String, name: Schema.optional(Schema.String) }),
      ]),
    ),
  ),
  default_effort: Schema.optional(Schema.NullOr(Schema.String)),
  defaultEffort: Schema.optional(Schema.NullOr(Schema.String)),
  effort_adjustable: Schema.optional(Schema.Boolean),
  effortAdjustable: Schema.optional(Schema.Boolean),
});

// `model list --json` prints the shared result envelope: the list sits under
// `result`. Older layouts put `models` at the top level, which is still read.
const DoubaoModelList = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.optional(Schema.Struct({ models: Schema.Array(DoubaoModelEntry) })),
    models: Schema.optional(Schema.Array(DoubaoModelEntry)),
  }),
);
const decodeDoubaoModelList = Schema.decodeUnknownOption(DoubaoModelList);

/**
 * Reads `doubao model list --json`. Doubao only answers when signed in, so an
 * unparsable or failed probe keeps the built-in list. The account's default
 * model becomes T3's "default" slug.
 */
export function doubaoModelsFromList(
  output: { readonly code: number; readonly stdout: string } | undefined,
): ReadonlyArray<ServerProviderModel> | undefined {
  if (output === undefined || output.code !== 0) return undefined;
  const parsed = Option.getOrUndefined(decodeDoubaoModelList(output.stdout.trim()));
  const entries = parsed?.result?.models ?? parsed?.models;
  if (entries === undefined || entries.length === 0) return undefined;
  const models: Array<ServerProviderModel> = [];
  for (const entry of entries) {
    const id = entry.id ?? entry.model_id ?? entry.modelId;
    if (id === undefined || id.length === 0) continue;
    const efforts = (entry.efforts ?? []).flatMap((effort) =>
      typeof effort === "string" ? [effort] : [effort.level],
    );
    // `model list --json` omits `effortAdjustable`; a model that lists efforts is
    // the same one Doubao gives an effort control in a session.
    const adjustable = entry.effort_adjustable ?? entry.effortAdjustable ?? efforts.length > 0;
    const defaultEffort = entry.default_effort ?? entry.defaultEffort ?? undefined;
    models.push({
      slug: id,
      name: entry.name ?? id,
      isCustom: false,
      ...((entry.is_default ?? entry.isDefault) ? { isDefault: true } : {}),
      capabilities: adjustable
        ? doubaoModelCapabilities(efforts, defaultEffort)
        : EMPTY_CAPABILITIES,
    });
  }
  if (models.length === 0) return undefined;
  const defaultModel = models.find((model) => model.isDefault);
  const defaultEntry: ServerProviderModel = {
    slug: DOUBAO_DEFAULT_MODEL_SLUG,
    name: defaultModel?.name ?? "Doubao default",
    ...(defaultModel === undefined ? {} : { aliases: [defaultModel.slug] }),
    isCustom: false,
    isDefault: true,
    // A new session on Doubao's default gets no model write, so the effort option
    // must still be listed for the composer to offer it.
    capabilities: defaultModel?.capabilities ?? EMPTY_CAPABILITIES,
  };
  return [defaultEntry, ...models.filter((model) => model !== defaultModel)];
}

export const checkDoubaoProviderStatus = Effect.fn("checkDoubaoProviderStatus")(function* (
  settings: DoubaoSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Doubao is disabled in T3 Code settings.",
    });
  }

  const probeEnvironment = providerProbeEnvironment(environment);
  const versionResult = yield* runDoubaoCli(settings, ["--version"], probeEnvironment).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("doubao", VERSION_PROBE_TIMEOUT_MS, environment),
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
        ? "Doubao CLI is not installed or not on PATH. Install it with `npm install -g @bytedance/doubao-cli`."
        : "Failed to run `doubao --version`.",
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
      message: "Doubao CLI is installed but failed to run.",
    });
  }

  const authResult = yield* runDoubaoCli(settings, ["auth", "status"], probeEnvironment).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("doubao", AUTH_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );
  const auth = doubaoAuthFromStatus(
    Result.isSuccess(authResult) ? Option.getOrUndefined(authResult.success) : undefined,
  );
  if (auth.status === "unauthenticated") {
    return snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: "error",
      auth,
      message: "Doubao CLI is installed but not signed in. Run `doubao login` in a terminal.",
    });
  }
  const listed =
    auth.status === "authenticated"
      ? yield* runDoubaoCli(settings, ["model", "list", "--json"], probeEnvironment).pipe(
          Effect.timeoutOption(
            resolveProviderProbeTimeoutMs("doubao", AUTH_PROBE_TIMEOUT_MS, environment),
          ),
          Effect.map((output) => doubaoModelsFromList(Option.getOrUndefined(output))),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
  return snapshot(
    settings,
    checkedAt,
    {
      installed: true,
      version,
      status: auth.status === "authenticated" ? "ready" : "warning",
      auth,
      ...(auth.status === "authenticated"
        ? {}
        : { message: "Could not confirm the Doubao sign-in. Run `doubao auth status` to check." }),
    },
    listed,
  );
});
