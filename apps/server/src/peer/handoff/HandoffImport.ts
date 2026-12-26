import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import type * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffScratch from "./HandoffScratch.ts";
import { matchHandoffProvider } from "./providerAccount.ts";

export const UPLOAD_OWNER_REFUSAL = "Only the caller that prepared a pending upload can import it.";

/** A move spends its pending upload once, only when creating the destination thread. */
export class HandoffImport extends Context.Service<
  HandoffImport,
  {
    readonly destination: (
      input: OrchestratorMcpThreadImportInput,
      uploadOwner: string,
    ) => Effect.Effect<
      {
        readonly projectId: ProjectId;
        readonly workspace?: (
          threadId: ThreadId,
        ) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
      },
      OrchestratorMcpFailure,
      ManagedProjectFolders.ManagedProjectFolders
    >;
    /** The provider instance here that continues the thread. Only for a move not imported yet. */
    readonly providerInstance: (
      input: Pick<
        OrchestratorMcpThreadImportInput,
        "source" | "modelSelection" | "providerAccount"
      >,
      projectId: ProjectId,
      providers: ReadonlyArray<ServerProvider>,
    ) => Effect.Effect<ProviderInstanceId, OrchestratorMcpFailure>;
    readonly applyBundle: (input: {
      readonly projectId: ProjectId;
      readonly repoRoot: string;
      readonly handoffId: string;
      readonly uploadOwner: string;
      readonly fenced: boolean;
      readonly bundle: NonNullable<OrchestratorMcpThreadImportInput["bundle"]>;
      readonly subagentBranches?: OrchestratorMcpThreadImportInput["subagentBranches"];
    }) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
  }
