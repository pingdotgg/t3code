import {
  type ModelCapabilities,
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  buildSelectOptionDescriptor,
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  isCommandMissingCause,
  parseGenericCliVersion,
  type ProviderProbeResult,
  providerModelsFromSettings,
  type ServerProviderDraft,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import {
  brokenVersionDetail,
  noCompatibilityPolicy,
  type ProviderCompatibilityLookup,
} from "@t3tools/provider-core/server/compatibility";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { createModelCapabilities } from "@t3tools/shared/model";
import { causeErrorTag } from "@t3tools/shared/observability";
import type * as HttpClient from "effect/http/HttpClient";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import type { GitHubCopilotSettings } from "../settings.ts";
import {
  copilotLaunchCommand,
  copilotProtocolMismatchMessage,
  isWindowsShim,
  makeCopilotSdkClient,
  type CopilotSdkClient,
  type CopilotSdkCommand,
  type CopilotSdkModelCatalog,
  type CopilotSdkQuotaResult,
  type CopilotSdkSkill,
} from "./copilotSdkClient.ts";
import {
  copilotContextTiers,
  isCopilotAutoModel,
  visibleCopilotAutoTiers,
  t3OwnedCopilotCommand,
} from "./copilotSdkEvents.ts";

class GitHubCopilotProbeError extends Schema.TaggedError<GitHubCopilotProbeError>()(
  "GitHubCopilotProbeError",
  { cause: Schema.Defect() },
) {}

const DRIVER_KIND = ProviderDriverKind.make("githubCopilot");
const PRESENTATION = {
  displayName: "GitHub Copilot",
  supportedRuntimeModes: ["approval-required", "auto", "full-access"],
} as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  { slug: "auto", name: "Auto", isCustom: false, capabilities: EMPTY_CAPABILITIES },
];
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const LOGIN_HINT = "Run `copilot login`.";

/** Only the models this account can use, each with its own reasoning levels. */
const REASONING_LABELS: ReadonlyMap<string, string> = new Map([
  ["none", "None"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "Extra High"],
  ["max", "Max"],
]);

const QUOTA_LABELS: ReadonlyMap<string, string> = new Map([
  ["premium_interactions", "Premium requests"],
  ["chat", "Chat"],
  ["completions", "Completions"],
]);

function quotaLabel(key: string): string {
  return (
    QUOTA_LABELS.get(key) ??
    key
      .split("_")
      .filter((part) => part.length > 0)
      .map((part, index) => (index === 0 ? `${part[0]!.toUpperCase()}${part.slice(1)}` : part))
      .join(" ")
  );
}

function monthlyWindowDurationMins(resetsAt: DateTime.Utc): number | undefined {
  const start = DateTime.subtract(resetsAt, { months: 1 });
  const mins = Math.round(Duration.toMillis(DateTime.distance(start, resetsAt)) / 60_000);
  return mins > 0 ? mins : undefined;
}

export function gitHubCopilotUsageLimits(
  quota: CopilotSdkQuotaResult,
  checkedAt: string,
): ServerProviderUsageLimits {
  const windows: Array<ServerProviderUsageWindow> = [];
  for (const [id, entry] of Object.entries(quota.quotaSnapshots)) {
    // Copilot lists allowances a plan does not include as 0% left of nothing.
    if (entry === undefined || entry.isUnlimitedEntitlement || entry.entitlementRequests === 0)
      continue;
    const resetDate =
      entry.resetDate === undefined ? Option.none() : DateTime.make(entry.resetDate);
    const resetsAt = Option.isSome(resetDate) ? DateTime.formatIso(resetDate.value) : undefined;
    const windowDurationMins = Option.isSome(resetDate)
      ? monthlyWindowDurationMins(resetDate.value)
      : undefined;
    windows.push({
      id,
      kind: "monthly",
      label: quotaLabel(id),
      usedPercent: clampPercent(Math.round((100 - entry.remainingPercentage) * 100) / 100),
      ...(resetsAt === undefined ? {} : { resetsAt }),
      ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
    });
  }
  return makeUsageLimits({ checkedAt, windows });
}

