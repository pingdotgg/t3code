import { DEFAULT_RUNTIME_MODE } from "@t3tools/contracts/providerPolicy";
import {
  linkOriginIsFenced,
  type OrchestrationV2ThreadHandoff,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ThreadHandoffCompleteInput,
  type ThreadHandoffCompleteResult,
  type ThreadHandoffExportInput,
  type ThreadHandoffExportResult,
  type ThreadHandoffImportInput,
  type ThreadHandoffImportResult,
} from "@t3tools/contracts/threadHandoff";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as AssetAccess from "../../assets/AssetAccess.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import { resolveAttachmentRelativePath } from "../../attachmentPaths.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { resolveRuntimeMode } from "../../mcp/delegatedTaskModes.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import {
  collectSubagentCheckouts,
  collectTrackedFoldersForThread,
  formatLfsNotice,
  readHandoffConversation,
  setThreadHandoffState,
  STILL_FENCED,
  SUBAGENTS_STILL_WORK,
  subagentReports,
  subagentsOf,
  subagentsStillWork,
  threadNotFoundError,
} from "./handoffConversation.ts";

/**
 * Client-brokered thread handoff across two environments the client connects to directly
 * (such as local Mac <-> S3 Connect sandbox), without requiring PeerLinks between them.
 */
export class ClientThreadHandoff extends Context.Service<
  ClientThreadHandoff,
  {
    readonly exportThread: (
      input: ThreadHandoffExportInput,
    ) => Effect.Effect<ThreadHandoffExportResult, ThreadHandoffError>;
    readonly importThread: (
      input: ThreadHandoffImportInput,
    ) => Effect.Effect<ThreadHandoffImportResult, ThreadHandoffError>;
    readonly completeExport: (
      input: ThreadHandoffCompleteInput,
    ) => Effect.Effect<ThreadHandoffCompleteResult, ThreadHandoffError>;
  }
