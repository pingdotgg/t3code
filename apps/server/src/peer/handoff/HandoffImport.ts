import {
  OrchestratorMcpFailure,
  OrchestrationMessageContext,
  type OrchestratorMcpThreadImportInput,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as AttachmentClaims from "../../orchestration-v2/AttachmentClaims.ts";
import type { ImportedHistoryMessage } from "../../orchestration-v2/importedHistory.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import type * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffScratch from "./HandoffScratch.ts";

const decodeContext = Schema.decodeEffect(OrchestrationMessageContext);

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
    readonly claimHistory: (
      threadId: ThreadId,
      input: OrchestratorMcpThreadImportInput,
      uploadOwner: string,
    ) => Effect.Effect<ThreadImportService.ImportedHistoryClaim, OrchestratorMcpFailure>;
    /** A replayed import finds its thread already there and leaves these uploads unused. */
    readonly discardHistory: (
      input: OrchestratorMcpThreadImportInput,
      uploadOwner: string,
    ) => Effect.Effect<void>;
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
  const documents = yield* DocumentText.DocumentText;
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

  const claimHistory: HandoffImport["Service"]["claimHistory"] = Effect.fn(
    "HandoffImport.claimHistory",
  )(function* (threadId, input, uploadOwner) {
    const messages: Array<ImportedHistoryMessage> = [...input.messages];
    const paths: string[] = [];
    const cleanups: Array<Effect.Effect<void>> = [];
    const undo = Effect.suspend(() => AttachmentClaims.releaseClaimedAttachments(paths)).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );
    const invalid = new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Invalid message attachment references.",
    });
    yield* Effect.forEach(
      input.messageAttachments ?? [],
      ({ messageIndex, attachments, references }) =>
        Effect.gen(function* () {
          const message = messages[messageIndex];
          if (message?.role !== "user" || message.attachments !== undefined) return yield* invalid;
          for (const attachment of attachments) {
            const { cleanupPendingUpload } = yield* pendingUpload(attachment.id, uploadOwner);
            cleanups.push(cleanupPendingUpload);
          }
          const claimed = yield* AttachmentClaims.claimPendingAttachments({
            threadId,
            attachments,
          }).pipe(
            Effect.provideService(ServerConfig.ServerConfig, config),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(DocumentText.DocumentText, documents),
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
            ),
          );
          paths.push(...claimed.claimedPaths);
          const records = references.map(({ attachmentIndex, contextId, label }) => {
            const file = claimed.attachments[attachmentIndex];
            if (!file) return undefined;
            return {
              version: 1,
              contextId,
              label,
              kind: file.type,
              attachmentId: file.id,
              name: file.name,
              mimeType: file.mimeType,
              sizeBytes: file.sizeBytes,
            };
          });
          const context = yield* decodeContext({
            version: 1,
            records,
          }).pipe(Effect.mapError(() => invalid));
          if (context.records.length !== references.length) return yield* invalid;
          messages[messageIndex] = {
            ...message,
            attachments: claimed.attachments,
            ...(records.length ? { context } : {}),
          };
        }),
      { discard: true },
    ).pipe(Effect.onError(() => undo));
    return { messages, undo, commit: Effect.all(cleanups, { discard: true }) };
  });

  const discardHistory: HandoffImport["Service"]["discardHistory"] = Effect.fn(
    "HandoffImport.discardHistory",
  )(function* (input, uploadOwner) {
    for (const { attachments } of input.messageAttachments ?? []) {
      for (const attachment of attachments) {
        yield* pendingUpload(attachment.id, uploadOwner).pipe(
          Effect.flatMap(({ cleanupPendingUpload }) => cleanupPendingUpload),
          Effect.ignore,
        );
      }
    }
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

  return HandoffImport.of({ applyBundle, destination, claimHistory, discardHistory });
});

export const layer = Layer.effect(HandoffImport, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
  Layer.provide(DocumentText.layer),
);