export function gitHubCopilotModels(
  catalog: CopilotSdkModelCatalog,
): ReadonlyArray<ServerProviderModel> {
  const autoTiers = visibleCopilotAutoTiers(catalog.auto);
  const autoTierDescriptor =
    autoTiers.length === 0
      ? undefined
      : buildSelectOptionDescriptor({
          id: "auto_tier",
          label: "Tier",
          options: autoTiers.map((tier) => ({
            value: tier.id,
            label: tier.displayName,
            description: tier.description,
            isDefault: tier.id === catalog.auto?.defaultTier,
          })),
        });
  return catalog.models.flatMap((model) => {
    if (model.policy !== undefined && model.policy.state !== "enabled") return [];
    const efforts = model.supportedReasoningEfforts ?? [];
    const contextTiers = copilotContextTiers(model);
    const optionDescriptors = [
      ...(efforts.length === 0
        ? []
        : [
            buildSelectOptionDescriptor({
              id: "reasoning_effort",
              label: "Reasoning",
              options: efforts.map((effort) => ({
                value: effort,
                label: REASONING_LABELS.get(effort) ?? effort,
                isDefault: effort === model.defaultReasoningEffort,
              })),
            }),
          ]),
      ...(isCopilotAutoModel(model.id) && autoTierDescriptor !== undefined
        ? [autoTierDescriptor]
        : []),
      ...(contextTiers.length === 0
        ? []
        : [
            buildSelectOptionDescriptor({
              id: "context_tier",
              label: "Context",
              options: contextTiers.map((tier) => ({
                value: tier.id,
                label: tier.label,
                description: tier.description,
                isDefault: tier.id === "default",
              })),
            }),
          ]),
    ];
    return [
      {
        slug: model.id,
        name: model.name,
        isCustom: false,
        capabilities:
          optionDescriptors.length === 0
            ? EMPTY_CAPABILITIES
            : createModelCapabilities({ optionDescriptors }),
      },
    ];
  });
}

export function gitHubCopilotSlashCommands(
  commands: ReadonlyArray<CopilotSdkCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  return [
    COMPACT_SLASH_COMMAND,
    ...commands
      // T3 Code's own /model is in the same menu and picks the thread's model.
      .filter(
        (command) =>
          command.name !== COMPACT_SLASH_COMMAND.name &&
          command.name !== "model" &&
          t3OwnedCopilotCommand(command.name) === undefined,
      )
      .map((command) => ({
        name: command.name,
        description: command.description,
        ...(command.input === undefined ? {} : { input: { hint: command.input.hint } }),
      })),
  ];
}

const SKILL_SCOPES: Record<string, string> = {
  inherited: "project",
  "personal-copilot": "personal",
  "personal-agents": "personal",
  builtin: "system",
};

/** Skills a user can pick. Copilot runs its own command when a skill shares its name, so those go. */
export function gitHubCopilotSkills(
  skills: ReadonlyArray<CopilotSdkSkill>,
  commands: ReadonlyArray<CopilotSdkCommand>,
): ReadonlyArray<ServerProviderSkill> {
  const reserved = new Set(
    commands
      .flatMap((command) => [command.name, ...(command.aliases ?? [])])
      .map((name) => name.toLowerCase()),
  );
  return skills.flatMap((skill) => {
    // A thread runs a skill by its command name, which carries the plugin prefix.
    const name = (skill.commandName ?? skill.name).trim();
    const path = skill.path?.trim() ?? "";
    const description = skill.description.trim();
    if (name === "" || path === "" || reserved.has(name.toLowerCase())) return [];
    return [
      {
        name,
        ...(description === "" ? {} : { description }),
        path,
        scope: SKILL_SCOPES[skill.source] ?? skill.source,
        enabled: skill.enabled,
        userInvocable: skill.userInvocable,
      },
    ];
  });
}

const snapshot = (
  settings: GitHubCopilotSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  listed: ReadonlyArray<ServerProviderModel> = BUILT_IN_MODELS,
  slashCommands: ReadonlyArray<ServerProviderSlashCommand> = [COMPACT_SLASH_COMMAND],
) =>
  buildServerProvider({
    driver: DRIVER_KIND,
    presentation: PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: providerModelsFromSettings(listed, settings.customModels, EMPTY_CAPABILITIES),
    slashCommands,
    probe,
  });

export const buildInitialGitHubCopilotProviderSnapshot = Effect.fn(
  "GitHubCopilotProvider.buildInitialSnapshot",
)(function* (settings: GitHubCopilotSettings): Effect.fn.Return<ServerProviderDraft> {
  const now = yield* DateTime.now;
  return snapshot(settings, DateTime.formatIso(now), {
    installed: settings.enabled,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled
      ? "Checking GitHub Copilot CLI availability..."
      : "GitHub Copilot is disabled in T3 Code settings.",
  });
});