>()("t3/peer/handoff/ClientThreadHandoff") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const git = yield* HandoffGit.HandoffGit;
  const handoffImport = yield* HandoffImport.HandoffImport;
  const threadImport = yield* ThreadImportService.ThreadImportService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const assetSigner = yield* AssetSigner.AssetSigner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  const deletePendingBundle = (attachmentId: string) =>
    deletePendingAttachment(attachmentId).pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.ignore,
    );

  const exportThread: ClientThreadHandoff["Service"]["exportThread"] = Effect.fn(
    "ClientThreadHandoff.exportThread",
  )(function* (input) {
    const records = yield* threads
      .getThreadRecords(input.threadId, ["runs"])
      .pipe(Effect.mapError(threadNotFoundError));
    const thread = records.thread;
    if (thread.deletedAt !== null) {
      return yield* threadNotFoundError();
    }
    if (thread.archivedAt !== null) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "Unarchive the thread to move it.",
      });
    }
    if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
      return yield* new ThreadHandoffError({ reason: "refused", message: STILL_FENCED });
    }
    const current = thread.handoff?.state ?? null;
    if (current === "pending" || current === "departing" || current === "departed") {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: `This thread's move is already ${current}.`,
      });
    }
    const busy = records.runs.some(
      (run) =>
        run.status === "running" ||
        run.status === "starting" ||
        run.status === "waiting" ||
        run.status === "queued" ||
        run.status === "preparing",
    );
    if (busy) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "The thread is running a turn. Stop it, then move it.",
      });
    }
    if (yield* subagentsStillWork(threads, input.threadId)) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: SUBAGENTS_STILL_WORK,
      });
    }

    const handoffId = input.handoffId ?? (yield* random.uuidV4()).replaceAll("-", "");
    yield* setThreadHandoffState(
      threads,
      input.threadId,
      current,
      {
        state: "departing",
        handoffId,
        environmentId: input.targetEnvironmentId,
        label: input.targetLabel,
        clientBrokered: true,
      },
      "client-export",
    );

    let stagedAttachmentId: string | null = null;
    const rollbackOnError = Effect.fn("ClientThreadHandoff.rollbackOnError")(function* () {
      if (stagedAttachmentId !== null) {
        yield* deletePendingBundle(stagedAttachmentId);
      }
      yield* setThreadHandoffState(
        threads,
        input.threadId,
        "departing",
        null,
        "client-export-rollback",
        handoffId,
      ).pipe(Effect.ignore);
    });

    return yield* Effect.gen(function* () {
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const cwd = thread.worktreePath ?? project?.workspaceRoot;
      const trackedFolders = yield* collectTrackedFoldersForThread({
        thread,
        project,
        cwd,
        taskFolders,
        fileSystem,
        path,
      });
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-" }).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: "No temp space for the move.",
              cause,
            }),
        ),
      );
      const subagents = yield* subagentsOf(threads, input.threadId);
      const requested = collectSubagentCheckouts(thread, subagents, handoffId, cwd);
      const packed =
        cwd === undefined
          ? undefined
          : yield* git
              .pack({
                cwd,
                handoffId,
                outDir: tempDir,
                trackedFolders,
                extras: requested,
              })
              .pipe(
                Effect.mapError(
                  (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
                ),
              );

      let bundle: ThreadHandoffExportResult["bundle"];
      if (packed !== undefined) {
        const attachmentId = createPendingAttachmentId(".bundle");
        const finalPath = resolveAttachmentRelativePath({
          attachmentsDir: config.attachmentsDir,
          relativePath: `${attachmentId}.bundle`,
        });
        if (finalPath === null) {
          return yield* new ThreadHandoffError({
            reason: "failed",
            message: "Failed to resolve bundle storage path.",
          });
        }
        yield* fileSystem.makeDirectory(path.dirname(finalPath), { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new ThreadHandoffError({
                reason: "failed",
                message: "Could not prepare bundle storage.",
                cause,
              }),
          ),
        );
        yield* fileSystem.copyFile(packed.bundlePath, finalPath).pipe(
          Effect.mapError(
            (cause) =>
              new ThreadHandoffError({
                reason: "failed",
                message: "Could not stage git bundle for transfer.",
                cause,
              }),
          ),
        );
        stagedAttachmentId = attachmentId;
        const asset = yield* AssetAccess.issueAttachmentAssetUrl({
          _tag: "attachment",
          attachmentId,
          fileName: `${packed.snapshot.slice(0, 12)}.bundle`,
          mimeType: "application/x-git-bundle",
          disposition: "attachment",
        }).pipe(
          Effect.provideService(ServerConfig.ServerConfig, config),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(AssetSigner.AssetSigner, assetSigner),
          Effect.mapError(
            (cause) =>
              new ThreadHandoffError({
                reason: "failed",
                message: cause.message,
                cause,
              }),
          ),
        );
        bundle = {
          attachmentId,
          downloadRelativeUrl: asset.relativeUrl,
          sizeBytes: packed.bundleBytes,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        };
      }

      const extras = packed?.extras ?? [];
      const subagentBranches = extras.flatMap(({ branch, commit }) =>
        commit === null ? [] : [{ branch, commit }],
      );
      const lfsNotice = formatLfsNotice(packed?.lfs, extras);
      const messages = (yield* readHandoffConversation(
        threads,
        input.threadId,
        subagentReports(subagents, extras),
      ))(true);
      return {
        handoffId,
        sourceEnvironmentId: hereId,
        threadId: input.threadId,
        title: thread.title,
        ...(thread.group ? { group: thread.group } : {}),
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        messages,
        ...(lfsNotice === "" ? {} : { lfsNotice }),
        ...(subagentBranches.length === 0 ? {} : { subagentBranches }),
        ...(bundle === undefined ? {} : { bundle }),
      } satisfies ThreadHandoffExportResult;
    }).pipe(Effect.scoped, Effect.onError(rollbackOnError));
  });

  const importThread: ClientThreadHandoff["Service"]["importThread"] = Effect.fn(
    "ClientThreadHandoff.importThread",
  )(function* (input) {
    if (input.messages.some((message) => Option.isNone(DateTime.make(message.createdAt)))) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "Every message needs a createdAt that is a date.",
      });
    }
    const project = yield* projects.getById(input.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (project === undefined) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "The project was not found.",
      });
    }
    if (input.subagentBranches?.length && input.bundle === undefined) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "Subagent branches require a Git bundle.",
      });
    }
    const providers = yield* providerRegistry.getProviders;
    const provider = providers.find(
      (candidate) => candidate.instanceId === input.modelSelection.instanceId,
    );
    const offeredMode = yield* resolveRuntimeMode(
      input.runtimeMode ?? DEFAULT_RUNTIME_MODE,
      undefined,
      {
        modelSelection: input.modelSelection,
        supportedRuntimeModes: provider?.supportedRuntimeModes,
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "refused",
            message: cause.message,
            cause,
          }),
      ),
    );
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    const threadGroupsEnabled = settings?.threadGroupsEnabled === true;
    const bundle = input.bundle;
    const workspace =
      bundle === undefined
        ? undefined
        : () =>
            handoffImport.applyBundle({
              projectId: input.projectId,
              repoRoot: project.workspaceRoot,
              handoffId: input.source.handoffId,
              fenced: false,
              branchConflict: input.branchConflict ?? "fallback",
              bundle,
              subagentBranches: input.subagentBranches,
            });
    const imported = yield* threadImport
      .importThread({
        source: input.source,
        projectId: input.projectId,
        title: input.title,
        ...(threadGroupsEnabled && input.group !== undefined ? { group: input.group } : {}),
        modelSelection: input.modelSelection,
        runtimeMode: offeredMode,
        interactionMode: input.interactionMode ?? "default",
        linkOrigin: undefined,
        createdBy: "user",
        creationSource: "server",
        messages: input.messages,
        ...(input.subagentBranches === undefined
          ? {}
          : { subagentBranches: input.subagentBranches }),
        ...(input.bundle === undefined ? {} : { bundle: input.bundle }),
        ...(input.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: input.continuationPrompt }),
        ...(workspace === undefined ? {} : { workspace }),
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new ThreadHandoffError({
              reason: error._tag === "ThreadImportWriteError" ? "failed" : "refused",
              message: error.message,
              cause: error,
            }),
        ),
      );
    const shell = yield* threads
      .getThreadShell(imported.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    return {
      threadId: imported.threadId,
      projectId: imported.projectId,
      created: imported.created,
      runId: imported.runId,
      branch: shell?.branch ?? null,
      worktreePath: shell?.worktreePath ?? null,
    } satisfies ThreadHandoffImportResult;
  });

  const completeExport: ClientThreadHandoff["Service"]["completeExport"] = Effect.fn(
    "ClientThreadHandoff.completeExport",
  )(function* (input) {
    if (input.bundleAttachmentId !== undefined) {
      yield* deletePendingBundle(input.bundleAttachmentId);
    }
    const { thread } = yield* threads
      .getThreadRecords(input.threadId, [])
      .pipe(Effect.mapError(threadNotFoundError));
    if (
      input.outcome.type === "departed" &&
      thread.handoff?.state === "departed" &&
      thread.handoff.handoffId === input.handoffId
    ) {
      return { handoff: thread.handoff } satisfies ThreadHandoffCompleteResult;
    }
    if (input.outcome.type === "cancelled" && thread.handoff === undefined) {
      return { handoff: null } satisfies ThreadHandoffCompleteResult;
    }
    if (thread.handoff?.state !== "departing" || thread.handoff.handoffId !== input.handoffId) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "This thread does not have a matching active move.",
      });
    }
    const nextHandoff: OrchestrationV2ThreadHandoff | null =
      input.outcome.type === "departed"
        ? {
            state: "departed",
            handoffId: input.handoffId,
            environmentId: input.outcome.targetEnvironmentId,
            label: input.outcome.targetLabel,
            threadId: input.outcome.targetThreadId,
          }
        : input.outcome.type === "failed"
          ? {
              state: "failed",
              handoffId: input.handoffId,
              environmentId: input.outcome.targetEnvironmentId,
              label: input.outcome.targetLabel,
              lastError: input.outcome.lastError,
            }
          : null;
    yield* setThreadHandoffState(
      threads,
      input.threadId,
      "departing",
      nextHandoff,
      `client-complete-${input.outcome.type}`,
      input.handoffId,
    );
    return { handoff: nextHandoff } satisfies ThreadHandoffCompleteResult;
  });

  return ClientThreadHandoff.of({ exportThread, importThread, completeExport });
});

export const layer = Layer.effect(ClientThreadHandoff, make);
