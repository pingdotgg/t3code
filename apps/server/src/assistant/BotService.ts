import {
  BOT_MEMORY_MAX_CHARS,
  BotEnsureError,
  type BotEnsureInput,
  type BotEnsureResult,
  BotMemoryError,
  type BotMemorySnapshot,
  type BotMemoryUpdateInput,
  CommandId,
  IsoDateTime,
  MessageId,
  type ModelSelection,
  ProjectId,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
  TrimmedNonEmptyString,
  effectiveBotName,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import { modelSelectionCommandType, modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { BOT_FOLDER, buildBotAgentsMd, buildBotStarterMemoryMd } from "./botCharter.ts";

export class BotService extends Context.Service<
  BotService,
  {
    readonly ensure: (input: BotEnsureInput) => Effect.Effect<BotEnsureResult, BotEnsureError>;
    readonly readMemory: () => Effect.Effect<BotMemorySnapshot, BotMemoryError>;
    readonly updateMemory: (
      input: BotMemoryUpdateInput,
    ) => Effect.Effect<BotMemorySnapshot, BotMemoryError>;
  }
>()("t3/assistant/BotService") {}

function providerHasModel(provider: ServerProvider, selection: ModelSelection): boolean {
  return provider.models.some((entry) => entry.slug === selection.model);
}

function isSelectionReady(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
  projectId: ProjectId,
  selection: ModelSelection | null,
): selection is ModelSelection {
  if (selection === null) return false;
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  if (
    provider === undefined ||
    !provider.enabled ||
    provider.status !== "ready" ||
    !providerHasModel(provider, selection)
  ) {
    return false;
  }
  return resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId);
}

function pickFallbackSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
  projectId: ProjectId,
  requireReady: boolean,
): ModelSelection | null {
  let replayCandidate: ModelSelection | null = null;
  for (const provider of providers) {
    if (!provider.enabled) continue;
    if (requireReady && provider.status !== "ready") continue;
    if (!resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)) continue;
    const model = provider.models[0];
    if (model === undefined) continue;
    const candidate: ModelSelection = { instanceId: provider.instanceId, model: model.slug };
    if (String(provider.instanceId).includes("replay")) {
      replayCandidate ??= candidate;
      continue;
    }
    return candidate;
  }
  return replayCandidate;
}

function isSelectionEnabledForProject(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
  projectId: ProjectId,
  selection: ModelSelection | null,
): selection is ModelSelection {
  if (selection === null) return false;
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  if (provider === undefined || !provider.enabled || !providerHasModel(provider, selection)) {
    return false;
  }
  return resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId);
}

/** Resolves the model a Bot thread should use: explicit selection first, then the same
 * ready/enabled/automatic-default fallback chain used when launching a new thread. */
export function resolveBotModelSelection(input: {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId;
  readonly now: number;
  readonly preferredSelection?: ModelSelection | null | undefined;
}): ModelSelection | null {
  const { settings, providers, projectId, now } = input;
  const preferredSelection = input.preferredSelection ?? null;
  const { settings: projectSettings } = resolveProjectSettings(settings, projectId);
  const preferredBotSelection = settings.botModelSelection;
  const resolvedSelection = resolveNewThreadModelSelection({
    defaultSelection: projectSettings.defaultModelSelection,
    fallbackSelection: projectSettings.fallbackModelSelection,
    providers,
    settings: projectSettings,
    projectId,
    now,
  }).selection;
  return (
    (isSelectionReady(settings, providers, projectId, preferredSelection)
      ? preferredSelection
      : null) ??
    (isSelectionReady(settings, providers, projectId, preferredBotSelection)
      ? preferredBotSelection
      : null) ??
    (isSelectionReady(settings, providers, projectId, resolvedSelection)
      ? resolvedSelection
      : null) ??
    pickFallbackSelection(settings, providers, projectId, true) ??
    (isSelectionEnabledForProject(settings, providers, projectId, preferredSelection)
      ? preferredSelection
      : null) ??
    (isSelectionEnabledForProject(settings, providers, projectId, preferredBotSelection)
      ? preferredBotSelection
      : null) ??
    (isSelectionEnabledForProject(settings, providers, projectId, resolvedSelection)
      ? resolvedSelection
      : null) ??
    pickFallbackSelection(settings, providers, projectId, false)
  );
}