const runCopilotVersion = Effect.fn("GitHubCopilotProvider.runCopilotVersion")(function* (
  command: string,
  environment: NodeJS.ProcessEnv,
) {
  // Without the flag, an npm or WinGet install reports the newer copy it downloaded for itself,
  // which the SDK never runs.
  const spawnCommand = yield* resolveSpawnCommand(command, ["--version", "--no-auto-update"], {
    env: environment,
  });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
    }),
  );
});

const CLIENT_STOP_TIMEOUT_MS = 2_000;
// A first start took 9.7s on a fresh Windows machine, against 0.9s once warm.
const ACCOUNT_PROBE_TIMEOUT_MS = 30_000;

const withCopilotSdkProbe = <A>(
  client: CopilotSdkClient,
  run: (client: CopilotSdkClient) => Promise<A>,
) => {
  const probe = <B>(action: () => Promise<B>) =>
    Effect.tryPromise({
      try: action,
      catch: (cause) => new GitHubCopilotProbeError({ cause }),
    });
  const forceStop = probe(() => client.forceStop()).pipe(Effect.ignore);
  const stop = probe(() => client.stop()).pipe(
    Effect.timeoutOption(CLIENT_STOP_TIMEOUT_MS),
    Effect.flatMap(Option.match({ onNone: () => forceStop, onSome: () => Effect.void })),
    Effect.ignore,
    Effect.interruptible,
  );
  // A CLI that never finishes its handshake leaves `start` pending, and only `forceStop` ends it.
  return probe(() => run(client)).pipe(
    Effect.timeoutOption(ACCOUNT_PROBE_TIMEOUT_MS),
    Effect.onExit((exit) => (Exit.isSuccess(exit) && Option.isSome(exit.value) ? stop : forceStop)),
  );
};

/** Reads everything without opening a session, so a status check leaves no Copilot history. */
export const readGitHubCopilotAccount = (client: CopilotSdkClient) =>
  withCopilotSdkProbe(client, async (sdk) => {
    await sdk.start();
    const auth = await sdk.authStatus();
    if (!auth.isAuthenticated) {
      return {
        auth,
        models: { models: [] } as CopilotSdkModelCatalog,
        commands: [],
        quota: undefined,
      };
    }
    const [models, commands, quota] = await Promise.all([
      sdk.listModels(),
      sdk.serverCommands(),
      sdk.getQuota().catch(() => undefined),
    ]);
    return { auth, models, commands, quota };
  });

export const readGitHubCopilotQuota = (client: CopilotSdkClient) =>
  withCopilotSdkProbe(client, async (sdk) => {
    await sdk.start();
    const auth = await sdk.authStatus();
    if (!auth.isAuthenticated) return { auth, quota: undefined };
    return { auth, quota: await sdk.getQuota() };
  });

export function gitHubCopilotAuth(input: {
  readonly isAuthenticated: boolean;
  readonly login?: string;
}): ServerProviderAuth {
  return input.isAuthenticated
    ? { status: "authenticated", ...(input.login === undefined ? {} : { label: input.login }) }
    : { status: "unauthenticated" };
}

// The SDK only checks that the file exists, so it never searches PATH itself.
const resolveCopilotLaunch = Effect.fnUntraced(function* (
  settings: GitHubCopilotSettings,
  environment: NodeJS.ProcessEnv,
) {
  const command = settings.binaryPath || "copilot";
  const resolved = yield* resolveCommandPath(command, { env: environment });
  return yield* copilotLaunchCommand(resolved ?? command);
});

