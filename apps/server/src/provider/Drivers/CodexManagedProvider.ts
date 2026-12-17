import {
  ProviderDriverKind,
  ProviderSetupError,
  TextGenerationError,
  type CodexSettings,
  type ProviderInstallState,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  createProviderVersionAdvisory,
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import type { ProviderMaintenanceManagedAction } from "@t3tools/provider-core/server/maintenance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { chatGptModels } from "../CodexChatGptModels.ts";
import { makeCodexManagedRuntime } from "../CodexManagedRuntime.ts";
import { CodexInstallationError, type CodexExecutable } from "../CodexInstallation.ts";
import { ProviderDriverError } from "../Errors.ts";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  codexViewedIdlePolicy,
  CodexProviderCapabilities,
} from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import {
  checkCodexProviderStatus,
  makePendingCodexProvider,
  probeCodexSkillsForCwd,
  withCodexAppServerClient,
} from "../CodexProvider.ts";
import { makeCodexNativeHistory } from "../CodexHistory.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  type ProviderDriverCreateInput,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { codexContinuationIdentity } from "./CodexHomeLayout.ts";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { HttpClient } from "effect/http";
const DRIVER = ProviderDriverKind.make("codex");
const INSTALLING_PHASES: ReadonlySet<ProviderInstallState["phase"]> = new Set([
  "downloading",
  "extracting",
  "verifying",
]);
const manualMaintenance = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER,
  packageName: null,
});