>()("t3/peer/handoff/HandoffImport") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* HandoffGit.HandoffGit;
  const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;

  const pendingUpload = Effect.fn("HandoffImport.pendingUpload")(function* (
    attachmentId: string,
    uploadOwner: string,
  ) {
    if (parseThreadSegmentFromAttachmentId(attachmentId) !== "pending") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The file must be a pending upload from t3_attachment_prepare_upload.",
      });
    }
    if (!uploadOwners.owns(attachmentId, uploadOwner)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: UPLOAD_OWNER_REFUSAL,
      });
    }
    const bundlePath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId,
    });
    if (bundlePath === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The upload was not found. Upload it again.",
      });
    }
    const cleanupPendingUpload = deletePendingAttachment(attachmentId).pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.ignore,
      Effect.andThen(uploadOwners.forget(attachmentId)),
    );
    return { bundlePath, cleanupPendingUpload };
  });

  const destination: HandoffImport["Service"]["destination"] = Effect.fn(
    "HandoffImport.destination",
  )(function* (input, uploadOwner) {
    const { scratch } = input;
    if (scratch === undefined) {
      if (input.projectId === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A move needs a project or a No project folder.",
        });
      return { projectId: input.projectId };
    }
    if (
      input.projectId !== undefined ||
      input.bundle !== undefined ||
      input.worktreePath !== undefined ||
      input.branch !== undefined ||
      input.subagentBranches !== undefined
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A No project move picks its own folder and cannot include a Git checkout.",
      });
    }
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const unavailable = (error: ManagedProjectFolders.ScratchError) =>
      new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    const { projectId } = yield* folders.ensureScratchProject.pipe(Effect.mapError(unavailable));
    const workspace = Effect.fn("HandoffImport.applyScratch")(function* (threadId: ThreadId) {
      const { bundlePath, cleanupPendingUpload } = yield* pendingUpload(scratch, uploadOwner);
      return yield* Effect.gen(function* () {
        const folder = yield* folders
          .folderForThread({ projectId, threadId, text: input.title })
          .pipe(Effect.mapError(unavailable));
        if (Option.isNone(folder))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Could not create a No project folder.",
          });
        const undo = fileSystem.remove(folder.value, { recursive: true }).pipe(Effect.ignore);
        yield* HandoffScratch.unpack(bundlePath, folder.value).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.onError(() => undo),
        );
        return {
          worktreePath: folder.value,
          branch: null,
          undo,
          commit: cleanupPendingUpload,
        } satisfies ThreadImportService.ImportedWorkspace;
      }).pipe(Effect.tapError(() => cleanupPendingUpload));
    });
    return { projectId, workspace };
  });

  const providerInstance: HandoffImport["Service"]["providerInstance"] = Effect.fn(
    "HandoffImport.providerInstance",
  )(function* (input, projectId, providers) {
    const currentSettings = yield* settings.getSettings.pipe(
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; the settings read error is not shown to the agent
          new OrchestratorMcpFailure({
            code: "thread_not_found",
            message: "Could not read server settings for this project. Try moving again.",
          }),
      ),
    );
    const match = matchHandoffProvider(
      input.source.handoffId,
      input.modelSelection.instanceId,
      input.providerAccount,
      providers.filter(
        (provider) =>
          provider.enabled &&
          provider.installed &&
          isProviderAvailable(provider) &&
          provider.auth.status !== "unauthenticated" &&
          resolveProjectProviderInstanceEnabled(currentSettings, projectId, provider.instanceId),
      ),
    );
    if (match === undefined)
      return yield* new OrchestratorMcpFailure({
        // Tells a retrying sender that nothing was imported, so it releases the source thread.
        code: "thread_not_found",
        message:
          "Could not match the thread's provider on the other machine. Enable the same account for the project there, or switch this thread's provider before moving.",
      });
    return match.instanceId;
  });

  const applyBundle: HandoffImport["Service"]["applyBundle"] = Effect.fn(
    "HandoffImport.applyBundle",
  )(function* (input) {
    const { bundlePath, cleanupPendingUpload } = yield* pendingUpload(
      input.bundle.attachmentId,
      input.uploadOwner,
    );
    return yield* Effect.gen(function* () {
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; the settings read error is not shown to the agent
            new OrchestratorMcpFailure({
              // Known pre-import failure: let the source thread fail cleanly instead of retrying forever.
              code: "invalid_request",
              message: "Could not read server settings for this project. Try moving again.",
            }),
        ),
      );
      const worktreesSetting = currentSettings.worktreesDirectory;
      const submodules = resolveProjectSettings(currentSettings, input.projectId).settings
        .worktreeSubmodules;
      const parent = resolveWorktreesDirectory(
        worktreesSetting,
        config.worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      );
      if (parent === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "This environment's worktree location is not usable. Fix it in Settings → Storage.",
        });
      }
      // Thread worktree paths are stored trimmed, so the folder must not end in whitespace the branch
      // keeps. A branch like "\u00a0.\u00a0" trims to ".", which would name the parent itself.
      const trimmed = (input.bundle.branch ?? "").replace(/\//g, "-").trim();
      const name = trimmed === "" || trimmed === "." ? `handoff-${input.handoffId}` : trimmed;
      const preferred = path.join(parent, path.basename(input.repoRoot), name);
      // An earlier move of the same branch may still have its checkout there.
      const worktreePath = (yield* fileSystem
        .exists(preferred)
        .pipe(Effect.orElseSucceed(() => true)))
        ? `${preferred}-${input.handoffId.slice(0, 8)}`
        : preferred;
      const applied = yield* git
        .apply({
          repoRoot: input.repoRoot,
          worktreePath,
          handoffId: input.handoffId,
          bundlePath,
          branch: input.bundle.branch,
          tip: input.bundle.tip,
          snapshot: input.bundle.snapshot,
          submodules,
          fenced: input.fenced,
          extras: input.subagentBranches,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                // Git setup failures occur before the imported thread is written.
                code: "invalid_request",
                message: error.message,
              }),
          ),
        );
      return {
        worktreePath,
        branch: applied.branch,
        undo: applied.undo,
        commit: cleanupPendingUpload,
      } satisfies ThreadImportService.ImportedWorkspace;
    }).pipe(Effect.tapError(() => cleanupPendingUpload));
  });

  return HandoffImport.of({ applyBundle, destination, providerInstance });
});

export const layer = Layer.effect(HandoffImport, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