export const checkGitHubCopilotProviderStatus = Effect.fn("checkGitHubCopilotProviderStatus")(
  function* (
    settings: GitHubCopilotSettings,
    environment: NodeJS.ProcessEnv,
    compatibility: ProviderCompatibilityLookup = noCompatibilityPolicy,
    makeClient: typeof makeCopilotSdkClient = makeCopilotSdkClient,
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
        message: "GitHub Copilot is disabled in T3 Code settings.",
      });
    }

    const command = settings.binaryPath || "copilot";
    const versionResult = yield* runCopilotVersion(command, environment).pipe(
      Effect.timeoutOption(VERSION_PROBE_TIMEOUT_MS),
      Effect.result,
    );
    if (Result.isFailure(versionResult) || Option.isNone(versionResult.success)) {
      const missing =
        Result.isFailure(versionResult) && isCommandMissingCause(versionResult.failure);
      return snapshot(settings, checkedAt, {
        installed: !missing,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: missing
          ? "GitHub Copilot CLI (`copilot`) is not installed or not on PATH."
          : "Failed to run `copilot --version`.",
      });
    }
    const output = versionResult.success.value;
    const version = parseGenericCliVersion(`${output.stdout}\n${output.stderr}`);
    // A version the policy rates broken cannot start under this SDK, so skip the account probe.
    const broken =
      version === null
        ? undefined
        : brokenVersionDetail({
            name: "GitHub Copilot CLI",
            version,
            advisory: yield* compatibility(DRIVER_KIND, version),
          });
    if (broken !== undefined) {
      return snapshot(settings, checkedAt, {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: broken,
      });
    }

    const launch = yield* resolveCopilotLaunch(settings, environment);
    const account = yield* readGitHubCopilotAccount(
      makeClient({
        command: launch,
        args: [],
        env: environment,
      }),
    ).pipe(Effect.result);
    if (Result.isFailure(account) || Option.isNone(account.success)) {
      const mismatch = Result.isFailure(account)
        ? copilotProtocolMismatchMessage(account.failure.cause)
        : undefined;
      return snapshot(settings, checkedAt, {
        installed: true,
        version,
        status: mismatch === undefined ? "warning" : "error",
        auth: { status: "unknown" },
        // The SDK cannot spawn a shim, so an unresolved one fails here while `--version` worked.
        message:
          mismatch ??
          (isWindowsShim(launch)
            ? `Could not find copilot.exe behind ${launch}. Set Binary path in the provider settings to copilot.exe.`
            : "Could not read your GitHub Copilot account from the CLI."),
      });
    }
    const { auth, models, commands, quota } = account.success.value;
    if (!auth.isAuthenticated) {
      return snapshot(settings, checkedAt, {
        installed: true,
        version,
        status: "error",
        auth: gitHubCopilotAuth(auth),
        message: `GitHub Copilot CLI is installed but not signed in. ${LOGIN_HINT}`,
      });
    }
    const listed = gitHubCopilotModels(models);
    const usageLimits =
      quota === undefined
        ? makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" })
        : gitHubCopilotUsageLimits(quota, checkedAt);
    return snapshot(
      settings,
      checkedAt,
      {
        installed: true,
        version,
        status: "ready",
        auth: gitHubCopilotAuth(auth),
        usageLimits,
      },
      listed.length === 0 ? BUILT_IN_MODELS : listed,
      gitHubCopilotSlashCommands(commands),
    );
  },
);

export const checkGitHubCopilotUsageLimits = Effect.fn("checkGitHubCopilotUsageLimits")(function* (
  settings: GitHubCopilotSettings,
  environment: NodeJS.ProcessEnv,
  makeClient: typeof makeCopilotSdkClient = makeCopilotSdkClient,
): Effect.fn.Return<ServerProviderUsageLimits, never, FileSystem.FileSystem | Path.Path> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const launch = yield* resolveCopilotLaunch(settings, environment);
  const result = yield* readGitHubCopilotQuota(
    makeClient({ command: launch, args: [], env: environment }),
  ).pipe(Effect.result);
  if (Result.isFailure(result) || Option.isNone(result.success)) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  }
  const { auth, quota } = result.success.value;
  if (!auth.isAuthenticated || quota === undefined) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  }
  return gitHubCopilotUsageLimits(quota, checkedAt);
});

/** The skills for a project's composer. A failed read fails, so the list found before stays. */
export const checkGitHubCopilotSkills = Effect.fn("checkGitHubCopilotSkills")(function* (
  settings: GitHubCopilotSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string,
  makeClient: typeof makeCopilotSdkClient = makeCopilotSdkClient,
): Effect.fn.Return<
  ReadonlyArray<ServerProviderSkill>,
  GitHubCopilotProbeError,
  FileSystem.FileSystem | Path.Path
> {
  const launch = yield* resolveCopilotLaunch(settings, environment);
  const found = yield* withCopilotSdkProbe(
    makeClient({ command: launch, args: [], env: environment }),
    async (sdk) => {
      await sdk.start();
      // Every command, including the ones a client only sees inside a session.
      return Promise.all([sdk.discoverSkills(cwd), sdk.serverCommands(true)]);
    },
  );
  if (Option.isNone(found)) {
    return yield* new GitHubCopilotProbeError({ cause: "Copilot skill discovery timed out." });
  }
  return gitHubCopilotSkills(...found.value);
});

/** Adds the newest published version and how to update to it, as other CLI providers do. */
export const enrichGitHubCopilotSnapshot = (input: {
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
    Effect.flatMap(input.publishSnapshot),
    Effect.catchCause((cause) =>
      Effect.logWarning("GitHub Copilot version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