export const makeManagedCodexProvider = Effect.fn("makeManagedCodexProvider")(function* (
  input: ProviderDriverCreateInput<CodexSettings>,
) {
  const { instanceId, enabled, displayName, accentColor, config } = input;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const providerScope = yield* Scope.Scope;
  const runtime = yield* makeCodexManagedRuntime({
    instanceId,
    enabled,
    config,
    environment: yield* mergeProviderInstanceEnvironment(input.environment),
  });
  const continuationIdentity = codexContinuationIdentity(runtime.homeLayout);
  const stamp = withInstanceIdentity({
    instanceId,
    driverKind: DRIVER,
    displayName,
    accentColor,
    continuationGroupKey: continuationIdentity.continuationKey,
  });
  const installation = runtime.installation;
  const updateChecksEnabled = host.settings.get.pipe(
    Effect.map((current) => current.enableProviderUpdateChecks),
    Effect.orElseSucceed(() => true),
  );
  const updateManagedRuntime: ProviderMaintenanceManagedAction["run"] = Effect.fn(
    "CodexManagedProvider.updateManagedRuntime",
  )(function* (onProgress) {
    const started = yield* installation.start;
    // Download progress repeats one state many times, so each phase reports once.
    const finished = yield* installation.changes.pipe(
      Stream.takeUntil(
        (state) => state.operationId !== started.operationId || !INSTALLING_PHASES.has(state.phase),
      ),
      Stream.changesWith(
        (previous, next) => previous.phase === next.phase && previous.message === next.message,
      ),
      Stream.tap((state) =>
        state.message !== null && INSTALLING_PHASES.has(state.phase)
          ? onProgress(state.message)
          : Effect.void,
      ),
      Stream.runLast,
      Effect.map(Option.getOrElse(() => started)),
    );
    if (finished.phase !== "succeeded") {
      return yield* new CodexInstallationError({
        operation: "update",
        detail: finished.message ?? "Could not update Codex.",
      });
    }
  });
  // Only a managed install moves to the release the installation offers; a local Codex stays manual.
  const managedMaintenance = (state: ProviderInstallState): ProviderMaintenanceCapabilities =>
    state.source === "managed" && state.installedVersion != null
      ? {
          ...manualMaintenance,
          latestVersion: state.version,
          managedUpdate: { lockKey: `${DRIVER}-managed`, run: updateManagedRuntime },
        }
      : state.source === "local" && state.executablePath
        ? { ...manualMaintenance, installPath: state.executablePath }
        : manualMaintenance;
  const withVersionAdvisory =
    (executable: CodexExecutable) =>
    (snapshot: ServerProvider): Effect.Effect<ServerProvider> =>
      Effect.gen(function* () {
        if (executable.source !== "managed" || !(yield* updateChecksEnabled)) return snapshot;
        const state = yield* installation.state;
        if (state.installedVersion !== executable.version || state.version === null)
          return snapshot;
        return {
          ...snapshot,
          versionAdvisory: createProviderVersionAdvisory({
            driver: DRIVER,
            currentVersion: state.installedVersion,
            latestVersion: state.version,
            checkedAt: snapshot.checkedAt,
            maintenanceCapabilities: managedMaintenance(state),
          }),
        };
      });
  const setup = { canAuthenticate: true, canInstall: true };
  const runtimePaths = {
    homePath: runtime.homeLayout.sharedHomePath,
    shadowHomePath: runtime.homeLayout.mode === "authOverlay" ? runtime.homePath : null,
  };
  const pending = makePendingCodexProvider({ ...config, enabled, customModels: [] }).pipe(
    Effect.map((draft) =>
      stamp({
        ...draft,
        models: [],
        setup,
        runtimePaths,
        slashCommands: draft.slashCommands.filter((command) => command.name !== "feedback"),
      }),
    ),
  );
  const check = Effect.gen(function* () {
    const base = yield* pending;
    if (!enabled) return base;
    const executable = yield* runtime.installation.resolve().pipe(Effect.option);
    if (Option.isNone(executable))
      return {
        ...base,
        installed: false,
        models: [],
        message: "Set up Codex to get started.",
        auth: { status: "unauthenticated" as const },
      };
    if (executable.value.source === "managed" && (yield* updateChecksEnabled))
      yield* Effect.forkIn(installation.checkForUpdate, providerScope);
    const advise = withVersionAdvisory(executable.value);
    const saved = yield* runtime.auth.read.pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(saved) && !saved.value.scopes.includes("chatgpt.tokens.use.direct"))
      return yield* advise({
        ...base,
        installed: true,
        version: executable.value.version,
        models: [],
        message:
          "Signed in with ChatGPT, but token sharing is disabled. Sign in again and enable token sharing, or use another provider.",
        auth: {
          status: "unauthenticated" as const,
          label: "ChatGPT",
          ...(saved.value.email?.trim() ? { email: saved.value.email.trim() } : {}),
        },
      });
    if (Option.isNone(saved))
      return yield* advise({
        ...base,
        installed: true,
        version: executable.value.version,
        models: [],
        message: "Sign in with ChatGPT to use Codex.",
        auth: { status: "unauthenticated" as const },
      });
    const usageLimits = {
      checkedAt: base.checkedAt,
      windows: [],
      unavailable: {
        reason: "unsupported" as const,
        message:
          "T3 Code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex CLI subscription login to see limits here.",
      },
      externalUsage: { label: "ChatGPT usage", url: "https://chatgpt.com/#settings/Usage" },
    };
    const managedAuth = {
      subscriptionSharing: true,
      profileId: saved.value.clientId,
      status: "authenticated" as const,
      type: "chatgpt",
      label: "ChatGPT",
      ...(saved.value.email?.trim() ? { email: saved.value.email.trim() } : {}),
    };
    return yield* runtime.auth.controller.withAccess!(runtime.resolve).pipe(
      Effect.flatMap((effective) =>
        Effect.gen(function* () {
          const draft = yield* checkCodexProviderStatus(
            effective.config,
            undefined,
            effective.environment,
            managedAuth,
          ).pipe(Effect.provideService(Scope.Scope, providerScope));
          const credentials = yield* runtime.auth.access;
          // Another server can replace the saved profile while the native probe runs.
          // Never send that account's token with the launch profile's catalog labels.
          if (
            (yield* runtime.auth.profileKey(credentials)) !== effective.revision ||
            (yield* runtime.auth.profileKey(saved.value)) !== effective.revision
          )
            return yield* new ProviderSetupError({
              instanceId,
              operation: "models",
              detail: "The ChatGPT connection changed while checking Codex. Retry.",
            });
          const models = yield* chatGptModels(credentials.accessToken, draft.models).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
          );
          return { ...draft, models };
        }),
      ),
      Effect.map((draft) =>
        stamp({
          ...draft,
          auth: managedAuth,
          version: draft.version ?? executable.value.version,
          usageLimits,
          models: draft.models.map((model) => ({
            ...model,
            ...(model.capabilities
              ? {
                  capabilities: {
                    ...model.capabilities,
                    optionDescriptors: (model.capabilities.optionDescriptors ?? []).filter(
                      (option) => option.id !== "serviceTier",
                    ),
                  },
                }
              : {}),
          })),
          setup,
          runtimePaths,
          ...(draft.slashCommands
            ? {
                slashCommands: draft.slashCommands.filter((command) => command.name !== "feedback"),
              }
            : {}),
        }),
      ),
      Effect.catch(() =>
        runtime.auth.read.pipe(
          Effect.orElseSucceed(() => Option.none()),
          Effect.map((current) => ({
            ...base,
            installed: true,
            version: executable.value.version,
            models: [],
            auth: {
              status:
                Option.isSome(current) && current.value.scopes.includes("chatgpt.tokens.use.direct")
                  ? ("authenticated" as const)
                  : ("unauthenticated" as const),
              label: "ChatGPT",
              ...(Option.isSome(current) &&
              current.value.scopes.includes("chatgpt.tokens.use.direct")
                ? { subscriptionSharing: true, profileId: current.value.clientId }
                : {}),
              ...(Option.isSome(current) && current.value.email?.trim()
                ? { email: current.value.email.trim() }
                : {}),
            },
            ...(Option.isSome(current) && current.value.scopes.includes("chatgpt.tokens.use.direct")
              ? { usageLimits }
              : {}),
            message: "Could not check Codex right now. Retry, or reconnect in provider settings.",
          })),
        ),
      ),
      Effect.scoped,
      Effect.flatMap(advise),
    );
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  const snapshot = yield* makeManagedServerProvider({
    resolveMaintenance: () => installation.state.pipe(Effect.map(managedMaintenance)),
    getSettings: host.settings.get,
    streamSettings: host.settings.changes,
    haveSettingsChanged: () => false,
    initialSnapshot: () => pending,
    checkProvider: check,
    enrichSnapshot: ({ settings }) =>
      settings.enableProviderUpdateChecks
        ? Effect.forkDetach(runtime.installation.checkForUpdate).pipe(Effect.asVoid)
        : Effect.void,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderDriverError({
          driver: DRIVER,
          instanceId,
          detail: "Could not prepare managed Codex.",
          cause,
        }),
    ),
  );
  yield* runtime.auth.controller.subscribe("managed-codex-snapshot").pipe(
    Stream.filter((state) => ["idle", "succeeded", "failed", "cancelled"].includes(state.phase)),
    // Sign-out interrupts in-flight probes; keep listening for its subsequent idle refresh.
    Stream.runForEach(() => snapshot.refresh.pipe(Effect.ignoreCause({ log: true }))),
    Effect.forkScoped,
  );
  // An update lookup or a finished update changes what is offered or installed.
  yield* installation.changes.pipe(
    Stream.changesWith(
      (previous, next) =>
        previous.version === next.version && previous.installedVersion === next.installedVersion,
    ),
    Stream.drop(1),
    Stream.runForEach(() => snapshot.refresh.pipe(Effect.ignoreCause({ log: true }))),
    Effect.forkScoped,
  );
  const resolveRuntime = runtime.auth.controller.withAccess!(runtime.resolve);
  // Launch settings bind the refresh command to the signed-in profile. The registry
  // already wraps openSession in withAccess, so resolve without re-entering it.
  const models = snapshot.getSnapshot.pipe(Effect.map((value) => value.models));
  const orchestrationAdapter = yield* makeLazyProviderAdapter({
    instanceId,
    driver: DRIVER,
    checksVersionAtHandshake: false,
    requiresInstallationWhileRunning: true,
    viewedIdlePolicy: codexViewedIdlePolicy,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
    loadModule: () => import("../../orchestration-v2/Adapters/CodexAdapter.ts"),
    create: ({ createCodexAdapter }) =>
      createCodexAdapter(input, {
        enableComputerUse: true,
        onUsageLimits: (update) => snapshot.applyUsageLimits(update),
        models,
        resolveRuntime: runtime.resolve,
      }),
  });
  const nativeGeneration = yield* makeCodexTextGeneration(
    config,
    undefined,
    snapshot.getSnapshot,
    resolveRuntime,
  );
  const protect = <A>(operation: string, effect: Effect.Effect<A, TextGenerationError>) =>
    runtime.auth.controller.withAccess!(effect).pipe(
      Effect.scoped,
      Effect.mapError((cause) =>
        cause._tag === "TextGenerationError"
          ? cause
          : new TextGenerationError({
              operation,
              detail: "detail" in cause ? cause.detail : "Codex text generation failed.",
            }),
      ),
    );
  const textGeneration: ProviderInstance["textGeneration"] = {
    supportedOperations: nativeGeneration.supportedOperations,
    generateCommitMessage: (value) =>
      protect("generateCommitMessage", nativeGeneration.generateCommitMessage(value)),
    generatePrContent: (value) =>
      protect("generatePrContent", nativeGeneration.generatePrContent(value)),
    generateBranchName: (value) =>
      protect("generateBranchName", nativeGeneration.generateBranchName(value)),
    generateThreadTitle: (value) =>
      protect("generateThreadTitle", nativeGeneration.generateThreadTitle(value)),
    generateModelEvaluation: (value) =>
      protect("generateModelEvaluation", nativeGeneration.generateModelEvaluation(value)),
    generateReviewGuide: (value) =>
      protect("generateReviewGuide", nativeGeneration.generateReviewGuide(value)),
    generateKnowledgeCandidates: (value) =>
      protect("generateKnowledgeCandidates", nativeGeneration.generateKnowledgeCandidates(value)),
    generateConversationSummary: (value) =>
      protect("generateConversationSummary", nativeGeneration.generateConversationSummary(value)),
    checkFactStanding: (value) =>
      protect("checkFactStanding", nativeGeneration.checkFactStanding(value)),
    curateProjectMemory: (value) =>
      protect("curateProjectMemory", nativeGeneration.curateProjectMemory(value)),
    generateTranscriptionPostProcessing: (value) =>
      protect(
        "generateTranscriptionPostProcessing",
        nativeGeneration.generateTranscriptionPostProcessing(value),
      ),
  };
  const nativeHistory = yield* makeCodexNativeHistory({
    enabled,
    homePath: runtime.homeLayout.sharedHomePath,
    identity: continuationIdentity,
    withClient: (cwd, use) =>
      runtime.auth.controller.withAccess!(
        runtime.resolve.pipe(
          Effect.flatMap((effective) =>
            withCodexAppServerClient({
              binaryPath: effective.config.binaryPath,
              homePath: runtime.homeLayout.sharedHomePath,
              launchArgs: effective.config.launchArgs,
              environment: {
                ...effective.environment,
                CODEX_HOME: runtime.homeLayout.sharedHomePath,
              },
              cwd,
            }),
          ),
          Effect.flatMap(({ client, initialize }) =>
            use({
              homePath: initialize.codexHome,
              list: (params) => client.request("thread/list", params),
              read: (params) => client.request("thread/read", params),
              items: (params) => client.request("thread/items/list", params),
            }),
          ),
        ),
      ).pipe(
        Effect.scoped,
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderDriverError({
          driver: DRIVER,
          instanceId,
          detail: "Could not prepare Codex history.",
          cause,
        }),
    ),
  );
  return {
    instanceId,
    driverKind: DRIVER,
    sharedSkillsDirectory: path.join(runtime.homeLayout.sharedHomePath, "skills"),
    continuationIdentity,
    displayName,
    accentColor,
    enabled,
    snapshot,
    orchestrationAdapter,
    textGeneration,
    investigatesCheckout: true,
    nativeHistory,
    auth: runtime.auth.controller,
    snapshotForCwd: (cwd: string) =>
      enabled
        ? resolveRuntime.pipe(
            Effect.matchEffect({
              // Signed-out snapshots have an empty inventory; a signed-in runtime failure must fail the scan.
              onFailure: (cause) =>
                snapshot.getSnapshot.pipe(
                  Effect.filterOrFail(
                    (machine) => machine.auth.status === "unauthenticated",
                    () => cause,
                  ),
                ),
              onSuccess: (effective) =>
                probeCodexSkillsForCwd({
                  binaryPath: effective.config.binaryPath,
                  homePath: effective.config.homePath,
                  launchArgs: effective.config.launchArgs,
                  cwd,
                  environment: effective.environment,
                }).pipe(
                  Effect.zipWith(snapshot.getSnapshot, (skills, draft) => ({ ...draft, skills })),
                ),
            }),
            Effect.scoped,
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            // Fail instead of returning machine inventory, which the registry would publish as workspace inventory.
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: DRIVER,
                  instanceId,
                  detail: `Failed to probe Codex skills for '${cwd}'`,
                  cause,
                }),
            ),
          )
        : snapshot.getSnapshot,
  } satisfies ProviderInstance;
});