export function resolveRuntimeModeForProvider(
  preferred: RuntimeMode,
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
): RuntimeMode {
  const supported = providers.find(
    (provider) => provider.instanceId === selection.instanceId,
  )?.supportedRuntimeModes;
  if (supported === undefined || supported.length === 0 || supported.includes(preferred)) {
    return preferred;
  }
  return supported[0]!;
}

const MEMORY_APPEND_MAX_ATTEMPTS = 3;

const isAlreadyExistsPlatformError = (error: unknown): boolean =>
  Predicate.isTagged(error, "PlatformError") &&
  (error as PlatformError.PlatformError).reason._tag === "AlreadyExists";

const isNotFoundPlatformError = (error: unknown): boolean =>
  Predicate.isTagged(error, "PlatformError") &&
  (error as PlatformError.PlatformError).reason._tag === "NotFound";

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const mutex = yield* Semaphore.make(1);

  const computeMemoryRevision = (exists: boolean, content: string) =>
    exists
      ? digest
          .digest(Digest.sha256, new TextEncoder().encode(content))
          .pipe(Effect.map(Hex.encode), Effect.orDie)
      : Effect.succeed("missing");

  const uuid = () =>
    random
      .uuidV4()
      .pipe(Effect.mapError((cause) => new BotEnsureError({ reason: "launch_failed", cause })));

  const writeMemoryExclusively = Effect.fn("BotService.writeMemoryExclusively")(function* (
    botWorkspaceDir: string,
    memoryPath: string,
    content: string,
  ) {
    const suffix = yield* random.uuidV4().pipe(Effect.orElseSucceed(() => "tmp"));
    const tempPath = path.join(botWorkspaceDir, `.MEMORY.md.${suffix}.tmp`);
    const bytes = new TextEncoder().encode(content);
    yield* Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fileSystem.open(tempPath, { flag: "wx" });
          yield* file.writeAll(bytes);
          yield* file.sync;
        }),
      );
      yield* fileSystem.link(tempPath, memoryPath);
    }).pipe(Effect.ensuring(fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)));
  });

  const ensureWorkspace = Effect.fn("BotService.ensureWorkspace")(function* (
    botWorkspaceDir: string,
    settings: ServerSettings,
  ) {
    yield* fileSystem.makeDirectory(botWorkspaceDir, { recursive: true });

    const agentsPath = path.join(botWorkspaceDir, "AGENTS.md");
    const memoryPath = path.join(botWorkspaceDir, "MEMORY.md");

    const expectedAgents = buildBotAgentsMd({
      botName: settings.botName,
      globalSupervision: settings.botGlobalSupervision,
      autoRemediate: settings.botAutoRemediate,
      customInstructions: settings.botCustomInstructions,
    });
    const existingAgents = yield* fileSystem
      .readFileString(agentsPath)
      .pipe(Effect.catchIf(isNotFoundPlatformError, () => Effect.succeed(null)));
    if (existingAgents !== expectedAgents) {
      yield* fileSystem.writeFileString(agentsPath, expectedAgents);
    }

    yield* writeMemoryExclusively(
      botWorkspaceDir,
      memoryPath,
      buildBotStarterMemoryMd(settings.botName),
    ).pipe(Effect.catchIf(isAlreadyExistsPlatformError, () => Effect.void));
  });

  const ensureFallbackProject = Effect.fn("BotService.ensureFallbackProject")(function* (
    workspaceRoot: string,
    title: string,
  ) {
    const id = yield* uuid();
    const bootstrapped = yield* projects
      .bootstrap({
        commandId: CommandId.make(`bot-project:${id}`),
        projectId: ProjectId.make(id),
        title,
        workspaceRoot,
      })
      .pipe(
        Effect.catchTags({
          ProjectConflictError: (conflict) =>
            Effect.succeed({
              project: { id: conflict.conflictingProjectId },
              created: false,
            }),
        }),
        Effect.mapError((cause) => new BotEnsureError({ reason: "launch_failed", cause })),
      );
    return bootstrapped.project.id;
  });

  const disableAutoSettle = Effect.fn("BotService.disableAutoSettle")(function* (
    threadId: ThreadId,
  ) {
    const id = yield* uuid();
    yield* threadManagement
      .dispatch({
        type: "thread.auto-settle.set",
        commandId: CommandId.make(`bot-auto-settle:${id}`),
        threadId,
        enabled: false,
      })
      .pipe(Effect.mapError((cause) => new BotEnsureError({ reason: "launch_failed", cause })));
  });

  const ensure: BotService["Service"]["ensure"] = Effect.fn("BotService.ensure")(function* (input) {
    return yield* mutex.withPermit(
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError((cause) => new BotEnsureError({ reason: "launch_failed", cause })),
        );
        if (!settings.botEnabled) {
          return yield* new BotEnsureError({ reason: "disabled" });
        }

        const botTitle = TrimmedNonEmptyString.make(effectiveBotName(settings.botName));
        const scratchRoot = yield* managedFolders.scratchRoot;

        let botWorkspaceDir: string;
        let projectId: ProjectId;
        let workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
        if (Option.isSome(scratchRoot)) {
          const scratchProject = yield* managedFolders.ensureScratchProject.pipe(
            Effect.mapError((cause) => new BotEnsureError({ reason: "launch_failed", cause })),
          );
          projectId = scratchProject.projectId;
          botWorkspaceDir = path.join(scratchRoot.value, BOT_FOLDER);
          yield* ensureWorkspace(botWorkspaceDir, settings).pipe(
            Effect.mapError((cause) => new BotEnsureError({ reason: "launch_failed", cause })),
          );
          workspaceStrategy = { type: "existing_worktree", worktreePath: botWorkspaceDir };
        } else {
          botWorkspaceDir = path.resolve(config.baseDir, BOT_FOLDER);
          yield* ensureWorkspace(botWorkspaceDir, settings).pipe(
            Effect.mapError((cause) => new BotEnsureError({ reason: "launch_failed", cause })),
          );
          projectId = yield* ensureFallbackProject(botWorkspaceDir, botTitle);
          workspaceStrategy = { type: "root" };
        }

        if (settings.botThreadId !== null) {
          const existing = yield* threadManagement
            .getThreadShell(settings.botThreadId)
            .pipe(
              Effect.mapError((cause) => new BotEnsureError({ reason: "launch_failed", cause })),
            );
          if (existing !== null && existing.deletedAt === null) {
            if (existing.archivedAt !== null) {
              const id = yield* uuid();
              yield* threadManagement
                .dispatch({
                  type: "thread.unarchive",
                  commandId: CommandId.make(`bot-unarchive:${id}`),
                  threadId: existing.id,
                })
                .pipe(
                  Effect.mapError(
                    (cause) => new BotEnsureError({ reason: "launch_failed", cause }),
                  ),
                );
            }
            if (existing.settledOverride === "settled") {
              const id = yield* uuid();
              yield* threadManagement
                .dispatch({
                  type: "thread.unsettle",
                  commandId: CommandId.make(`bot-unsettle:${id}`),
                  threadId: existing.id,
                  reason: "user",
                })
                .pipe(
                  Effect.mapError(
                    (cause) => new BotEnsureError({ reason: "launch_failed", cause }),
                  ),
                );
            }
            if (existing.autoSettleDisabledAt == null) {
              yield* disableAutoSettle(existing.id);
            }
            if (existing.title !== botTitle) {
              const id = yield* uuid();
              yield* threadManagement
                .dispatch({
                  type: "thread.metadata.update",
                  commandId: CommandId.make(`bot-title:${id}`),
                  threadId: existing.id,
                  title: botTitle,
                })
                .pipe(
                  Effect.mapError(
                    (cause) => new BotEnsureError({ reason: "launch_failed", cause }),
                  ),
                );
            }
            const providers = yield* providerRegistry.getProviders;
            const currentSelectionHealthy =
              settings.botModelSelection === null
                ? isSelectionReady(settings, providers, existing.projectId, existing.modelSelection)
                : isSelectionEnabledForProject(
                    settings,
                    providers,
                    existing.projectId,
                    existing.modelSelection,
                  );
            if (!currentSelectionHealthy) {
              const nextSelection = resolveBotModelSelection({
                settings,
                providers,
                projectId: existing.projectId,
                now: DateTime.toEpochMillis(yield* DateTime.now),
              });
              if (
                nextSelection !== null &&
                !modelSelectionsEqual(existing.modelSelection, nextSelection)
              ) {
                const id = yield* uuid();
                yield* threadManagement
                  .dispatch({
                    type: modelSelectionCommandType(existing.providerInstanceId, nextSelection),
                    commandId: CommandId.make(`bot-model:${id}`),
                    threadId: existing.id,
                    modelSelection: nextSelection,
                  })
                  .pipe(
                    Effect.mapError(
                      (cause) => new BotEnsureError({ reason: "launch_failed", cause }),
                    ),
                  );
              }
            }
            if (input.prompt !== undefined) {
              const id = yield* uuid();
              yield* threadManagement
                .sendToThread({
                  projectId: existing.projectId,
                  threadId: existing.id,
                  commandId: CommandId.make(`bot-send:${id}`),
                  messageId: MessageId.make(`bot-msg:${id}`),
                  text: input.prompt,
                  attachments: [],
                  mode: "queue",
                  createdBy: "user",
                  creationSource: "server",
                })
                .pipe(
                  Effect.mapError(
                    (cause) => new BotEnsureError({ reason: "launch_failed", cause }),
                  ),
                );
            }
            return { projectId: existing.projectId, threadId: existing.id, created: false };
          }
        }

        const providers = yield* providerRegistry.getProviders;
        const { settings: projectSettings } = resolveProjectSettings(settings, projectId);
        const modelSelection = resolveBotModelSelection({
          settings,
          providers,
          projectId,
          now: DateTime.toEpochMillis(yield* DateTime.now),
        });
        if (modelSelection === null) {
          return yield* new BotEnsureError({ reason: "unavailable" });
        }

        const runtimeMode = resolveRuntimeModeForProvider(
          projectSettings.defaultRuntimeMode,
          providers,
          modelSelection,
        );
        const launchId = yield* uuid();
        const threadId = ThreadId.make(`bot:${launchId}`);
        yield* threadLaunch
          .launch({
            commandId: CommandId.make(`bot-launch:${launchId}`),
            threadId,
            projectId,
            title: botTitle,
            titleRenamed: true,
            modelSelection,
            runtimeMode,
            interactionMode: "default",
            workspaceStrategy,
            ...(input.prompt === undefined
              ? {}
              : {
                  initialMessage: {
                    messageId: MessageId.make(`bot-init:${launchId}`),
                    text: input.prompt,
                    attachments: [],
                  },
                }),
            createdBy: "user",
            creationSource: "server",
          })
          .pipe(Effect.mapError((cause) => new BotEnsureError({ reason: "launch_failed", cause })));

        yield* disableAutoSettle(threadId);
        yield* serverSettings
          .updateSettings({ botThreadId: threadId })
          .pipe(Effect.mapError((cause) => new BotEnsureError({ reason: "launch_failed", cause })));

        return { projectId, threadId, created: true };
      }),
    );
  });

  const readMemoryState = Effect.fn("BotService.readMemoryState")(function* (memoryPath: string) {
    const content = yield* fileSystem.readFileString(memoryPath).pipe(
      Effect.map((value): string | null => value),
      Effect.catchIf(isNotFoundPlatformError, () => Effect.succeed(null)),
      Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })),
    );
    if (content === null) {
      return {
        exists: false,
        content: "",
        revision: yield* computeMemoryRevision(false, ""),
      } as const;
    }
    return {
      exists: true,
      content,
      revision: yield* computeMemoryRevision(true, content),
    } as const;
  });

  // POSIX has no atomic compare-and-rename against uncooperative external CLI editors.
  // Staging to a temp file and re-verifying revision immediately before atomic rename narrows the
  // overwrite window to the single rename syscall while preventing torn reads.
  const writeMemoryAtomicallyWithCheck = Effect.fn("BotService.writeMemoryAtomicallyWithCheck")(
    function* (
      botWorkspaceDir: string,
      memoryPath: string,
      content: string,
      expectedRevision: string | undefined,
    ) {
      const suffix = yield* random.uuidV4().pipe(Effect.orElseSucceed(() => "tmp"));
      const tempPath = path.join(botWorkspaceDir, `.MEMORY.md.${suffix}.tmp`);
      yield* Effect.gen(function* () {
        yield* fileSystem
          .writeFileString(tempPath, content)
          .pipe(Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })));
        if (expectedRevision !== undefined) {
          const current = yield* readMemoryState(memoryPath);
          if (current.revision !== expectedRevision) {
            return yield* new BotMemoryError({ reason: "conflict" });
          }
        }
        yield* fileSystem
          .rename(tempPath, memoryPath)
          .pipe(Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })));
      }).pipe(Effect.ensuring(fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)));
    },
  );

  const resolveMemoryWorkspaceDir = Effect.fn("BotService.resolveMemoryWorkspaceDir")(function* (
    settings: ServerSettings,
  ) {
    if (settings.botThreadId !== null) {
      const existing = yield* threadManagement
        .getThreadShell(settings.botThreadId)
        .pipe(Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })));
      if (existing?.worktreePath != null) {
        return existing.worktreePath;
      }
    }
    const scratchRoot = yield* managedFolders.scratchRoot;
    return Option.isSome(scratchRoot)
      ? path.join(scratchRoot.value, BOT_FOLDER)
      : path.resolve(config.baseDir, BOT_FOLDER);
  });

  const readMemory: BotService["Service"]["readMemory"] = Effect.fn("BotService.readMemory")(
    function* () {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })),
      );
      if (!settings.botEnabled) {
        return yield* new BotMemoryError({ reason: "disabled" });
      }
      const botWorkspaceDir = yield* resolveMemoryWorkspaceDir(settings);
      const memoryPath = path.join(botWorkspaceDir, "MEMORY.md");
      const current = yield* readMemoryState(memoryPath);
      if (!current.exists) {
        return {
          exists: false,
          content: "",
          updatedAt: null,
          revision: current.revision,
        } satisfies BotMemorySnapshot;
      }
      const stat = yield* fileSystem.stat(memoryPath).pipe(Effect.orElseSucceed(() => null));
      const updatedAt =
        stat !== null && Option.isSome(stat.mtime)
          ? IsoDateTime.make(stat.mtime.value.toISOString())
          : null;
      return {
        exists: true,
        content: current.content,
        updatedAt,
        revision: current.revision,
      } satisfies BotMemorySnapshot;
    },
  );

  const updateMemory: BotService["Service"]["updateMemory"] = Effect.fn("BotService.updateMemory")(
    function* (input) {
      return yield* mutex.withPermit(
        Effect.gen(function* () {
          const settings = yield* serverSettings.getSettings.pipe(
            Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })),
          );
          if (!settings.botEnabled) {
            return yield* new BotMemoryError({ reason: "disabled" });
          }
          const botWorkspaceDir = yield* resolveMemoryWorkspaceDir(settings);
          const memoryPath = path.join(botWorkspaceDir, "MEMORY.md");
          yield* fileSystem
            .makeDirectory(botWorkspaceDir, { recursive: true })
            .pipe(Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })));

          let nextContent: string;
          if (input.mode === "replace") {
            nextContent = input.content.replaceAll("\r\n", "\n");
            if (nextContent.length > BOT_MEMORY_MAX_CHARS) {
              return yield* new BotMemoryError({ reason: "too_large" });
            }
            if (input.expectedRevision === "missing") {
              yield* writeMemoryExclusively(botWorkspaceDir, memoryPath, nextContent).pipe(
                Effect.mapError((cause) =>
                  isAlreadyExistsPlatformError(cause)
                    ? new BotMemoryError({ reason: "conflict" })
                    : new BotMemoryError({ reason: "io_failed", cause }),
                ),
              );
            } else {
              if (input.expectedRevision !== undefined) {
                const current = yield* readMemoryState(memoryPath);
                if (current.revision !== input.expectedRevision) {
                  return yield* new BotMemoryError({ reason: "conflict" });
                }
              }
              yield* writeMemoryAtomicallyWithCheck(
                botWorkspaceDir,
                memoryPath,
                nextContent,
                input.expectedRevision,
              );
            }
          } else {
            const normalizedEntry = input.entry.replaceAll("\r\n", "\n").trim();
            const line =
              !normalizedEntry.includes("\n") && !/^(?:[-*+]\s+|\d+\.\s+|#)/.test(normalizedEntry)
                ? `- ${normalizedEntry}`
                : normalizedEntry;
            let written: string | null = null;
            for (let attempt = 0; attempt < MEMORY_APPEND_MAX_ATTEMPTS; attempt += 1) {
              const before = yield* readMemoryState(memoryPath);
              const base = before.exists
                ? before.content
                : buildBotStarterMemoryMd(settings.botName);
              const trimmedCurrent = base.replaceAll("\r\n", "\n").trimEnd();
              const candidate =
                trimmedCurrent.length > 0 ? `${trimmedCurrent}\n${line}\n` : `${line}\n`;
              if (candidate.length > BOT_MEMORY_MAX_CHARS) {
                return yield* new BotMemoryError({ reason: "too_large" });
              }
              if (!before.exists) {
                const created = yield* writeMemoryExclusively(
                  botWorkspaceDir,
                  memoryPath,
                  candidate,
                ).pipe(
                  Effect.as(true),
                  Effect.catchIf(isAlreadyExistsPlatformError, () => Effect.succeed(false)),
                  Effect.mapError((cause) => new BotMemoryError({ reason: "io_failed", cause })),
                );
                if (created) {
                  written = candidate;
                  break;
                }
                continue;
              }
              const replaced = yield* writeMemoryAtomicallyWithCheck(
                botWorkspaceDir,
                memoryPath,
                candidate,
                before.revision,
              ).pipe(
                Effect.as(true),
                Effect.catchIf(
                  (error) => error.reason === "conflict",
                  () => Effect.succeed(false),
                ),
              );
              if (replaced) {
                written = candidate;
                break;
              }
            }
            if (written === null) {
              return yield* new BotMemoryError({ reason: "conflict" });
            }
            nextContent = written;
          }

          const now = yield* DateTime.now;
          return {
            exists: true,
            content: nextContent,
            updatedAt: IsoDateTime.make(DateTime.formatIso(now)),
            revision: yield* computeMemoryRevision(true, nextContent),
          } satisfies BotMemorySnapshot;
        }),
      );
    },
  );

  return BotService.of({ ensure, readMemory, updateMemory });
});

export const layer = Layer.effect(BotService, make);
